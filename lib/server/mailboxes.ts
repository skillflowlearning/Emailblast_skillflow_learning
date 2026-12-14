import { randomUUID } from 'node:crypto';
import { BLAST_CONFIG } from '../config/blastConfig';
import { sendingDate } from '../services/blastEngine';
import { mailboxSentTodayCount } from '../services/emailFormatting';
import type { BlastMailbox } from '../types/blast';
import type { MailboxRecord, Workspace } from './model';
import { recalculateDue } from './schedule';

export interface DeleteMailboxResult {
  deletedEmail: string;
  role: 'sender' | 'seed';
  movedRecipients: number;
  pausedCampaigns: number;
}

function isHealthyWorkspaceMailbox(workspace: Workspace, mailbox: MailboxRecord, now: number): boolean {
  const domain = workspace.domains.find((d) => d.id === mailbox.domainId);
  const hasConn = workspace.connections.some(
    (c) => c.id === mailbox.connectionId && !c.revoked && !c.authError,
  );
  const notOnCooldown = !mailbox.cooldownUntil || mailbox.cooldownUntil <= now;
  return (
    (mailbox.status === 'active' || mailbox.status === 'spare') &&
    mailbox.health?.status === 'healthy' &&
    domain?.status !== 'paused' &&
    hasConn &&
    notOnCooldown
  );
}

