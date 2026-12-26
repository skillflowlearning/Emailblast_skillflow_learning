import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatIstClock,
  formatIstDateTime,
  formatRelativeTime,
  getMailboxResumeStatus,
  getWorkspaceResumeSummary,
  type ResumeCampaignLike,
  type ResumeMailboxLike,
  type ResumeWorkspaceLike,
} from '../lib/services/resumeStatus';

function istMs(isoLocalIst: string): number {
  return Date.parse(`${isoLocalIst}+05:30`);
}

function baseCampaign(overrides: Partial<ResumeCampaignLike> = {}): ResumeCampaignLike {
  return {
    status: 'running',
    sendingWindow: { start: '09:00', end: '22:00', timeZone: 'Asia/Kolkata' },
    providerMode: 'live',
    ...overrides,
  };
}

function baseMailbox(overrides: Partial<ResumeMailboxLike> = {}): ResumeMailboxLike {
  return {
    id: 'sender1@example.org',
    email: 'sender1@example.org',
    displayName: 'Sender 1',
    domainId: 'example.org',
    connectionId: 'sender:sender1@example.org',
    dailyCap: 20,
    sentToday: 0,
    dailyResetDate: '2026-12-26',
    status: 'active',
    totalSent: 0,
    bouncesCount: 0,
    bounceRate: 0,
    recentSeedPlacements: [],
    assignedRecipientCount: 10,
    health: { status: 'healthy', checkedAt: istMs('2026-12-26T08:00:00'), placement: 'inbox' },
    ...overrides,
  };
}

function baseWorkspace(
  mailboxes: ResumeMailboxLike[],
  overrides: Partial<ResumeWorkspaceLike> = {},
): ResumeWorkspaceLike {
  return {
    domains: [
      {
        id: 'example.org',
        name: 'example.org',
        registeredDomain: 'example.org',
        status: 'active',
        flaggedMailboxCount: 0,
        dailyBudget: 90,
      },
    ],
    mailboxes,
    connections: mailboxes.map((m) => ({
      id: m.connectionId || `sender:${m.email}`,
      email: m.email,
      role: 'sender',
    })),
    killSwitch: false,
    ...overrides,
  };
}

test('Feature 1: outside sending window just before and just after custom/default window', () => {
  const mbx = baseMailbox();
  const ws = baseWorkspace([mbx]);
  const campaign = baseCampaign({ sendingWindow: { start: '09:00', end: '22:00', timeZone: 'Asia/Kolkata' } });

  // Just before window: 08:59 IST -> resumes today at 09:00 IST
  const before = istMs('2026-12-26T08:59:00');
  const resBefore = getMailboxResumeStatus(ws, mbx, campaign, before);
  assert.equal(resBefore.isSendingNow, false);
  assert.equal(resBefore.autoResumes, true);
  assert.equal(resBefore.reasonKey, 'outside_window');
  assert.equal(resBefore.statusText, 'Resumes today at 09:00 IST');
  assert.equal(resBefore.nextTime, istMs('2026-12-26T09:00:00'));
  assert.equal(resBefore.nextTimeIst, '26 Dec, 09:00 IST');
  assert.equal(resBefore.relativeText, 'in 1 minute');

  // Exactly at window start: 09:00 IST -> ready to send now
  const atStart = istMs('2026-12-26T09:00:00');
  const resStart = getMailboxResumeStatus(ws, mbx, campaign, atStart);
  assert.equal(resStart.isSendingNow, true);
  assert.equal(resStart.reasonKey, 'active');

  // Just before window end: 21:59 IST -> ready to send now
  const beforeEnd = istMs('2026-12-26T21:59:00');
  assert.equal(getMailboxResumeStatus(ws, mbx, campaign, beforeEnd).isSendingNow, true);

  // Just after window closes: 22:00 IST -> resumes tomorrow at 09:00 IST
  const atEnd = istMs('2026-12-26T22:00:00');
  const resAfter = getMailboxResumeStatus(ws, mbx, campaign, atEnd);
  assert.equal(resAfter.isSendingNow, false);
  assert.equal(resAfter.reasonKey, 'outside_window');
  assert.equal(resAfter.statusText, 'Resumes tomorrow at 09:00 IST');
  assert.equal(resAfter.nextTime, istMs('2026-12-27T09:00:00'));
  assert.equal(resAfter.nextTimeIst, '27 Dec, 09:00 IST');

  // Uses campaign's own saved window (e.g. 10:30-18:00 IST)
  const customCampaign = baseCampaign({ sendingWindow: { start: '10:30', end: '18:00', timeZone: 'Asia/Kolkata' } });
  const earlyCustom = istMs('2026-12-26T05:30:00');
  const resCustom = getMailboxResumeStatus(ws, mbx, customCampaign, earlyCustom);
  assert.equal(resCustom.statusText, 'Resumes today at 10:30 IST');
  assert.equal(resCustom.relativeText, 'in 5 hours');
});

