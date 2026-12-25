import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { requireOwner, localMode } from '@/lib/server/auth';
import { workspaceStore } from '@/lib/server/store';
import { publicWorkspace } from '@/lib/server/model';
import { checkDomain, newDomain } from '@/lib/server/domains';
import { googleConfigured } from '@/lib/server/google';
import { deleteMailbox, type DeleteMailboxResult } from '@/lib/server/mailboxes';
import { enqueueOwner } from '@/lib/server/queue';
import { recalculateDue } from '@/lib/server/schedule';
import { failure } from '@/lib/server/responses';
import { reconcileDeliveries } from '@/lib/server/recovery';
import { BackgroundWorker, clearStaleHealthJobs } from '@/lib/server/worker';
import { BLAST_CONFIG } from '@/lib/config/blastConfig';
export const runtime = 'nodejs';
export const maxDuration = 30;
export async function GET(request: NextRequest) {
  try {
    const owner = await requireOwner(request);
    const store = workspaceStore();
    let workspace = await store.read(owner);
    const now = Date.now();
    const hasStale = workspace.healthJobs.some((job) => {
      if (!['queued', 'sending', 'waiting'].includes(job.status)) return false;
      const refAt = job.checkedAt || job.waitingForSeedAt || job.sentAt || job.queuedAt || job.dueAt || 0;
      return now - refAt > BLAST_CONFIG.STALE_HEALTH_PROBE_MS;
    });
    if (hasStale) {
      await store.transact(owner, (ws) => { clearStaleHealthJobs(ws, Date.now()); });
      workspace = await store.read(owner);
    }
    return NextResponse.json({ ...publicWorkspace(workspace), setup: { storage: localMode() ? 'local' : 'firestore', googleConfigured: googleConfigured(),
      liveEnabled: process.env.BLAST_PROVIDER_MODE === 'live', queueConfigured: Boolean(process.env.BLAST_TASKS_QUEUE), localWorker: localMode() } });
  } catch (error) { return failure(error); }
}
export async function POST(request: NextRequest) {
  try {
    const owner = await requireOwner(request); const store = workspaceStore(); const body = await request.json();
    let createdHealthJobId: string | undefined;
    let recheckJobId: string | undefined;
    let deletedMailboxResult: DeleteMailboxResult | undefined;
    if (body.action === 'review-deliveries') {
      const result = await reconcileDeliveries(owner, store);
      await enqueueOwner(owner, store).catch((err) => console.warn('[workspace] enqueueOwner failed after review:', err));
      return NextResponse.json(result);
    }
    if (body.action === 'verify-domain') {
      const snapshot = await store.read(owner); const domain = snapshot.domains.find((d) => d.id === body.id); if (!domain) throw new Error('Domain not found.');
      const dns = await checkDomain(domain);
      await store.transact(owner, (workspace) => { const current = workspace.domains.find((d) => d.id === body.id)!; current.dns = dns; current.verifiedAt = dns.issues.length ? undefined : Date.now(); });
    } else await store.transact(owner, (workspace) => {
      if (body.action === 'add-domain') {
        const domain = newDomain(body.name);
        if (workspace.domains.some((d) => d.name === domain.name)) throw new Error('This domain is already added.');
        workspace.domains.push(domain);
      } else if (body.action === 'domain-settings') {
        const domain = workspace.domains.find((d) => d.id === body.id); if (!domain) throw new Error('Domain not found.');
        if (typeof body.dkimSelector !== 'string' || !/^[a-zA-Z0-9_-]{1,63}$/.test(body.dkimSelector)) throw new Error('Enter a valid DKIM selector.');
        const selectorChanged = domain.dkimSelector !== body.dkimSelector;
        domain.dkimSelector = body.dkimSelector;
        const maxBudget = Math.max(
          BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MIN,
          Math.min(BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX, Number(body.maxDailyBudget) || domain.maxDailyBudget || BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX),
        );
        domain.maxDailyBudget = maxBudget;
        domain.dailyBudget = Math.max(
          BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MIN,
          Math.min(maxBudget, Number(body.dailyBudget) || BLAST_CONFIG.DOMAIN_DAILY_BUDGET_DEFAULT),
        );
        if (typeof body.autoAdjustBudget === 'boolean') domain.autoAdjustBudget = body.autoAdjustBudget;
        if (selectorChanged) { domain.verifiedAt = undefined; domain.dns = undefined; }
      } else if (body.action === 'health') {
        const mailbox = workspace.mailboxes.find((m) => m.id === body.id); if (!mailbox) throw new Error('Mailbox not found.');
        const domain = workspace.domains.find((d) => d.id === mailbox.domainId);
        if (!domain?.verifiedAt || !domain.dns || domain.dns.issues.length || Date.now() - domain.dns.checkedAt > 86400000) throw new Error('Pass fresh domain ownership and DNS checks first.');
        if (Math.max(mailbox.cooldownUntil || 0, domain.cooldownUntil || 0) > Date.now()) throw new Error('Wait for mailbox/domain cooldown before a recovery test.');
        if (Object.values(workspace.attempts).some((attempt) => attempt.mailboxId === mailbox.id && ['unknown', 'dispatching'].includes(attempt.status))) throw new Error('An uncertain delivery needs review before a new health test.');
        const now = Date.now();
        // Automatically mark any health job older than 10 minutes without a result as failed/stale.
        clearStaleHealthJobs(workspace, now, mailbox.id, false);
        // Supersede any stale un-sent queued jobs or already-checked waiting jobs so the user is never stuck.
        for (const existing of workspace.healthJobs) {
          if (existing.mailboxId !== mailbox.id) continue;
          if (existing.status === 'waiting' && !existing.checkedAt && existing.dueAt > now) {
            throw new Error(`A probe was already sent (${existing.gmailMessageId || existing.id}). Wait until ${new Date(existing.dueAt).toLocaleTimeString()} or click Recheck result.`);
          }
          if (['queued', 'sending', 'waiting'].includes(existing.status)) {
            existing.status = 'failed';
            existing.stage = 'failed';
            existing.failedAt = now;
            existing.error = 'Superseded by a new health probe';
            existing.history = [...(existing.history || []), { stage: 'failed', at: now, detail: existing.error }];
          }
        }
        const seed = workspace.connections.find((c) => c.role === 'seed' && !c.revoked && c.email !== mailbox.email);
        if (!seed) throw new Error('Connect a separate seed inbox you own first.');
        const id = randomUUID();
        createdHealthJobId = id;
        const history = [{ stage: 'queued' as const, at: now, detail: `Queued probe to ${seed.email}` }];
        workspace.healthJobs.push({
          id, mailboxId: mailbox.id, seedEmail: seed.email, token: `health-${id}`, attempts: 0,
          status: 'queued', stage: 'queued', queuedAt: now, dueAt: now, history,
        });
        mailbox.health = {
          status: 'checking', stage: 'queued', queuedAt: now, seedEmail: seed.email, token: `health-${id}`,
          detail: `Queued probe to ${seed.email}; sending now...`, history,
        };
      } else if (body.action === 'recheck-health') {
        const mailbox = workspace.mailboxes.find((m) => m.id === body.id); if (!mailbox) throw new Error('Mailbox not found.');
        const job = [...workspace.healthJobs].reverse().find((item) => item.mailboxId === mailbox.id && Boolean(item.sentAt || item.gmailMessageId || item.status === 'waiting'));
        if (!job) throw new Error('No sent probe exists for this mailbox yet. Click Send health probe first.');
        recheckJobId = job.id;
      } else if (body.action === 'clear-health') {
        const mailbox = workspace.mailboxes.find((m) => m.id === body.id); if (!mailbox) throw new Error('Mailbox not found.');
        clearStaleHealthJobs(workspace, Date.now(), mailbox.id, true);
      } else if (body.action === 'mailbox-status') {
        const mailbox = workspace.mailboxes.find((m) => m.id === body.id); if (!mailbox) throw new Error('Mailbox not found.');
        const domain = workspace.domains.find((d) => d.id === mailbox.domainId);
        if (!['active', 'spare', 'paused'].includes(body.status)) throw new Error('Invalid mailbox status.');
        if (body.status !== 'paused') {
          const placementOk = mailbox.health?.placement === 'inbox' || mailbox.health?.placement === 'promotions';
          if (domain?.status === 'paused' || mailbox.health?.status !== 'healthy' || !placementOk || Date.now() - (mailbox.health.checkedAt || 0) > 3600000
            || (mailbox.cooldownUntil && (Date.now() < mailbox.cooldownUntil || (mailbox.healthPassedAt || 0) < mailbox.cooldownUntil))) throw new Error('Activate requires a fresh probe result in Inbox or Promotions (after any cooldown).');
          if (mailbox.healthFlaggedAt) { mailbox.dailyCap = 8; mailbox.healthFlaggedAt = undefined; mailbox.healthSentBaseline = mailbox.totalSent; mailbox.healthBounceBaseline = mailbox.bouncesCount; mailbox.recentSeedPlacements = []; }
        }
        mailbox.status = body.status; mailbox.lastControlAt = Date.now();
      } else if (body.action === 'mailbox-cap') {
        const mailbox = workspace.mailboxes.find((m) => m.id === body.id); if (!mailbox) throw new Error('Mailbox not found.');
        const domain = workspace.domains.find((d) => d.id === mailbox.domainId);
        const maxAllowed = Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, domain?.dailyBudget || BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP);
        const nextCap = Math.floor(Number(body.dailyCap));
        if (!Number.isFinite(nextCap) || nextCap < 1) throw new Error(`Enter a valid daily limit (1–${BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP}).`);
        mailbox.dailyCap = Math.min(maxAllowed, nextCap);
        mailbox.lastControlAt = Date.now();
      } else if (body.action === 'disconnect') {
        const connection = workspace.connections.find((c) => c.id === body.id); if (!connection) throw new Error('Connection not found.');
        connection.revoked = true; connection.refreshToken = '';
        for (const mailbox of workspace.mailboxes) if (mailbox.connectionId === connection.id) { mailbox.status = 'paused'; mailbox.health = { status: 'unchecked' }; }
      } else if (body.action === 'delete-mailbox') {
        deletedMailboxResult = deleteMailbox(workspace, {
          id: typeof body.id === 'string' ? body.id : undefined,
          connectionId: typeof body.connectionId === 'string' ? body.connectionId : undefined,
        });
      } else throw new Error('Unknown workspace action.');
      recalculateDue(workspace);
    });

    const worker = new BackgroundWorker(store);
    let probeResult: { ok: boolean; gmailMessageId?: string; placement?: string; error?: string } | undefined;
    if (createdHealthJobId) {
      probeResult = await worker.sendHealthJob(owner, createdHealthJobId);
    } else if (recheckJobId) {
      probeResult = await worker.checkHealthJob(owner, recheckJobId, undefined, { manual: true });
    }

    let queueWarning: string | undefined;
    try {
      await enqueueOwner(owner, store);
    } catch (queueError) {
      const reason = queueError instanceof Error ? queueError.message : String(queueError);
      console.warn('[workspace] Cloud Tasks enqueue warning:', reason);
      queueWarning = `Background queue unavailable (${reason}). Click Recheck result after ~2 minutes.`;
    }

    return NextResponse.json({ ...publicWorkspace(await store.read(owner)), probeResult, queueWarning, deletedMailboxResult });
  } catch (error) {
    console.error('[workspace] POST error:', error);
    return failure(error);
  }
}