export function deleteMailbox(
  workspace: Workspace,
  params: { id?: string; connectionId?: string },
  now = Date.now(),
): DeleteMailboxResult {
  const rawId = typeof params.id === 'string' ? params.id.trim() : '';
  const rawConnId = typeof params.connectionId === 'string' ? params.connectionId.trim() : '';

  let connection = rawConnId
    ? workspace.connections.find((c) => c.id === rawConnId)
    : undefined;
  if (!connection && rawId) {
    connection = workspace.connections.find(
      (c) =>
        c.id === rawId ||
        (c.email.toLowerCase() === rawId.toLowerCase() && c.role === 'sender'),
    );
  }

  let mailbox = rawId
    ? workspace.mailboxes.find(
        (m) => m.id.toLowerCase() === rawId.toLowerCase() || m.email.toLowerCase() === rawId.toLowerCase(),
      )
    : undefined;
  if (!mailbox && connection?.role === 'sender') {
    mailbox = workspace.mailboxes.find(
      (m) =>
        m.connectionId === connection!.id ||
        m.email.toLowerCase() === connection!.email.toLowerCase(),
    );
  }

  if (!mailbox && !connection) {
    throw new Error('Mailbox not found.');
  }

  // Deleting a seed connection removes only that seed connection record.
  if (!mailbox && connection?.role === 'seed') {
    workspace.connections = workspace.connections.filter((c) => c.id !== connection!.id);
    recalculateDue(workspace, now);
    return {
      deletedEmail: connection.email,
      role: 'seed',
      movedRecipients: 0,
      pausedCampaigns: 0,
    };
  }

  const targetEmail = (mailbox?.email || connection!.email).toLowerCase();
  const targetMailboxId = mailbox?.id || targetEmail;

  // Remove ONLY this mailbox's stored token, mailbox record, health state, and probe jobs.
  workspace.connections = workspace.connections.filter(
    (c) =>
      c.id !== connection?.id &&
      c.id !== mailbox?.connectionId &&
      !(c.email.toLowerCase() === targetEmail && c.role === 'sender'),
  );
  workspace.mailboxes = workspace.mailboxes.filter(
    (m) => m.id !== targetMailboxId && m.email.toLowerCase() !== targetEmail,
  );
  workspace.healthJobs = workspace.healthJobs.filter(
    (job) => job.mailboxId !== targetMailboxId && job.mailboxId.toLowerCase() !== targetEmail,
  );

  let totalMovedRecipients = 0;
  let pausedCampaigns = 0;

  for (const saved of Object.values(workspace.campaigns)) {
    const state = saved.state;
    if (state.simulationMode) continue;

    // Keep historical campaign mailbox snapshot marked paused so reports stay intact.
    state.mailboxes = state.mailboxes.map((m) => {
      if (m.id === targetMailboxId || m.email.toLowerCase() === targetEmail) {
        return { ...m, status: 'paused', pauseReason: 'Mailbox deleted' };
      }
      const canonical = workspace.mailboxes.find((w) => w.id === m.id);
      return canonical ? { ...canonical } : { ...m, status: 'paused' };
    });

    if (!['running', 'scheduled'].includes(state.campaign.status)) {
      continue;
    }

    const orphanedRecipients = state.recipients.filter(
      (r) =>
        r.status === 'pending' &&
        !r.sentAt &&
        (r.mailboxId === targetMailboxId || r.mailboxId?.toLowerCase() === targetEmail),
    );
    if (orphanedRecipients.length === 0) {
      continue;
    }

    // Include any healthy workspace mailboxes not yet in this campaign's snapshot.
    const healthyWorkspaceMailboxes = workspace.mailboxes.filter((w) =>
      isHealthyWorkspaceMailbox(workspace, w, now),
    );
    for (const hw of healthyWorkspaceMailboxes) {
      if (!state.mailboxes.some((m) => m.id === hw.id)) {
        state.mailboxes.push({ ...hw });
      }
      const wsDomain = workspace.domains.find((d) => d.id === hw.domainId);
      if (wsDomain && !state.domains.some((d) => d.id === wsDomain.id)) {
        state.domains.push({ ...wsDomain });
      }
    }

    const healthyIds = new Set(healthyWorkspaceMailboxes.map((w) => w.id));
    const healthyActive = state.mailboxes.filter(
      (m) => healthyIds.has(m.id) && m.status === 'active',
    );
    const healthySpares = state.mailboxes.filter(
      (m) => healthyIds.has(m.id) && m.status === 'spare',
    );

    if (healthyActive.length === 0 && healthySpares.length === 0) {
      state.campaign.status = 'alert_paused';
      state.campaign.rootCauseHint = `Mailbox ${targetEmail} was deleted and no other healthy mailbox is available. Connect and activate a healthy mailbox before resuming.`;
      state.campaign.updatedAt = now;
      state.events.unshift({
        id: randomUUID(),
        campaignId: state.campaign.id,
        timestamp: now,
        level: 'warn',
        title: 'Campaign Paused (Mailbox Deleted)',
        description: `${targetEmail} was deleted with ${orphanedRecipients.length} pending recipient(s). No other healthy mailbox is available, so sending was paused safely.`,
      });
      state.events = state.events.slice(0, 500);
      saved.controlVersion++;
      pausedCampaigns++;
      continue;
    }

    const today = sendingDate(state.campaign, now);
    const isFutureScheduled =
      state.campaign.status === 'scheduled' &&
      Boolean(state.campaign.scheduledAt) &&
      sendingDate(state.campaign, state.campaign.scheduledAt!) !== today;

    const freeSlots = new Map<string, number>();
    const computeFree = (m: BlastMailbox) => {
      const cap = Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, Math.max(1, m.dailyCap || 1));
      const usedToday = isFutureScheduled ? 0 : mailboxSentTodayCount(m, today);
      const reserved = state.recipients.filter(
        (r) => r.status === 'pending' && !r.sentAt && r.mailboxId === m.id,
      ).length;
      return Math.max(0, cap - usedToday - reserved);
    };

    const pool: BlastMailbox[] = [...healthyActive];
    for (const m of pool) {
      freeSlots.set(m.id, computeFree(m));
    }

    // Activate healthy spare(s) if active mailboxes do not cover all pending recipients.
    let currentFreeSum = pool.reduce((sum, m) => sum + (freeSlots.get(m.id) || 0), 0);
    for (const spare of healthySpares) {
      if (currentFreeSum >= orphanedRecipients.length && pool.length > 0) break;
      const spareFree = computeFree(spare);
      if (spareFree <= 0 && pool.length > 0) continue;
      spare.status = 'active';
      const canonicalSpare = workspace.mailboxes.find((w) => w.id === spare.id);
      if (canonicalSpare) {
        canonicalSpare.status = 'active';
        canonicalSpare.lastControlAt = now;
      }
      pool.push(spare);
      freeSlots.set(spare.id, spareFree);
      currentFreeSum += spareFree;
      state.events.unshift({
        id: randomUUID(),
        campaignId: state.campaign.id,
        timestamp: now,
        level: 'success',
        title: 'Spare Mailbox Activated',
        description: `${spare.email} activated to take over pending recipients after ${targetEmail} was deleted.`,
        mailboxId: spare.id,
        domainId: spare.domainId,
      });
    }

    let movedThisCampaign = 0;
    let rrIndex = 0;
    for (const recipient of orphanedRecipients) {
      let chosen: BlastMailbox | undefined;
      for (let offset = 0; offset < pool.length; offset++) {
        const candidate = pool[(rrIndex + offset) % pool.length];
        if ((freeSlots.get(candidate.id) || 0) > 0) {
          chosen = candidate;
          rrIndex = (rrIndex + offset + 1) % pool.length;
          break;
        }
      }
      if (!chosen) break;
      recipient.mailboxId = chosen.id;
      recipient.leaseExpiresAt = undefined;
      recipient.leaseWorkerId = undefined;
      freeSlots.set(chosen.id, freeSlots.get(chosen.id)! - 1);
      movedThisCampaign++;
      totalMovedRecipients++;
    }

    for (const m of state.mailboxes) {
      m.assignedRecipientCount = state.recipients.filter(
        (r) => r.status === 'pending' && r.mailboxId === m.id,
      ).length;
    }
    state.campaign.pendingCount = state.recipients.filter(
      (r) => r.status === 'pending' || r.status === 'sending',
    ).length;
    state.campaign.updatedAt = now;

    if (movedThisCampaign > 0) {
      state.events.unshift({
        id: randomUUID(),
        campaignId: state.campaign.id,
        timestamp: now,
        level: 'info',
        title: 'Pending Recipients Moved',
        description: `Moved ${movedThisCampaign} pending recipient(s) from deleted mailbox ${targetEmail} to other healthy mailboxes (respecting daily caps).`,
      });
    }

    const remainingUnassigned = orphanedRecipients.length - movedThisCampaign;
    if (remainingUnassigned > 0) {
      state.campaign.status = 'alert_paused';
      state.campaign.rootCauseHint =
        movedThisCampaign === 0
          ? `Mailbox ${targetEmail} was deleted and remaining healthy mailboxes have no remaining daily capacity today. Campaign paused safely until capacity resets.`
          : `Mailbox ${targetEmail} was deleted. Moved ${movedThisCampaign} pending recipient(s); ${remainingUnassigned} exceed remaining daily mailbox caps and sending paused safely.`;
      state.events.unshift({
        id: randomUUID(),
        campaignId: state.campaign.id,
        timestamp: now,
        level: 'warn',
        title: 'Campaign Paused (Daily Capacity Reached)',
        description: state.campaign.rootCauseHint,
      });
      pausedCampaigns++;
    }

    state.events = state.events.slice(0, 500);
    saved.controlVersion++;
  }

  recalculateDue(workspace, now);
  return {
    deletedEmail: targetEmail,
    role: 'sender',
    movedRecipients: totalMovedRecipients,
    pausedCampaigns,
  };
}
