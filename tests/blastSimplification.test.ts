import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeRecipients,
  cleanRecipientTokens,
  tokenizeRecipientInput,
} from '../lib/services/recipientCleaner';
import {
  computeStep3Summary,
  renderEmailContent,
} from '../lib/services/emailFormatting';
import { buildMimeMessage } from '../lib/services/gmailProvider';
import { createCampaign } from '../lib/server/campaigns';
import { emptyWorkspace, type Workspace, type WorkspaceStore } from '../lib/server/model';
import { seal } from '../lib/server/secrets';
import { FileWorkspaceStore } from '../lib/server/store';
import { BackgroundWorker } from '../lib/server/worker';
import { sendTestEmails } from '../lib/server/testSend';
import { GET as clickGet } from '../app/api/track/click/route';
import type { BlastMailbox, MailProvider } from '../lib/types/blast';

process.env.BLAST_APP_SECRET = 'test-only-secret-with-at-least-32-characters';

class MemoryStore implements WorkspaceStore {
  records = new Map<string, Workspace>();
  async read(owner: string) {
    return structuredClone(this.records.get(owner) || emptyWorkspace(owner));
  }
  async transact<T>(owner: string, change: (workspace: Workspace) => T) {
    const state = await this.read(owner);
    const result = change(state);
    this.records.set(owner, state);
    return result;
  }
  async dueOwners() {
    return [];
  }
}

test('Step 1 cleaner catches NA, Na, Ei, names without @, role words, and removes duplicates/invalid cleanly', () => {
  const sample = [
    'alice@company.com',
    'NA',
    'Na',
    'Ei',
    'John Doe',
    'Manager',
    'Sales',
    'noreply@company.com',
    'bob@company.org',
    'ALICE@company.com',
    'bad-email',
    'carol@example.com',
  ].join('\n');

  const analysis = analyzeRecipients([], sample);
  assert.equal(analysis.validRecipients.length, 3);
  assert.equal(analysis.duplicateCount, 1);
  assert.equal(analysis.invalidRecipients.length, 8);

  const tokens = tokenizeRecipientInput(sample);

  const dupesOnly = cleanRecipientTokens(tokens, 'duplicates');
  assert.equal(dupesOnly.removedDuplicates, 1);
  assert.equal(dupesOnly.removedInvalid, 0);
  assert.equal(dupesOnly.cleaned.length, 11);

  const invalidOnly = cleanRecipientTokens(tokens, 'invalid');
  assert.equal(invalidOnly.removedInvalid, 8);
  assert.equal(invalidOnly.removedDuplicates, 0);
  assert.deepEqual(invalidOnly.cleaned, [
    'alice@company.com',
    'bob@company.org',
    'alice@company.com',
    'carol@example.com',
  ]);

  const both = cleanRecipientTokens(tokens, 'both');
  assert.equal(both.removedDuplicates, 1);
  assert.equal(both.removedInvalid, 8);
  assert.deepEqual(both.cleaned, [
    'alice@company.com',
    'bob@company.org',
    'carol@example.com',
  ]);
});

