import { createHash, randomUUID } from 'node:crypto';
import { BlastEngine, sendingDate, inSendingWindow } from '../services/blastEngine';
import { MockMailProvider, MockBounceSource, MockSeedChecker } from '../services/blastProviders';
import { GmailMailProvider, GmailBounceSource, GmailSeedChecker, SeedLookupError } from '../services/gmailProvider';
import type { MailProvider, SendEmailParams, SeedChecker } from '../types/blast';
import type { Workspace, WorkspaceStore, SavedCampaign, HealthJob } from './model';
import { connectedTokenResolver, configuredAppUrl } from './google';
import { recalculateDue } from './schedule';
import { seal } from './secrets';
import { domainCapacity } from './domains';
import { BLAST_CONFIG } from '../config/blastConfig';
import { renderEmailContent } from '../services/emailFormatting';

const LEASE_MS = 5 * 60000;
const blocked = (message: string) => Object.assign(new Error(message), { deliveryNotStarted: true });

export function clearStaleHealthJobs(
  workspace: Workspace,
  now = Date.now(),
  mailboxId?: string,
  force = false,
): { clearedIds: string[]; affectedMailboxes: string[] } {
  const clearedIds: string[] = [];
  const affected = new Set<string>();
  for (const job of workspace.healthJobs) {
    if (mailboxId && job.mailboxId !== mailboxId) continue;
    if (!['queued', 'sending', 'waiting'].includes(job.status)) continue;
    const referenceAt = job.checkedAt || job.waitingForSeedAt || job.sentAt || job.queuedAt || job.dueAt || 0;
    const ageMs = now - referenceAt;
    if (!force && ageMs <= BLAST_CONFIG.STALE_HEALTH_PROBE_MS) continue;
    const reason = force
      ? 'stale job cleared'
      : `Stale health probe timed out after ${Math.round(BLAST_CONFIG.STALE_HEALTH_PROBE_MS / 60000)} minutes without a result`;
    job.status = 'failed';
    job.stage = 'failed';
    job.failedAt = now;
    job.error = reason;
    job.history = [...(job.history || []), { stage: 'failed', at: now, detail: reason }];
    clearedIds.push(job.id);
    affected.add(job.mailboxId);
  }
  for (const mbx of workspace.mailboxes) {
    if (mailboxId && mbx.id !== mailboxId) continue;
    const pendingHealth =
      mbx.health?.status === 'checking' ||
      ['queued', 'sent', 'waiting_for_seed', 'not_found'].includes(mbx.health?.stage || '');
    if (affected.has(mbx.id) || (force && pendingHealth)) {
      mbx.health = {
        status: 'unchecked',
        detail: clearedIds.length
          ? 'Previous stale health probe cleared; run a new probe.'
          : 'Health probe cleared; run a new probe.',
      };
      affected.add(mbx.id);
    }
  }
  if (clearedIds.length || affected.size) recalculateDue(workspace, now);
  return { clearedIds, affectedMailboxes: [...affected] };
}

export function recoverAbandonedAttempts(workspace: Workspace, now: number) {
  for (const attempt of Object.values(workspace.attempts)) if (attempt.status === 'dispatching') {
    attempt.status = 'unknown';
    const saved = workspace.campaigns[attempt.campaignId];
    if (saved) { saved.state.campaign.status = 'alert_paused'; saved.state.campaign.rootCauseHint = 'A delivery outcome is uncertain after interruption. Review it before retrying.'; }
    const job = workspace.healthJobs.find((job) => job.id === attempt.campaignId);
    if (job) {
      job.status = 'failed';
      job.stage = 'failed';
      job.failedAt = now;
      job.error = 'send failed: health probe delivery interrupted; review before retrying';
      job.history = [...(job.history || []), { stage: 'failed', at: now, detail: job.error }];
      const mailbox = workspace.mailboxes.find((m) => m.id === job.mailboxId);
      if (mailbox) mailbox.health = { status: 'unhealthy', stage: 'failed', checkedAt: now, failedAt: now, error: job.error, detail: job.error, history: job.history };
    }
  }
}
function requireLease(workspace: Workspace, token: string) {
  if (workspace.lease?.token !== token || workspace.lease.until < Date.now()) throw new Error('Worker ownership expired. No automatic resend will be attempted.');
}
function refreshCampaign(saved: SavedCampaign, workspace: Workspace) {
  if (saved.state.simulationMode) return;
  saved.state.mailboxes = saved.state.mailboxes.map((m) => workspace.mailboxes.find((current) => current.id === m.id) || { ...m, status: 'paused' });
  saved.state.domains = saved.state.domains.map((d) => workspace.domains.find((current) => current.id === d.id) || { ...d, status: 'paused' });
}

