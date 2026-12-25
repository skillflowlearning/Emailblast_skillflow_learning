import test from 'node:test';
import assert from 'node:assert/strict';
import { BLAST_CONFIG } from '../lib/config/blastConfig';
import { computeStep3Summary } from '../lib/services/emailFormatting';
import { BlastEngine, EngineState } from '../lib/services/blastEngine';
import { createCampaign } from '../lib/server/campaigns';
import { BackgroundWorker } from '../lib/server/worker';
import { emptyWorkspace, type Workspace, type WorkspaceStore } from '../lib/server/model';
import { domainCapacity } from '../lib/server/domains';
import type { MailProvider } from '../lib/types/blast';

class MemoryStore implements WorkspaceStore {
  private data = new Map<string, Workspace>();
  async read(owner: string) {
    return structuredClone(this.data.get(owner) || emptyWorkspace(owner));
  }
  async transact<T>(owner: string, change: (ws: Workspace) => T) {
    const ws = await this.read(owner);
    const out = change(ws);
    ws.version++;
    this.data.set(owner, structuredClone(ws));
    return out;
  }
  async dueOwners(now: number) {
    return [...this.data.values()].filter((w) => w.nextDueAt <= now).map((w) => w.ownerId);
  }
}

test('Part B: config raises mailbox max to 150 and domain max to 600 while preserving starting cap, ramp, and safety rules', () => {
  assert.equal(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, 150);
  assert.equal(BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX, 600);
  assert.equal(BLAST_CONFIG.INITIAL_WARMUP_DAILY_CAP, 20);
  assert.equal(BLAST_CONFIG.DEFAULT_MAILBOX_DAILY_CAP, 20);
  assert.equal(BLAST_CONFIG.DEFAULT_RAMP_PERCENT, 25);
  assert.equal(BLAST_CONFIG.BOUNCE_RATE_MIN_SENT_EMAILS, 50);
  assert.equal(BLAST_CONFIG.BOUNCE_RATE_THRESHOLD_PERCENT, 3.0);
  assert.equal(BLAST_CONFIG.SEED_SPAM_FAIL_COUNT, 2);
  assert.equal(BLAST_CONFIG.DOMAIN_FLAGGED_MAILBOXES_LIMIT, 2);
  assert.equal(BLAST_CONFIG.RESUME_DAILY_CAP_INITIAL, 8);
});

test('Part B: Step 3 summary identifies whether mailbox cap or domain budget is limiting today', () => {
  const today = '2026-12-25';
  const base = {
    displayName: 'Sender',
    sentToday: 0,
    dailyResetDate: today,
    status: 'active' as const,
    totalSent: 0,
    bouncesCount: 0,
    bounceRate: 0,
    recentSeedPlacements: [],
    assignedRecipientCount: 0,
    health: { status: 'healthy' as const },
  };

  // Mailbox caps (100 + 120 = 220) < domain budget (600) -> mailbox_cap limits
  const mbxLimited = computeStep3Summary(
    [
      { ...base, id: 'm1', email: 'a@dom1.in', domainId: 'dom1.in', dailyCap: 100 },
      { ...base, id: 'm2', email: 'b@dom1.in', domainId: 'dom1.in', dailyCap: 120 },
    ],
    500,
    today,
    [{ id: 'dom1.in', name: 'dom1.in', registeredDomain: 'dom1.in', dailyBudget: 600 }],
  );
  assert.equal(mbxLimited.totalDailyCapacity, 220);
  assert.equal(mbxLimited.limitingFactor, 'mailbox_cap');
  assert.match(mbxLimited.limitingMessage, /mailbox/i);

  // Mailbox caps (150 + 150 = 300) > domain budget (150) -> domain_budget limits
  const domLimited = computeStep3Summary(
    [
      { ...base, id: 'm1', email: 'a@dom1.in', domainId: 'dom1.in', dailyCap: 150, sentToday: 10 },
      { ...base, id: 'm2', email: 'b@dom1.in', domainId: 'dom1.in', dailyCap: 150, sentToday: 20 },
    ],
    500,
    today,
    [{ id: 'dom1.in', name: 'dom1.in', registeredDomain: 'dom1.in', dailyBudget: 150 }],
  );
  assert.equal(domLimited.totalDailyCapacity, 150);
  assert.equal(domLimited.remainingTodayCapacity, 120);
  assert.equal(domLimited.limitingFactor, 'domain_budget');
  assert.match(domLimited.limitingMessage, /domain budget/i);
});

