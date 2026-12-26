import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { GET as exportCampaignCsv } from '../app/api/campaigns/[id]/export/route';
import { emptyWorkspace } from '../lib/server/model';
import { signature } from '../lib/server/secrets';
import { FileWorkspaceStore } from '../lib/server/store';
import type { EngineState } from '../lib/services/blastEngine';
import {
  computeRecipientCounts,
  createCampaignCsvStream,
  escapeCsvCell,
  filterCampaignRecipients,
} from '../lib/services/campaignExport';
import type { Recipient } from '../lib/types/blast';

process.env.BLAST_APP_SECRET = 'test-only-secret-with-at-least-32-characters';

function istMs(isoLocalIst: string): number {
  return Date.parse(`${isoLocalIst}+05:30`);
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(merged);
}

function makeSampleState(): { state: EngineState; ws: ReturnType<typeof emptyWorkspace> } {
  const now = istMs('2026-12-26T14:00:00');
  const recipients: Recipient[] = [
    {
      id: 'r1',
      email: 'pending-limit@example.com',
      name: 'Pending Limit',
      status: 'pending',
      mailboxId: 'mbx-capped',
      unsubscribeToken: 'secret-unsub-token-1',
    },
    {
      id: 'r2',
      email: 'pending-window@example.com',
      name: 'Pending Window',
      status: 'pending',
      mailboxId: 'mbx-window',
    },
    {
      id: 'r3',
      email: 'sent-user@example.com',
      name: 'Sent User',
      status: 'sent',
      mailboxId: 'mbx-capped',
      sentAt: istMs('2026-12-26T11:30:00'),
      messageId: 'gmail-msg-secret-123',
    },
    {
      id: 'r4',
      email: 'bounced-user@example.com',
      name: 'Bounced User',
      status: 'bounced',
      mailboxId: 'mbx-capped',
      sentAt: istMs('2026-12-26T11:35:00'),
      bounceReason: '550 5.1.1 User unknown',
    },
    {
      id: 'r5',
      email: 'unsub-after-send@example.com',
      name: 'Unsub After Send',
      status: 'sent',
      mailboxId: 'mbx-capped',
      sentAt: istMs('2026-12-26T11:40:00'),
      unsubscribedAt: istMs('2026-12-26T12:00:00'),
    },
    {
      id: 'r6',
      email: 'suppressed-user@example.com',
      name: 'Suppressed User',
      status: 'skipped',
      skipReason: 'Previously suppressed',
    },
  ];

  const ws = emptyWorkspace('owner-1');
  ws.domains.push({
    id: 'example.org',
    name: 'example.org',
    registeredDomain: 'example.org',
    verificationToken: 'verify-tok',
    dkimSelector: 'google',
    dailyBudget: 200,
    status: 'active',
    flaggedMailboxCount: 0,
  });
  ws.connections.push(
    { id: 'c1', email: 'capped@example.org', role: 'sender', refreshToken: 'TOP_SECRET_REFRESH_TOKEN', scopes: [], connectedAt: now },
    { id: 'c2', email: 'window@example.org', role: 'sender', refreshToken: 'TOP_SECRET_REFRESH_TOKEN_2', scopes: [], connectedAt: now },
  );
  ws.mailboxes.push(
    {
      id: 'mbx-capped',
      email: 'capped@example.org',
      displayName: 'Capped',
      domainId: 'example.org',
      connectionId: 'c1',
      dailyCap: 20,
      sentToday: 20,
      dailyResetDate: '2026-12-26',
      status: 'active',
      totalSent: 20,
      bouncesCount: 1,
      bounceRate: 5,
      recentSeedPlacements: [],
      assignedRecipientCount: 1,
      health: { status: 'healthy', checkedAt: now, placement: 'inbox' },
    },
    {
      id: 'mbx-window',
      email: 'window@example.org',
      displayName: 'Window',
      domainId: 'example.org',
      connectionId: 'c2',
      dailyCap: 20,
      sentToday: 0,
      dailyResetDate: '2026-12-26',
      status: 'active',
      totalSent: 0,
      bouncesCount: 0,
      bounceRate: 0,
      recentSeedPlacements: [],
      assignedRecipientCount: 1,
      health: { status: 'healthy', checkedAt: now, placement: 'inbox' },
    },
  );

  const state: EngineState = {
    campaign: {
      id: 'camp-1',
      name: 'Test Blast',
      subject: 'Hello',
      body: 'Body',
      senderName: 'Team',
      businessAddress: '12 MG Road',
      optOutText: 'STOP',
      sendingWindow: { start: '09:00', end: '22:00', timeZone: 'Asia/Kolkata' },
      enableRamp: true,
      rampPercent: 25,
      status: 'running',
      totalRecipients: recipients.length,
      sentCount: 2,
      bouncedCount: 1,
      pendingCount: 2,
      skippedCount: 1,
      createdAt: now,
      updatedAt: now,
      providerMode: 'live',
    },
    recipients,
    domains: ws.domains,
    mailboxes: ws.mailboxes,
    events: [],
    seedIndex: 0,
    simulationMode: false,
    simulationSpeedMultiplier: 1,
    delayedSignalMailboxes: [],
  };

  ws.campaigns['camp-1'] = { state, controlVersion: 0, createdAt: now, nextDueAt: now };
  return { state, ws };
}

