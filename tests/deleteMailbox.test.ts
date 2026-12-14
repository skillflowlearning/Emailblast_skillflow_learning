import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { deleteMailbox } from '../lib/server/mailboxes';
import { newDomain } from '../lib/server/domains';
import { emptyWorkspace, type MailboxRecord, type Workspace } from '../lib/server/model';
import { GET as reportsGet } from '../app/api/reports/route';
import { signature } from '../lib/server/secrets';
import { FileWorkspaceStore } from '../lib/server/store';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.BLAST_APP_SECRET = 'test-only-secret-with-at-least-32-characters';

function makeMailbox(email: string, domainId: string, overrides: Partial<MailboxRecord> = {}): MailboxRecord {
  return {
    id: email,
    email,
    connectionId: `sender:${email}`,
    displayName: email.split('@')[0],
    domainId,
    dailyCap: 20,
    sentToday: 0,
    totalSent: 0,
    bouncesCount: 0,
    bounceRate: 0,
    recentSeedPlacements: [],
    assignedRecipientCount: 0,
    status: 'active',
    health: { status: 'healthy', checkedAt: Date.now(), placement: 'inbox' },
    ...overrides,
  };
}

function makeBaseWorkspace(): Workspace {
  const ws = emptyWorkspace('owner-del');
  const d1 = newDomain('skillflowlearning.in');
  d1.status = 'active';
  const d2 = newDomain('skillflowlearning.org');
  d2.status = 'active';
  ws.domains.push(d1, d2);

  ws.connections.push(
    { id: 'sender:ayush@skillflowlearning.in', email: 'ayush@skillflowlearning.in', role: 'sender', refreshToken: 'tok-ayush', scopes: [], connectedAt: 1000 },
    { id: 'sender:admin@skillflowlearning.in', email: 'admin@skillflowlearning.in', role: 'sender', refreshToken: 'tok-admin', scopes: [], connectedAt: 1000 },
    { id: 'sender:kshitiz@skillflowlearning.org', email: 'kshitiz@skillflowlearning.org', role: 'sender', refreshToken: 'tok-kshitiz', scopes: [], connectedAt: 1000 },
    { id: 'seed:seed@gmail.com', email: 'seed@gmail.com', role: 'seed', refreshToken: 'tok-seed', scopes: [], connectedAt: 1000 },
  );

  ws.mailboxes.push(
    makeMailbox('ayush@skillflowlearning.in', 'skillflowlearning.in', { dailyCap: 10, sentToday: 2, totalSent: 50 }),
    makeMailbox('admin@skillflowlearning.in', 'skillflowlearning.in', { dailyCap: 5, sentToday: 3, totalSent: 40 }),
    makeMailbox('kshitiz@skillflowlearning.org', 'skillflowlearning.org', { dailyCap: 5, sentToday: 0, status: 'spare' }),
  );

  ws.healthJobs.push(
    { id: 'job-ayush-1', mailboxId: 'ayush@skillflowlearning.in', seedEmail: 'seed@gmail.com', token: 't1', dueAt: 1000, attempts: 1, status: 'failed', error: 'send failed: invalid_grant' },
    { id: 'job-admin-1', mailboxId: 'admin@skillflowlearning.in', seedEmail: 'seed@gmail.com', token: 't2', dueAt: 1000, attempts: 1, status: 'done', placement: 'inbox' },
  );
  return ws;
}

