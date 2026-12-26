'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { BarChart3, CheckCircle2, Mail, ShieldAlert, Activity } from 'lucide-react';
import { api } from '@/lib/client/api';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import CampaignCsvDownloads from '@/components/blast/CampaignCsvDownloads';

interface CampaignReportItem {
  id: string;
  name: string;
  subject: string;
  status: string;
  providerMode: string;
  createdAt: number;
  completedAt?: number;
  totalRecipients: number;
  sent: number;
  delivered: number;
  bounced: number;
  opened: number;
  clicked: number;
  unsubscribed: number;
  suppressedOrUnsubscribed?: number;
  skipped: number;
  pending: number;
}

interface MailboxReportItem {
  id: string;
  email: string;
  status: string;
  dailyCap: number;
  sentToday: number;
  totalSent: number;
  bouncesCount: number;
  bounceRate: number;
  complaintsCount: number;
  recentSeedPlacements: string[];
  health?: {
    status: string;
    stage?: string;
    placement?: string;
    checkedAt?: number;
    error?: string;
    detail?: string;
  };
  pauseReason?: string;
  pausedAt?: number;
  cooldownUntil?: number;
  pauseHistory: { at: number; reason: string; status: string; cooldownUntil?: number }[];
}

interface ReportsPayload {
  summary: {
    sent: number;
    delivered: number;
    bounced: number;
    opened: number;
    clicked: number;
    unsubscribed: number;
    skipped: number;
    pending: number;
  };
  campaigns: CampaignReportItem[];
  mailboxes: MailboxReportItem[];
  suppressionCount: number;
}

