'use client';
import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { api, getSession } from '@/lib/client/api';
import type { DomainRecord, MailboxRecord, ProbeHistoryEntry, ProbeStage } from '@/lib/server/model';
import { BLAST_CONFIG } from '@/lib/config/blastConfig';
import { getWorkspaceResumeSummary } from '@/lib/services/resumeStatus';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

interface PublicHealthJob {
  id: string;
  mailboxId: string;
  seedEmail?: string;
  status: string;
  stage?: ProbeStage;
  dueAt: number;
  attempts?: number;
  queuedAt?: number;
  sentAt?: number;
  waitingForSeedAt?: number;
  checkedAt?: number;
  placementAt?: number;
  passedAt?: number;
  failedAt?: number;
  gmailMessageId?: string;
  seedMessageId?: string;
  placement?: string;
  error?: string;
  history?: ProbeHistoryEntry[];
}

interface Setup {
  domains: DomainRecord[]; mailboxes: MailboxRecord[];
  connections: { id: string; email: string; role: string; revoked?: boolean; authError?: string; authErrorAt?: number }[];
  killSwitch?: boolean;
  workerHeartbeat?: number;
  uncertainDeliveries: { id: string; mailboxId: string; startedAt: number }[];
  healthJobs?: PublicHealthJob[];
  setup: { storage: string; googleConfigured: boolean; liveEnabled: boolean; queueConfigured: boolean; localWorker: boolean };
}

function isInvalidAuthError(message?: string): boolean {
  if (!message) return false;
  return /invalid_grant|invalid_client|unauthorized_client|deleted_client|authorization expired|reconnect this google|token has been expired|revoked|did not give a new login token/i.test(message);
}

type ActionResponse = Setup & {
  probeResult?: { ok: boolean; gmailMessageId?: string; placement?: string; error?: string };
  queueWarning?: string;
  deletedMailboxResult?: { deletedEmail: string; role: 'sender' | 'seed'; movedRecipients: number; pausedCampaigns: number };
};

const STAGE_LABEL: Record<string, string> = {
  queued: 'queued',
  sent: 'sent',
  waiting_for_seed: 'waiting_for_seed',
  inbox: 'inbox',
  promotions: 'promotions',
  spam: 'spam',
  not_found: 'not_found',
  passed: 'passed',
  failed: 'failed',
};

