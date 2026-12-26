import { BLAST_CONFIG } from '@/lib/config/blastConfig';
import type { BlastDomain, BlastMailbox, Campaign } from '@/lib/types/blast';
import { inSendingWindow, sendingDate } from '@/lib/services/blastEngine';
import { mailboxSentTodayCount } from '@/lib/services/emailFormatting';

const IST_TIMEZONE = 'Asia/Kolkata';

export type ResumeReasonKey =
  | 'active'
  | 'outside_window'
  | 'daily_cap'
  | 'domain_budget'
  | 'gap'
  | 'cooldown'
  | 'manual_pause'
  | 'auth_error'
  | 'health_check'
  | 'scheduled'
  | 'spare'
  | 'campaign_paused'
  | 'kill_switch'
  | 'completed';

export interface ResumeConnectionLike {
  id: string;
  email: string;
  role?: string;
  revoked?: boolean;
  authError?: string;
}

export interface ResumeHealthJobLike {
  mailboxId: string;
  status: string;
  stage?: string;
  error?: string;
}

export interface ResumeMailboxLike extends BlastMailbox {
  connectionId?: string;
  health?: {
    status?: 'unchecked' | 'checking' | 'healthy' | 'unhealthy' | string;
    stage?: string;
    checkedAt?: number;
    error?: string;
    detail?: string;
    placement?: string;
  };
}

export interface ResumeDomainLike extends BlastDomain {
  registeredDomain?: string;
}

export interface ResumeWorkspaceLike {
  domains: ResumeDomainLike[];
  mailboxes: ResumeMailboxLike[];
  connections?: ResumeConnectionLike[];
  killSwitch?: boolean;
  healthJobs?: ResumeHealthJobLike[];
}

export type ResumeCampaignLike = Pick<Campaign, 'status' | 'sendingWindow'> & {
  scheduledAt?: number;
  providerMode?: Campaign['providerMode'];
};

export interface MailboxResumeStatus {
  mailboxId: string;
  email: string;
  isSendingNow: boolean;
  isPausedOrWaiting: boolean;
  autoResumes: boolean;
  reasonKey: ResumeReasonKey;
  statusText: string;
  shortReason: string;
  nextTime: number | null;
  nextTimeIst: string | null;
  nextTimeClockIst: string | null;
  relativeText: string | null;
  actionRequired: string | null;
}

export interface WorkspaceResumeSummary {
  byMailboxId: Record<string, MailboxResumeStatus>;
  allPausedOrWaiting: boolean;
  earliestResumeAt: number | null;
  earliestResumeIst: string | null;
  earliestRelativeText: string | null;
  summaryText: string | null;
  actionsRequired: string[];
}

const INVALID_AUTH_REGEX =
  /invalid_grant|invalid_client|unauthorized_client|deleted_client|authorization expired|reconnect this google|token has been expired|revoked|did not give a new login token|401|403|insufficientPermissions|gmail auth(?:entication)? error/i;

export function isAuthProblemMessage(message?: string): boolean {
  return Boolean(message && INVALID_AUTH_REGEX.test(message));
}

/**
 * Formats an epoch timestamp as "DD Mon, HH:MM IST" (24-hour clock in Asia/Kolkata).
 */
export function formatIstDateTime(timestamp: number, timeZone = IST_TIMEZONE): string {
  const datePart = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: '2-digit',
    month: 'short',
  }).format(timestamp);
  const timePart = formatIstClock(timestamp, timeZone);
  return `${datePart}, ${timePart}`;
}

/**
 * Formats an epoch timestamp as "HH:MM IST" (24-hour clock in Asia/Kolkata).
 */
export function formatIstClock(timestamp: number, timeZone = IST_TIMEZONE): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(timestamp);
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? '00';
  return `${get('hour')}:${get('minute')} IST`;
}

/**
 * Formats a friendly relative offset like "in 5 hours", "in 45 seconds", or "in 12 minutes".
 */
