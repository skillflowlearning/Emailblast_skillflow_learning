import { BLAST_CONFIG } from '@/lib/config/blastConfig';
import type {
  Campaign, Recipient, BlastDomain, BlastMailbox, BlastEvent, MailProvider,
  BounceSource, SeedChecker, SeedPlacement,
} from '@/lib/types/blast';
import { getActiveMailProvider, getActiveBounceSource, getActiveSeedChecker } from './blastProviders';
import { blastStorage } from './blastStorage';

export interface EngineState {
  revision?: number;
  campaign: Campaign;
  recipients: Recipient[];
  domains: BlastDomain[];
  mailboxes: BlastMailbox[];
  events: BlastEvent[];
  seedIndex: number;
  simulationMode: boolean;
  simulationSpeedMultiplier: number;
  // Arrays survive the browser/worker JSON boundary; Sets do not.
  delayedSignalMailboxes: string[];
}

interface EngineOptions {
  seedEmails?: string[];
  now?: () => number;
  random?: () => number;
  storage?: Pick<typeof blastStorage, 'isEmailSuppressed' | 'addSuppression' | 'recordSeedResult'>;
}

export const mailboxCapacity = (mailbox: BlastMailbox) =>
  Math.max(0, Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, mailbox.dailyCap) - mailbox.sentToday);

function localClock(now: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (key: string) => parts.find((part) => part.type === key)?.value || '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

export function inSendingWindow(campaign: Campaign, now: number): boolean {
  const parse = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
    ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3)) : NaN;
  const start = parse(campaign.sendingWindow.start);
  const end = parse(campaign.sendingWindow.end);
  const { minutes } = localClock(now, campaign.sendingWindow.timeZone || 'Asia/Kolkata');
  return Number.isFinite(start) && Number.isFinite(end) && start < end && minutes >= start && minutes < end;
}

export function sendingDate(campaign: Campaign, now: number): string {
  return localClock(now, campaign.sendingWindow.timeZone || 'Asia/Kolkata').date;
}

export class BlastEngine {
  private now: () => number;
  private random: () => number;
  private storage: NonNullable<EngineOptions['storage']>;
  private seedEmails?: string[];

  constructor(
    private mailProvider: MailProvider = getActiveMailProvider(),
    private bounceSource: BounceSource = getActiveBounceSource(),
    private seedChecker: SeedChecker = getActiveSeedChecker(),
    options: EngineOptions = {},
  ) {
    this.now = options.now || Date.now;
    this.random = options.random || Math.random;
    this.storage = options.storage || blastStorage;
    this.seedEmails = options.seedEmails;
  }

  private event(state: EngineState, title: string, description: string, level: BlastEvent['level'] = 'info', mailbox?: BlastMailbox) {
    state.events.unshift({ id: `evt-${this.now()}-${this.random()}`, campaignId: state.campaign.id,
      timestamp: this.now(), title, description, level, ...(mailbox ? { mailboxId: mailbox.id, domainId: mailbox.domainId } : {}) });
  }

  private clone(state: EngineState): EngineState {
    return {
      ...state, campaign: { ...state.campaign }, recipients: state.recipients.map((r) => ({ ...r })),
      domains: state.domains.map((d) => ({ ...d })),
      mailboxes: state.mailboxes.map((m) => ({ ...m, recentSeedPlacements: [...m.recentSeedPlacements], pendingSeedProbes: [...(m.pendingSeedProbes || [])] })),
      events: [...state.events], delayedSignalMailboxes: [...(state.delayedSignalMailboxes || [])],
    };
  }

  computeScheduleETA(recipientCount: number, mailboxes: BlastMailbox[], sendingWindowHours = 8) {
    const active = mailboxes.filter((m) => m.status === 'active');
    const totalDailyCapacity = active.reduce((sum, m) => sum + mailboxCapacity(m), 0);
    const nextDayCapacity = active.reduce((sum, m) => sum + Math.min(m.dailyCap, BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP), 0);
    const daysNeeded = recipientCount <= totalDailyCapacity ? 1
      : nextDayCapacity ? 1 + Math.ceil((recipientCount - totalDailyCapacity) / nextDayCapacity) : Infinity;
    return {
      totalDailyCapacity, daysNeeded,
      etaDescription: !totalDailyCapacity ? 'No active mailbox capacity available today.' : daysNeeded === 1
        ? `${recipientCount} emails: about ${Math.max(1, Math.ceil(recipientCount / totalDailyCapacity * sendingWindowHours))} hours today (estimate, including seed capacity).`
        : `${recipientCount} emails: at least ${daysNeeded} sending days; seed probes also use daily capacity.`,
      todayCapacities: active.map((m) => ({ mailboxId: m.id, cap: Math.min(m.dailyCap, BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP), remaining: mailboxCapacity(m) })),
    };
  }