export class BackgroundWorker {
  constructor(private store: WorkspaceStore, private simulationProvider?: MailProvider,
    private healthIO?: { provider: MailProvider; checker: SeedChecker }) {}
  async processOwner(owner: string) {
    const leaseToken = randomUUID(); const now = Date.now();
    const claimed = await this.store.transact(owner, (workspace) => {
      if (workspace.killSwitch || (workspace.lease && workspace.lease.until > now)) return false;
      for (const saved of Object.values(workspace.campaigns)) {
        if (saved.state.campaign.status === 'scheduled' && (saved.state.campaign.scheduledAt || 0) <= now) {
          saved.state.campaign.status = 'running';
          saved.state.campaign.updatedAt = now;
          saved.state.events.unshift({
            id: randomUUID(),
            campaignId: saved.state.campaign.id,
            timestamp: now,
            level: 'info',
            title: 'Campaign Started',
            description: 'Scheduled start time reached. Sending will begin during your sending window.',
          });
          recalculateDue(workspace, now);
        }
      }
      if (workspace.nextDueAt > now) return false;
      recoverAbandonedAttempts(workspace, now);
      clearStaleHealthJobs(workspace, now);
      workspace.lease = { token: leaseToken, until: now + LEASE_MS }; workspace.workerHeartbeat = now;
      workspace.nextDueAt = now + LEASE_MS;
      return true;
    });
    if (!claimed) return false;
    try {
      let workspace = await this.store.read(owner);
      let job = workspace.healthJobs.find((job) => ['queued', 'waiting'].includes(job.status) && job.dueAt <= now);
      if (!job) {
        const recoveryJobId = await this.queueDueCooldownRecovery(owner, leaseToken, now);
        if (recoveryJobId) {
          workspace = await this.store.read(owner);
          job = workspace.healthJobs.find((item) => item.id === recoveryJobId);
        }
      }
      if (job) await this.health(owner, leaseToken, workspace, job);
      else {
        const saved = Object.values(workspace.campaigns).filter((saved) => ['running', 'alert_paused'].includes(saved.state.campaign.status) && saved.nextDueAt <= now).sort((a, b) => a.nextDueAt - b.nextDueAt)[0];
        if (saved) await this.campaign(owner, leaseToken, workspace, saved);
      }
    } finally {
      await this.store.transact(owner, (workspace) => {
        if (workspace.lease?.token === leaseToken) { workspace.lease = undefined; workspace.workerHeartbeat = Date.now(); recalculateDue(workspace); }
      });
    }
    return true;
  }