export function formatRelativeTime(targetMs: number, nowMs: number): string {
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'now';
  const totalSeconds = Math.max(1, Math.ceil(diffMs / 1000));
  if (totalSeconds < 60) {
    return `in ${totalSeconds} ${totalSeconds === 1 ? 'second' : 'seconds'}`;
  }
  const totalMinutes = Math.max(1, Math.round(diffMs / 60000));
  if (totalMinutes < 60) {
    return `in ${totalMinutes} ${totalMinutes === 1 ? 'minute' : 'minutes'}`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    if (remMinutes < 5 || remMinutes > 55) {
      const roundedHours = Math.max(1, Math.round(diffMs / 3600000));
      return `in ${roundedHours} ${roundedHours === 1 ? 'hour' : 'hours'}`;
    }
    return `in ${totalHours} ${totalHours === 1 ? 'hour' : 'hours'} ${remMinutes} min`;
  }
  const totalDays = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  if (remHours === 0) {
    return `in ${totalDays} ${totalDays === 1 ? 'day' : 'days'}`;
  }
  return `in ${totalDays} ${totalDays === 1 ? 'day' : 'days'} ${remHours} ${remHours === 1 ? 'hour' : 'hours'}`;
}

function defaultCampaignWindow(campaign?: ResumeCampaignLike | null): Campaign {
  const start = campaign?.sendingWindow?.start || BLAST_CONFIG.DEFAULT_SENDING_WINDOW.start;
  const end = campaign?.sendingWindow?.end || BLAST_CONFIG.DEFAULT_SENDING_WINDOW.end;
  const timeZone = campaign?.sendingWindow?.timeZone || IST_TIMEZONE;
  return {
    id: 'preview',
    name: 'Campaign',
    subject: '',
    body: '',
    senderName: '',
    businessAddress: '',
    optOutText: '',
    sendingWindow: { start, end, timeZone },
    enableRamp: true,
    rampPercent: BLAST_CONFIG.DEFAULT_RAMP_PERCENT,
    status: campaign?.status || 'running',
    totalRecipients: 0,
    sentCount: 0,
    bouncedCount: 0,
    pendingCount: 0,
    skippedCount: 0,
    createdAt: 0,
    updatedAt: 0,
    scheduledAt: campaign?.scheduledAt,
    providerMode: campaign?.providerMode,
  };
}

/**
 * Finds the exact epoch ms when the campaign's sending window next opens.
 * When `tomorrow` is true, skips the current local date in the campaign timezone.
 */
export function nextSendingWindowStart(
  campaign: Campaign,
  now: number,
  tomorrow = false,
): number | null {
  const today = sendingDate(campaign, now);
  const firstMinute = Math.ceil(now / 60000) * 60000;
  for (let minute = firstMinute; minute <= now + 49 * 3600000; minute += 60000) {
    if ((!tomorrow || sendingDate(campaign, minute) !== today) && inSendingWindow(campaign, minute)) {
      return minute;
    }
  }
  return null;
}

function computeDomainBudgetUsage(
  workspace: ResumeWorkspaceLike,
  domainId: string,
  todayDate: string,
): { used: number; limit: number } | null {
  const domain = workspace.domains.find((d) => d.id === domainId);
  if (!domain) return null;
  const groupKey = domain.registeredDomain || domain.name || domain.id;
  const related = workspace.domains.filter(
    (d) => (d.registeredDomain || d.name || d.id) === groupKey,
  );
  const budgets = related
    .map((d) => d.dailyBudget)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (!budgets.length) return null;
  const relatedIds = new Set(related.map((d) => d.id));
  const used = workspace.mailboxes
    .filter((m) => relatedIds.has(m.domainId))
    .reduce((sum, m) => sum + mailboxSentTodayCount(m, todayDate), 0);
  const limit = Math.min(BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX, ...budgets);
  return { used, limit };
}

function withTimeFields(
  base: Omit<MailboxResumeStatus, 'nextTimeIst' | 'nextTimeClockIst' | 'relativeText'>,
  now: number,
): MailboxResumeStatus {
  if (base.nextTime === null) {
    return {
      ...base,
      nextTimeIst: null,
      nextTimeClockIst: null,
      relativeText: null,
    };
  }
  return {
    ...base,
    nextTimeIst: formatIstDateTime(base.nextTime),
    nextTimeClockIst: formatIstClock(base.nextTime),
    relativeText: formatRelativeTime(base.nextTime, now),
  };
}

/**
 * Pure read-only status calculation for a single mailbox.
 * Never mutates input objects or writes to any store.
 */