test('Step 2 link formatting turns http://, https://, www., and <a href> into clickable links with tracking and plain-text alternative', async () => {
  const body =
    'Visit https://skillflowlearning.com/guide?ref=1, http://example.org, or www.skillflowlearning.com.\n' +
    'Or <a href="https://skillflowlearning.com/demo" target="_blank" rel="noopener noreferrer">Book a demo</a>.';

  const trackedLinks: string[] = [];
  const rendered = await renderEmailContent({
    body,
    senderName: 'SkillFlow',
    businessAddress: '12 MG Road',
    optOutText: 'To unsubscribe: [Unsubscribe]',
    unsubscribeUrl: 'https://app.skillflowlearning.in/unsubscribe?token=unsub-1',
    rewriteHref: (url) => {
      trackedLinks.push(url);
      return `https://app.skillflowlearning.in/api/track/click?token=${encodeURIComponent(url)}`;
    },
  });

  // Visible text/labels stay intact while href uses tracking URL
  assert.match(rendered.html, /target="_blank" rel="noopener noreferrer"/);
  assert.match(rendered.html, />https:\/\/skillflowlearning\.com\/guide\?ref=1<\/a>/);
  assert.match(rendered.html, />http:\/\/example\.org<\/a>/);
  assert.match(rendered.html, />www\.skillflowlearning\.com<\/a>/);
  assert.match(rendered.html, />Book a demo<\/a>/);
  assert.equal(trackedLinks.length, 4);
  assert.ok(trackedLinks.includes('https://www.skillflowlearning.com/'));

  // Unsubscribe link must NOT be wrapped in click tracking
  assert.match(
    rendered.html,
    /href="https:\/\/app\.skillflowlearning\.in\/unsubscribe\?token=unsub-1"[^>]*>Unsubscribe<\/a>/,
  );

  // Plain-text alternative is clean
  assert.match(rendered.text, /https:\/\/skillflowlearning\.com\/guide\?ref=1/);
  assert.match(rendered.text, /Book a demo \(https:\/\/skillflowlearning\.com\/demo\)/);
  assert.doesNotMatch(rendered.text, /api\/track\/click/);

  // MIME message includes both text/plain and text/html + List-Unsubscribe headers
  const mime = buildMimeMessage({
    fromEmail: 'hello@skillflowlearning.org',
    fromName: 'SkillFlow',
    toEmail: 'reader@example.com',
    subject: 'Welcome',
    body: rendered.text,
    html: rendered.html,
    unsubscribeUrl: 'https://app.skillflowlearning.in/unsubscribe?token=unsub-1',
  });
  assert.match(mime, /Content-Type: multipart\/alternative;/);
  assert.match(mime, /Content-Type: text\/plain; charset=UTF-8/);
  assert.match(mime, /Content-Type: text\/html; charset=UTF-8/);
  assert.match(mime, /List-Unsubscribe:/);
  assert.match(mime, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
});

test('Click tracking endpoint redirects to target URL and records click/open timestamp', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mailflow-click-'));
  const prevStorage = process.env.BLAST_STORAGE;
  const prevDir = process.env.BLAST_LOCAL_DATA_DIR;
  try {
    process.env.BLAST_STORAGE = 'local';
    process.env.BLAST_LOCAL_DATA_DIR = dir;
    const store = new FileWorkspaceStore(dir);
    let campaignId = '';
    let recipientId = '';
    await store.transact('owner-click', (ws) => {
      campaignId = createCampaign(ws, {
        name: 'Click Test',
        subject: 'Hi',
        body: 'Visit https://example.com/offer',
        senderName: 'Team',
        businessAddress: '123 Road',
        optOutText: 'STOP',
        providerMode: 'simulation',
        recipients: [{ email: 'user@example.com' }],
      });
      recipientId = ws.campaigns[campaignId].state.recipients[0].id;
    });

    const token = await seal({
      owner: 'owner-click',
      campaignId,
      recipientId,
      url: 'https://example.com/offer',
      expires: Date.now() + 60000,
    });

    const res = await clickGet(
      new NextRequest(`http://localhost:3000/api/track/click?token=${encodeURIComponent(token)}`),
    );
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('location'), 'https://example.com/offer');

    const updated = await store.read('owner-click');
    const recipient = updated.campaigns[campaignId].state.recipients[0];
    assert.ok(recipient.clickedAt);
    assert.ok(recipient.openedAt);
  } finally {
    if (prevStorage === undefined) delete process.env.BLAST_STORAGE;
    else process.env.BLAST_STORAGE = prevStorage;
    if (prevDir === undefined) delete process.env.BLAST_LOCAL_DATA_DIR;
    else process.env.BLAST_LOCAL_DATA_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Step 3 summary computes N, X, Z = ceil(Y / X) and blocks when 0 active mailboxes exist', () => {
  const today = '2026-12-07';
  const mailboxes: (BlastMailbox & { health?: { status?: string } })[] = [
    {
      id: 'm1',
      email: 'a@d1.com',
      displayName: 'A',
      domainId: 'd1.com',
      dailyCap: 30,
      sentToday: 12,
      dailyResetDate: today,
      status: 'active',
      totalSent: 12,
      bouncesCount: 0,
      bounceRate: 0,
      recentSeedPlacements: [],
      assignedRecipientCount: 0,
      health: { status: 'healthy' },
    },
    {
      id: 'm2',
      email: 'b@d2.com',
      displayName: 'B',
      domainId: 'd2.com',
      dailyCap: 20,
      sentToday: 15,
      dailyResetDate: '2026-12-06', // yesterday -> 0 today
      status: 'active',
      totalSent: 15,
      bouncesCount: 0,
      bounceRate: 0,
      recentSeedPlacements: [],
      assignedRecipientCount: 0,
      health: { status: 'healthy' },
    },
    {
      id: 'm3',
      email: 'c@d2.com',
      displayName: 'C',
      domainId: 'd2.com',
      dailyCap: 20,
      sentToday: 0,
      status: 'paused',
      totalSent: 0,
      bouncesCount: 0,
      bounceRate: 0,
      recentSeedPlacements: [],
      assignedRecipientCount: 0,
      health: { status: 'unchecked' },
    },
  ];

  const summary = computeStep3Summary(mailboxes, 125, today);
  assert.equal(summary.readyCount, 2);
  assert.equal(summary.totalDailyCapacity, 50);
  assert.equal(summary.remainingTodayCapacity, 38); // (30 - 12) + (20 - 0)
  assert.equal(summary.estimatedDays, 3); // ceil(125 / 50) = 3

  const blocked = computeStep3Summary([mailboxes[2]], 10, today);
  assert.equal(blocked.readyCount, 0);
  assert.equal(blocked.totalDailyCapacity, 0);
  assert.equal(blocked.estimatedDays, 0);
});

