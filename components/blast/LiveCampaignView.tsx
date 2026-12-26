'use client';
import { useState, useEffect } from 'react';
import Link from 'next/link';
import {
  Play,
  Pause,
  RotateCcw,
  AlertTriangle,
  CheckCircle2,
  AlertCircle,
  Clock,
  ShieldAlert,
  ChevronDown,
  ChevronUp,
  BarChart3,
  Mail,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import {
  Campaign,
  Recipient,
  BlastDomain,
  BlastMailbox,
} from '@/lib/types/blast';
import { BLAST_CONFIG } from '@/lib/config/blastConfig';
import { EngineState, inSendingWindow, sendingDate } from '@/lib/services/blastEngine';
import { mailboxSentTodayCount } from '@/lib/services/emailFormatting';
import {
  getWorkspaceResumeSummary,
  type ResumeConnectionLike,
} from '@/lib/services/resumeStatus';
import { computeRecipientCounts } from '@/lib/services/campaignExport';
import CampaignCsvDownloads from '@/components/blast/CampaignCsvDownloads';
import { api } from '@/lib/client/api';

interface LiveCampaignViewProps {
  savedCampaignId?: string;
  initialEngineState?: EngineState;
  initialCampaign: Campaign;
  initialRecipients: Recipient[];
  initialDomains: BlastDomain[];
  initialMailboxes: BlastMailbox[];
  onReset: () => void;
}

function statusLabel(status: Campaign['status']): { label: string; variant: 'success' | 'secondary' | 'destructive' | 'warning' } {
  switch (status) {
    case 'running':
      return { label: 'Sending', variant: 'success' };
    case 'scheduled':
      return { label: 'Scheduled', variant: 'secondary' };
    case 'completed':
      return { label: 'Completed', variant: 'secondary' };
    case 'alert_paused':
      return { label: 'Paused for safety', variant: 'destructive' };
    case 'paused':
      return { label: 'Paused', variant: 'warning' };
    default:
      return { label: status.replace('_', ' '), variant: 'secondary' };
  }
}

function plainPauseReason(mailbox: BlastMailbox): string {
  if (mailbox.pauseReason) return mailbox.pauseReason;
  if (mailbox.status === 'cooldown') return 'Temporarily resting after a delivery check issue.';
  return 'Paused manually or waiting for activation on the Domains page.';
}

function computeNextBatchLabel(
  campaign: Campaign,
  mailboxes: BlastMailbox[],
  domains: BlastDomain[],
  pendingCount: number,
): string {
  const now = Date.now();
  if (campaign.status === 'completed' || pendingCount === 0) return 'All emails sent';
  if (campaign.status === 'paused') return 'Campaign paused';
  if (campaign.status === 'alert_paused') return 'Paused for safety check';
  if (campaign.status === 'scheduled' && campaign.scheduledAt && campaign.scheduledAt > now) {
    return new Date(campaign.scheduledAt).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  const today = sendingDate(campaign, now);
  const ready = mailboxes.filter(
    (m) => m.status === 'active' && domains.every((d) => d.id !== m.domainId || d.status !== 'paused'),
  );
  if (!ready.length) return 'Waiting for a healthy mailbox';

  const withCapacity = ready.filter((m) => {
    const used = mailboxSentTodayCount(m, today);
    return used < Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, m.dailyCap);
  });

  if (!withCapacity.length) {
    return `Tomorrow at ${campaign.sendingWindow.start} IST (today's limit reached)`;
  }

  if (!inSendingWindow(campaign, now)) {
    return `Next sending window (${campaign.sendingWindow.start}–${campaign.sendingWindow.end} IST)`;
  }

  const nextTimestamps = withCapacity
    .map((m) => m.signalCheckAt || m.nextSendAt || now)
    .sort((a, b) => a - b);
  const earliest = nextTimestamps[0];

  if (!earliest || earliest <= now + 15000) {
    return 'Sending next email now';
  }

  const diffMin = Math.max(1, Math.round((earliest - now) / 60000));
  const timeStr = new Date(earliest).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `In ~${diffMin} min (${timeStr})`;
}

export default function LiveCampaignView({
  initialCampaign,
  initialRecipients,
  initialDomains,
  initialMailboxes,
  onReset,
  savedCampaignId,
  initialEngineState,
}: LiveCampaignViewProps) {
  const [engineState, setEngineState] = useState<EngineState>(
    () =>
      initialEngineState || {
        campaign: initialCampaign,
        recipients: initialRecipients,
        domains: initialDomains,
        mailboxes: initialMailboxes,
        events: [],
        seedIndex: 0,
        simulationMode: false,
        simulationSpeedMultiplier: 1,
        delayedSignalMailboxes: [],
      },
  );
  const [killSwitchActive, setKillSwitchActive] = useState(false);
  const [connections, setConnections] = useState<ResumeConnectionLike[] | undefined>(undefined);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [requestError, setRequestError] = useState('');
  const [workerHeartbeat, setWorkerHeartbeat] = useState<number>();
  const [showDetails, setShowDetails] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  const { campaign, recipients, domains, mailboxes, events } = engineState;

  const serverAction = async (action: string, target?: string) => {
    if (!savedCampaignId) return;
    setRequestError('');
    setBusyAction(true);
    try {
      const result = await api<{ state: EngineState }>(`/api/campaigns/${savedCampaignId}`, { action, target });
      setEngineState(result.state);
    } catch (error) {
      setRequestError((error as Error).message);
    } finally {
      setBusyAction(false);
    }
  };

  useEffect(() => {
    if (!savedCampaignId) return;
    let cancelled = false;
    const refresh = () =>
      api<{
        state: EngineState;
        killSwitch: boolean;
        workerHeartbeat?: number;
        connections?: ResumeConnectionLike[];
      }>(
        `/api/campaigns/${savedCampaignId}`,
      )
        .then((result) => {
          if (!cancelled) {
            setEngineState(result.state);
            setKillSwitchActive(result.killSwitch);
            setWorkerHeartbeat(result.workerHeartbeat);
            setConnections(result.connections);
            setNowTick(Date.now());
          }
        })
        .catch((error) => {
          if (!cancelled) setRequestError(error.message);
        });
    refresh();
    const timer = setInterval(refresh, 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [savedCampaignId]);

  useEffect(() => {
    api<{ killSwitchActive: boolean }>('/api/blast/worker', { action: 'status' })
      .then((d) => {
        if (d.killSwitchActive) setKillSwitchActive(true);
      })
      .catch(() => {});
  }, []);

  const handleToggleKillSwitch = async () => {
    const next = !killSwitchActive;
    setBusyAction(true);
    try {
      await api('/api/blast/worker', { action: next ? 'kill' : 'unkill' });
      setKillSwitchActive(next);
      setRequestError('');
    } catch (err) {
      setRequestError((err as Error).message || 'Could not update emergency stop.');
    } finally {
      setBusyAction(false);
    }
  };

  const toggleCampaignStatus = () => {
    if (savedCampaignId) {
      void serverAction(campaign.status === 'running' || campaign.status === 'scheduled' ? 'pause' : 'resume');
    }
  };

  const recipientCounts = computeRecipientCounts(recipients);
  const totalRecipients = recipients.length;
  const sentCount = recipients.filter((r) => r.status === 'sent').length;
  const bouncedCount = recipients.filter((r) => r.status === 'bounced').length;
  const pendingCount = recipients.filter((r) => r.status === 'pending' || r.status === 'sending').length;
  const skippedCount = recipients.filter((r) => r.status === 'skipped').length;
  const progressPercent = totalRecipients > 0 ? Math.round((sentCount / totalRecipients) * 100) : 0;

  const resumeSummary = getWorkspaceResumeSummary(
    {
      domains,
      mailboxes,
      connections,
      killSwitch: killSwitchActive,
    },
    campaign,
    nowTick,
  );

  const todayDate = sendingDate(campaign, Date.now());
  const activeMailboxes = mailboxes.filter((m) => m.status === 'active');
  const pausedMailboxes = mailboxes.filter((m) => m.status === 'paused' || m.status === 'cooldown');
  const spareMailboxes = mailboxes.filter((m) => m.status === 'spare');

  const todaySentTotal = activeMailboxes.reduce(
    (s, m) => s + mailboxSentTodayCount(m, todayDate),
    0,
  );
  const todayCapacityTotal = activeMailboxes.reduce(
    (s, m) => s + Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, m.dailyCap),
    0,
  );
  const remainingTodayCapacity = Math.max(0, todayCapacityTotal - todaySentTotal);

  const nextBatchLabel = computeNextBatchLabel(campaign, mailboxes, domains, pendingCount);
  const badge = statusLabel(campaign.status);
  const isFinished = campaign.status === 'completed';

  return (
    <div className="max-w-4xl mx-auto space-y-6 pb-12">
      {requestError && (
        <div role="alert" className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-sm text-red-700 dark:text-red-300">
          {requestError}
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white tracking-tight">
              {campaign.name || 'Email Blast'}
            </h1>
            <Badge variant={badge.variant} className="px-3 py-1 text-xs">
              {campaign.status === 'running' && (
                <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse mr-1.5 inline-block" />
              )}
              {badge.label}
            </Badge>
          </div>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Subject: <span className="font-medium text-gray-800 dark:text-gray-200">&ldquo;{campaign.subject}&rdquo;</span>
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {campaign.status === 'scheduled' && savedCampaignId && (
            <Button
              variant="default"
              onClick={() => serverAction('start-now')}
              disabled={busyAction || killSwitchActive}
              className="rounded-xl gap-2"
            >
              <Play className="w-4 h-4" /> Start now
            </Button>
          )}
          {!isFinished && (
            <Button
              variant={campaign.status === 'running' || campaign.status === 'scheduled' ? 'outline' : 'default'}
              onClick={toggleCampaignStatus}
              disabled={busyAction || killSwitchActive}
              className="rounded-xl gap-2 font-medium"
            >
              {campaign.status === 'running' || campaign.status === 'scheduled' ? (
                <>
                  <Pause className="w-4 h-4 text-amber-500" /> Pause campaign
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 text-green-500" /> Resume campaign
                </>
              )}
            </Button>
          )}
          <Button variant="ghost" onClick={onReset} className="rounded-xl text-gray-500">
            <RotateCcw className="w-4 h-4 mr-1.5" /> New campaign
          </Button>
        </div>
      </div>

      {/* Saved background notice */}
      {savedCampaignId && !isFinished && (
        <div className="p-4 rounded-2xl bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/60 dark:border-blue-900/40 text-xs sm:text-sm text-blue-900 dark:text-blue-200 flex flex-wrap items-center justify-between gap-2">
          <span>
            Your campaign is saved on the server and keeps sending even if you close this tab. You can reopen it anytime from{' '}
            <Link href="/campaigns" className="underline font-medium">Campaigns</Link>.
          </span>
          {workerHeartbeat && (
            <span className="text-xs text-blue-700 dark:text-blue-300">
              Last checked: {new Date(workerHeartbeat).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
            </span>
          )}
        </div>
      )}

      {/* Emergency Stop Active Banner */}
      {killSwitchActive && (
        <div className="p-5 rounded-3xl bg-red-600 text-white flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <ShieldAlert className="w-7 h-7 shrink-0" />
            <div>
              <h3 className="font-bold text-base">All sending is stopped</h3>
              <p className="text-xs text-red-100">
                Emergency stop is active across your workspace. Resume whenever you are ready.
              </p>
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={busyAction}
            onClick={handleToggleKillSwitch}
            className="rounded-xl font-semibold bg-white text-red-700 hover:bg-red-50 shrink-0"
          >
            Allow sending again
          </Button>
        </div>
      )}

      {/* Campaign Safety Pause Alert */}
      {campaign.status === 'alert_paused' && (
        <div className="p-5 rounded-3xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h3 className="font-semibold text-sm text-red-900 dark:text-red-200">
              Campaign paused automatically to protect your email reputation
            </h3>
            <p className="text-xs text-red-700 dark:text-red-300">
              {campaign.rootCauseHint || 'A safety check paused sending. Review your mailboxes below before resuming.'}
            </p>
          </div>
        </div>
      )}

      {/* All Mailboxes Paused / Waiting Summary */}
      {resumeSummary.allPausedOrWaiting && resumeSummary.summaryText && (
        <div
          role="status"
          className="p-4 rounded-2xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 text-xs sm:text-sm text-amber-900 dark:text-amber-200 space-y-1.5"
        >
          <p className="font-semibold flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-600 shrink-0" />
            <span>{resumeSummary.summaryText}</span>
          </p>
          {resumeSummary.actionsRequired.length > 0 && (
            <ul className="list-disc pl-6 text-xs text-amber-800 dark:text-amber-300 space-y-0.5">
              {resumeSummary.actionsRequired.map((actionItem) => (
                <li key={actionItem}>{actionItem}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Paused Mailboxes & Plain-English Reasons */}
      {pausedMailboxes.length > 0 && (
        <Card className="rounded-3xl border-amber-200 dark:border-amber-900/60 bg-amber-50/40 dark:bg-amber-950/20">
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2 text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
              {pausedMailboxes.length === 1
                ? '1 mailbox is paused'
                : `${pausedMailboxes.length} mailboxes are paused`}
            </CardTitle>
            <CardDescription className="text-xs text-amber-800 dark:text-amber-300">
              Any unsent emails from a paused mailbox are automatically moved to your healthy or spare mailboxes.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {pausedMailboxes.map((mbx) => {
              const mbxResume = resumeSummary.byMailboxId[mbx.id];
              return (
                <div
                  key={mbx.id}
                  className="p-3.5 rounded-2xl bg-white dark:bg-gray-900/70 border border-amber-200/70 dark:border-amber-900/40 text-xs space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-gray-900 dark:text-white">{mbx.email}</span>
                    <Badge variant="destructive" className="text-[11px]">Paused</Badge>
                  </div>
                  <p className="text-gray-700 dark:text-gray-300">
                    <strong>Why:</strong> {plainPauseReason(mbx)}
                  </p>
                  {mbxResume && !mbxResume.isSendingNow && (
                    <p className="text-amber-800 dark:text-amber-300 font-medium">
                      {mbxResume.statusText}
                      {mbxResume.nextTimeIst && mbxResume.relativeText
                        ? ` (${mbxResume.nextTimeIst} · ${mbxResume.relativeText})`
                        : ''}
                    </p>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* Key Metrics: Sent so far, Today's count, Next batch time */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="rounded-3xl">
          <CardContent className="pt-6 space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">
              Sent so far
            </p>
            <div className="flex items-baseline justify-between">
              <span className="text-2xl font-bold text-gray-900 dark:text-white">
                {sentCount}{' '}
                <span className="text-xs text-gray-400 font-normal">of {totalRecipients}</span>
              </span>
              <span className="text-sm font-semibold text-gray-600 dark:text-gray-300">
                {progressPercent}%
              </span>
            </div>
            <Progress value={progressPercent} className="h-2 rounded-full" />
            <p className="text-xs text-gray-500 pt-1">
              {pendingCount} waiting{bouncedCount > 0 ? ` · ${bouncedCount} bounced` : ''}{skippedCount > 0 ? ` · ${skippedCount} unsubscribed/skipped` : ''}
            </p>
          </CardContent>
        </Card>

        <Card className="rounded-3xl">
          <CardContent className="pt-6 space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">
              Today&apos;s count
            </p>
            <div className="flex items-baseline justify-between">
              <span className="text-2xl font-bold text-gray-900 dark:text-white">
                {todaySentTotal}{' '}
                <span className="text-xs text-gray-400 font-normal">of {todayCapacityTotal}</span>
              </span>
              <Badge variant="outline" className="text-xs">
                {remainingTodayCapacity} left today
              </Badge>
            </div>
            <p className="text-xs text-gray-500 pt-1">
              Daily limits increase automatically as mailboxes stay healthy.
            </p>
          </CardContent>
        </Card>

        <Card className="rounded-3xl">
          <CardContent className="pt-6 space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">
              Next batch time
            </p>
            <div className="flex items-center gap-2 pt-0.5">
              <Clock className="w-5 h-5 text-gray-400 shrink-0" />
              <span className="text-base font-semibold text-gray-900 dark:text-white leading-snug">
                {nextBatchLabel}
              </span>
            </div>
            <p className="text-xs text-gray-500 pt-1">
              Sending hours: {campaign.sendingWindow.start}–{campaign.sendingWindow.end} IST
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Simple Mailbox List */}
      <Card className="rounded-3xl">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Mail className="w-4 h-4 text-gray-400" /> Mailboxes used in this campaign
              </CardTitle>
              <CardDescription className="text-xs">
                {activeMailboxes.length} active
                {spareMailboxes.length > 0 ? ` · ${spareMailboxes.length} backup spare ready` : ''}
                {pausedMailboxes.length > 0 ? ` · ${pausedMailboxes.length} paused` : ''}
              </CardDescription>
            </div>
            <Link href="/reports" className="text-xs underline font-medium flex items-center gap-1 text-gray-600 dark:text-gray-300">
              <BarChart3 className="w-3.5 h-3.5" /> View reports
            </Link>
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {mailboxes.map((mbx) => {
            const usedToday = mailboxSentTodayCount(mbx, todayDate);
            const cap = Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, mbx.dailyCap);
            const isPaused = mbx.status === 'paused' || mbx.status === 'cooldown';
            const chipVariant =
              mbx.status === 'active' ? 'success' : mbx.status === 'spare' ? 'secondary' : 'destructive';
            const chipText =
              mbx.status === 'active' ? 'Active' : mbx.status === 'spare' ? 'Spare' : 'Paused';
            const mbxResume = resumeSummary.byMailboxId[mbx.id];

            return (
              <div
                key={mbx.id}
                className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-2xl border border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-gray-800/30"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium text-sm text-gray-900 dark:text-white">{mbx.email}</span>
                    <Badge variant={chipVariant} className="text-[11px]">{chipText}</Badge>
                  </div>
                  {isPaused && mbx.pauseReason && (
                    <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">{mbx.pauseReason}</p>
                  )}
                  {mbxResume && !mbxResume.isSendingNow && (
                    <p className="text-xs text-gray-600 dark:text-gray-300 mt-1">
                      {mbxResume.statusText}
                      {mbxResume.nextTimeIst && mbxResume.relativeText
                        ? ` · ${mbxResume.nextTimeIst} (${mbxResume.relativeText})`
                        : ''}
                    </p>
                  )}
                </div>

                <div className="text-xs text-gray-600 dark:text-gray-300 font-medium">
                  {usedToday} of {cap} sent today
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* Recipient Status & CSV Exports */}
      {savedCampaignId && (
        <Card className="rounded-3xl">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Recipient status &amp; CSV downloads</CardTitle>
            <CardDescription className="text-xs">
              Download who is still waiting, already sent, bounced, or unsubscribed.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <CampaignCsvDownloads
              campaignId={savedCampaignId}
              notSentCount={recipientCounts.notSent}
              sentCount={recipientCounts.sent}
              failedCount={recipientCounts.failed}
              unsubscribedCount={recipientCounts.unsubscribed}
              totalCount={recipientCounts.total}
            />
          </CardContent>
        </Card>
      )}

      {/* Collapsible Details & Emergency Stop */}
      <Card className="rounded-3xl">
        <button
          type="button"
          onClick={() => setShowDetails(!showDetails)}
          className="w-full p-5 flex items-center justify-between text-left"
        >
          <div>
            <p className="text-sm font-semibold text-gray-900 dark:text-white">
              Activity log &amp; emergency stop
            </p>
            <p className="text-xs text-gray-500">
              See recent sending updates, health checks, or stop all sending immediately.
            </p>
          </div>
          {showDetails ? <ChevronUp className="w-4 h-4 text-gray-400" /> : <ChevronDown className="w-4 h-4 text-gray-400" />}
        </button>

        {showDetails && (
          <CardContent className="pt-0 space-y-4 border-t border-gray-100 dark:border-gray-800">
            <div className="pt-4 flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-gray-500">
                Need to stop everything right now? This pauses all campaigns across your account.
              </p>
              <Button
                size="sm"
                variant={killSwitchActive ? 'destructive' : 'outline'}
                disabled={busyAction}
                onClick={handleToggleKillSwitch}
                className="rounded-xl gap-1.5 text-xs"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                {killSwitchActive ? 'Release emergency stop' : 'Stop all sending'}
              </Button>
            </div>

            <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
              {events.length === 0 ? (
                <p className="text-xs text-gray-400 py-4 text-center">No updates recorded yet.</p>
              ) : (
                events.slice(0, 40).map((evt) => (
                  <div
                    key={evt.id}
                    className="p-3 rounded-xl bg-gray-50 dark:bg-gray-800/40 border border-gray-100 dark:border-gray-800 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-gray-900 dark:text-white flex items-center gap-1.5">
                        {evt.level === 'success' && <CheckCircle2 className="w-3.5 h-3.5 text-green-500" />}
                        {evt.level === 'warn' && <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />}
                        {evt.level === 'error' && <AlertCircle className="w-3.5 h-3.5 text-red-500" />}
                        {evt.title}
                      </span>
                      <span className="text-[11px] text-gray-400">
                        {new Date(evt.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                      </span>
                    </div>
                    <p className="text-gray-600 dark:text-gray-300">{evt.description}</p>
                  </div>
                ))
              )}
            </div>
          </CardContent>
        )}
      </Card>
    </div>
  );
}