export default function DomainsPage() {
  const [workspace, setWorkspace] = useState<Setup>(); const [name, setName] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const [autoRechecked, setAutoRechecked] = useState<Record<string, boolean>>({});
  const [deleteTarget, setDeleteTarget] = useState<{ id?: string; connectionId?: string; email: string } | null>(null);
  const load = () => api<Setup>('/api/workspace').then(setWorkspace).catch((error) => setError(error.message));
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    if (query.has('connectionError')) {
      const msg = query.get('connectionMessage');
      setError(msg || 'Google connection was not completed. Check OAuth setup, permissions, and add the sending domain first.');
    }
    if (query.has('connected')) setNotice('Google account connected. Run the DNS and seed health checks before activating it.');
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, []);

  const action = async (body: { action: string; [key: string]: unknown }) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await api<ActionResponse>('/api/workspace', body);
      await load();
      if (res.probeResult?.error) {
        setError(res.probeResult.error);
      } else if (body.action === 'health') {
        setNotice(`Probe sent (Gmail ID: ${res.probeResult?.gmailMessageId || 'recorded'}). Waiting ~2 minutes before reading seed placement.${res.queueWarning ? ` ${res.queueWarning}` : ''}`);
      } else if (body.action === 'recheck-health') {
        const placement = res.probeResult?.placement;
        if (placement === 'inbox' || placement === 'promotions') {
          setNotice(`Health probe passed: landed in ${placement.toUpperCase()}. You can now activate this mailbox.`);
        } else if (placement === 'spam') {
          setError('Health probe failed: landed in SPAM. Activation remains disabled.');
        } else if (placement === 'not_found') {
          setNotice('Probe not found in seed inbox yet. Wait a moment and click Recheck result again.');
        } else {
          setNotice('Seed recheck completed.');
        }
      } else if (body.action === 'clear-health') {
        setNotice('Stuck probe cleared. You can send a new health probe now.');
      } else if (body.action === 'delete-mailbox') {
        const info = res.deletedMailboxResult;
        const details: string[] = [];
        if (info?.movedRecipients) details.push(`Moved ${info.movedRecipients} pending recipient(s) to other healthy mailboxes.`);
        if (info?.pausedCampaigns) details.push(`Paused ${info.pausedCampaigns} campaign(s) because no other healthy mailbox was available.`);
        setNotice(`Deleted ${info?.deletedEmail || 'mailbox'}. Sent history and reports stayed.${details.length ? ` ${details.join(' ')}` : ''}`);
      } else {
        setNotice('Saved.');
      }
    } catch (err) {
      setError((err as Error).message);
      await load().catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  // Automatically run one seed recheck when a waiting_for_seed job reaches its 2-minute dueAt while page is open.
  useEffect(() => {
    if (!workspace?.healthJobs?.length || busy) return;
    const dueJob = workspace.healthJobs.find(
      (job) => job.status === 'waiting' && job.stage === 'waiting_for_seed' && job.dueAt <= Date.now() && !autoRechecked[job.id],
    );
    if (!dueJob) return;
    setAutoRechecked((prev) => ({ ...prev, [dueJob.id]: true }));
    void action({ action: 'recheck-health', id: dueJob.mailboxId });
  }, [workspace, busy, autoRechecked]);

  const connect = async (role: string, loginHint?: string) => {
    await getSession();
    const params = new URLSearchParams({ role });
    if (loginHint) params.set('login_hint', loginHint);
    window.location.href = `/api/google/connect?${params.toString()}`;
  };
  return <div className="max-w-4xl mx-auto space-y-6 pb-12">
    <div><h1 className="text-3xl font-bold">Domains & Google Workspace</h1><p className="text-gray-500 mt-2">Verify your sending domains, connect mailboxes, and check their health before live sending.</p></div>
    {error && <div role="alert" className="p-4 rounded-xl bg-red-50 text-red-700">{error}</div>}
    {notice && <p role="status" className="text-sm text-green-700">{notice}</p>}
    {!!workspace?.uncertainDeliveries?.length && <div className="p-4 rounded-xl bg-amber-50 space-y-2 text-sm">
      <p>{workspace.uncertainDeliveries.length} delivery result(s) are uncertain after interruption. Sending is held to prevent duplicates.</p>
      <p>Check Gmail Sent for the saved message ID. A missing result stays held and is never automatically retried.</p>
      <Button disabled={busy} variant="outline" onClick={async () => { setBusy(true); setError(''); try { const result = await api<{ confirmed: number; remaining: number }>('/api/workspace', { action: 'review-deliveries' }); setNotice(`${result.confirmed} confirmed sent; ${result.remaining} still held for review.`); await load(); } catch (error) { setError((error as Error).message); } finally { setBusy(false); } }}>Check uncertain deliveries</Button>
    </div>}
    {workspace && <div className="p-4 bg-blue-50 border rounded-xl text-sm space-y-1">
      <p>Storage: <strong>{workspace.setup.storage === 'local' ? 'saved locally on this computer' : 'Firestore'}</strong></p>
      <p>Google connection: {workspace.setup.googleConfigured ? 'configured' : 'setup needed'}. Live sending: {workspace.setup.liveEnabled ? 'enabled' : 'disabled'}.</p>
      <p>Worker: {workspace.workerHeartbeat && Date.now() - workspace.workerHeartbeat < 30000 ? 'recently active' : 'start/configure the background worker'}.</p>
      <a href="/setup" className="underline font-medium">Follow the setup steps</a>
    </div>}
    <Card><CardHeader><CardTitle>1. Add sending domains</CardTitle></CardHeader><CardContent className="space-y-4">
      <p className="text-sm text-gray-500">One verified domain is enough to send. Adding a second registered domain and a spare mailbox is recommended for automatic domain failover (six mailboxes on one domain share the same domain).</p>
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); action({ action: 'add-domain', name }); }}>
        <Input aria-label="Sending domain" placeholder="skillflowlearning.org" value={name} onChange={(event) => setName(event.target.value)} />
        <Button disabled={busy || !name.trim()}>Add domain</Button>
      </form>
      {workspace?.domains.map((domain) => <DomainCard key={domain.id} domain={domain} busy={busy} action={action} />)}
    </CardContent></Card>
    <Card><CardHeader><CardTitle>2. Connect Google Workspace mailboxes</CardTitle></CardHeader><CardContent className="space-y-4">
      <p className="text-sm text-gray-500">Connect each sending mailbox, plus a separate test inbox you own (called a &ldquo;seed inbox&rdquo;) that receives automatic test emails to make sure you land in Inbox instead of Spam.</p>
      <div className="flex gap-2 flex-wrap">
        <Button disabled={!workspace?.setup.googleConfigured || busy} onClick={() => connect('sender')}>Connect sending mailbox</Button>
        <Button variant="outline" disabled={!workspace?.setup.googleConfigured || busy} onClick={() => connect('seed')}>Connect owned seed inbox</Button>
      </div>
      {!workspace?.setup.googleConfigured && <p className="text-sm text-amber-700">Complete Google OAuth setup first. Credentials are configured on the server, never pasted here.</p>}
      {workspace?.connections.filter((connection) => !connection.revoked).map((connection) => <div key={connection.id} className="flex flex-wrap items-center justify-between border rounded-xl p-3 text-sm gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span>{connection.email}</span>
            <Badge variant="outline">{connection.role}</Badge>
            {connection.authError && <Badge variant="destructive">reconnect needed</Badge>}
          </div>
          {connection.authError && <p className="text-xs text-red-700 font-mono">{connection.authError}</p>}
        </div>
        <div className="flex items-center gap-2">
          {connection.authError && (
            <Button size="sm" variant="outline" disabled={!workspace?.setup.googleConfigured || busy} onClick={() => connect(connection.role, connection.email)}>Reconnect</Button>
          )}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => action({ action: 'disconnect', id: connection.id })}>Disconnect</Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => setDeleteTarget({ id: connection.email, connectionId: connection.id, email: connection.email })}
          >
            Delete mailbox
          </Button>
        </div>
      </div>)}
    </CardContent></Card>
    <Card><CardHeader><CardTitle>3. Health checks & spare mailbox</CardTitle></CardHeader><CardContent className="space-y-4">
      <p className="text-sm text-gray-500">Before activating a mailbox, we send one quick check email (&ldquo;health probe&rdquo;) to your test inbox to verify it lands in Inbox or Promotions (not Spam). You can also keep one healthy mailbox as a Spare backup.</p>
      {(() => {
        if (!workspace?.mailboxes.length) {
          return <p className="text-sm text-gray-400">Connect your sending mailboxes to see their health here.</p>;
        }
        const resumeSummary = getWorkspaceResumeSummary(
          {
            domains: workspace.domains,
            mailboxes: workspace.mailboxes,
            connections: workspace.connections,
            killSwitch: workspace.killSwitch,
            healthJobs: workspace.healthJobs,
          },
          undefined,
          Date.now(),
        );
        return (
          <>
            {resumeSummary.allPausedOrWaiting && resumeSummary.summaryText && (
              <div role="status" className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs sm:text-sm text-amber-900 space-y-1">
                <p className="font-semibold">{resumeSummary.summaryText}</p>
                {resumeSummary.actionsRequired.length > 0 && (
                  <ul className="list-disc pl-5 text-xs text-amber-800 space-y-0.5">
                    {resumeSummary.actionsRequired.map((item) => <li key={item}>{item}</li>)}
                  </ul>
                )}
              </div>
            )}
            {workspace.mailboxes.map((mailbox) => {
              const mbxResume = resumeSummary.byMailboxId[mailbox.id];
        const latestJob = [...(workspace.healthJobs || [])].reverse().find((j) => j.mailboxId === mailbox.id);
        const stage = mailbox.health?.stage || latestJob?.stage || mailbox.health?.status || 'unchecked';
        const placement = mailbox.health?.placement || latestJob?.placement;
        const canActivate = mailbox.health?.status === 'healthy' && (placement === 'inbox' || placement === 'promotions');
        const hasSentProbe = Boolean(mailbox.health?.sentAt || mailbox.health?.gmailMessageId || latestJob?.sentAt || latestJob?.gmailMessageId);
        const probeError = mailbox.health?.error || latestJob?.error;
        const history = mailbox.health?.history || latestJob?.history || [];
        const gmailMessageId = mailbox.health?.gmailMessageId || latestJob?.gmailMessageId;
        const seedMessageId = mailbox.health?.seedMessageId || latestJob?.seedMessageId;
        const seedEmail = mailbox.health?.seedEmail || latestJob?.seedEmail;
        const isStuck = ['queued', 'sending', 'waiting'].includes(latestJob?.status || '') || mailbox.health?.status === 'checking';
        const connection = workspace.connections.find((c) => !c.revoked && (c.id === mailbox.connectionId || c.email.toLowerCase() === mailbox.email.toLowerCase()));
        const authInvalid = !connection || Boolean(connection.authError) || isInvalidAuthError(probeError) || isInvalidAuthError(mailbox.pauseReason) || isInvalidAuthError(mailbox.health?.detail);
        const authErrorDetail = connection?.authError || (isInvalidAuthError(probeError) ? probeError : undefined);
        return (
          <div key={mailbox.id} className="p-4 border rounded-xl space-y-3">
            <div className="flex flex-wrap gap-2 items-center">
              <strong>{mailbox.email}</strong>
              <Badge variant="outline">{mailbox.status}</Badge>
              <Badge variant="outline">cap: {mailbox.sentToday}/{mailbox.dailyCap}/day</Badge>
              <Badge variant={mailbox.health?.status === 'healthy' ? 'success' : mailbox.health?.status === 'unhealthy' ? 'destructive' : 'secondary'}>
                {STAGE_LABEL[stage] || stage}
              </Badge>
              {placement && (
                <Badge variant={placement === 'spam' ? 'destructive' : placement === 'not_found' ? 'secondary' : 'success'}>
                  placement: {placement}
                </Badge>
              )}
            </div>
            {authInvalid && (
              <div role="alert" className="text-sm text-red-800 bg-red-50 border border-red-200 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-medium">Google login for this mailbox expired or was removed. Click Reconnect.</p>
                  {authErrorDetail && <p className="text-xs text-red-700 mt-0.5 font-mono">{authErrorDetail}</p>}
                </div>
                <Button size="sm" disabled={!workspace?.setup.googleConfigured || busy} onClick={() => connect('sender', mailbox.email)}>Reconnect</Button>
              </div>
            )}
            {mailbox.pauseReason && (
              <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                Auto-paused: {mailbox.pauseReason}{mailbox.pausedAt ? ` (${new Date(mailbox.pausedAt).toLocaleString()})` : ''}
              </p>
            )}
            <p className="text-sm text-gray-600">{mailbox.health?.detail || 'A health probe is required before activation.'}</p>
            {probeError && (
              <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2" role="alert">
                {probeError}
              </p>
            )}
            {(gmailMessageId || seedEmail) && (
              <div className="text-xs text-gray-500 font-mono space-y-0.5">
                {seedEmail && <p>Seed inbox: {seedEmail}</p>}
                {gmailMessageId && <p>Sent Gmail message ID: {gmailMessageId}</p>}
                {seedMessageId && <p>Seed Gmail message ID: {seedMessageId}</p>}
              </div>
            )}
            {!!history.length && (
              <div className="bg-gray-50 rounded-lg p-2.5 text-xs space-y-1">
                <p className="font-semibold text-gray-700">Probe timeline</p>
                {history.map((entry, idx) => (
                  <div key={`${entry.stage}-${entry.at}-${idx}`} className="flex flex-wrap justify-between gap-2 text-gray-600">
                    <span><strong>{STAGE_LABEL[entry.stage] || entry.stage}</strong>{entry.detail ? ` — ${entry.detail}` : ''}</span>
                    <span className="font-mono text-[11px]">{new Date(entry.at).toLocaleString()}</span>
                  </div>
                ))}
              </div>
            )}
            {mailbox.cooldownUntil && mailbox.cooldownUntil > Date.now() && <p className="text-sm text-amber-700">Cooldown until {new Date(mailbox.cooldownUntil).toLocaleString()}</p>}
            {mbxResume && !mbxResume.isSendingNow && (
              <p className="text-xs sm:text-sm text-gray-700 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                <strong>Sending status:</strong> {mbxResume.statusText}
                {mbxResume.nextTimeIst && mbxResume.relativeText
                  ? ` (${mbxResume.nextTimeIst} · ${mbxResume.relativeText})`
                  : ''}
              </p>
            )}
            <div className="flex gap-2 flex-wrap">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => action({ action: 'health', id: mailbox.id })}>Send health probe</Button>
              <Button size="sm" variant="outline" disabled={busy || !hasSentProbe} onClick={() => action({ action: 'recheck-health', id: mailbox.id })}>Recheck result</Button>
              {isStuck && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => action({ action: 'clear-health', id: mailbox.id })}>Clear stuck probe</Button>
              )}
              <Button size="sm" disabled={busy || !canActivate} onClick={() => action({ action: 'mailbox-status', id: mailbox.id, status: 'active' })}>Activate</Button>
              <Button size="sm" variant="outline" disabled={busy || !canActivate} onClick={() => action({ action: 'mailbox-status', id: mailbox.id, status: 'spare' })}>Keep as spare</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => action({ action: 'mailbox-status', id: mailbox.id, status: 'paused' })}>Pause</Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => setDeleteTarget({ id: mailbox.id, connectionId: mailbox.connectionId, email: mailbox.email })}
              >
                Delete mailbox
              </Button>
            </div>
          </div>
        );
      })}
          </>
        );
      })()}
    </CardContent></Card>
    <Dialog.Root open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open && !busy) setDeleteTarget(null); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-[60] w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-white dark:bg-gray-900 p-6 shadow-xl border space-y-4">
          <Dialog.Title className="text-lg font-semibold">
            Delete {deleteTarget?.email}?
          </Dialog.Title>
          <Dialog.Description className="text-sm text-gray-600 dark:text-gray-300">
            This removes this mailbox and its saved Google login. Sent history and reports stay.
          </Dialog.Description>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                if (!deleteTarget) return;
                const target = deleteTarget;
                setDeleteTarget(null);
                await action({ action: 'delete-mailbox', id: target.id, connectionId: target.connectionId });
              }}
            >
              Delete mailbox
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </div>;
}
function DomainCard({ domain, busy, action }: { domain: DomainRecord; busy: boolean; action: (body: { action: string; [key: string]: unknown }) => Promise<void> }) {
  const [selector, setSelector] = useState(domain.dkimSelector);
  const [budget, setBudget] = useState(String(domain.dailyBudget));
  const [maxBudget, setMaxBudget] = useState(String(domain.maxDailyBudget || BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX));
  const [autoAdjust, setAutoAdjust] = useState(domain.autoAdjustBudget !== false);
  useEffect(() => {
    setSelector(domain.dkimSelector);
    setBudget(String(domain.dailyBudget));
    setMaxBudget(String(domain.maxDailyBudget || BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX));
    setAutoAdjust(domain.autoAdjustBudget !== false);
  }, [domain.dkimSelector, domain.dailyBudget, domain.maxDailyBudget, domain.autoAdjustBudget]);
  return <div className="border rounded-xl p-4 space-y-3">
    <div className="flex items-center gap-2"><strong>{domain.name}</strong><Badge variant={domain.verifiedAt ? 'success' : 'secondary'}>{domain.verifiedAt ? 'DNS verified' : 'setup needed'}</Badge></div>
    <p className="text-sm text-gray-500">Add this TXT record at your domain provider:</p>
    <div className="bg-gray-50 p-3 rounded-lg text-xs break-all font-mono">Name: _mailflow-verify<br />Value: mailflow={domain.verificationToken}</div>
    <p className="text-xs text-gray-500">Also configure Google Workspace MX, SPF, DKIM and DMARC. DNS verification checks records; it is not an inbox-placement guarantee.</p>
    <div className="flex gap-3 flex-wrap items-center text-sm">
      <label>DKIM selector <Input className="w-32 inline-flex ml-2" aria-label={`DKIM selector for ${domain.name}`} value={selector} onChange={(event) => setSelector(event.target.value)} /></label>
      <label>Domain daily budget <Input className="w-24 inline-flex ml-2" type="number" min={BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MIN} max={BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX} aria-label={`Daily budget for ${domain.name}`} value={budget} onChange={(event) => setBudget(event.target.value)} /></label>
      <label>Max budget <Input className="w-24 inline-flex ml-2" type="number" min={BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MIN} max={BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX} aria-label={`Max budget for ${domain.name}`} value={maxBudget} onChange={(event) => setMaxBudget(event.target.value)} /></label>
      <label className="inline-flex items-center gap-1.5 text-xs"><input type="checkbox" checked={autoAdjust} onChange={(e) => setAutoAdjust(e.target.checked)} /> Auto-adjust within max</label>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => action({ action: 'domain-settings', id: domain.id, dkimSelector: selector, dailyBudget: budget, maxDailyBudget: maxBudget, autoAdjustBudget: autoAdjust })}>Save limits</Button>
      <Button size="sm" disabled={busy} onClick={() => action({ action: 'verify-domain', id: domain.id })}>Check DNS</Button>
    </div>
    {domain.dns && <div className="text-sm"><p>Ownership {domain.dns.ownership ? '✓' : '✗'} · MX {domain.dns.mx ? '✓' : '✗'} · SPF {domain.dns.spf ? '✓' : '✗'} · DKIM {domain.dns.dkim ? '✓' : '✗'} · DMARC {domain.dns.dmarc ? '✓' : '✗'}</p>{domain.dns.issues.map((issue) => <p key={issue} className="text-amber-700">{issue}</p>)}</div>}
  </div>;
}