test('Step 4 scheduled campaigns stay scheduled until due, then start automatically', async () => {
  const store = new MemoryStore();
  const futureAt = Date.now() + 3600000;
  const id = await store.transact('owner-sched', (ws) =>
    createCampaign(ws, {
      name: 'Scheduled Test',
      subject: 'Future Mail',
      body: 'Hello there',
      senderName: 'Sender',
      businessAddress: '123 Street',
      optOutText: 'STOP',
      providerMode: 'simulation',
      scheduledAt: futureAt,
      recipients: [{ email: 'one@example.com' }],
    }),
  );

  let ws = await store.read('owner-sched');
  assert.equal(ws.campaigns[id].state.campaign.status, 'scheduled');
  assert.ok(ws.nextDueAt >= futureAt);

  let sends = 0;
  const provider: MailProvider = {
    async sendEmail() {
      sends++;
      return { success: true, messageId: 'msg-sched' };
    },
  };
  await new BackgroundWorker(store, provider).processOwner('owner-sched');
  assert.equal(sends, 0);

  // Move scheduledAt to past and trigger worker
  await store.transact('owner-sched', (w) => {
    w.campaigns[id].state.campaign.scheduledAt = Date.now() - 1000;
    w.nextDueAt = Date.now() - 1000;
  });
  await new BackgroundWorker(store, provider).processOwner('owner-sched');
  ws = await store.read('owner-sched');
  assert.equal(sends, 1);
  assert.equal(ws.campaigns[id].state.recipients[0].status, 'sent');
});

