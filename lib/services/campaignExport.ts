import type { BlastMailbox, Campaign, Recipient } from '@/lib/types/blast';
import type { EngineState } from '@/lib/services/blastEngine';
import {
  formatIstDateTime,
  getWorkspaceResumeSummary,
  type MailboxResumeStatus,
  type ResumeWorkspaceLike,
} from '@/lib/services/resumeStatus';

export type CampaignExportFilter = 'not_sent' | 'sent' | 'failed' | 'unsubscribed' | 'all';

export const VALID_EXPORT_FILTERS: readonly CampaignExportFilter[] = [
  'not_sent',
  'sent',
  'failed',
  'unsubscribed',
  'all',
];

export interface RecipientStatusCounts {
  total: number;
  notSent: number;
  sent: number;
  failed: number;
  unsubscribed: number;
}

export function parseExportFilter(raw: string | null | undefined): CampaignExportFilter {
  const normalized = (raw || 'not_sent').trim().toLowerCase();
  if ((VALID_EXPORT_FILTERS as readonly string[]).includes(normalized)) {
    return normalized as CampaignExportFilter;
  }
  throw new Error('Invalid export filter.');
}

export function computeRecipientCounts(recipients: Recipient[]): RecipientStatusCounts {
  let notSent = 0;
  let sent = 0;
  let failed = 0;
  let unsubscribed = 0;
  for (const r of recipients) {
    if (r.status === 'pending' || r.status === 'sending') notSent++;
    else if (r.status === 'sent') sent++;
    else if (r.status === 'bounced') failed++;
    if (r.status === 'skipped' || Boolean(r.unsubscribedAt)) unsubscribed++;
  }
  return {
    total: recipients.length,
    notSent,
    sent,
    failed,
    unsubscribed,
  };
}

export function matchesExportFilter(recipient: Recipient, filter: CampaignExportFilter): boolean {
  switch (filter) {
    case 'not_sent':
      return recipient.status === 'pending' || recipient.status === 'sending';
    case 'sent':
      return recipient.status === 'sent';
    case 'failed':
      return recipient.status === 'bounced';
    case 'unsubscribed':
      return recipient.status === 'skipped' || Boolean(recipient.unsubscribedAt);
    case 'all':
      return true;
  }
}

export function filterCampaignRecipients(
  recipients: Recipient[],
  filter: CampaignExportFilter,
): Recipient[] {
  if (filter === 'all') return recipients;
  return recipients.filter((r) => matchesExportFilter(r, filter));
}