export function getMailboxResumeStatus(
  workspace: ResumeWorkspaceLike,
  mailbox: ResumeMailboxLike,
  campaign?: ResumeCampaignLike | null,
  now = Date.now(),
): MailboxResumeStatus {
  const effectiveCampaign = defaultCampaignWindow(campaign);
  const windowStart = effectiveCampaign.sendingWindow.start;
  const isSimulation = effectiveCampaign.providerMode === 'simulation';
  const domain = workspace.domains.find((d) => d.id === mailbox.domainId);
  const latestJob = workspace.healthJobs
    ? [...workspace.healthJobs].reverse().find((j) => j.mailboxId === mailbox.id)
    : undefined;
  const probeError = mailbox.health?.error || latestJob?.error;

  const hasConnectionsArray = Array.isArray(workspace.connections);
  const activeConnection = hasConnectionsArray
    ? workspace.connections!.find(
        (c) =>
          !c.revoked &&
          ((mailbox.connectionId && c.id === mailbox.connectionId) ||
            c.email.toLowerCase() === mailbox.email.toLowerCase()),
      )
    : undefined;

  const authInvalid =
    (!isSimulation && hasConnectionsArray && (!activeConnection || Boolean(activeConnection.authError))) ||
    isAuthProblemMessage(probeError) ||
    isAuthProblemMessage(mailbox.pauseReason) ||
    isAuthProblemMessage(mailbox.health?.detail);

  // 1. Google login expired / revoked / invalid_grant
  if (authInvalid) {
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: false,
        reasonKey: 'auth_error',
        statusText: 'Google login expired. Click Reconnect.',
        shortReason: 'Google login expired',
        nextTime: null,
        actionRequired: `Reconnect Google login for ${mailbox.email}`,
      },
      now,
    );
  }

  // 2. Domain paused (cooldown or manual/health)
  if (domain?.status === 'paused') {
    if (domain.cooldownUntil && domain.cooldownUntil > now) {
      return withTimeFields(
        {
          mailboxId: mailbox.id,
          email: mailbox.email,
          isSendingNow: false,
          isPausedOrWaiting: true,
          autoResumes: true,
          reasonKey: 'cooldown',
          statusText: `Cooling down until ${formatIstDateTime(domain.cooldownUntil)}, then a recovery check runs automatically`,
          shortReason: 'domain cooldown',
          nextTime: domain.cooldownUntil,
          actionRequired: null,
        },
        now,
      );
    }
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: false,
        reasonKey: 'health_check',
        statusText: 'Needs a fresh health check. Click Send health probe, then Activate.',
        shortReason: 'health check needed',
        nextTime: null,
        actionRequired: `Run a fresh health check and activate ${mailbox.email}`,
      },
      now,
    );
  }

  // 3. Mailbox cooldown after automatic pause
  if (
    mailbox.cooldownUntil &&
    mailbox.cooldownUntil > now &&
    (mailbox.status === 'cooldown' || mailbox.status === 'paused' || mailbox.healthFlaggedAt !== undefined)
  ) {
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: true,
        reasonKey: 'cooldown',
        statusText: `Cooling down until ${formatIstDateTime(mailbox.cooldownUntil)}, then a recovery check runs automatically`,
        shortReason: 'cooldown recovery',
        nextTime: mailbox.cooldownUntil,
        actionRequired: null,
      },
      now,
    );
  }

  // 4. Not activated / health probe needed
  const healthStatus = mailbox.health?.status;
  if (mailbox.status !== 'active' && mailbox.status !== 'spare') {
    const flaggedNeedingProbe =
      mailbox.healthFlaggedAt !== undefined ||
      Boolean(mailbox.pauseReason && mailbox.status === 'cooldown');
    const healthNotReady = healthStatus !== undefined && healthStatus !== 'healthy';
    if (healthNotReady || flaggedNeedingProbe) {
      return withTimeFields(
        {
          mailboxId: mailbox.id,
          email: mailbox.email,
          isSendingNow: false,
          isPausedOrWaiting: true,
          autoResumes: false,
          reasonKey: 'health_check',
          statusText: 'Needs a fresh health check. Click Send health probe, then Activate.',
          shortReason: 'health check needed',
          nextTime: null,
          actionRequired: `Send health probe and activate ${mailbox.email}`,
        },
        now,
      );
    }

    // 5. Paused manually on Domains page
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: false,
        reasonKey: 'manual_pause',
        statusText: 'Paused manually. It will not resume until you click Activate.',
        shortReason: 'paused manually',
        nextTime: null,
        actionRequired: `Click Activate for ${mailbox.email} on the Domains page`,
      },
      now,
    );
  }

  // Active mailbox whose health later became unhealthy/unchecked
  if (mailbox.status === 'active' && healthStatus !== undefined && healthStatus !== 'healthy') {
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: false,
        reasonKey: 'health_check',
        statusText: 'Needs a fresh health check. Click Send health probe, then Activate.',
        shortReason: 'health check needed',
        nextTime: null,
        actionRequired: `Send health probe and activate ${mailbox.email}`,
      },
      now,
    );
  }

  // 6. Spare mailbox
  if (mailbox.status === 'spare') {
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: false,
        reasonKey: 'spare',
        statusText: 'Backup spare mailbox. Activates automatically if another mailbox pauses.',
        shortReason: 'backup spare',
        nextTime: null,
        actionRequired: null,
      },
      now,
    );
  }

  // 7. Workspace emergency stop / campaign-level states
  if (workspace.killSwitch) {
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: false,
        reasonKey: 'kill_switch',
        statusText: 'Paused manually. Emergency stop is active across the workspace.',
        shortReason: 'emergency stop active',
        nextTime: null,
        actionRequired: 'Release the emergency stop to allow sending',
      },
      now,
    );
  }

  if (campaign?.status === 'completed') {
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: false,
        autoResumes: false,
        reasonKey: 'completed',
        statusText: 'Campaign completed.',
        shortReason: 'campaign completed',
        nextTime: null,
        actionRequired: null,
      },
      now,
    );
  }

  if (campaign?.status === 'paused' || campaign?.status === 'alert_paused') {
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: false,
        reasonKey: 'campaign_paused',
        statusText:
          campaign.status === 'alert_paused'
            ? 'Campaign paused for safety. Review mailbox health before resuming.'
            : 'Campaign is paused. Click Resume campaign to continue.',
        shortReason: campaign.status === 'alert_paused' ? 'campaign paused for safety' : 'campaign paused',
        nextTime: null,
        actionRequired:
          campaign.status === 'alert_paused'
            ? 'Review mailbox health and resume the campaign'
            : 'Click Resume campaign',
      },
      now,
    );
  }

  if (campaign?.status === 'scheduled' && campaign.scheduledAt && campaign.scheduledAt > now) {
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: true,
        reasonKey: 'scheduled',
        statusText: `Starts ${formatIstDateTime(campaign.scheduledAt)}`,
        shortReason: 'campaign scheduled',
        nextTime: campaign.scheduledAt,
        actionRequired: null,
      },
      now,
    );
  }

  // 8. Daily cap or domain daily budget reached (checked before outside-window so late-day caps stay accurate)
  const today = sendingDate(effectiveCampaign, now);
  const mailboxUsed = mailboxSentTodayCount(mailbox, today);
  const mailboxCap = Math.min(
    BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP,
    Math.max(1, mailbox.dailyCap || 1),
  );
  if (mailboxUsed >= mailboxCap) {
    const nextAt = nextSendingWindowStart(effectiveCampaign, now, true);
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: true,
        reasonKey: 'daily_cap',
        statusText: `Daily limit reached (${mailboxUsed} of ${mailboxCap}). Resumes tomorrow at ${windowStart} IST`,
        shortReason: 'daily limit reached',
        nextTime: nextAt,
        actionRequired: null,
      },
      now,
    );
  }

  const domainUsage = computeDomainBudgetUsage(workspace, mailbox.domainId, today);
  if (domainUsage && domainUsage.used >= domainUsage.limit) {
    const nextAt = nextSendingWindowStart(effectiveCampaign, now, true);
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: true,
        reasonKey: 'domain_budget',
        statusText: `Domain daily budget reached (${domainUsage.used} of ${domainUsage.limit}). Resumes tomorrow at ${windowStart} IST`,
        shortReason: 'domain daily budget reached',
        nextTime: nextAt,
        actionRequired: null,
      },
      now,
    );
  }

  // 9. Outside sending window
  if (!isSimulation && !inSendingWindow(effectiveCampaign, now)) {
    const nextAt = nextSendingWindowStart(effectiveCampaign, now, false);
    const resumesToday = nextAt !== null && sendingDate(effectiveCampaign, nextAt) === today;
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: true,
        reasonKey: 'outside_window',
        statusText: resumesToday
          ? `Resumes today at ${windowStart} IST`
          : `Resumes tomorrow at ${windowStart} IST`,
        shortReason: 'outside sending hours',
        nextTime: nextAt,
        actionRequired: null,
      },
      now,
    );
  }

  // 10. Waiting between two mails (gap / signal evaluation wait)
  const waitUntil = Math.max(mailbox.signalCheckAt || 0, mailbox.nextSendAt || 0);
  if (waitUntil > now) {
    if (!isSimulation && !inSendingWindow(effectiveCampaign, waitUntil)) {
      const nextAt = nextSendingWindowStart(effectiveCampaign, waitUntil, false);
      const resumesToday = nextAt !== null && sendingDate(effectiveCampaign, nextAt) === today;
      return withTimeFields(
        {
          mailboxId: mailbox.id,
          email: mailbox.email,
          isSendingNow: false,
          isPausedOrWaiting: true,
          autoResumes: true,
          reasonKey: 'outside_window',
          statusText: resumesToday
            ? `Resumes today at ${windowStart} IST`
            : `Resumes tomorrow at ${windowStart} IST`,
          shortReason: 'outside sending hours',
          nextTime: nextAt,
          actionRequired: null,
        },
        now,
      );
    }
    const seconds = Math.max(1, Math.ceil((waitUntil - now) / 1000));
    return withTimeFields(
      {
        mailboxId: mailbox.id,
        email: mailbox.email,
        isSendingNow: false,
        isPausedOrWaiting: true,
        autoResumes: true,
        reasonKey: 'gap',
        statusText: `Next mail in about ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`,
        shortReason: 'waiting between emails',
        nextTime: waitUntil,
        actionRequired: null,
      },
      now,
    );
  }

  // 11. Active and ready to send right now
  return withTimeFields(
    {
      mailboxId: mailbox.id,
      email: mailbox.email,
      isSendingNow: true,
      isPausedOrWaiting: false,
      autoResumes: true,
      reasonKey: 'active',
      statusText: 'Ready to send now',
      shortReason: 'ready',
      nextTime: now,
      actionRequired: null,
    },
    now,
  );
}