test('Feature 1: daily cap reached inside window, late in the day, and day rollover', () => {
  const mbx = baseMailbox({ dailyCap: 20, sentToday: 20, dailyResetDate: '2026-12-26' });
  const ws = baseWorkspace([mbx]);
  const campaign = baseCampaign();

  // Mid-day cap reached
  const midDay = istMs('2026-12-26T14:00:00');
  const resMid = getMailboxResumeStatus(ws, mbx, campaign, midDay);
  assert.equal(resMid.reasonKey, 'daily_cap');
  assert.equal(resMid.statusText, 'Daily limit reached (20 of 20). Resumes tomorrow at 09:00 IST');
  assert.equal(resMid.nextTime, istMs('2026-12-27T09:00:00'));
  assert.equal(resMid.nextTimeIst, '27 Dec, 09:00 IST');

  // Cap reached late in the day after window closes (23:30 IST on Dec 26)
  const lateDay = istMs('2026-12-26T23:30:00');
  const resLate = getMailboxResumeStatus(ws, mbx, campaign, lateDay);
  assert.equal(resLate.reasonKey, 'daily_cap');
  assert.equal(resLate.statusText, 'Daily limit reached (20 of 20). Resumes tomorrow at 09:00 IST');
  assert.equal(resLate.nextTime, istMs('2026-12-27T09:00:00'));

  // Day rollover just after midnight (00:05 IST on Dec 27): dailyResetDate is Dec 26 -> cap resets to 0
  const afterMidnight = istMs('2026-12-27T00:05:00');
  const resRolloverNight = getMailboxResumeStatus(ws, mbx, campaign, afterMidnight);
  assert.equal(resRolloverNight.reasonKey, 'outside_window');
  assert.equal(resRolloverNight.statusText, 'Resumes today at 09:00 IST');
  assert.equal(resRolloverNight.nextTime, istMs('2026-12-27T09:00:00'));

  // Day rollover inside window (09:05 IST on Dec 27): ready to send now
  const nextMorning = istMs('2026-12-27T09:05:00');
  const resRolloverOpen = getMailboxResumeStatus(ws, mbx, campaign, nextMorning);
  assert.equal(resRolloverOpen.isSendingNow, true);
  assert.equal(resRolloverOpen.reasonKey, 'active');
});

test('Feature 1: domain daily budget reached', () => {
  const m1 = baseMailbox({ id: 'a@example.org', email: 'a@example.org', dailyCap: 100, sentToday: 50 });
  const m2 = baseMailbox({ id: 'b@example.org', email: 'b@example.org', dailyCap: 100, sentToday: 40 });
  const ws = baseWorkspace([m1, m2]); // domain dailyBudget = 90, combined sentToday = 90
  const now = istMs('2026-12-26T15:00:00');

  const res = getMailboxResumeStatus(ws, m1, baseCampaign(), now);
  assert.equal(res.reasonKey, 'domain_budget');
  assert.equal(res.statusText, 'Domain daily budget reached (90 of 90). Resumes tomorrow at 09:00 IST');
  assert.equal(res.nextTime, istMs('2026-12-27T09:00:00'));
});