  distributeRecipients(recipients: Recipient[], mailboxes: BlastMailbox[]) {
    const active = mailboxes.filter((m) => m.status === 'active');
    let index = 0;
    const updatedRecipients = recipients.map((r) => r.status !== 'pending' || r.sentAt || !active.length
      ? { ...r } : { ...r, mailboxId: active[index++ % active.length].id });
    return { updatedRecipients, updatedMailboxes: mailboxes.map((m) => ({ ...m,
      assignedRecipientCount: updatedRecipients.filter((r) => r.status === 'pending' && r.mailboxId === m.id).length })) };
  }

  analyzeRootCause(mailboxes: BlastMailbox[]) {
    const flagged = mailboxes.filter((m) => m.healthFlaggedAt !== undefined);
    return flagged.length === 1 ? 'Isolated mailbox health failure.'
      : 'No healthy sending capacity remains. Review seed placement, bounce signals, and domain health.';
  }

  reallocateUnsentRecipients(recipients: Recipient[], mailboxes: BlastMailbox[], events: BlastEvent[], campaignId: string, domains?: BlastDomain[]) {
    const allowedDomain = (m: BlastMailbox) => !domains || domains.some((d) => d.id === m.domainId && d.status !== 'paused');
    const updatedMailboxes = mailboxes.map((m) => ({ ...m }));
    const blocked = new Set(updatedMailboxes.filter((m) => m.status === 'paused' || m.status === 'cooldown' || !allowedDomain(m)).map((m) => m.id));
    const orphaned = recipients.filter((r) => r.status === 'pending' && !r.sentAt && (!r.mailboxId || blocked.has(r.mailboxId)));
    const updatedEvents = [...events];
    const addEvent = (title: string, description: string, level: BlastEvent['level']) => {
      if (!updatedEvents.some((event) => event.title === title && event.description === description)) updatedEvents.unshift({
        id: `failover-${this.now()}-${this.random()}`, campaignId, timestamp: this.now(), title, description, level,
      });
    };
    // Reserve daily slots for work already assigned before moving any additional work.
    const reserved = (id: string) => recipients.filter((r) => r.status === 'pending' && !r.sentAt && r.mailboxId === id).length;
    const free = (m: BlastMailbox) => Math.max(0, mailboxCapacity(m) - reserved(m.id));
    const active = updatedMailboxes.filter((m) => m.status === 'active' && allowedDomain(m) && mailboxCapacity(m) > 0);
    let spare = updatedMailboxes.find((m) => m.status === 'spare' && allowedDomain(m) && mailboxCapacity(m) > 0 && (!m.cooldownUntil || m.cooldownUntil <= this.now()));
    if (orphaned.length && spare) {
      spare.status = 'active';
      active.unshift(spare);
      addEvent('Spare Mailbox Activated', `${spare.email} activated for pending recipients. Its own daily limit still applies.`, 'success');
    }
    const slots = new Map(active.map((m) => [m.id, free(m)]));
    let moved = 0;
    const updatedRecipients = recipients.map((r) => {
      if (r.status !== 'pending' || r.sentAt || (r.mailboxId && !blocked.has(r.mailboxId))) return { ...r };
      const target = active.find((m) => (slots.get(m.id) || 0) > 0);
      if (!target) return { ...r };
      slots.set(target.id, slots.get(target.id)! - 1);
      moved++;
      return { ...r, mailboxId: target.id, leaseExpiresAt: undefined, leaseWorkerId: undefined };
    });
    for (const m of updatedMailboxes) m.assignedRecipientCount = updatedRecipients.filter((r) => r.status === 'pending' && r.mailboxId === m.id).length;
    if (moved) addEvent('Auto-Reallocation Complete', `${moved} unsent recipients moved to healthy mailboxes. Sent and in-flight recipients were left unchanged.`, 'info');
    if (orphaned.length > moved) addEvent('Recipients Held Pending', `${orphaned.length - moved} recipients remain queued until healthy mailbox capacity is available.`, 'warn');
    const hasFreeCapacity = active.some((m) => mailboxCapacity(m) > 0);
    if (!hasFreeCapacity && orphaned.length) addEvent('No Healthy Mailbox Available', 'Sending stopped. No healthy mailbox or eligible spare has capacity.', 'error');
    return { updatedRecipients, updatedMailboxes, updatedEvents, hasFreeCapacity };
  }