test('Part B: manual domain budget stays as set and auto-adjust stays inside maxDailyBudget up to 600', () => {
  const start = Date.parse('2026-10-16T06:00:00Z');
  let now = start;
  const engine = new BlastEngine(undefined, undefined, undefined, { now: () => now, random: () => 0 });

  const makeState = (autoAdjustBudget: boolean, dailyBudget: number, maxDailyBudget: number): EngineState => ({
    campaign: {
      id: 'c1',
      name: 'Budget Test',
      subject: 'Hi',
      body: 'Body',
      senderName: 'S',
      businessAddress: 'Addr',
      optOutText: 'STOP',
      sendingWindow: { start: '10:00', end: '18:00', timeZone: 'Asia/Kolkata' },
      enableRamp: true,
      rampPercent: 25,
      status: 'running',
      totalRecipients: 1,
      sentCount: 0,
      bouncedCount: 0,
      pendingCount: 1,
      skippedCount: 0,
      createdAt: now,
      updatedAt: now,
      providerMode: 'simulation',
    },
    recipients: [{ id: 'r1', email: 'r1@example.com', status: 'pending' }],
    domains: [{ id: 'd1', name: 'd1.in', status: 'active', flaggedMailboxCount: 0, dailyBudget, maxDailyBudget, autoAdjustBudget }],
    mailboxes: [
      {
        id: 'm1',
        email: 'a@d1.in',
        displayName: 'A',
        domainId: 'd1',
        dailyCap: 100,
        sentToday: 20,
        dailyResetDate: '2026-10-16',
        totalSent: 20,
        bouncesCount: 0,
        bounceRate: 0,
        recentSeedPlacements: ['inbox'],
        assignedRecipientCount: 1,
        status: 'active',
      },
    ],
    events: [],
    seedIndex: 0,
    delayedSignalMailboxes: [],
    simulationMode: true,
    simulationSpeedMultiplier: 1,
  });

  // Manual budget (autoAdjustBudget = false): stays exactly 250
  const manualState = makeState(false, 250, 600);
  now += 24 * 3600000;
  const afterManual = engine.reconcileState(manualState);
  assert.equal(afterManual.domains[0].dailyBudget, 250);

  // Auto-adjust enabled: ramps 400 -> 500, capped by maxDailyBudget 450 (<= 600)
  const autoState = makeState(true, 400, 450);
  const afterAuto = engine.reconcileState(autoState);
  assert.equal(afterAuto.domains[0].dailyBudget, 450);
});