test('Feature 1: waiting between two mails (gap), cooldown, manual pause, Google auth error, health probe needed, scheduled campaign', () => {
  const now = istMs('2026-12-26T14:00:00');

  // 1. Gap between two mails
  const gapMbx = baseMailbox({ nextSendAt: now + 45_000 });
  const gapRes = getMailboxResumeStatus(baseWorkspace([gapMbx]), gapMbx, baseCampaign(), now);
  assert.equal(gapRes.reasonKey, 'gap');
  assert.equal(gapRes.statusText, 'Next mail in about 45 seconds');
  assert.equal(gapRes.nextTime, now + 45_000);
  assert.equal(gapRes.autoResumes, true);

  // 2. Cooldown after automatic pause
  const cooldownAt = istMs('2026-12-27T14:30:00');
  const cdMbx = baseMailbox({
    status: 'cooldown',
    healthFlaggedAt: now - 3600_000,
    cooldownUntil: cooldownAt,
    pauseReason: '2 of last 3 seed checks landed in Spam',
  });
  const cdRes = getMailboxResumeStatus(baseWorkspace([cdMbx]), cdMbx, baseCampaign(), now);
  assert.equal(cdRes.reasonKey, 'cooldown');
  assert.equal(
    cdRes.statusText,
    'Cooling down until 27 Dec, 14:30 IST, then a recovery check runs automatically',
  );
  assert.equal(cdRes.nextTime, cooldownAt);
  assert.equal(cdRes.autoResumes, true);

  // 3. Paused manually on Domains page (no time)
  const manualMbx = baseMailbox({ status: 'paused' });
  const manualRes = getMailboxResumeStatus(baseWorkspace([manualMbx]), manualMbx, baseCampaign(), now);
  assert.equal(manualRes.reasonKey, 'manual_pause');
  assert.equal(manualRes.statusText, 'Paused manually. It will not resume until you click Activate.');
  assert.equal(manualRes.nextTime, null);
  assert.equal(manualRes.autoResumes, false);

  // 4. Google login problem (invalid_grant / authError) (no time)
  const authMbx = baseMailbox({ status: 'paused' });
  const authWs = baseWorkspace([authMbx], {
    connections: [
      {
        id: authMbx.connectionId!,
        email: authMbx.email,
        role: 'sender',
        authError: 'invalid_grant: Token has been expired or revoked.',
      },
    ],
  });
  const authRes = getMailboxResumeStatus(authWs, authMbx, baseCampaign(), now);
  assert.equal(authRes.reasonKey, 'auth_error');
  assert.equal(authRes.statusText, 'Google login expired. Click Reconnect.');
  assert.equal(authRes.nextTime, null);
  assert.equal(authRes.autoResumes, false);

  // 5. Not activated / health probe needed (no time)
  const probeMbx = baseMailbox({
    status: 'paused',
    health: { status: 'unchecked' },
  });
  const probeRes = getMailboxResumeStatus(baseWorkspace([probeMbx]), probeMbx, baseCampaign(), now);
  assert.equal(probeRes.reasonKey, 'health_check');
  assert.equal(probeRes.statusText, 'Needs a fresh health check. Click Send health probe, then Activate.');
  assert.equal(probeRes.nextTime, null);
  assert.equal(probeRes.autoResumes, false);

  // 6. Campaign scheduled for later
  const schedAt = istMs('2026-12-28T10:15:00');
  const schedMbx = baseMailbox();
  const schedRes = getMailboxResumeStatus(
    baseWorkspace([schedMbx]),
    schedMbx,
    baseCampaign({ status: 'scheduled', scheduledAt: schedAt }),
    now,
  );
  assert.equal(schedRes.reasonKey, 'scheduled');
  assert.equal(schedRes.statusText, 'Starts 28 Dec, 10:15 IST');
  assert.equal(schedRes.nextTime, schedAt);
  assert.equal(schedRes.autoResumes, true);
});