  private transport(owner: string, lease: string | undefined, campaignId: string, provider: MailProvider, health = false): MailProvider {
    return { sendEmail: async (params: SendEmailParams) => {
      const attemptId = createHash('sha256').update(`${campaignId}:${params.recipientId || params.seedToken}`).digest('hex');
      const rfcMessageId = `<mailflow-${attemptId}@${params.fromEmail.split('@')[1]}>`;
      await this.store.transact(owner, (workspace) => {
        if (lease) requireLease(workspace, lease);
        if (workspace.killSwitch) throw blocked('Emergency stop is active.');
        const saved = workspace.campaigns[campaignId];
        if (!health && (!saved || saved.state.campaign.status !== 'running')) throw blocked('Campaign is paused.');
        const simulation = saved?.state.simulationMode;
        const mailbox = simulation ? saved!.state.mailboxes.find((m) => m.email === params.fromEmail) : workspace.mailboxes.find((m) => m.email === params.fromEmail);
        if (!mailbox) throw blocked('Mailbox is not available.');
        const domain = simulation ? saved!.state.domains.find((d) => d.id === mailbox.domainId) : workspace.domains.find((d) => d.id === mailbox.domainId);
        if (!health && (mailbox.status !== 'active' || domain?.status === 'paused')) throw blocked('Mailbox or domain is paused.');
        if (!simulation && !health && (!('health' in mailbox) || (mailbox as { health?: { status: string } }).health?.status !== 'healthy'
          || !workspace.connections.some((c) => c.email === mailbox.email && c.role === 'sender' && !c.revoked))) throw blocked('Mailbox connection and health must be rechecked.');
        if (!health && workspace.suppression[params.toEmail.toLowerCase()]) throw blocked('Recipient is suppressed.');
        if (workspace.attempts[attemptId]) throw blocked('This delivery already has a saved attempt.');
        const campaign = saved?.state.campaign || { sendingWindow: { start: '10:00', end: '18:00', timeZone: 'Asia/Kolkata' } };
        const date = sendingDate(campaign as never, Date.now());
        const used = mailbox.dailyResetDate === date ? mailbox.sentToday : 0;
        if (!health && used >= Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, mailbox.dailyCap)) throw blocked('Mailbox daily capacity is exhausted.');
        if (!health && !simulation && domain && 'dailyBudget' in domain) {
          const capacity = domainCapacity(workspace, mailbox.domainId, date);
          if (capacity.used >= capacity.limit) throw blocked('Domain daily capacity is exhausted.');
        }
        const recipient = saved?.state.recipients.find((r) => r.id === params.recipientId);
        if (!health && recipient && recipient.status !== 'pending') throw blocked('Recipient is no longer pending.');
        workspace.attempts[attemptId] = { id: attemptId, campaignId, recipientId: params.recipientId, mailboxId: mailbox.id, status: 'dispatching', startedAt: Date.now(), rfcMessageId, ...(params.seedToken ? { seedToken: params.seedToken, seedEmail: params.toEmail } : {}) };
        mailbox.dailyResetDate = date; mailbox.sentToday = used + 1; mailbox.totalSent++;
        if (recipient) recipient.status = 'sending';
      });
      let outbound = { ...params, rfcMessageId };
      const appUrl = configuredAppUrl();
      if (!health) {
        let landingHref: string | undefined;
        let endpointHref: string | undefined;
        let openTrackingPixelUrl: string | undefined;
        let rewriteHref: ((url: string) => Promise<string>) | undefined;
        const domain = params.fromEmail.split('@')[1] || 'skillflowlearning.in';

        if (appUrl) {
          const token = await seal({ owner, email: params.toEmail.toLowerCase(), expires: Date.now() + 10 * 365 * 86400000 });
          const landing = new URL('/unsubscribe', appUrl); landing.searchParams.set('token', token);
          const endpoint = new URL('/api/unsubscribe', appUrl); endpoint.searchParams.set('token', token);
          landingHref = landing.href;
          endpointHref = endpoint.href;

          if (!params.seedToken && params.recipientId) {
            const openToken = await seal({ owner, campaignId, recipientId: params.recipientId, expires: Date.now() + 90 * 86400000 });
            const openUrl = new URL('/api/track/open', appUrl);
            openUrl.searchParams.set('token', openToken);
            openTrackingPixelUrl = openUrl.href;

            rewriteHref = async (url: string) => {
              const clickToken = await seal({
                owner,
                campaignId,
                recipientId: params.recipientId!,
                url,
                expires: Date.now() + 90 * 86400000,
              });
              const clickUrl = new URL('/api/track/click', appUrl);
              clickUrl.searchParams.set('token', clickToken);
              return clickUrl.href;
            };
          }
        }

        if (!params.seedToken) {
          const rendered = await renderEmailContent({
            body: params.body,
            unsubscribeUrl: landingHref,
            openTrackingPixelUrl,
            rewriteHref,
          });
          outbound = {
            ...outbound,
            ...(endpointHref ? {
              unsubscribeUrl: endpointHref,
              listUnsubscribeHeader: `<mailto:unsubscribe@${domain}?subject=unsubscribe>, <${endpointHref}>`,
              listUnsubscribePostHeader: 'List-Unsubscribe=One-Click',
            } : {}),
            body: rendered.text,
            html: rendered.html,
          };
        } else if (landingHref && endpointHref) {
          const replacedBody = params.body.replace(/\[Unsubscribe(?: Link)?\]/gi, landingHref);
          const bodyWithUnsub = replacedBody.includes(landingHref) ? replacedBody : `${replacedBody}\nUnsubscribe: ${landingHref}`;
          outbound = {
            ...outbound,
            unsubscribeUrl: endpointHref,
            listUnsubscribeHeader: `<mailto:unsubscribe@${domain}?subject=unsubscribe>, <${endpointHref}>`,
            listUnsubscribePostHeader: 'List-Unsubscribe=One-Click',
            body: bodyWithUnsub,
          };
        }
      }
      let sent;
      try {
        sent = await provider.sendEmail(outbound);
        if (!sent.success) throw new Error('Delivery was not confirmed.');
      } catch (error) {
        await this.store.transact(owner, (workspace) => {
          const attempt = workspace.attempts[attemptId];
          if (attempt?.status === 'dispatching') attempt.status = 'unknown';
        });
        throw error;
      }
      await this.store.transact(owner, (workspace) => {
        if (lease) requireLease(workspace, lease);
        const attempt = workspace.attempts[attemptId]; attempt.status = 'accepted'; attempt.messageId = sent.messageId;
        const saved = workspace.campaigns[campaignId];
        const recipient = saved?.state.recipients.find((r) => r.id === params.recipientId);
        if (recipient) { recipient.status = 'sent'; recipient.sentAt = Date.now(); recipient.messageId = sent.messageId; }
        const mailbox = saved?.state.simulationMode ? saved.state.mailboxes.find((m) => m.id === attempt.mailboxId) : workspace.mailboxes.find((m) => m.id === attempt.mailboxId);
        // If the process ends before the engine commits, wait for signals on recovery.
        if (mailbox) {
          if (!health) {
            mailbox.nextSendAt = Date.now() + 120000; mailbox.signalCheckAt = Date.now() + 120000;
            if (params.seedToken) mailbox.pendingSeedProbes = [...(mailbox.pendingSeedProbes || []), { email: params.toEmail, token: params.seedToken }];
          }
        }
      });
      return sent;
    } };
  }

  private async campaign(owner: string, lease: string, workspace: Workspace, saved: SavedCampaign) {
    const tickStarted = Date.now();
    refreshCampaign(saved, workspace);
    const initial = structuredClone(saved.state); const controlVersion = saved.controlVersion;
    const simulation = initial.simulationMode;
    const token = connectedTokenResolver(owner, this.store);
    const provider = simulation ? this.simulationProvider || new MockMailProvider() : new GmailMailProvider(token);
    const engine = new BlastEngine(this.transport(owner, lease, initial.campaign.id, provider), simulation ? new MockBounceSource() : new GmailBounceSource(token), simulation ? new MockSeedChecker() : new GmailSeedChecker(token), {
      seedEmails: workspace.connections.filter((c) => c.role === 'seed' && !c.revoked).map((c) => c.email),
      storage: {
        isEmailSuppressed: async (email) => Boolean((await this.store.read(owner)).suppression[email.toLowerCase()]),
        addSuppression: async (email, reason) => { await this.store.transact(owner, (workspace) => { workspace.suppression[email.toLowerCase()] = { reason, at: Date.now() }; }); },
        recordSeedResult: async () => {},
      },
    });
    const candidates = initial.mailboxes.filter((m) => {
      if (m.status !== 'active') return false;
      if (m.signalCheckAt) return m.signalCheckAt <= Date.now();
      if (initial.campaign.status !== 'running' || (m.nextSendAt || 0) > Date.now()) return false;
      if (!simulation && !inSendingWindow(initial.campaign, Date.now())) return false;
      const date = sendingDate(initial.campaign, Date.now());
      if (m.dailyResetDate === date && m.sentToday >= Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, m.dailyCap)) return false;
      const domain = workspace.domains.find((d) => d.id === m.domainId);
      if (!simulation && domain) { const capacity = domainCapacity(workspace, m.domainId, date); if (capacity.used >= capacity.limit) return false; }
      return initial.recipients.some((r) => r.mailboxId === m.id && r.status === 'pending');
    }).sort((a, b) => (a.signalCheckAt || a.nextSendAt || 0) - (b.signalCheckAt || b.nextSendAt || 0));
    const result = candidates.length ? await engine.processMailboxBatch(candidates[0].id, initial) : { updatedState: engine.reconcileState(initial) };
    await this.store.transact(owner, (workspace) => {
      requireLease(workspace, lease);
      const current = workspace.campaigns[initial.campaign.id];
      if (!current) throw new Error('Campaign no longer exists.');
      if (current.controlVersion !== controlVersion) {
        const latest = current.state;
        result.updatedState.campaign.status = latest.campaign.status === 'running' ? result.updatedState.campaign.status : latest.campaign.status;
        result.updatedState.recipients = result.updatedState.recipients.map((recipient) => {
          const before = initial.recipients.find((r) => r.id === recipient.id);
          const changed = latest.recipients.find((r) => r.id === recipient.id);
          return changed && recipient.status === before?.status ? changed : recipient;
        });
        result.updatedState.mailboxes = result.updatedState.mailboxes.map((mailbox) => {
          const controlled = latest.mailboxes.find((m) => m.id === mailbox.id);
          return controlled ? { ...mailbox, status: mailbox.healthFlaggedAt ? mailbox.status : controlled.status,
            recentSeedPlacements: controlled.healthFlaggedAt ? controlled.recentSeedPlacements : mailbox.recentSeedPlacements,
            healthFlaggedAt: mailbox.healthFlaggedAt || controlled.healthFlaggedAt,
            cooldownUntil: Math.max(mailbox.cooldownUntil || 0, controlled.cooldownUntil || 0) || undefined } : mailbox;
        });
        result.updatedState.domains = result.updatedState.domains.map((domain) => {
          const controlled = latest.domains.find((d) => d.id === domain.id);
          return controlled?.status === 'paused' ? controlled : domain;
        });
        const eventIds = new Set(latest.events.map((event) => event.id));
        result.updatedState.events = [...latest.events, ...result.updatedState.events.filter((event) => !eventIds.has(event.id))].slice(0, 500);
        result.updatedState = engine.reconcileState(result.updatedState);
      }
      for (const mailbox of result.updatedState.mailboxes) {
        const canonical = (simulation ? current.state.mailboxes : workspace.mailboxes).find((m) => m.id === mailbox.id);
        if (canonical) {
          mailbox.totalSent = Math.max(mailbox.totalSent, canonical.totalSent);
          if (mailbox.dailyResetDate === canonical.dailyResetDate) mailbox.sentToday = Math.max(mailbox.sentToday, canonical.sentToday);
        }
      }
      if (!simulation) {
        for (const mailbox of result.updatedState.mailboxes) {
          const canonical = workspace.mailboxes.find((m) => m.id === mailbox.id);
          if (!canonical) continue;
          const status = canonical.lastControlAt && canonical.lastControlAt > tickStarted ? canonical.status : mailbox.status;
          Object.assign(canonical, mailbox, { status });
          if (mailbox.lastSignalReceivedAt && mailbox.lastSignalReceivedAt !== initial.mailboxes.find((m) => m.id === mailbox.id)?.lastSignalReceivedAt && mailbox.status === 'active') {
            canonical.health = { ...canonical.health, status: 'healthy', checkedAt: mailbox.lastSignalReceivedAt, detail: 'Batch signal checks completed.' };
          }
        }
        for (const domain of result.updatedState.domains) {
          const canonical = workspace.domains.find((d) => d.id === domain.id);
          if (!canonical) continue;
          if ((canonical.lastControlAt || 0) > tickStarted) continue;
          if (domain.status === 'paused' && canonical.status !== 'paused') { canonical.pausedAt = Date.now(); canonical.cooldownUntil = Date.now() + 72 * 3600000; }
          canonical.status = domain.status; canonical.flaggedMailboxCount = domain.flaggedMailboxCount;
          if (typeof domain.dailyBudget === 'number') canonical.dailyBudget = domain.dailyBudget;
        }
      }
      current.state = result.updatedState;
    });
  }

  async sendHealthJob(owner: string, jobId: string, lease?: string): Promise<{ ok: boolean; gmailMessageId?: string; error?: string }> {
    const workspace = await this.store.read(owner);
    const job = workspace.healthJobs.find((item) => item.id === jobId);
    if (!job) throw new Error('Health probe job not found.');
    const mailbox = workspace.mailboxes.find((m) => m.id === job.mailboxId);
    if (!mailbox) throw new Error('Health mailbox was removed.');
    const resolver = connectedTokenResolver(owner, this.store);
    try {
      const sent = await this.transport(owner, lease, job.id, this.healthIO?.provider || new GmailMailProvider(resolver), true).sendEmail({
        fromEmail: mailbox.email,
        fromName: mailbox.displayName,
        replyTo: mailbox.email,
        toEmail: job.seedEmail,
        subject: `SkillFlow health probe [${job.token}]`,
        body: `Owned seed inbox health test. Probe: ${job.token}`,
        seedToken: job.token,
        recipientId: job.token,
        campaignId: job.id,
      });
      const sentAt = Date.now();
      const waitingForSeedAt = sentAt;
      const dueAt = sentAt + 120000;
      await this.store.transact(owner, (ws) => {
        if (lease) requireLease(ws, lease);
        const current = ws.healthJobs.find((item) => item.id === job.id)!;
        const mbx = ws.mailboxes.find((m) => m.id === job.mailboxId)!;
        const queuedAt = current.queuedAt || sentAt;
        const history = [
          ...(current.history || [{ stage: 'queued' as const, at: queuedAt, detail: 'Probe queued' }]),
          { stage: 'sent' as const, at: sentAt, detail: `Gmail message ID: ${sent.messageId}` },
          { stage: 'waiting_for_seed' as const, at: waitingForSeedAt, detail: `Waiting ~2m for seed ${current.seedEmail}` },
        ];
        current.status = 'waiting';
        current.stage = 'waiting_for_seed';
        current.queuedAt = queuedAt;
        current.sentAt = sentAt;
        current.waitingForSeedAt = waitingForSeedAt;
        current.dueAt = dueAt;
        current.gmailMessageId = sent.messageId;
        current.error = undefined;
        current.history = history;
        mbx.health = {
          status: 'checking',
          stage: 'waiting_for_seed',
          queuedAt,
          sentAt,
          waitingForSeedAt,
          gmailMessageId: sent.messageId,
          seedEmail: current.seedEmail,
          token: current.token,
          detail: `Sent (Gmail ID: ${sent.messageId}). Waiting ~2m before reading ${current.seedEmail}.`,
          history,
        };
        recalculateDue(ws);
      });
      console.info('[health-probe] sent', { owner, mailboxId: mailbox.id, jobId: job.id, gmailMessageId: sent.messageId, seedEmail: job.seedEmail });
      return { ok: true, gmailMessageId: sent.messageId };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const failedAt = Date.now();
      const errorMessage = `send failed: ${reason}`;
      console.error('[health-probe] send failed:', { owner, mailboxId: mailbox.id, email: mailbox.email, jobId: job.id, reason });
      await this.store.transact(owner, (ws) => {
        const current = ws.healthJobs.find((item) => item.id === job.id);
        const mbx = ws.mailboxes.find((m) => m.id === job.mailboxId);
        if (current) {
          const queuedAt = current.queuedAt || failedAt;
          const history = [
            ...(current.history || [{ stage: 'queued' as const, at: queuedAt, detail: 'Probe queued' }]),
            { stage: 'failed' as const, at: failedAt, detail: errorMessage },
          ];
          current.status = 'failed';
          current.stage = 'failed';
          current.queuedAt = queuedAt;
          current.failedAt = failedAt;
          current.checkedAt = failedAt;
          current.error = errorMessage;
          current.history = history;
          if (mbx) {
            mbx.health = {
              status: 'unhealthy',
              stage: 'failed',
              queuedAt,
              checkedAt: failedAt,
              failedAt,
              seedEmail: current.seedEmail,
              token: current.token,
              error: errorMessage,
              detail: errorMessage,
              history,
            };
          }
          if (current.isRecovery && mbx) this.extendCooldownAfterFailedRecovery(ws, mbx, current, failedAt, errorMessage);
        }
        recalculateDue(ws);
      });
      return { ok: false, error: errorMessage };
    }
  }

  async checkHealthJob(owner: string, jobId: string, lease?: string, options?: { manual?: boolean }): Promise<{ ok: boolean; placement?: string; error?: string }> {
    const workspace = await this.store.read(owner);
    const job = workspace.healthJobs.find((item) => item.id === jobId);
    if (!job) throw new Error('Health probe job not found.');
    const mailbox = workspace.mailboxes.find((m) => m.id === job.mailboxId);
    if (!mailbox) throw new Error('Health mailbox was removed.');
    const resolver = connectedTokenResolver(owner, this.store);
    try {
      const result = await (this.healthIO?.checker || new GmailSeedChecker(resolver)).checkSeedPlacement(job.seedEmail, job.id, mailbox.email, job.token);
      const placementAt = Date.now();
      const passed = result.placement === 'inbox' || result.placement === 'promotions';
      const doneAt = Date.now();
      await this.store.transact(owner, (ws) => {
        if (lease) requireLease(ws, lease);
        const current = ws.healthJobs.find((item) => item.id === job.id)!;
        const mbx = ws.mailboxes.find((m) => m.id === job.mailboxId)!;
        const history = [
          ...(current.history || []),
          { stage: result.placement, at: placementAt, detail: `Found in ${result.folderFound || result.placement}${result.seedMessageId ? ` (seed msg: ${result.seedMessageId})` : ''}` },
          { stage: passed ? ('passed' as const) : ('failed' as const), at: doneAt, detail: passed ? `Passed (${result.placement})` : 'Failed: landed in Spam' },
        ];
        current.status = passed ? 'done' : 'failed';
        current.stage = passed ? 'passed' : 'failed';
        current.placement = result.placement;
        current.seedMessageId = result.seedMessageId;
        current.placementAt = placementAt;
        current.checkedAt = doneAt;
        current.error = passed ? undefined : 'Probe landed in Spam';
        if (passed) current.passedAt = doneAt;
        else current.failedAt = doneAt;
        current.history = history;

        mbx.health = {
          status: passed ? 'healthy' : 'unhealthy',
          stage: current.stage,
          queuedAt: current.queuedAt,
          sentAt: current.sentAt,
          waitingForSeedAt: current.waitingForSeedAt,
          placementAt,
          checkedAt: doneAt,
          ...(passed ? { passedAt: doneAt } : { failedAt: doneAt, error: current.error }),
          placement: result.placement,
          gmailMessageId: current.gmailMessageId,
          seedMessageId: result.seedMessageId,
          seedEmail: current.seedEmail,
          token: current.token,
          detail: passed ? `Passed: landed in ${result.placement} (${current.seedEmail}).` : `Failed: landed in Spam (${current.seedEmail}).`,
          history,
        };
        if (passed) mbx.healthPassedAt = doneAt;
        if (current.isRecovery) {
          if (passed) this.restoreMailboxAfterRecovery(ws, mbx, current, doneAt, result.placement);
          else this.extendCooldownAfterFailedRecovery(ws, mbx, current, doneAt, 'Recovery probe landed in Spam');
        }
        recalculateDue(ws);
      });
      console.info('[health-probe] placement checked', { owner, mailboxId: mailbox.id, jobId: job.id, placement: result.placement, seedMessageId: result.seedMessageId });
      return { ok: passed, placement: result.placement };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const isApiError = err instanceof SeedLookupError && err.code === 'SEED_API_ERROR';
      const checkedAt = Date.now();
      if (isApiError) console.error('[health-probe] seed lookup failed:', { owner, mailboxId: mailbox.id, jobId: job.id, reason });
      else console.warn('[health-probe] seed not found yet:', { owner, mailboxId: mailbox.id, jobId: job.id, attempts: job.attempts + 1, reason });

      let finalError: string | undefined;
      await this.store.transact(owner, (ws) => {
        if (lease) requireLease(ws, lease);
        const current = ws.healthJobs.find((item) => item.id === job.id)!;
        const mbx = ws.mailboxes.find((m) => m.id === job.mailboxId)!;
        current.attempts++;
        current.checkedAt = checkedAt;

        if (isApiError) {
          finalError = `seed check failed: ${reason}`;
          const history = [
            ...(current.history || []),
            { stage: 'failed' as const, at: checkedAt, detail: finalError },
          ];
          current.error = finalError;
          current.history = history;
          if (options?.manual || current.attempts >= 5) {
            current.status = 'failed';
            current.stage = 'failed';
            current.failedAt = checkedAt;
            if (current.isRecovery) this.extendCooldownAfterFailedRecovery(ws, mbx, current, checkedAt, finalError);
          } else {
            current.dueAt = checkedAt + 120000;
          }
          mbx.health = {
            status: 'unhealthy',
            stage: 'failed',
            queuedAt: current.queuedAt,
            sentAt: current.sentAt,
            waitingForSeedAt: current.waitingForSeedAt,
            checkedAt,
            failedAt: checkedAt,
            gmailMessageId: current.gmailMessageId,
            seedEmail: current.seedEmail,
            token: current.token,
            error: finalError,
            detail: finalError,
            history,
          };
        } else {
          current.placement = 'not_found';
          current.placementAt = checkedAt;
          const history = [
            ...(current.history || []),
            { stage: 'not_found' as const, at: checkedAt, detail: `Not found in ${current.seedEmail} yet (check #${current.attempts})` },
          ];
          if (!options?.manual && current.attempts >= 5) {
            finalError = 'not_found: no matching seed result after 5 checks';
            history.push({ stage: 'failed', at: checkedAt, detail: finalError });
            current.status = 'failed';
            current.stage = 'failed';
            current.failedAt = checkedAt;
            current.error = finalError;
            current.history = history;
            mbx.health = {
              status: 'unhealthy',
              stage: 'failed',
              queuedAt: current.queuedAt,
              sentAt: current.sentAt,
              waitingForSeedAt: current.waitingForSeedAt,
              placementAt: checkedAt,
              checkedAt,
              failedAt: checkedAt,
              placement: 'not_found',
              gmailMessageId: current.gmailMessageId,
              seedEmail: current.seedEmail,
              token: current.token,
              error: finalError,
              detail: 'No matching seed result after retries. Click Recheck result or send a new probe.',
              history,
            };
            if (current.isRecovery) this.extendCooldownAfterFailedRecovery(ws, mbx, current, checkedAt, finalError);
          } else {
            current.status = 'waiting';
            current.stage = 'not_found';
            current.dueAt = checkedAt + 120000;
            current.error = undefined;
            current.history = history;
            mbx.health = {
              status: 'checking',
              stage: 'not_found',
              queuedAt: current.queuedAt,
              sentAt: current.sentAt,
              waitingForSeedAt: current.waitingForSeedAt,
              placementAt: checkedAt,
              checkedAt,
              placement: 'not_found',
              gmailMessageId: current.gmailMessageId,
              seedEmail: current.seedEmail,
              token: current.token,
              detail: `Not found yet in ${current.seedEmail} (check #${current.attempts}). Click Recheck result to check again.`,
              history,
            };
          }
        }
        recalculateDue(ws);
      });
      return { ok: false, placement: isApiError ? undefined : 'not_found', error: finalError };
    }
  }

  private async queueDueCooldownRecovery(owner: string, lease: string, now: number): Promise<string | undefined> {
    return this.store.transact(owner, (ws) => {
      requireLease(ws, lease);
      const mailbox = ws.mailboxes.find((m) => {
        if (m.status !== 'paused' && m.status !== 'cooldown') return false;
        if (m.healthFlaggedAt === undefined || !m.cooldownUntil || m.cooldownUntil > now) return false;
        const domain = ws.domains.find((d) => d.id === m.domainId);
        if (domain?.status === 'paused') return false;
        const hasSender = ws.connections.some((c) => c.id === m.connectionId && !c.revoked);
        const hasSeed = ws.connections.some((c) => c.role === 'seed' && !c.revoked && c.email !== m.email);
        const pendingProbe = ws.healthJobs.some((j) => j.mailboxId === m.id && ['queued', 'sending', 'waiting'].includes(j.status));
        return hasSender && hasSeed && !pendingProbe;
      });
      if (!mailbox) return undefined;
      const seed = ws.connections.find((c) => c.role === 'seed' && !c.revoked && c.email !== mailbox.email)!;
      const id = randomUUID();
      const history = [{ stage: 'queued' as const, at: now, detail: `Cooldown expired; auto-recovery probe queued to ${seed.email}` }];
      mailbox.status = 'cooldown';
      mailbox.cooldownRecoveryJobId = id;
      ws.healthJobs.push({
        id, mailboxId: mailbox.id, seedEmail: seed.email, token: `recovery-${id}`,
        attempts: 0, status: 'queued', isRecovery: true, stage: 'queued', queuedAt: now, dueAt: now, history,
      });
      mailbox.health = {
        status: 'checking', stage: 'queued', queuedAt: now, seedEmail: seed.email, token: `recovery-${id}`,
        detail: `Cooldown ended; running automatic recovery probe to ${seed.email}...`, history,
      };
      recalculateDue(ws, now);
      return id;
    });
  }

  private restoreMailboxAfterRecovery(ws: Workspace, mbx: Workspace['mailboxes'][number], job: HealthJob, now: number, placement: string) {
    mbx.status = 'active';
    mbx.dailyCap = BLAST_CONFIG.RESUME_DAILY_CAP_INITIAL;
    mbx.healthSentBaseline = mbx.totalSent;
    mbx.healthBounceBaseline = mbx.bouncesCount;
    mbx.healthFlaggedAt = undefined;
    mbx.recentSeedPlacements = [];
    mbx.bounceRate = 0;
    mbx.consecutiveErrors = 0;
    mbx.cooldownUntil = undefined;
    mbx.cooldownRecoveryJobId = undefined;
    mbx.pauseReason = undefined;
    mbx.pausedAt = undefined;
    const reason = `Auto-recovery probe passed (${placement}); returned to service at ${mbx.dailyCap}/day`;
    mbx.pauseHistory = [...(mbx.pauseHistory || []), { at: now, reason, status: 'active' }].slice(-25);
    for (const saved of Object.values(ws.campaigns)) {
      if (saved.state.simulationMode) continue;
      if (['running', 'alert_paused'].includes(saved.state.campaign.status)) {
        const idx = saved.state.mailboxes.findIndex((m) => m.id === mbx.id);
        if (idx !== -1) {
          saved.state.mailboxes[idx] = { ...mbx };
        }
        saved.state.events.unshift({
          id: randomUUID(), campaignId: saved.state.campaign.id, timestamp: now, level: 'success',
          title: 'Mailbox Auto-Recovered', description: `${mbx.email}: ${reason}.`, mailboxId: mbx.id, domainId: mbx.domainId,
        });
        const hasUncertainAttempt = Object.values(ws.attempts).some(
          (attempt) => attempt.campaignId === saved.state.campaign.id && ['unknown', 'dispatching'].includes(attempt.status),
        );
        const hasSendingRecipient = saved.state.recipients.some((r) => r.status === 'sending');
        const hasPendingRecipient = saved.state.recipients.some((r) => r.status === 'pending');
        const holdReason = saved.state.campaign.rootCauseHint || '';
        const blockedByReview = /uncertain|suppression|transport failed|delayed signals/i.test(holdReason);
        if (
          saved.state.campaign.status === 'alert_paused' &&
          !ws.killSwitch &&
          !hasUncertainAttempt &&
          !hasSendingRecipient &&
          !saved.state.delayedSignalMailboxes.length &&
          !blockedByReview &&
          hasPendingRecipient
        ) {
          saved.state.campaign.status = 'running';
          saved.state.campaign.rootCauseHint = undefined;
          saved.state.campaign.updatedAt = now;
          saved.state.events.unshift({
            id: randomUUID(), campaignId: saved.state.campaign.id, timestamp: now, level: 'info',
            title: 'Campaign Auto-Resumed',
            description: `${mbx.email} passed cooldown recovery; campaign resumed safely at ${mbx.dailyCap}/day.`,
            mailboxId: mbx.id, domainId: mbx.domainId,
          });
        }
      }
    }
    console.info('[cooldown-recovery] mailbox restored:', { mailboxId: mbx.id, jobId: job.id, dailyCap: mbx.dailyCap, placement });
  }

  private extendCooldownAfterFailedRecovery(ws: Workspace, mbx: Workspace['mailboxes'][number], job: HealthJob, now: number, reason: string) {
    const nextCooldown = now + BLAST_CONFIG.COOLDOWN_EXTEND_HOURS * 3600000;
    mbx.status = 'cooldown';
    mbx.cooldownUntil = nextCooldown;
    mbx.cooldownRecoveryJobId = undefined;
    mbx.pauseReason = `Recovery probe failed (${reason}); cooldown extended by ${BLAST_CONFIG.COOLDOWN_EXTEND_HOURS}h`;
    mbx.pauseHistory = [...(mbx.pauseHistory || []), { at: now, reason: mbx.pauseReason, status: 'cooldown', cooldownUntil: nextCooldown }].slice(-25);
    for (const saved of Object.values(ws.campaigns)) {
      if (saved.state.simulationMode) continue;
      if (['running', 'alert_paused'].includes(saved.state.campaign.status)) {
        saved.state.events.unshift({
          id: randomUUID(), campaignId: saved.state.campaign.id, timestamp: now, level: 'warn',
          title: 'Recovery Probe Failed (Cooldown Extended)', description: `${mbx.email}: ${mbx.pauseReason}.`, mailboxId: mbx.id, domainId: mbx.domainId,
        });
      }
    }
    console.warn('[cooldown-recovery] failed; cooldown extended:', { mailboxId: mbx.id, jobId: job.id, nextCooldown, reason });
  }

  private async health(owner: string, lease: string, _workspace: Workspace, job: HealthJob) {
    if (job.status === 'queued') {
      await this.sendHealthJob(owner, job.id, lease);
      return;
    }
    await this.checkHealthJob(owner, job.id, lease);
  }
}