/**
 * Computes per-mailbox resume statuses and the workspace/campaign summary line.
 * Pure read-only function.
 */
export function getWorkspaceResumeSummary(
  workspace: ResumeWorkspaceLike,
  campaign?: ResumeCampaignLike | null,
  now = Date.now(),
): WorkspaceResumeSummary {
  const byMailboxId: Record<string, MailboxResumeStatus> = {};
  const statuses: MailboxResumeStatus[] = [];

  for (const mailbox of workspace.mailboxes) {
    const status = getMailboxResumeStatus(workspace, mailbox, campaign, now);
    byMailboxId[mailbox.id] = status;
    statuses.push(status);
  }

  if (statuses.length === 0 || campaign?.status === 'completed') {
    return {
      byMailboxId,
      allPausedOrWaiting: false,
      earliestResumeAt: null,
      earliestResumeIst: null,
      earliestRelativeText: null,
      summaryText: null,
      actionsRequired: [],
    };
  }

  const anySendingNow = statuses.some((s) => s.isSendingNow);
  if (anySendingNow) {
    return {
      byMailboxId,
      allPausedOrWaiting: false,
      earliestResumeAt: null,
      earliestResumeIst: null,
      earliestRelativeText: null,
      summaryText: null,
      actionsRequired: [],
    };
  }

  const autoResuming = statuses
    .filter((s) => s.autoResumes && s.nextTime !== null)
    .sort((a, b) => a.nextTime! - b.nextTime!);

  if (autoResuming.length > 0) {
    const earliest = autoResuming[0];
    const earliestAt = earliest.nextTime!;
    const clockIst = formatIstClock(earliestAt);
    const fullIst = formatIstDateTime(earliestAt);
    const relative = formatRelativeTime(earliestAt, now);
    return {
      byMailboxId,
      allPausedOrWaiting: true,
      earliestResumeAt: earliestAt,
      earliestResumeIst: fullIst,
      earliestRelativeText: relative,
      summaryText: `All mailboxes are paused. Sending resumes at ${clockIst} (${earliest.shortReason}) — ${fullIst} (${relative}).`,
      actionsRequired: [],
    };
  }

  const actionsRequired = [
    ...new Set(statuses.map((s) => s.actionRequired).filter((a): a is string => Boolean(a))),
  ];
  const fallbackActions = actionsRequired.length
    ? actionsRequired
    : ['Activate a healthy mailbox on the Domains page'];

  return {
    byMailboxId,
    allPausedOrWaiting: true,
    earliestResumeAt: null,
    earliestResumeIst: null,
    earliestRelativeText: null,
    summaryText: `All mailboxes are paused and none will resume automatically. What to do: ${fallbackActions.join('; ')}.`,
    actionsRequired: fallbackActions,
  };
}