test('Task 2: deleteMailbox removes only target token, mailbox, healthJobs, moves pending recipients respecting daily caps, and preserves reports', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mailflow-del-'));
  const prevStorage = process.env.BLAST_STORAGE;
  const prevDir = process.env.BLAST_LOCAL_DATA_DIR;
  try {
    process.env.BLAST_STORAGE = 'local';
    process.env.BLAST_LOCAL_DATA_DIR = dir;

    const ws = makeBaseWorkspace();
    const now = Date.now();
    // Active running campaign with 1 sent recipient on ayush@ and 6 pending recipients on ayush@.
    // admin@ has 2 slots left today (5 - 3 = 2), kshitiz@ (spare) has 5 slots left today (5 - 0 = 5).
    ws.campaigns['camp-1'] = {
      controlVersion: 0,
      createdAt: now - 10000,
      nextDueAt: now,
      state: {
        campaign: {
          id: 'camp-1',
          name: 'Q4 Outreach',
          subject: 'Hi',
          body: 'Hello',
          senderName: 'SkillFlow',
          businessAddress: 'Bengaluru',
          optOutText: 'STOP',
          sendingWindow: { start: '10:00', end: '18:00', timeZone: 'Asia/Kolkata' },
          enableRamp: true,
          rampPercent: 20,
          status: 'running',
          totalRecipients: 7,
          sentCount: 1,
          bouncedCount: 0,
          pendingCount: 6,
          skippedCount: 0,
          createdAt: now - 10000,
          updatedAt: now - 1000,
          providerMode: 'live',
        },
        recipients: [
          { id: 'r-sent', email: 'sent@example.com', status: 'sent', mailboxId: 'ayush@skillflowlearning.in', sentAt: now - 5000, openedAt: now - 4000, clickedAt: now - 3000 },
          { id: 'r-1', email: 'p1@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
          { id: 'r-2', email: 'p2@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
          { id: 'r-3', email: 'p3@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
          { id: 'r-4', email: 'p4@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
          { id: 'r-5', email: 'p5@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
          { id: 'r-6', email: 'p6@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
        ],
        domains: ws.domains.map((d) => ({ ...d })),
        mailboxes: ws.mailboxes.map((m) => ({ ...m })),
        events: [],
        seedIndex: 0,
        simulationMode: false,
        simulationSpeedMultiplier: 1,
        delayedSignalMailboxes: [],
      },
    };

    const result = deleteMailbox(ws, { id: 'ayush@skillflowlearning.in' }, now);
    assert.equal(result.deletedEmail, 'ayush@skillflowlearning.in');
    assert.equal(result.movedRecipients, 6);
    assert.equal(result.pausedCampaigns, 0);

    // Only ayush@ removed from connections, mailboxes, and healthJobs
    assert.equal(ws.connections.some((c) => c.email === 'ayush@skillflowlearning.in'), false);
    assert.equal(ws.connections.length, 3);
    assert.equal(ws.mailboxes.some((m) => m.email === 'ayush@skillflowlearning.in'), false);
    assert.equal(ws.mailboxes.length, 2);
    assert.equal(ws.healthJobs.some((j) => j.mailboxId === 'ayush@skillflowlearning.in'), false);
    assert.equal(ws.healthJobs.length, 1);

    // Domains and campaigns kept intact
    assert.equal(ws.domains.length, 2);
    assert.ok(ws.campaigns['camp-1']);

    // Sent history stayed on ayush@
    const camp = ws.campaigns['camp-1'].state;
    assert.equal(camp.campaign.status, 'running');
    assert.equal(camp.recipients.find((r) => r.id === 'r-sent')?.status, 'sent');
    assert.equal(camp.recipients.find((r) => r.id === 'r-sent')?.mailboxId, 'ayush@skillflowlearning.in');

    // Pending recipients moved respecting daily caps: admin@ gets at most 2, kshitiz@ (activated from spare) gets 4
    const pendingOnAdmin = camp.recipients.filter((r) => r.status === 'pending' && r.mailboxId === 'admin@skillflowlearning.in');
    const pendingOnKshitiz = camp.recipients.filter((r) => r.status === 'pending' && r.mailboxId === 'kshitiz@skillflowlearning.org');
    assert.equal(pendingOnAdmin.length, 2);
    assert.equal(pendingOnKshitiz.length, 4);
    assert.equal(ws.mailboxes.find((m) => m.id === 'kshitiz@skillflowlearning.org')?.status, 'active');

    // Verify reports endpoint still shows sent/opened/clicked history
    const store = new FileWorkspaceStore(dir);
    await store.transact('local-owner', (stored) => {
      Object.assign(stored, ws, { ownerId: 'local-owner' });
    });
    const sessionVal = `local-owner.${Date.now() + 60000}`;
    const signedCookie = `${sessionVal}.${await signature(sessionVal)}`;
    const reportRes = await reportsGet(
      new NextRequest('http://localhost:3000/api/reports', { headers: { cookie: `mailflow_session=${signedCookie}` } }),
    );
    assert.equal(reportRes.status, 200);
    const reportJson = await reportRes.json();
    assert.equal(reportJson.summary.sent, 1);
    assert.equal(reportJson.summary.opened, 1);
    assert.equal(reportJson.summary.clicked, 1);
    assert.equal(reportJson.campaigns.length, 1);
  } finally {
    if (prevStorage === undefined) delete process.env.BLAST_STORAGE;
    else process.env.BLAST_STORAGE = prevStorage;
    if (prevDir === undefined) delete process.env.BLAST_LOCAL_DATA_DIR;
    else process.env.BLAST_LOCAL_DATA_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Task 2: deleteMailbox pauses running or scheduled campaign safely with plain message when no other healthy mailbox exists', () => {
  const ws = emptyWorkspace('owner-pause');
  const d1 = newDomain('skillflowlearning.in');
  ws.domains.push(d1);
  ws.connections.push(
    { id: 'sender:ayush@skillflowlearning.in', email: 'ayush@skillflowlearning.in', role: 'sender', refreshToken: 'tok', scopes: [], connectedAt: 1000 },
    { id: 'sender:broken@skillflowlearning.in', email: 'broken@skillflowlearning.in', role: 'sender', refreshToken: 'tok2', scopes: [], connectedAt: 1000, authError: 'invalid_grant' },
  );
  ws.mailboxes.push(
    makeMailbox('ayush@skillflowlearning.in', 'skillflowlearning.in'),
    makeMailbox('broken@skillflowlearning.in', 'skillflowlearning.in', { status: 'paused', health: { status: 'unhealthy' } }),
  );
  const now = Date.now();
  ws.campaigns['camp-sched'] = {
    controlVersion: 0,
    createdAt: now,
    nextDueAt: now + 3600000,
    state: {
      campaign: {
        id: 'camp-sched',
        name: 'Scheduled Launch',
        subject: 'Hello',
        body: 'World',
        senderName: 'Team',
        businessAddress: 'Bengaluru',
        optOutText: 'STOP',
        sendingWindow: { start: '10:00', end: '18:00', timeZone: 'Asia/Kolkata' },
        enableRamp: true,
        rampPercent: 20,
        status: 'scheduled',
        scheduledAt: now + 3600000,
        totalRecipients: 2,
        sentCount: 0,
        bouncedCount: 0,
        pendingCount: 2,
        skippedCount: 0,
        createdAt: now,
        updatedAt: now,
        providerMode: 'live',
      },
      recipients: [
        { id: 'r1', email: 'a@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
        { id: 'r2', email: 'b@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
      ],
      domains: [d1],
      mailboxes: ws.mailboxes.map((m) => ({ ...m })),
      events: [],
      seedIndex: 0,
      simulationMode: false,
      simulationSpeedMultiplier: 1,
      delayedSignalMailboxes: [],
    },
  };

  const result = deleteMailbox(ws, { id: 'ayush@skillflowlearning.in' }, now);
  assert.equal(result.movedRecipients, 0);
  assert.equal(result.pausedCampaigns, 1);
  assert.equal(ws.campaigns['camp-sched'].state.campaign.status, 'alert_paused');
  assert.match(ws.campaigns['camp-sched'].state.campaign.rootCauseHint || '', /no other healthy mailbox is available/i);
  assert.equal(ws.mailboxes.length, 1);
  assert.equal(ws.mailboxes[0].id, 'broken@skillflowlearning.in');
  assert.equal(ws.domains.length, 1);
});

test('Task 2: deleteMailbox moves pending recipients in a future-day scheduled campaign respecting dailyCap', () => {
  const ws = makeBaseWorkspace();
  // Remove spare so only admin@ (dailyCap: 5, sentToday: 3 today, but scheduled for tomorrow!) remains
  ws.mailboxes = ws.mailboxes.filter((m) => m.id !== 'kshitiz@skillflowlearning.org');
  ws.connections = ws.connections.filter((c) => c.email !== 'kshitiz@skillflowlearning.org');
  const now = Date.now();
  const tomorrow = now + 24 * 3600000;

  ws.campaigns['camp-future'] = {
    controlVersion: 0,
    createdAt: now,
    nextDueAt: tomorrow,
    state: {
      campaign: {
        id: 'camp-future',
        name: 'Tomorrow Blast',
        subject: 'Hi',
        body: 'Body',
        senderName: 'Team',
        businessAddress: 'Bengaluru',
        optOutText: 'STOP',
        sendingWindow: { start: '10:00', end: '18:00', timeZone: 'Asia/Kolkata' },
        enableRamp: true,
        rampPercent: 20,
        status: 'scheduled',
        scheduledAt: tomorrow,
        totalRecipients: 4,
        sentCount: 0,
        bouncedCount: 0,
        pendingCount: 4,
        skippedCount: 0,
        createdAt: now,
        updatedAt: now,
        providerMode: 'live',
      },
      recipients: [
        { id: 'f1', email: 'u1@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
        { id: 'f2', email: 'u2@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
        { id: 'f3', email: 'u3@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
        { id: 'f4', email: 'u4@example.com', status: 'pending', mailboxId: 'ayush@skillflowlearning.in' },
      ],
      domains: ws.domains.map((d) => ({ ...d })),
      mailboxes: ws.mailboxes.map((m) => ({ ...m })),
      events: [],
      seedIndex: 0,
      simulationMode: false,
      simulationSpeedMultiplier: 1,
      delayedSignalMailboxes: [],
    },
  };

  const result = deleteMailbox(ws, { id: 'ayush@skillflowlearning.in' }, now);
  assert.equal(result.movedRecipients, 4);
  assert.equal(result.pausedCampaigns, 0);
  assert.equal(ws.campaigns['camp-future'].state.campaign.status, 'scheduled');
  assert.equal(
    ws.campaigns['camp-future'].state.recipients.filter((r) => r.mailboxId === 'admin@skillflowlearning.in').length,
    4,
  );
});