test('Feature 1: summary line picks earliest auto-resume time or lists manual actions when none auto-resume', () => {
  const now = istMs('2026-12-26T14:00:00');

  // Case A: mix of cooldown (tomorrow 14:30), daily cap (tomorrow 09:00), and manual pause -> earliest is 09:00 IST
  const mCap = baseMailbox({ id: 'cap@example.org', email: 'cap@example.org', dailyCap: 20, sentToday: 20 });
  const mCooldown = baseMailbox({
    id: 'cd@example.org',
    email: 'cd@example.org',
    status: 'cooldown',
    cooldownUntil: istMs('2026-12-27T14:30:00'),
  });
  const mManual = baseMailbox({ id: 'man@example.org', email: 'man@example.org', status: 'paused' });
  const wsA = baseWorkspace([mCap, mCooldown, mManual]);
  const summaryA = getWorkspaceResumeSummary(wsA, baseCampaign(), now);

  assert.equal(summaryA.allPausedOrWaiting, true);
  assert.equal(summaryA.earliestResumeAt, istMs('2026-12-27T09:00:00'));
  assert.ok(summaryA.summaryText?.startsWith('All mailboxes are paused. Sending resumes at 09:00 IST (daily limit reached)'));
  assert.equal(summaryA.actionsRequired.length, 0);

  // Case B: none will resume automatically (auth error + health check + manual pause)
  const mAuth = baseMailbox({ id: 'auth@example.org', email: 'auth@example.org', status: 'paused', connectionId: 'c-auth' });
  const mHealth = baseMailbox({
    id: 'health@example.org',
    email: 'health@example.org',
    status: 'paused',
    connectionId: 'c-health',
    health: { status: 'unchecked' },
  });
  const wsB: ResumeWorkspaceLike = {
    domains: [{ id: 'example.org', name: 'example.org', status: 'active', flaggedMailboxCount: 0, dailyBudget: 90 }],
    mailboxes: [mAuth, mHealth, mManual],
    connections: [
      { id: 'c-auth', email: mAuth.email, authError: 'invalid_grant' },
      { id: 'c-health', email: mHealth.email },
      { id: mManual.connectionId!, email: mManual.email },
    ],
  };
  const summaryB = getWorkspaceResumeSummary(wsB, baseCampaign(), now);
  assert.equal(summaryB.allPausedOrWaiting, true);
  assert.equal(summaryB.earliestResumeAt, null);
  assert.match(summaryB.summaryText || '', /none will resume automatically/i);
  assert.equal(summaryB.actionsRequired.length, 3);
  assert.ok(summaryB.actionsRequired.some((a) => a.includes('Reconnect Google login')));
  assert.ok(summaryB.actionsRequired.some((a) => a.includes('Send health probe')));
  assert.ok(summaryB.actionsRequired.some((a) => a.includes('Click Activate')));

  // Case C: at least one mailbox is active and ready -> no summary banner
  const mReady = baseMailbox({ id: 'ready@example.org', email: 'ready@example.org', connectionId: 'c-ready' });
  const wsC: ResumeWorkspaceLike = {
    ...wsB,
    mailboxes: [mAuth, mReady],
    connections: [...wsB.connections!, { id: 'c-ready', email: mReady.email }],
  };
  const summaryC = getWorkspaceResumeSummary(wsC, baseCampaign(), now);
  assert.equal(summaryC.allPausedOrWaiting, false);
  assert.equal(summaryC.summaryText, null);
});

test('Feature 1: formatting helpers and purity (no input mutation)', () => {
  const t = istMs('2026-12-26T09:05:00');
  assert.equal(formatIstClock(t), '09:05 IST');
  assert.equal(formatIstDateTime(t), '26 Dec, 09:05 IST');
  assert.equal(formatRelativeTime(t + 5 * 3600_000, t), 'in 5 hours');

  const mbx = baseMailbox({ dailyCap: 20, sentToday: 20 });
  const ws = baseWorkspace([mbx]);
  const snapshot = JSON.stringify({ ws, mbx });
  getWorkspaceResumeSummary(ws, baseCampaign(), t);
  assert.equal(JSON.stringify({ ws, mbx }), snapshot);
});