export default function ReportsPage() {
  const [data, setData] = useState<ReportsPayload>();
  const [error, setError] = useState('');

  useEffect(() => {
    const load = () =>
      api<ReportsPayload>('/api/reports')
        .then(setData)
        .catch((err) => setError(err.message));
    load();
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, []);

  const s = data?.summary;
  const kpis = [
    { label: 'Sent', value: s?.sent ?? 0 },
    { label: 'Delivered', value: s?.delivered ?? 0 },
    { label: 'Bounced', value: s?.bounced ?? 0 },
    { label: 'Opened', value: s?.opened ?? 0 },
    { label: 'Clicked', value: s?.clicked ?? 0 },
    { label: 'Unsubscribed', value: s?.unsubscribed ?? 0 },
  ];

  return (
    <div className="max-w-5xl mx-auto space-y-8 pb-12">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-900 dark:text-white mb-1">Campaign Reports</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Real-time delivery, engagement, suppression ({data?.suppressionCount ?? 0} suppressed), and per-mailbox health &amp; pause history.
          </p>
        </div>
        <Link href="/campaigns" className="text-sm underline font-medium">
          View saved campaigns
        </Link>
      </div>

      {error && (
        <div role="alert" className="p-4 rounded-xl bg-red-50 text-red-700 text-sm">
          {error}
        </div>
      )}

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
        {kpis.map((stat) => (
          <Card key={stat.label}>
            <CardContent className="pt-5 pb-5">
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">{stat.label}</p>
              <p className="text-2xl font-bold text-gray-900 dark:text-white">{stat.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Per-Campaign Breakdown */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <BarChart3 className="w-4 h-4 text-gray-400" /> Campaign Performance
          </CardTitle>
          <CardDescription className="text-xs">
            Delivered = accepted by Gmail without bouncing. Opens, link clicks, and unsubscribes update automatically.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!data?.campaigns.length ? (
            <div className="text-center py-8">
              <Mail className="w-8 h-8 text-gray-300 mx-auto mb-2" />
              <p className="text-sm font-semibold text-gray-700 dark:text-gray-300">No campaign data yet</p>
              <p className="text-xs text-gray-500 mt-1">Start a campaign to see live delivery and engagement metrics here.</p>
            </div>
          ) : (
            <div className="space-y-6">
              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left border-collapse">
                  <thead>
                    <tr className="border-b text-xs text-gray-500">
                      <th className="py-2 pr-3">Campaign</th>
                      <th className="py-2 px-2">Status</th>
                      <th className="py-2 px-2">Mode</th>
                      <th className="py-2 px-2 text-right">Sent</th>
                      <th className="py-2 px-2 text-right">Delivered</th>
                      <th className="py-2 px-2 text-right">Bounced</th>
                      <th className="py-2 px-2 text-right">Opened</th>
                      <th className="py-2 px-2 text-right">Clicked</th>
                      <th className="py-2 pl-2 text-right">Unsubscribed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {data.campaigns.map((c) => (
                      <tr key={c.id} className="text-xs">
                        <td className="py-3 pr-3">
                          <Link href={`/app/blast?campaign=${encodeURIComponent(c.id)}`} className="font-semibold underline">
                            {c.name}
                          </Link>
                          <p className="text-gray-400 truncate max-w-[220px]">{c.subject}</p>
                        </td>
                        <td className="py-3 px-2">
                          <Badge variant="outline" className="capitalize">
                            {c.status.replace('_', ' ')}
                          </Badge>
                        </td>
                        <td className="py-3 px-2 capitalize">{c.providerMode}</td>
                        <td className="py-3 px-2 text-right font-mono">{c.sent}</td>
                        <td className="py-3 px-2 text-right font-mono">{c.delivered}</td>
                        <td className="py-3 px-2 text-right font-mono text-red-600">{c.bounced}</td>
                        <td className="py-3 px-2 text-right font-mono">{c.opened}</td>
                        <td className="py-3 px-2 text-right font-mono">{c.clicked}</td>
                        <td className="py-3 pl-2 text-right font-mono">{c.unsubscribed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="space-y-3 pt-2 border-t">
                <p className="text-xs font-semibold text-gray-600 dark:text-gray-300">
                  Recipient Lists &amp; CSV Downloads
                </p>
                {data.campaigns.map((c) => (
                  <div key={`dl-${c.id}`} className="p-3.5 rounded-xl border space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Link href={`/app/blast?campaign=${encodeURIComponent(c.id)}`} className="text-sm font-semibold underline">
                        {c.name}
                      </Link>
                      <Badge variant="outline" className="capitalize text-xs">
                        {c.status.replace('_', ' ')}
                      </Badge>
                    </div>
                    <CampaignCsvDownloads
                      campaignId={c.id}
                      notSentCount={c.pending}
                      sentCount={c.delivered}
                      failedCount={c.bounced}
                      unsubscribedCount={c.suppressedOrUnsubscribed ?? c.unsubscribed}
                      totalCount={c.totalRecipients}
                      compact
                    />
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Per-Mailbox Health & Pause History */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Activity className="w-4 h-4 text-gray-400" /> Per-Mailbox Health &amp; Pause History
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {!data?.mailboxes.length ? (
            <div className="text-center py-8">
              <CheckCircle2 className="w-8 h-8 text-gray-300 mx-auto mb-2" />
              <p className="text-sm text-gray-500">No mailboxes connected yet.</p>
            </div>
          ) : (
            data.mailboxes.map((m) => (
              <div key={m.id} className="p-4 border rounded-xl space-y-2.5 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{m.email}</strong>
                    <Badge variant={m.status === 'active' ? 'success' : m.status === 'spare' ? 'secondary' : 'destructive'}>
                      {m.status}
                    </Badge>
                    <Badge variant={m.health?.status === 'healthy' ? 'success' : m.health?.status === 'unhealthy' ? 'destructive' : 'secondary'}>
                      health: {m.health?.stage || m.health?.status || 'unchecked'}
                    </Badge>
                    {m.health?.placement && <Badge variant="outline">placement: {m.health.placement}</Badge>}
                  </div>
                  <span className="text-xs text-gray-500 font-mono">
                    {m.sentToday}/{m.dailyCap} today · {m.totalSent} total · {m.bounceRate}% bounce
                  </span>
                </div>

                {m.pauseReason && (
                  <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2">
                    <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                    <div>
                      <strong>Active pause reason:</strong> {m.pauseReason}
                      {m.pausedAt && <span> · Paused at {new Date(m.pausedAt).toLocaleString()}</span>}
                      {m.cooldownUntil && m.cooldownUntil > Date.now() && (
                        <span> · Cooldown until {new Date(m.cooldownUntil).toLocaleString()}</span>
                      )}
                    </div>
                  </div>
                )}

                {!!m.pauseHistory.length ? (
                  <div className="bg-gray-50 dark:bg-gray-800/50 rounded-lg p-3 space-y-1 text-xs">
                    <p className="font-semibold text-gray-700 dark:text-gray-300">Pause &amp; Recovery History</p>
                    {[...m.pauseHistory].reverse().map((entry, idx) => (
                      <div key={`${entry.at}-${idx}`} className="flex flex-wrap justify-between gap-2 text-gray-600 dark:text-gray-400">
                        <span>
                          <strong className="capitalize">{entry.status}</strong> — {entry.reason}
                        </span>
                        <span className="font-mono text-[11px]">{new Date(entry.at).toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-gray-400">No pause or cooldown events recorded.</p>
                )}
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