test('Send test sends real [TEST] mail up to 4 addresses with per-address results and never creates campaign recipients', async () => {
  const prevMode = process.env.BLAST_PROVIDER_MODE;
  const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
  process.env.BLAST_PROVIDER_MODE = 'live';
  process.env.NEXT_PUBLIC_APP_URL = 'https://app.skillflowlearning.in';

  try {
    const store = new MemoryStore();
    await store.transact('owner-test', (ws) => {
      ws.domains.push({
        id: 'd1.org',
        name: 'd1.org',
        registeredDomain: 'd1.org',
        verificationToken: 'tok',
        dkimSelector: 'google',
        dailyBudget: 90,
        status: 'active',
        flaggedMailboxCount: 0,
      });
      ws.connections.push({
        id: 'sender:me@d1.org',
        email: 'me@d1.org',
        role: 'sender',
        refreshToken: 'enc',
        scopes: [],
        connectedAt: Date.now(),
      });
      ws.mailboxes.push({
        id: 'me@d1.org',
        email: 'me@d1.org',
        connectionId: 'sender:me@d1.org',
        displayName: 'Me',
        domainId: 'd1.org',
        dailyCap: 20,
        sentToday: 0,
        totalSent: 0,
        bouncesCount: 0,
        bounceRate: 0,
        recentSeedPlacements: [],
        assignedRecipientCount: 0,
        status: 'active',
        health: { status: 'healthy', checkedAt: Date.now() },
      });
    });

    const sentPayloads: { toEmail: string; subject: string; html?: string; body: string }[] = [];
    const provider: MailProvider = {
      async sendEmail(params) {
        if (params.toEmail === 'fail@example.com') {
          throw new Error('Rejected by test stub');
        }
        sentPayloads.push({
          toEmail: params.toEmail,
          subject: params.subject,
          html: params.html,
          body: params.body,
        });
        return { success: true, messageId: `test-id-${sentPayloads.length}` };
      },
    };

    const res = await sendTestEmails(
      'owner-test',
      {
        toEmails: ['seed1@example.com', 'fail@example.com'],
        subject: 'Weekly Update',
        content: 'Check www.example.com for details.',
        senderName: 'SkillFlow',
        businessAddress: '12 MG Road',
        optOutLine: 'Click [Unsubscribe]',
      },
      { store, provider },
    );

    assert.equal(res.fromEmail, 'me@d1.org');
    assert.equal(res.results.length, 2);
    assert.equal(res.results[0].status, 'sent');
    assert.equal(res.results[1].status, 'failed');
    assert.match(sentPayloads[0].subject, /^\[TEST\] Weekly Update/);
    assert.match(sentPayloads[0].html || '', /href="https:\/\/www\.example\.com\/"/);
    assert.match(sentPayloads[0].html || '', /target="_blank"/);

    // Rejects >4 addresses
    await assert.rejects(
      sendTestEmails(
        'owner-test',
        {
          toEmails: ['1@a.com', '2@a.com', '3@a.com', '4@a.com', '5@a.com'],
          subject: 'Hi',
          content: 'Body',
        },
        { store, provider },
      ),
      /at most 4/,
    );

    // Did not create any campaign or increment campaign counts
    const wsAfter = await store.read('owner-test');
    assert.equal(Object.keys(wsAfter.campaigns).length, 0);
    assert.equal(wsAfter.mailboxes[0].sentToday, 0);
  } finally {
    if (prevMode === undefined) delete process.env.BLAST_PROVIDER_MODE;
    else process.env.BLAST_PROVIDER_MODE = prevMode;
    if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
  }
});