test('Feature 2: filtering and counts for every recipient status', () => {
  const { state } = makeSampleState();
  const counts = computeRecipientCounts(state.recipients);
  assert.deepEqual(counts, {
    total: 6,
    notSent: 2,
    sent: 2,
    failed: 1,
    unsubscribed: 2, // r5 (unsubscribed after send) + r6 (skipped)
  });

  assert.deepEqual(
    filterCampaignRecipients(state.recipients, 'not_sent').map((r) => r.id),
    ['r1', 'r2'],
  );
  assert.deepEqual(
    filterCampaignRecipients(state.recipients, 'sent').map((r) => r.id),
    ['r3', 'r5'],
  );
  assert.deepEqual(
    filterCampaignRecipients(state.recipients, 'failed').map((r) => r.id),
    ['r4'],
  );
  assert.deepEqual(
    filterCampaignRecipients(state.recipients, 'unsubscribed').map((r) => r.id),
    ['r5', 'r6'],
  );
  assert.equal(filterCampaignRecipients(state.recipients, 'all').length, 6);
});

test('Feature 2: CSV escaping (commas, quotes, newlines) and CSV injection protection', () => {
  assert.equal(escapeCsvCell('Doe, John'), '"Doe, John"');
  assert.equal(escapeCsvCell('He said "Hello"'), '"He said ""Hello"""');
  assert.equal(escapeCsvCell('Line 1\nLine 2'), '"Line 1\nLine 2"');
  assert.equal(escapeCsvCell('Line 1\r\nLine 2'), '"Line 1\r\nLine 2"');

  // Formula injection protection for =, +, -, @
  assert.equal(escapeCsvCell('=CMD("calc")'), '"\'=CMD(""calc"")"');
  assert.equal(escapeCsvCell('+1+1'), "'+1+1");
  assert.equal(escapeCsvCell('-2*3'), "'-2*3");
  assert.equal(escapeCsvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
  // Normal email addresses do not start with @ so stay unprefixed
  assert.equal(escapeCsvCell('alice@example.com'), 'alice@example.com');
});

test('Feature 2: CSV stream includes UTF-8 BOM, correct columns, reasons, sentAt, no secrets, and handles 10,000+ recipients', async () => {
  const { state, ws } = makeSampleState();
  const now = istMs('2026-12-26T14:00:00');

  // 1. not_sent export: 5 columns, reasons, no sentAt column, no secrets
  const notSentCsv = await readStreamText(createCampaignCsvStream(state, ws, 'not_sent', now));
  assert.ok(notSentCsv.startsWith('\uFEFFemail,name,status,reason,assignedMailbox\r\n'));
  assert.match(notSentCsv, /pending-limit@example\.com,Pending Limit,Not sent yet,Waiting for the daily limit,capped@example\.org/);
  assert.ok(!notSentCsv.includes('TOP_SECRET_REFRESH_TOKEN'));
  assert.ok(!notSentCsv.includes('secret-unsub-token-1'));
  assert.ok(!notSentCsv.includes('gmail-msg-secret-123'));

  // 2. outside sending hours reason
  const outsideNow = istMs('2026-12-26T22:30:00');
  const outsideCsv = await readStreamText(createCampaignCsvStream(state, ws, 'not_sent', outsideNow));
  assert.match(outsideCsv, /pending-window@example\.com,Pending Window,Not sent yet,Outside sending hours,window@example\.org/);

  // 3. sent export includes sentAt column
  const sentCsv = await readStreamText(createCampaignCsvStream(state, ws, 'sent', now));
  assert.ok(sentCsv.startsWith('\uFEFFemail,name,status,reason,assignedMailbox,sentAt\r\n'));
  assert.match(sentCsv, /sent-user@example\.com,Sent User,Sent,Sent,capped@example\.org,2026-12-26 11:30:00 IST/);

  // 4. 10,500 recipients stream cleanly without buffering timeout
  const bigRecipients: Recipient[] = Array.from({ length: 10500 }, (_, i) => ({
    id: `big-${i}`,
    email: `user${i}@example.com`,
    name: i === 0 ? '=1+1, "Boss"' : `User ${i}`,
    status: i % 5 === 0 ? 'sent' : 'pending',
    mailboxId: 'mbx-window',
    ...(i % 5 === 0 ? { sentAt: now } : {}),
  }));
  const bigState: EngineState = { ...state, recipients: bigRecipients };
  const bigCsv = await readStreamText(createCampaignCsvStream(bigState, ws, 'not_sent', now));
  const lines = bigCsv.trimEnd().split('\r\n');
  assert.equal(lines.length, 1 + 8400); // header + 8400 pending out of 10500
});

test('Feature 2: export route enforces owner-only access, UTF-8 BOM bytes, headers, and cross-owner isolation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mailflow-export-'));
  const prevStorage = process.env.BLAST_STORAGE;
  const prevDir = process.env.BLAST_LOCAL_DATA_DIR;
  process.env.BLAST_STORAGE = 'local';
  process.env.BLAST_LOCAL_DATA_DIR = dir;

  try {
    const store = new FileWorkspaceStore(dir);
    const { ws } = makeSampleState();
    await store.transact('owner-a', (stored) => {
      Object.assign(stored, ws, { ownerId: 'owner-a' });
    });

    const exp = Date.now() + 60_000;
    const ownerACookie = `mailflow_session=${`owner-a.${exp}`}.${await signature(`owner-a.${exp}`)}`;
    const ownerBCookie = `mailflow_session=${`owner-b.${exp}`}.${await signature(`owner-b.${exp}`)}`;

    // 1. Unauthenticated request -> 401
    const unauthRes = await exportCampaignCsv(
      new NextRequest('http://localhost:3000/api/campaigns/camp-1/export?filter=not_sent'),
      { params: Promise.resolve({ id: 'camp-1' }) },
    );
    assert.equal(unauthRes.status, 401);

    // 2. Different owner -> 404 (cannot access owner-a's campaign)
    const otherRes = await exportCampaignCsv(
      new NextRequest('http://localhost:3000/api/campaigns/camp-1/export?filter=not_sent', {
        headers: { cookie: ownerBCookie },
      }),
      { params: Promise.resolve({ id: 'camp-1' }) },
    );
    assert.equal(otherRes.status, 404);

    // 3. Invalid filter -> 400
    const badFilterRes = await exportCampaignCsv(
      new NextRequest('http://localhost:3000/api/campaigns/camp-1/export?filter=bogus', {
        headers: { cookie: ownerACookie },
      }),
      { params: Promise.resolve({ id: 'camp-1' }) },
    );
    assert.equal(badFilterRes.status, 400);

    // 4. Signed-in owner -> 200 CSV with UTF-8 BOM bytes (EF BB BF) and private cache headers
    const okRes = await exportCampaignCsv(
      new NextRequest('http://localhost:3000/api/campaigns/camp-1/export?filter=all', {
        headers: { cookie: ownerACookie },
      }),
      { params: Promise.resolve({ id: 'camp-1' }) },
    );
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('content-type') || '', /text\/csv/i);
    assert.match(okRes.headers.get('cache-control') || '', /no-store/i);
    assert.match(okRes.headers.get('content-disposition') || '', /test-blast-all\.csv/);

    const buf = new Uint8Array(await okRes.arrayBuffer());
    assert.equal(buf[0], 0xef);
    assert.equal(buf[1], 0xbb);
    assert.equal(buf[2], 0xbf);
    const bodyText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf);
    assert.match(bodyText, /pending-limit@example\.com/);
    assert.match(bodyText, /bounced-user@example\.com/);
    assert.ok(!bodyText.includes('TOP_SECRET_REFRESH_TOKEN'));
  } finally {
    if (prevStorage === undefined) delete process.env.BLAST_STORAGE;
    else process.env.BLAST_STORAGE = prevStorage;
    if (prevDir === undefined) delete process.env.BLAST_LOCAL_DATA_DIR;
    else process.env.BLAST_LOCAL_DATA_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});
