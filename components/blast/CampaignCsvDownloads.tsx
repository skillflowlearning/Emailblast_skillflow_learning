'use client';
import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { getSession } from '@/lib/client/api';
import type { CampaignExportFilter } from '@/lib/services/campaignExport';

interface CampaignCsvDownloadsProps {
  campaignId: string;
  notSentCount: number;
  sentCount: number;
  failedCount: number;
  unsubscribedCount: number;
  totalCount?: number;
  compact?: boolean;
}

const OTHER_DOWNLOAD_OPTIONS: { value: CampaignExportFilter; label: string }[] = [
  { value: 'sent', label: 'Sent' },
  { value: 'failed', label: 'Failed or bounced' },
  { value: 'unsubscribed', label: 'Unsubscribed or suppressed' },
  { value: 'all', label: 'All recipients with status' },
];

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = /filename="([^"]+)"/i.exec(header);
  return match?.[1] || fallback;
}

export default function CampaignCsvDownloads({
  campaignId,
  notSentCount,
  sentCount,
  failedCount,
  unsubscribedCount,
  totalCount,
  compact = false,
}: CampaignCsvDownloadsProps) {
  const [downloading, setDownloading] = useState<CampaignExportFilter | null>(null);
  const [downloadError, setDownloadError] = useState('');

  const total =
    totalCount && totalCount > 0
      ? totalCount
      : Math.max(1, notSentCount + sentCount + failedCount + unsubscribedCount);
  const progressPercent = Math.min(100, Math.round((sentCount / total) * 100));

  const triggerDownload = async (filter: CampaignExportFilter) => {
    setDownloadError('');
    setDownloading(filter);
    try {
      const session = await getSession();
      if (!session.authenticated) {
        throw new Error('Sign in with Google to download campaign reports.');
      }
      const response = await fetch(
        `/api/campaigns/${encodeURIComponent(campaignId)}/export?filter=${encodeURIComponent(filter)}`,
        { credentials: 'same-origin', cache: 'no-store' },
      );
      if (!response.ok) {
        const maybeJson = await response.json().catch(() => ({}));
        throw new Error((maybeJson as { error?: string }).error || 'Could not download CSV.');
      }
      const blob = await response.blob();
      const filename = filenameFromDisposition(
        response.headers.get('content-disposition'),
        `campaign-${filter}.csv`,
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', filename);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloading(null);
    }
  };

  return (
    <div className={compact ? 'space-y-2' : 'space-y-3'}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-gray-600 dark:text-gray-300">
        <span>
          Not sent yet: <strong className="text-gray-900 dark:text-white">{notSentCount.toLocaleString()}</strong>
        </span>
        <span>
          Sent: <strong className="text-gray-900 dark:text-white">{sentCount.toLocaleString()}</strong>
        </span>
        <span>
          Failed or bounced: <strong className="text-red-600 dark:text-red-400">{failedCount.toLocaleString()}</strong>
        </span>
        <span>
          Unsubscribed: <strong className="text-gray-900 dark:text-white">{unsubscribedCount.toLocaleString()}</strong>
        </span>
      </div>

      <div className="flex items-center gap-2 max-w-md">
        <Progress value={progressPercent} className="h-1.5 flex-1 rounded-full" />
        <span className="text-[11px] font-medium text-gray-500 tabular-nums">{progressPercent}%</span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={downloading !== null}
          onClick={() => triggerDownload('not_sent')}
          className="rounded-xl text-xs gap-1.5"
        >
          <Download className="w-3.5 h-3.5" />
          {downloading === 'not_sent' ? 'Preparing CSV...' : 'Download not-sent-yet list (CSV)'}
        </Button>

        <select
          aria-label="Other recipient CSV downloads"
          value=""
          disabled={downloading !== null}
          onChange={(e) => {
            const val = e.target.value as CampaignExportFilter;
            if (val) void triggerDownload(val);
          }}
          className="h-9 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 text-xs font-medium text-gray-700 dark:text-gray-200 focus:outline-none disabled:opacity-50"
        >
          <option value="" disabled>
            {downloading && downloading !== 'not_sent' ? 'Downloading...' : 'Other downloads...'}
          </option>
          {OTHER_DOWNLOAD_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {downloadError && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {downloadError}
        </p>
      )}
    </div>
  );
}