  private counters(state: EngineState) {
    for (const m of state.mailboxes) m.assignedRecipientCount = state.recipients.filter((r) => r.status === 'pending' && r.mailboxId === m.id).length;
    const campaign = state.campaign;
    campaign.sentCount = state.recipients.filter((r) => r.status === 'sent').length;
    campaign.bouncedCount = state.recipients.filter((r) => r.status === 'bounced').length;
    campaign.skippedCount = state.recipients.filter((r) => r.status === 'skipped').length;
    campaign.pendingCount = state.recipients.filter((r) => r.status === 'pending' || r.status === 'sending').length;
    campaign.updatedAt = this.now();
    if (!campaign.pendingCount && !state.mailboxes.some((m) => m.status === 'active' && (m.signalCheckAt || m.pendingSeedProbes?.length)) && campaign.status === 'running') {
      campaign.status = 'completed';
      campaign.completedAt = this.now();
    }
    state.events = state.events.slice(0, 500);
  }

  private isHealthyDayForRamp(m: BlastMailbox, state: EngineState): boolean {
    if (m.status !== 'active' || m.backoffActive || m.signalCheckAt || m.sentToday <= 0) return false;
    const sent = m.totalSent - (m.healthSentBaseline || 0);
    const bounced = m.bouncesCount - (m.healthBounceBaseline || 0);
    const overallBounceRate = sent > 0 ? (bounced / sent) * 100 : 0;
    const todayBounceRate = m.sentToday > 0 ? ((m.bouncesToday || 0) / m.sentToday) * 100 : 0;
    if (sent >= BLAST_CONFIG.BOUNCE_RATE_MIN_SENT_EMAILS && overallBounceRate > BLAST_CONFIG.BOUNCE_RATE_THRESHOLD_PERCENT) return false;
    if ((m.bouncesToday || 0) > 0 && todayBounceRate > BLAST_CONFIG.BOUNCE_RATE_THRESHOLD_PERCENT) return false;
    if ((m.complaintsToday || 0) > BLAST_CONFIG.MAX_DAILY_COMPLAINTS) return false;
    if (m.recentSeedPlacements.length > 0) {
      const healthyCount = m.recentSeedPlacements.filter((p) => p === 'inbox' || p === 'promotions').length;
      if (healthyCount / m.recentSeedPlacements.length < BLAST_CONFIG.WARMUP_MIN_HEALTHY_PLACEMENT_RATIO) return false;
      if (m.recentSeedPlacements[m.recentSeedPlacements.length - 1] === 'spam') return false;
    } else if (!state.simulationMode && !m.healthPassedAt) {
      return false;
    }
    return true;
  }