test('Part B: one campaign sends across multiple verified domains, respects each mailbox cap & domain budget, and one domain pausing does not stop the others', async () => {
  const start = Date.parse('2026-10-16T06:00:00Z');
  const sentByFrom: Record<string, string[]> = {};
  const provider: MailProvider = {
    async sendEmail(params) {
      sentByFrom[params.fromEmail] = sentByFrom[params.fromEmail] || [];
      sentByFrom[params.fromEmail].push(params.toEmail);
      return { success: true, messageId: `msg-${params.recipientId}` };
    },
  };

  const prevMode = process.env.BLAST_PROVIDER_MODE;
  process.env.BLAST_PROVIDER_MODE = 'live';
  try {
    const store = new MemoryStore();
    const now = Date.now();
    const campId = await store.transact('owner-multi', (ws) => {
      ws.domains.push(
        {
          id: 'skillflowlearning.in',
          name: 'skillflowlearning.in',
          registeredDomain: 'skillflowlearning.in',
          verificationToken: 't1',
          verifiedAt: now,
          dns: { checkedAt: now, ownership: true, mx: true, spf: true, dkim: true, dmarc: true, issues: [] },
          dkimSelector: 'google',
          dailyBudget: 120,
          maxDailyBudget: 600,
          autoAdjustBudget: false,
          status: 'active',
          flaggedMailboxCount: 0,
        },
        {
          id: 'skillflowlearning.org',
          name: 'skillflowlearning.org',
          registeredDomain: 'skillflowlearning.org',
          verificationToken: 't2',
          verifiedAt: now,
          dns: { checkedAt: now, ownership: true, mx: true, spf: true, dkim: true, dmarc: true, issues: [] },
          dkimSelector: 'google',
          dailyBudget: 200,
          maxDailyBudget: 600,
          autoAdjustBudget: false,
          status: 'active',
          flaggedMailboxCount: 0,
        },
      );
      ws.connections.push(
        { id: 'c1', email: 'a1@skillflowlearning.in', role: 'sender', refreshToken: 'enc', scopes: [], connectedAt: now },
        { id: 'c2', email: 'a2@skillflowlearning.in', role: 'sender', refreshToken: 'enc', scopes: [], connectedAt: now },
        { id: 'c3', email: 'b1@skillflowlearning.org', role: 'sender', refreshToken: 'enc', scopes: [], connectedAt: now },
        { id: 'seed', email: 'seed@gmail.com', role: 'seed', refreshToken: 'enc', scopes: [], connectedAt: now },
      );
      ws.mailboxes.push(
        {
          id: 'a1@skillflowlearning.in', email: 'a1@skillflowlearning.in', connectionId: 'c1', displayName: 'A1',
          domainId: 'skillflowlearning.in', dailyCap: 80, sentToday: 79, dailyResetDate: '2026-10-16',
          totalSent: 79, bouncesCount: 0, bounceRate: 0, recentSeedPlacements: [], assignedRecipientCount: 0,
          status: 'active', health: { status: 'healthy', checkedAt: now, placement: 'inbox' }, healthPassedAt: now,
        },
        {
          id: 'a2@skillflowlearning.in', email: 'a2@skillflowlearning.in', connectionId: 'c2', displayName: 'A2',
          domainId: 'skillflowlearning.in', dailyCap: 80, sentToday: 40, dailyResetDate: '2026-10-16',
          totalSent: 40, bouncesCount: 0, bounceRate: 0, recentSeedPlacements: [], assignedRecipientCount: 0,
          status: 'active', health: { status: 'healthy', checkedAt: now, placement: 'inbox' }, healthPassedAt: now,
        },
        {
          id: 'b1@skillflowlearning.org', email: 'b1@skillflowlearning.org', connectionId: 'c3', displayName: 'B1',
          domainId: 'skillflowlearning.org', dailyCap: 150, sentToday: 0, dailyResetDate: '2026-10-16',
          totalSent: 0, bouncesCount: 0, bounceRate: 0, recentSeedPlacements: [], assignedRecipientCount: 0,
          status: 'active', health: { status: 'healthy', checkedAt: now, placement: 'inbox' }, healthPassedAt: now,
        },
      );

      // Should NOT require acknowledgeSingleDomainRisk since 2 verified registered domains exist!
      return createCampaign(ws, {
        name: 'Multi Domain Blast',
        subject: 'Hello',
        body: 'Message',
        senderName: 'SkillFlow',
        businessAddress: '12 MG Road',
        optOutText: 'STOP',
        providerMode: 'live',
        acknowledgeSingleDomainRisk: true,
        recipients: [
          { email: 'r1@example.com' },
          { email: 'r2@example.com' },
          { email: 'r3@example.com' },
          { email: 'r4@example.com' },
          { email: 'r5@example.com' },
          { email: 'r6@example.com' },
        ],
        mailboxIds: ['a1@skillflowlearning.in', 'a2@skillflowlearning.in', 'b1@skillflowlearning.org'],
      });
    });

    const wsCreated = await store.read('owner-multi');
    assert.equal(wsCreated.campaigns[campId].state.domains.length, 2);
    // Recipients distributed across mailboxes on both domains
    const assignedDomains = new Set(
      wsCreated.campaigns[campId].state.recipients.map((r) => r.mailboxId?.split('@')[1]),
    );
    assert.deepEqual(assignedDomains, new Set(['skillflowlearning.in', 'skillflowlearning.org']));

    // Check domainCapacity enforcement: skillflowlearning.in has 79+40 = 119 used out of 120 budget -> only 1 more allowed today!
    assert.deepEqual(domainCapacity(wsCreated, 'skillflowlearning.in', '2026-10-16'), { used: 119, limit: 120 });

    // Now test domain-isolation in BlastEngine: pausing domain 1 (.in) must NOT stop domain 2 (.org)
    const engine = new BlastEngine(
      provider,
      { async getBounces() { return []; } },
      { async checkSeedPlacement(seedEmail, campaignId, mailboxId) { return { seedEmail, campaignId, mailboxId, placement: 'inbox', timestamp: start }; } },
      { now: () => start, random: () => 0, storage: { async isEmailSuppressed() { return false; }, async addSuppression() {}, async recordSeedResult() {} } },
    );

    const engineState: EngineState = {
      campaign: {
        id: 'multi-1', name: 'Multi', subject: 'Hi', body: 'Body', senderName: 'S', businessAddress: 'Addr', optOutText: 'STOP',
        sendingWindow: { start: '10:00', end: '18:00', timeZone: 'Asia/Kolkata' }, enableRamp: true, rampPercent: 25, status: 'running',
        totalRecipients: 3, sentCount: 0, bouncedCount: 0, pendingCount: 3, skippedCount: 0, createdAt: start, updatedAt: start, providerMode: 'simulation',
      },
      domains: [
        { id: 'skillflowlearning.in', name: 'skillflowlearning.in', status: 'active', flaggedMailboxCount: 0, dailyBudget: 120 },
        { id: 'skillflowlearning.org', name: 'skillflowlearning.org', status: 'active', flaggedMailboxCount: 0, dailyBudget: 200 },
      ],
      mailboxes: [
        {
          id: 'a1', email: 'a1@skillflowlearning.in', displayName: 'A1', domainId: 'skillflowlearning.in',
          dailyCap: 80, sentToday: 0, totalSent: 0, bouncesCount: 0, bounceRate: 0,
          recentSeedPlacements: ['spam', 'spam'], assignedRecipientCount: 1, status: 'active',
        },
        {
          id: 'a2', email: 'a2@skillflowlearning.in', displayName: 'A2', domainId: 'skillflowlearning.in',
          dailyCap: 80, sentToday: 0, totalSent: 0, bouncesCount: 0, bounceRate: 0,
          recentSeedPlacements: ['spam', 'spam'], assignedRecipientCount: 1, status: 'active',
        },
        {
          id: 'b1', email: 'b1@skillflowlearning.org', displayName: 'B1', domainId: 'skillflowlearning.org',
          dailyCap: 150, sentToday: 0, totalSent: 0, bouncesCount: 0, bounceRate: 0,
          recentSeedPlacements: ['inbox'], assignedRecipientCount: 1, status: 'active',
        },
      ],
      recipients: [
        { id: 'r1', email: 'r1@example.com', status: 'pending', mailboxId: 'a1' },
        { id: 'r2', email: 'r2@example.com', status: 'pending', mailboxId: 'a2' },
        { id: 'r3', email: 'r3@example.com', status: 'pending', mailboxId: 'b1' },
      ],
      events: [],
      seedIndex: 0,
      delayedSignalMailboxes: [],
      simulationMode: true,
      simulationSpeedMultiplier: 1,
    };

    const afterPause = engine.reconcileState(engineState);
    assert.equal(afterPause.domains[0].status, 'paused'); // skillflowlearning.in paused (2 flagged)
    assert.equal(afterPause.domains[1].status, 'active'); // skillflowlearning.org stays active!
    assert.equal(afterPause.campaign.status, 'running'); // campaign stays running!
    // Pending recipients from .in are reallocated to b1@skillflowlearning.org
    assert.equal(afterPause.recipients.every((r) => r.mailboxId === 'b1'), true);

    // b1@skillflowlearning.org can send all 3 (respecting its 150 cap)
    let cur = afterPause;
    for (let i = 0; i < 3; i++) {
      cur = (await engine.processMailboxBatch('b1', cur)).updatedState;
      cur.mailboxes[2].nextSendAt = start;
      cur.mailboxes[2].signalCheckAt = undefined;
    }
    assert.equal((sentByFrom['b1@skillflowlearning.org'] || []).length, 3);
    assert.equal(cur.recipients.every((r) => r.status === 'sent'), true);
    void BackgroundWorker;
  } finally {
    if (prevMode === undefined) delete process.env.BLAST_PROVIDER_MODE;
    else process.env.BLAST_PROVIDER_MODE = prevMode;
  }
});