test('Single-domain launch is allowed after consent, blocked without consent or with zero active mailboxes', () => {
  const prevMode = process.env.BLAST_PROVIDER_MODE;
  process.env.BLAST_PROVIDER_MODE = 'live';
  try {
    const now = Date.now();
    const ws = emptyWorkspace('owner-single');
    ws.domains.push({
      id: 'skillflowlearning.in',
      name: 'skillflowlearning.in',
      registeredDomain: 'skillflowlearning.in',
      verificationToken: 'tok',
      verifiedAt: now,
      dns: { checkedAt: now, ownership: true, mx: true, spf: true, dkim: true, dmarc: true, issues: [] },
      dkimSelector: 'google',
      dailyBudget: 90,
      status: 'active',
      flaggedMailboxCount: 0,
    });
    ws.connections.push(
      { id: 'sender:team@skillflowlearning.in', email: 'team@skillflowlearning.in', role: 'sender', refreshToken: 'enc', scopes: [], connectedAt: now },
      { id: 'seed:seed@gmail.com', email: 'seed@gmail.com', role: 'seed', refreshToken: 'enc', scopes: [], connectedAt: now },
    );
    ws.mailboxes.push({
      id: 'team@skillflowlearning.in',
      email: 'team@skillflowlearning.in',
      connectionId: 'sender:team@skillflowlearning.in',
      displayName: 'Team',
      domainId: 'skillflowlearning.in',
      dailyCap: 20,
      sentToday: 0,
      totalSent: 0,
      bouncesCount: 0,
      bounceRate: 0,
      recentSeedPlacements: [],
      assignedRecipientCount: 0,
      status: 'active',
      health: { status: 'healthy', checkedAt: now, placement: 'inbox' },
      healthPassedAt: now,
    });

    const baseBody = {
      name: 'One Domain Campaign',
      subject: 'Hello',
      body: 'Check https://skillflowlearning.in',
      senderName: 'SkillFlow',
      businessAddress: '12 MG Road',
      optOutText: 'Reply STOP',
      providerMode: 'live',
      recipients: [{ email: 'user1@example.com' }, { email: 'user2@example.com' }],
      mailboxIds: ['team@skillflowlearning.in'],
    };

    // Without acknowledgeSingleDomainRisk, launch throws warning asking for confirmation
    assert.throws(() => createCampaign(ws, baseBody), /at least two different|Confirm/);

    // Zero active mailboxes is ALWAYS blocked even with acknowledgeSingleDomainRisk
    assert.throws(
      () => createCampaign(ws, { ...baseBody, mailboxIds: [], acknowledgeSingleDomainRisk: true }),
      /at least one active sending mailbox/,
    );

    // With acknowledgeSingleDomainRisk: true, single-domain launch succeeds
    const id = createCampaign(ws, { ...baseBody, acknowledgeSingleDomainRisk: true });
    assert.equal(ws.campaigns[id].state.campaign.status, 'running');
    assert.equal(ws.campaigns[id].state.recipients.length, 2);
  } finally {
    if (prevMode === undefined) delete process.env.BLAST_PROVIDER_MODE;
    else process.env.BLAST_PROVIDER_MODE = prevMode;
  }
});