/**
 * Escapes a CSV cell per RFC 4180 and neutralizes formula injection
 * by prefixing cells starting with =, +, -, @, tab, or CR with a single quote.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export function formatCsvRow(cells: unknown[]): string {
  return cells.map(escapeCsvCell).join(',');
}

export function buildExportHeaders(filter: CampaignExportFilter): string[] {
  return filter === 'not_sent'
    ? ['email', 'name', 'status', 'reason', 'assignedMailbox']
    : ['email', 'name', 'status', 'reason', 'assignedMailbox', 'sentAt'];
}

function formatIstTimestamp(timestamp: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(timestamp);
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} IST`;
}

function pendingReasonForMailbox(
  campaign: Campaign,
  killSwitch: boolean,
  mailboxStatus: MailboxResumeStatus | undefined,
  mailboxId: string | undefined,
  now: number,
): string {
  if (killSwitch) return 'Emergency stop is active';
  if (campaign.status === 'paused') return 'Campaign is paused';
  if (campaign.status === 'scheduled') {
    if (campaign.scheduledAt && campaign.scheduledAt > now) {
      return `Campaign scheduled (${formatIstDateTime(campaign.scheduledAt)})`;
    }
    return 'Campaign scheduled';
  }
  if (campaign.status === 'alert_paused') {
    return campaign.rootCauseHint || 'Campaign paused for safety';
  }
  if (!mailboxId) return 'Waiting for an available mailbox';
  if (!mailboxStatus) return 'Queued to send';

  switch (mailboxStatus.reasonKey) {
    case 'daily_cap':
      return 'Waiting for the daily limit';
    case 'domain_budget':
      return 'Waiting for the domain daily budget';
    case 'outside_window':
      return 'Outside sending hours';
    case 'gap':
      return 'Waiting between sends';
    case 'cooldown':
      return 'Assigned mailbox cooling down';
    case 'auth_error':
      return 'Assigned mailbox needs Google reconnect';
    case 'health_check':
      return 'Assigned mailbox needs health check';
    case 'manual_pause':
      return 'Assigned mailbox paused manually';
    case 'kill_switch':
      return 'Emergency stop is active';
    case 'campaign_paused':
      return 'Campaign is paused';
    case 'active':
      return 'Queued for next sending batch';
    default:
      return mailboxStatus.statusText || 'Queued to send';
  }
}

export interface ExportWorkspaceContext extends ResumeWorkspaceLike {
  suppression?: Record<string, { reason: string; at: number }>;
}

export interface PreparedExportContext {
  filter: CampaignExportFilter;
  headers: string[];
  formatRecipientRow: (recipient: Recipient) => string;
}

export function prepareCampaignExport(
  state: EngineState,
  workspace: ExportWorkspaceContext,
  filter: CampaignExportFilter,
  now = Date.now(),
): PreparedExportContext {
  const effectiveMailboxes: BlastMailbox[] = state.simulationMode
    ? state.mailboxes
    : state.mailboxes.map((m) => workspace.mailboxes.find((w) => w.id === m.id) || m);
  const effectiveDomains = state.simulationMode
    ? state.domains
    : state.domains.map((d) => workspace.domains.find((w) => w.id === d.id) || d);

  const resumeWorkspace: ResumeWorkspaceLike = {
    domains: effectiveDomains,
    mailboxes: effectiveMailboxes,
    connections: state.simulationMode ? undefined : workspace.connections,
    killSwitch: Boolean(workspace.killSwitch),
    healthJobs: workspace.healthJobs,
  };
  const resumeSummary = getWorkspaceResumeSummary(resumeWorkspace, state.campaign, now);
  const mailboxEmailById = new Map<string, string>();
  for (const m of effectiveMailboxes) mailboxEmailById.set(m.id, m.email);
  for (const m of workspace.mailboxes) {
    if (!mailboxEmailById.has(m.id)) mailboxEmailById.set(m.id, m.email);
  }

  const headers = buildExportHeaders(filter);
  const includeSentAt = filter !== 'not_sent';
  const killSwitch = Boolean(workspace.killSwitch);
  const suppression = workspace.suppression || {};

  const formatRecipientRow = (r: Recipient): string => {
    const assignedMailbox = r.mailboxId ? mailboxEmailById.get(r.mailboxId) || r.mailboxId : '';
    let statusLabel = '';
    let reason = '';

    if (r.status === 'pending') {
      statusLabel = 'Not sent yet';
      reason = pendingReasonForMailbox(
        state.campaign,
        killSwitch,
        r.mailboxId ? resumeSummary.byMailboxId[r.mailboxId] : undefined,
        r.mailboxId,
        now,
      );
    } else if (r.status === 'sending') {
      statusLabel = 'In progress';
      reason = r.skipReason || 'Delivery outcome unknown; review before retrying';
    } else if (r.status === 'sent') {
      statusLabel = 'Sent';
      reason = r.unsubscribedAt ? 'Sent (unsubscribed later)' : 'Sent';
    } else if (r.status === 'bounced') {
      statusLabel = 'Failed or bounced';
      reason = r.bounceReason || 'Bounced';
    } else if (r.status === 'skipped') {
      statusLabel = 'Unsubscribed or suppressed';
      reason = r.skipReason || suppression[r.email.toLowerCase()]?.reason || 'Suppressed or unsubscribed';
    }

    const baseCells = [r.email, r.name || '', statusLabel, reason, assignedMailbox];
    if (includeSentAt) {
      baseCells.push(r.sentAt ? formatIstTimestamp(r.sentAt) : '');
    }
    return formatCsvRow(baseCells);
  };

  return { filter, headers, formatRecipientRow };
}

/**
 * Streams the campaign CSV in small chunks with a UTF-8 BOM so large campaigns
 * (10,000+ recipients) download quickly without buffering a huge string or timing out.
 */
export function createCampaignCsvStream(
  state: EngineState,
  workspace: ExportWorkspaceContext,
  filter: CampaignExportFilter,
  now = Date.now(),
  chunkSize = 500,
): ReadableStream<Uint8Array> {
  const prepared = prepareCampaignExport(state, workspace, filter, now);
  const recipients = state.recipients;
  const encoder = new TextEncoder();
  let headerSent = false;
  let index = 0;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!headerSent) {
        headerSent = true;
        const bomAndHeader = '\uFEFF' + formatCsvRow(prepared.headers) + '\r\n';
        controller.enqueue(encoder.encode(bomAndHeader));
        if (recipients.length === 0) {
          controller.close();
          return;
        }
      }

      const lines: string[] = [];
      while (index < recipients.length && lines.length < chunkSize) {
        const r = recipients[index++];
        if (matchesExportFilter(r, filter)) {
          lines.push(prepared.formatRecipientRow(r));
        }
      }

      if (lines.length > 0) {
        controller.enqueue(encoder.encode(lines.join('\r\n') + '\r\n'));
      }

      if (index >= recipients.length) {
        controller.close();
      }
    },
  });
}

export function buildSafeExportFilename(campaignName: string, filter: CampaignExportFilter): string {
  const base = (campaignName || 'campaign')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'campaign';
  return `${base}-${filter}.csv`;
}