  private resetDay(state: EngineState) {
    const date = localClock(this.now(), state.campaign.sendingWindow.timeZone || 'Asia/Kolkata').date;
    const domainsRamped = new Set<string>();
    for (const m of state.mailboxes) {
      const domain = state.domains.find((d) => d.id === m.domainId);
      const domainCeiling = domain?.dailyBudget
        ? Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, domain.dailyBudget)
        : BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP;
      if (m.dailyResetDate && m.dailyResetDate !== date) {
        if (state.campaign.enableRamp && this.isHealthyDayForRamp(m, state)) {
          const percent = Math.max(
            BLAST_CONFIG.MIN_RAMP_PERCENT,
            Math.min(BLAST_CONFIG.MAX_RAMP_PERCENT, m.rampPercent || state.campaign.rampPercent || BLAST_CONFIG.DEFAULT_RAMP_PERCENT),
          );
          const increased = Math.max(m.dailyCap + 1, Math.floor(m.dailyCap * (1 + percent / 100)));
          const nextCap = Math.min(domainCeiling, increased);
          if (nextCap > m.dailyCap) {
            m.dailyCap = nextCap;
            m.lastRampedDate = date;
            domainsRamped.add(m.domainId);
            this.event(state, 'Mailbox Warm-Up Ramped', `${m.email}: daily cap increased to ${m.dailyCap}/day (+${percent}% after healthy day).`, 'success', m);
          }
        }
        m.sentToday = 0;
        m.bouncesToday = 0;
        m.complaintsToday = 0;
      }
      m.dailyResetDate = date;
      m.dailyCap = Math.max(1, Math.min(domainCeiling, m.dailyCap));
    }
    for (const domain of state.domains) {
      if (!domainsRamped.has(domain.id) || domain.autoAdjustBudget === false || typeof domain.dailyBudget !== 'number') continue;
      const members = state.mailboxes.filter((m) => m.domainId === domain.id && m.status === 'active');
      const anyBlocked = state.mailboxes.some((m) => m.domainId === domain.id && m.healthFlaggedAt !== undefined);
      if (anyBlocked || !members.length) continue;
      const maxBudget = Math.min(BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX, domain.maxDailyBudget || BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX);
      const nextBudget = Math.min(maxBudget, Math.max(domain.dailyBudget, Math.ceil(domain.dailyBudget * (1 + BLAST_CONFIG.DOMAIN_BUDGET_RAMP_PERCENT / 100))));
      if (nextBudget > domain.dailyBudget) {
        domain.dailyBudget = nextBudget;
        this.event(state, 'Domain Budget Auto-Adjusted', `${domain.name}: daily budget raised to ${domain.dailyBudget}/day within max ${maxBudget}.`, 'info');
      }
    }
  }

  private classifyMailError(err: unknown): 'auth' | 'rate_limit' | 'transient' {
    const msg = err instanceof Error ? err.message : String(err || '');
    if (/(?:401|403|invalid_grant|unauthorized|authorization expired|reconnect this google|insufficientPermissions|token revoked)/i.test(msg)) {
      return 'auth';
    }
    if (/(?:429|rateLimitExceeded|userRateLimitExceeded|quota|too many requests|rate limit)/i.test(msg)) {
      return 'rate_limit';
    }
    return 'transient';
  }

  private pauseMailboxWithReason(
    state: EngineState,
    m: BlastMailbox,
    title: string,
    reason: string,
    level: BlastEvent['level'] = 'warn',
    flagHealth = true,
  ) {
    const now = this.now();
    const cooldownUntil = now + BLAST_CONFIG.COOLDOWN_HOURS_DEFAULT * 3600000;
    m.status = 'paused';
    m.pausedAt = now;
    m.pauseReason = reason;
    if (flagHealth) m.healthFlaggedAt = now;
    m.cooldownUntil = cooldownUntil;
    m.batchSentCount = 0;
    m.nextSendAt = undefined;
    m.signalCheckAt = undefined;
    m.pauseHistory = [...(m.pauseHistory || []), { at: now, reason, status: 'paused', cooldownUntil }].slice(-25);
    this.event(state, title, `${m.email}: ${reason} (cooldown ${BLAST_CONFIG.COOLDOWN_HOURS_DEFAULT}h).`, level, m);
  }

  private enforceRules(state: EngineState): EngineState {
    let needsFailover = false;
    for (const m of state.mailboxes) {
      const sent = m.totalSent - (m.healthSentBaseline || 0);
      const bounced = m.bouncesCount - (m.healthBounceBaseline || 0);
      m.bounceRate = sent > 0 ? Number((bounced / sent * 100).toFixed(2)) : 0;
      const spam = m.recentSeedPlacements.slice(-BLAST_CONFIG.SEED_SPAM_CHECK_WINDOW).filter((p) => p === 'spam').length >= BLAST_CONFIG.SEED_SPAM_FAIL_COUNT;
      const bounce = sent >= BLAST_CONFIG.BOUNCE_RATE_MIN_SENT_EMAILS && bounced / sent * 100 > BLAST_CONFIG.BOUNCE_RATE_THRESHOLD_PERCENT;
      const complaints = (m.complaintsCount || 0) >= BLAST_CONFIG.COMPLAINT_COUNT_PAUSE_THRESHOLD;
      if (m.status === 'active' && (spam || bounce || complaints)) {
        const title = spam
          ? 'Mailbox Paused (Spam Placement)'
          : bounce
            ? 'Mailbox Paused (High Bounce Rate)'
            : 'Mailbox Paused (Complaints)';
        const reason = spam
          ? `${BLAST_CONFIG.SEED_SPAM_FAIL_COUNT} of the last ${BLAST_CONFIG.SEED_SPAM_CHECK_WINDOW} seed results landed in Spam`
          : bounce
            ? `Bounce rate ${m.bounceRate}% after ${sent} sends exceeded ${BLAST_CONFIG.BOUNCE_RATE_THRESHOLD_PERCENT}%`
            : `${m.complaintsCount} complaints reached threshold (${BLAST_CONFIG.COMPLAINT_COUNT_PAUSE_THRESHOLD})`;
        this.pauseMailboxWithReason(state, m, title, reason, 'warn', true);
        const domain = state.domains.find((d) => d.id === m.domainId);
        if (domain && domain.autoAdjustBudget !== false && typeof domain.dailyBudget === 'number') {
          domain.dailyBudget = Math.max(
            BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MIN,
            Math.floor(domain.dailyBudget * (1 - BLAST_CONFIG.DOMAIN_BUDGET_REDUCE_PERCENT / 100)),
          );
        }
        needsFailover = true;
      }
    }
    for (const domain of state.domains) {
      const members = state.mailboxes.filter((m) => m.domainId === domain.id);
      domain.flaggedMailboxCount = members.filter((m) => m.healthFlaggedAt !== undefined).length;
      if (domain.flaggedMailboxCount >= BLAST_CONFIG.DOMAIN_FLAGGED_MAILBOXES_LIMIT && domain.status !== 'paused') {
        domain.status = 'paused';
        domain.pausedAt = this.now();
        domain.cooldownUntil = this.now() + BLAST_CONFIG.DOMAIN_COOLDOWN_HOURS * 3600000;
        this.event(state, 'Domain Paused', `${domain.name}: ${domain.flaggedMailboxCount} mailboxes flagged. All mailboxes on this domain are blocked.`, 'error');
      } else if (domain.flaggedMailboxCount && domain.status === 'active') domain.status = 'watch';
      if (domain.status === 'paused') {
        for (const m of members) if (m.status === 'active' || m.status === 'spare') m.status = 'paused';
        needsFailover = true;
      }
    }
    const blocked = new Set(state.mailboxes.filter((m) => m.status === 'paused' || m.status === 'cooldown').map((m) => m.id));
    needsFailover ||= state.recipients.some((r) => r.status === 'pending' && !r.sentAt && (!r.mailboxId || blocked.has(r.mailboxId)));
    if (needsFailover) {
      const result = this.reallocateUnsentRecipients(state.recipients, state.mailboxes, state.events, state.campaign.id, state.domains);
      state.recipients = result.updatedRecipients;
      state.mailboxes = result.updatedMailboxes;
      state.events = result.updatedEvents;
      const hasHealthyPool = state.mailboxes.some((m) => (m.status === 'active' || m.status === 'spare') && state.domains.some((d) => d.id === m.domainId && d.status !== 'paused'));
      if ((!hasHealthyPool || !result.hasFreeCapacity) && state.campaign.status === 'running' && state.recipients.some((r) => r.status === 'pending')) {
        state.campaign.status = 'alert_paused';
        const flagged = state.mailboxes.filter((m) => m.healthFlaggedAt !== undefined);
        const reasonDetail = flagged.length === 1 && flagged[0].pauseReason ? ` (${flagged[0].pauseReason})` : '';
        state.campaign.rootCauseHint = !hasHealthyPool
          ? `No healthy mailbox or spare available${reasonDetail}. Campaign paused safely until a mailbox recovers.`
          : this.analyzeRootCause(state.mailboxes);
      }
    }
    const active = state.mailboxes.filter((m) => m.status === 'active');
    if (active.length && active.filter((m) => state.delayedSignalMailboxes.includes(m.id)).length / active.length >= 0.5) {
      state.campaign.status = 'alert_paused';
      state.campaign.rootCauseHint = 'At least half of active mailboxes have delayed signals. Sending paused until checks recover.';
    }
    this.counters(state);
    return state;
  }

  resumeMailbox(mailboxId: string, original: EngineState): EngineState {
    const state = this.clone(original);
    const m = state.mailboxes.find((mailbox) => mailbox.id === mailboxId);
    if (!m || state.domains.find((d) => d.id === m.domainId)?.status === 'paused') return original;
    if (m.cooldownUntil && m.cooldownUntil > this.now()) return original;
    if (!state.simulationMode && m.healthFlaggedAt !== undefined && ((m.healthPassedAt || 0) <= (m.cooldownUntil || m.healthFlaggedAt) || this.now() - (m.healthPassedAt || 0) > 3600000)) return original;
    m.status = 'active';
    if (m.healthFlaggedAt !== undefined) {
      m.dailyCap = BLAST_CONFIG.RESUME_DAILY_CAP_INITIAL;
      m.healthSentBaseline = m.totalSent;
      m.healthBounceBaseline = m.bouncesCount;
      m.healthFlaggedAt = undefined;
      m.recentSeedPlacements = [];
      m.bounceRate = 0;
    }
    m.consecutiveErrors = 0;
    m.pauseReason = undefined;
    m.pausedAt = undefined;
    m.cooldownUntil = undefined;
    m.cooldownRecoveryJobId = undefined;
    this.event(state, 'Mailbox Resumed', `${m.email} resumed at ${m.dailyCap}/day.`, 'info', m);
    return this.enforceRules(state);
  }

  private delay(seconds: number, state: EngineState) {
    return seconds * 1000 / (state.simulationMode ? Math.max(1, Math.min(120, state.simulationSpeedMultiplier || 1)) : 1);
  }

  reconcileState(original: EngineState): EngineState {
    const state = this.clone(original); this.resetDay(state); return this.enforceRules(state);
  }

  /** One due operation per tick. Deadlines avoid multi-minute requests and sleeps. */
  async processMailboxBatch(mailboxId: string, original: EngineState) {
    let state = this.clone(original);
    this.resetDay(state);
    state = this.enforceRules(state);
    let sentThisBatch = 0;
    let bouncedThisBatch = 0;
    const result = () => { this.counters(state); return { updatedState: state, sentThisBatch, bouncedThisBatch }; };
    if (state.campaign.status !== 'running' && state.campaign.status !== 'alert_paused') return result();
    let mailbox = state.mailboxes.find((m) => m.id === mailboxId);
    if (!mailbox || mailbox.status !== 'active' || state.domains.find((d) => d.id === mailbox!.domainId)?.status === 'paused') return result();
    const now = this.now();
    if (mailbox.signalCheckAt) {
      if (now < mailbox.signalCheckAt) return result();
      try {
        const sourceId = state.simulationMode ? mailbox.id : mailbox.email;
        const bounces = await this.bounceSource.getBounces(sourceId);
        for (const bounce of bounces) {
          const recipient = state.recipients.find((r) => r.mailboxId === mailboxId && r.email.toLowerCase() === bounce.email.toLowerCase() && r.status === 'sent');
          if (!recipient || (recipient.sentAt && bounce.timestamp < recipient.sentAt)) continue;
          mailbox.bouncesCount++;
          mailbox.bouncesToday = (mailbox.bouncesToday || 0) + 1;
          bouncedThisBatch++;
          recipient.status = 'bounced';
          recipient.bounceReason = bounce.reason;
          if (bounce.type === 'hard') await this.storage.addSuppression(bounce.email, bounce.reason);
          this.event(state, 'Bounce Detected', `${bounce.email}: ${bounce.reason}`, 'warn', mailbox);
        }
        const replies = await this.bounceSource.checkReplies?.(mailbox.email) || [];
        for (const reply of replies) {
          if (!state.recipients.some((r) => r.email.toLowerCase() === reply.email.toLowerCase())) continue;
          await this.storage.addSuppression(reply.email, reply.isOptOut ? 'Recipient requested STOP' : 'Recipient replied');
          if (reply.isOptOut && /\b(spam|complaint|abuse|report)\b/i.test(reply.body)) {
            mailbox.complaintsCount = (mailbox.complaintsCount || 0) + 1;
            mailbox.complaintsToday = (mailbox.complaintsToday || 0) + 1;
          }
          for (const r of state.recipients) if (r.email.toLowerCase() === reply.email.toLowerCase()) {
            if (reply.isOptOut && !r.unsubscribedAt) r.unsubscribedAt = now;
            if (r.status === 'pending') { r.status = 'skipped'; r.skipReason = 'Recipient replied or opted out'; }
          }
        }
        for (const probe of [...(mailbox.pendingSeedProbes || [])]) {
          const seed = await this.seedChecker.checkSeedPlacement(probe.email, state.campaign.id, sourceId, probe.token);
          mailbox.recentSeedPlacements = [...mailbox.recentSeedPlacements, seed.placement].slice(-3);
          mailbox.pendingSeedProbes = mailbox.pendingSeedProbes!.filter((p) => p.token !== probe.token);
          await this.storage.recordSeedResult(seed);
          this.event(state, `Seed Placement: ${seed.placement.toUpperCase()}`, `${probe.email}: ${seed.placement}`, seed.placement === 'spam' ? 'warn' : 'info', mailbox);
        }
        mailbox.lastSignalReceivedAt = now;
        mailbox.backoffActive = false;
        state.delayedSignalMailboxes = state.delayedSignalMailboxes.filter((id) => id !== mailboxId);
        mailbox.signalCheckAt = undefined;
        mailbox.batchSentCount = 0;
        mailbox.batchTarget = undefined;
      } catch (err) {
        const errKind = this.classifyMailError(err);
        if (BLAST_CONFIG.PAUSE_ON_RATE_LIMIT_OR_AUTH_ERROR && (errKind === 'auth' || errKind === 'rate_limit')) {
          const reason = errKind === 'auth'
            ? `Gmail auth error during signal check: ${err instanceof Error ? err.message : String(err)}`
            : `Gmail rate limit during signal check: ${err instanceof Error ? err.message : String(err)}`;
          this.pauseMailboxWithReason(state, mailbox, errKind === 'auth' ? 'Mailbox Paused (Auth Error)' : 'Mailbox Paused (Rate Limit)', reason, 'error', true);
        } else {
          mailbox.backoffActive = true;
          if (!state.delayedSignalMailboxes.includes(mailboxId)) state.delayedSignalMailboxes.push(mailboxId);
          mailbox.signalCheckAt = now + this.delay(BLAST_CONFIG.SIGNAL_EVALUATION_WAIT_SECONDS, state);
          this.event(state, 'Signal Check Delayed', `${mailbox.email}: signal lookup failed; no successful placement has been assumed.`, 'warn', mailbox);
        }
      }
      state = this.enforceRules(state);
      return result();
    }
    if (state.campaign.status !== 'running' || !mailboxCapacity(mailbox) || (mailbox.nextSendAt || 0) > now) return result();
    if (!state.simulationMode && !inSendingWindow(state.campaign, now)) return result();
    const pending = state.recipients.find((r) => r.mailboxId === mailboxId && r.status === 'pending' && !r.sentAt);
    if (!pending) return result();
    const seeds = state.simulationMode ? (this.seedEmails?.length ? this.seedEmails : ['seed1@test.invalid']) : this.seedEmails || BLAST_CONFIG.LIVE_SEEDS;
    const isSeed = (mailbox.recipientSendsSinceSeed || 0) >= BLAST_CONFIG.SEED_INTERVAL - 1;
    if (!state.simulationMode && (!seeds.length || !state.campaign.senderName.trim() || !state.campaign.businessAddress.trim() || !state.campaign.optOutText.trim())) {
      state.campaign.status = 'alert_paused';
      state.campaign.rootCauseHint = 'Live sending requires configured seed inboxes, sender name, business address, and opt-out text.';
      return result();
    }
    try {
      if (!isSeed && await this.storage.isEmailSuppressed(pending.email)) {
        pending.status = 'skipped'; pending.skipReason = 'Recipient is suppressed';
        return result();
      }
    } catch {
      state.campaign.status = 'alert_paused';
      state.campaign.rootCauseHint = 'Suppression lookup failed. Sending paused until the list can be checked.';
      return result();
    }
    const seedEmail = seeds[state.seedIndex % seeds.length];
    const seedToken = isSeed ? `seed-${state.campaign.id}-${mailbox.id}-${now}-${Math.floor(this.random() * 1e9)}` : undefined;
    const recipientName = isSeed ? 'there' : (pending.name?.trim() || 'there');
    const personalizedSubject = state.campaign.subject.replace(/\{\{name\}\}/gi, recipientName);
    const personalizedBody = state.campaign.body.replace(/\{\{name\}\}/gi, recipientName);
    const footer = `\n\n${state.campaign.senderName}\n${state.campaign.businessAddress}\n${state.campaign.optOutText}`;
    try {
      const sent = await this.mailProvider.sendEmail({
        fromEmail: mailbox.email, fromName: state.campaign.senderName || mailbox.displayName,
        replyTo: mailbox.email, toEmail: isSeed ? seedEmail : pending.email, toName: isSeed ? undefined : pending.name,
        subject: isSeed ? `${personalizedSubject} [${seedToken}]` : personalizedSubject,
        body: personalizedBody + footer, campaignId: state.campaign.id,
        recipientId: isSeed ? seedToken : pending.id, seedToken,
      });
      if (!sent.success) throw new Error('Provider did not confirm delivery');
      mailbox.consecutiveErrors = 0;
      mailbox.sentToday++;
      mailbox.totalSent++;
      mailbox.batchSentCount = (mailbox.batchSentCount || 0) + 1;
      if (isSeed) {
        mailbox.pendingSeedProbes!.push({ email: seedEmail, token: seedToken! });
        mailbox.recipientSendsSinceSeed = 0;
        state.seedIndex++;
      } else {
        pending.status = 'sent'; pending.sentAt = now; pending.messageId = sent.messageId;
        mailbox.recipientSendsSinceSeed = (mailbox.recipientSendsSinceSeed || 0) + 1;
        sentThisBatch = 1;
      }
      mailbox.batchTarget ||= mailbox.backoffActive ? 5 : 10 + Math.floor(this.random() * 6);
      const gap = (30 + Math.floor(this.random() * 91)) * (mailbox.backoffActive ? 2 : 1);
      mailbox.nextSendAt = now + this.delay(gap, state);
      if (mailbox.batchSentCount >= mailbox.batchTarget || !mailboxCapacity(mailbox) || !state.recipients.some((r) => r.status === 'pending' && r.mailboxId === mailboxId)) {
        mailbox.signalCheckAt = now + this.delay(120, state);
        this.event(state, 'Batch Waiting for Signals', `${mailbox.email}: ${mailbox.batchSentCount} messages sent; waiting 2 minutes before signal evaluation${state.simulationMode ? ' (accelerated simulation)' : ''}.`, 'info', mailbox);
      }
    } catch (error) {
      // Do not automatically resend after an ambiguous transport failure.
      const blocked = error instanceof Error && 'deliveryNotStarted' in error;
      if (!isSeed && !blocked) { pending.status = 'sending'; pending.skipReason = 'Delivery outcome unknown; review before retrying'; }
      mailbox.consecutiveErrors = (mailbox.consecutiveErrors || 0) + 1;
      const errKind = this.classifyMailError(error);
      const rawMsg = error instanceof Error ? error.message : String(error);
      if ((BLAST_CONFIG.PAUSE_ON_RATE_LIMIT_OR_AUTH_ERROR && (errKind === 'auth' || errKind === 'rate_limit')) || mailbox.consecutiveErrors >= BLAST_CONFIG.REPEATED_SEND_ERRORS_THRESHOLD) {
        const title = errKind === 'auth'
          ? 'Mailbox Paused (Auth Error)'
          : errKind === 'rate_limit'
            ? 'Mailbox Paused (Rate Limit)'
            : 'Mailbox Paused (Repeated Send Errors)';
        const reason = errKind === 'auth'
          ? `Gmail authentication error: ${rawMsg}`
          : errKind === 'rate_limit'
            ? `Gmail rate limit error: ${rawMsg}`
            : `${mailbox.consecutiveErrors} consecutive send errors (last: ${rawMsg})`;
        this.pauseMailboxWithReason(state, mailbox, title, reason, 'error', true);
      } else {
        state.campaign.status = 'alert_paused';
        state.campaign.rootCauseHint = 'Mail transport failed. Campaign paused for delivery review to avoid duplicate sends.';
        this.event(state, 'Sending Failed', `${mailbox.email}: ${rawMsg}`, 'error', mailbox);
      }
    }
    state = this.enforceRules(state);
    return result();
  }

  injectSimulatedBounce(mailboxId: string, original: EngineState, recipientEmail?: string): EngineState {
    if (!original.simulationMode) return original;
    const state = this.clone(original);
    const mailbox = state.mailboxes.find((m) => m.id === mailboxId);
    const r = state.recipients.find((r) => r.mailboxId === mailboxId && r.status === 'sent' && (!recipientEmail || r.email === recipientEmail));
    if (!mailbox || !r) return original;
    r.status = 'bounced'; r.bounceReason = 'Simulated hard bounce'; mailbox.bouncesCount++;
    this.event(state, 'Simulation: Fake Bounce', `${r.email} bounced on ${mailbox.email}.`, 'warn', mailbox);
    return this.enforceRules(state);
  }

  injectSimulatedSpamPlacement(mailboxId: string, original: EngineState): EngineState {
    if (!original.simulationMode) return original;
    const state = this.clone(original);
    const mailbox = state.mailboxes.find((m) => m.id === mailboxId && m.status === 'active');
    if (!mailbox) return original;
    mailbox.recentSeedPlacements = [...mailbox.recentSeedPlacements, 'spam' as SeedPlacement].slice(-3);
    this.event(state, 'Simulation: Seed Placement SPAM', `Injected observed SPAM result for ${mailbox.email}.`, 'warn', mailbox);
    return this.enforceRules(state);
  }

  injectDelayedSignalEvent(mailboxId: string, original: EngineState): EngineState {
    if (!original.simulationMode) return original;
    const state = this.clone(original);
    const mailbox = state.mailboxes.find((m) => m.id === mailboxId && m.status === 'active');
    if (!mailbox) return original;
    if (!state.delayedSignalMailboxes.includes(mailboxId)) state.delayedSignalMailboxes.push(mailboxId);
    mailbox.backoffActive = true;
    mailbox.signalCheckAt = this.now() + this.delay(120, state);
    this.event(state, 'Simulation: Signal Delayed', `Signal delayed for ${mailbox.email}.`, 'warn', mailbox);
    return this.enforceRules(state);
  }
}

export const blastEngine = new BlastEngine();