test('Single-mailbox campaign pauses safely on flag without losing recipients, then resumes after cooldown recovery', async () => {
  const prevMode = process.env.BLAST_PROVIDER_MODE;
  process.env.BLAST_PROVIDER_MODE = 'live';
  try {
    const now = Date.now();
    const store = new MemoryStore();
    const id = await store.transact('owner-recover', (ws) => {
      ws.domains.push({
        id: 'skillflowlearning.in',
        name: 'skillflowlearning.in',
        registeredDomain: 'skillflowlearning.in',
        verificationToken: 'tok',
        verifiedAt: now,
        dns: { checkedAt: now, ownership: true, mx: true, spf: true, dkim: true, dmarc: true, issues: [] },
        dkimSelector: 'google',
        dailyBudget: 90,
        status: 'active',
        flaggedMailboxCount: 0,
      });
      ws.connections.push(
        { id: 'sender:team@skillflowlearning.in', email: 'team@skillflowlearning.in', role: 'sender', refreshToken: 'enc', scopes: [], connectedAt: now },
        { id: 'seed:seed@gmail.com', email: 'seed@gmail.com', role: 'seed', refreshToken: 'enc', scopes: [], connectedAt: now },
      );
      ws.mailboxes.push({
        id: 'team@skillflowlearning.in',
        email: 'team@skillflowlearning.in',
        connectionId: 'sender:team@skillflowlearning.in',
        displayName: 'Team',
        domainId: 'skillflowlearning.in',
        dailyCap: 20,
        sentToday: 0,
        totalSent: 0,
        bouncesCount: 0,
        bounceRate: 0,
        recentSeedPlacements: [],
        assignedRecipientCount: 0,
        status: 'active',
        health: { status: 'healthy', checkedAt: now, placement: 'inbox' },
        healthPassedAt: now,
      });

      const campId = createCampaign(ws, {
        name: 'Single Mailbox Pause & Recover',
        subject: 'Hello',
        body: 'Message body',
        senderName: 'SkillFlow',
        businessAddress: '12 MG Road',
        optOutText: 'Reply STOP',
        providerMode: 'live',
        acknowledgeSingleDomainRisk: true,
        recipients: [{ email: 'r1@example.com' }, { email: 'r2@example.com' }],
        mailboxIds: ['team@skillflowlearning.in'],
      });

      // Simulate single mailbox paused due to 2-of-3 spam placement with no spare
      const saved = ws.campaigns[campId];
      saved.state.mailboxes[0].status = 'paused';
      saved.state.mailboxes[0].healthFlaggedAt = now;
      saved.state.mailboxes[0].cooldownUntil = now - 1000; // cooldown expired
      saved.state.mailboxes[0].pauseReason = '2 of the last 3 seed results landed in Spam';
      saved.state.campaign.status = 'alert_paused';
      saved.state.campaign.rootCauseHint = 'No healthy mailbox or spare available (2 of the last 3 seed results landed in Spam). Campaign paused safely until a mailbox recovers.';
      ws.mailboxes[0] = { ...ws.mailboxes[0], ...saved.state.mailboxes[0] };
      return campId;
    });

    // Pending recipients must remain untouched while paused
    let ws = await store.read('owner-recover');
    assert.equal(ws.campaigns[id].state.campaign.status, 'alert_paused');
    assert.equal(ws.campaigns[id].state.recipients.filter((r) => r.status === 'pending').length, 2);

    // Run automatic cooldown recovery probe -> passes in inbox -> campaign auto-resumes!
    const worker = new BackgroundWorker(store, undefined, {
      provider: { async sendEmail() { return { success: true, messageId: 'rec-probe-1' }; } },
      checker: { async checkSeedPlacement(seedEmail, campaignId, mailboxId) { return { seedEmail, campaignId, mailboxId, placement: 'inbox', timestamp: Date.now() }; } },
    });

    await worker.processOwner('owner-recover'); // queues & sends recovery probe
    await store.transact('owner-recover', (w) => {
      w.healthJobs[0].dueAt = Date.now() - 1000;
      w.nextDueAt = Date.now() - 1000;
    });
    await worker.processOwner('owner-recover'); // checks recovery probe -> inbox -> restores & resumes campaign

    ws = await store.read('owner-recover');
    assert.equal(ws.mailboxes[0].status, 'active');
    assert.equal(ws.mailboxes[0].dailyCap, 8);
    assert.equal(ws.campaigns[id].state.campaign.status, 'running');
    assert.equal(ws.campaigns[id].state.campaign.rootCauseHint, undefined);
    assert.equal(ws.campaigns[id].state.recipients.filter((r) => r.status === 'pending').length, 2);
  } finally {
    if (prevMode === undefined) delete process.env.BLAST_PROVIDER_MODE;
    else process.env.BLAST_PROVIDER_MODE = prevMode;
  }
});

test('Shared recipient validation aligns wizard and server, supports .in/dots/plus/hidden chars, and reports up to 5 offending addresses', async () => {
  const sample = [
    'kshitiz@skillflowlearning.in',
    'Ayush+test@SkillFlowLearning.IN ',
    'admin@skillflowlearning.in\u200B',
    'hr.contact@skillflowlearning.in',
    'user@example.xn--p1ai',
  ].join('\n');

  const analysis = analyzeRecipients([], sample);
  assert.equal(analysis.invalidEntries.length, 0);
  assert.equal(analysis.duplicateCount, 0);
  assert.deepEqual(
    analysis.validRecipients.map((r) => r.email),
    [
      'kshitiz@skillflowlearning.in',
      'ayush+test@skillflowlearning.in',
      'admin@skillflowlearning.in',
      'hr.contact@skillflowlearning.in',
      'user@example.xn--p1ai',
    ],
  );

  const ws = emptyWorkspace('owner-val');
  const campId = createCampaign(ws, {
    name: 'Validation Alignment',
    subject: 'Hello',
    body: 'Body',
    senderName: 'SkillFlow',
    businessAddress: '12 MG Road',
    optOutText: 'STOP',
    providerMode: 'simulation',
    recipients: analysis.validRecipients,
  });
  assert.equal(ws.campaigns[campId].state.recipients.length, 5);

  // Server names the first invalid address + reason and caps output at 5 offending addresses
  const badInputs = [
    { email: 'kshitiz@skillflowlearning.in' },
    { email: 'noreply@skillflowlearning.in' },
    { email: 'a..b@skillflowlearning.in' },
    { email: 'missing-at-sign' },
    { email: 'bad@domain.123' },
    { email: 'test@na.com' },
    { email: `${'x'.repeat(65)}@skillflowlearning.in` },
  ];
  assert.throws(
    () =>
      createCampaign(ws, {
        name: 'Bad Recipients',
        subject: 'Hello',
        body: 'Body',
        senderName: 'SkillFlow',
        businessAddress: '12 MG Road',
        optOutText: 'STOP',
        providerMode: 'simulation',
        recipients: badInputs,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /^Invalid address: noreply@skillflowlearning\.in \(Unsendable address \(noreply@\)\)/);
      assert.match(err.message, /a\.\.b@skillflowlearning\.in \(Invalid email format\)/);
      assert.match(err.message, /missing-at-sign \(Missing @ \(not an email address\)\)/);
      assert.match(err.message, /bad@domain\.123 \(Invalid email domain\)/);
      assert.match(err.message, /test@na\.com \(Placeholder email domain\)/);
      assert.match(err.message, /\(\+1 more\)$/);
      assert.doesNotMatch(err.message, new RegExp('x'.repeat(65)));
      return true;
    },
  );

  // Test sends allow role/unsendable/own-domain addresses without blocking
  const prevMode = process.env.BLAST_PROVIDER_MODE;
  process.env.BLAST_PROVIDER_MODE = 'live';
  try {
    const store = new MemoryStore();
    const now = Date.now();
    await store.transact('owner-test-role', (w) => {
      w.domains.push({
        id: 'skillflowlearning.in',
        name: 'skillflowlearning.in',
        registeredDomain: 'skillflowlearning.in',
        verificationToken: 'tok',
        dkimSelector: 'google',
        dailyBudget: 90,
        status: 'active',
        flaggedMailboxCount: 0,
      });
      w.connections.push({
        id: 'sender:team@skillflowlearning.in',
        email: 'team@skillflowlearning.in',
        role: 'sender',
        refreshToken: 'enc',
        scopes: [],
        connectedAt: now,
      });
      w.mailboxes.push({
        id: 'team@skillflowlearning.in',
        email: 'team@skillflowlearning.in',
        connectionId: 'sender:team@skillflowlearning.in',
        displayName: 'Team',
        domainId: 'skillflowlearning.in',
        dailyCap: 20,
        sentToday: 0,
        totalSent: 0,
        bouncesCount: 0,
        bounceRate: 0,
        recentSeedPlacements: [],
        assignedRecipientCount: 0,
        status: 'active',
        health: { status: 'healthy', checkedAt: now },
      });
    });

    const sentTo: string[] = [];
    const res = await sendTestEmails(
      'owner-test-role',
      {
        toEmails: [
          'admin@skillflowlearning.in',
          'hr.contact@skillflowlearning.in',
          'noreply@skillflowlearning.in',
        ],
        subject: 'Test',
        content: 'Body',
      },
      {
        store,
        provider: {
          async sendEmail(params) {
            sentTo.push(params.toEmail);
            return { success: true, messageId: `id-${sentTo.length}` };
          },
        },
      },
    );
    assert.equal(res.success, true);
    assert.deepEqual(sentTo, [
      'admin@skillflowlearning.in',
      'hr.contact@skillflowlearning.in',
      'noreply@skillflowlearning.in',
    ]);
  } finally {
    if (prevMode === undefined) delete process.env.BLAST_PROVIDER_MODE;
    else process.env.BLAST_PROVIDER_MODE = prevMode;
  }
});
