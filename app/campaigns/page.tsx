'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { Campaign } from '@/lib/types/blast';
import { api } from '@/lib/client/api';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import CampaignCsvDownloads from '@/components/blast/CampaignCsvDownloads';

type CampaignListItem = Campaign & { unsubscribedCount?: number };

export default function CampaignsPage() {
  const [campaigns, setCampaigns] = useState<CampaignListItem[]>([]); const [error, setError] = useState('');
  useEffect(() => { const load = () => api<{ campaigns: CampaignListItem[] }>('/api/campaigns').then((result) => setCampaigns(result.campaigns)).catch((error) => setError(error.message)); load(); const timer = setInterval(load, 5000); return () => clearInterval(timer); }, []);
  return <div className="max-w-4xl mx-auto space-y-5"><div className="flex justify-between items-center"><h1 className="text-3xl font-bold">Saved campaigns</h1><Button asChild><Link href="/app/blast">New campaign</Link></Button></div>
    <p className="text-gray-500">Your campaigns keep running safely on the server even when you close this page.</p>
    {error && <p role="alert" className="text-red-600">{error}</p>}
    {!campaigns.length && <Card><CardContent className="pt-6">No campaigns yet. Click &ldquo;New campaign&rdquo; to send an email blast from your connected mailboxes.</CardContent></Card>}
    {campaigns.map((campaign) => <Card key={campaign.id}><CardContent className="pt-6 space-y-4">
      <div className="flex flex-wrap justify-between items-center gap-3">
        <div>
          <h2 className="font-semibold">{campaign.name}</h2>
          <p className="text-sm text-gray-500">{campaign.subject}</p>
          <p className="text-xs text-gray-400 mt-2">{campaign.sentCount} sent · {campaign.pendingCount} waiting</p>
        </div>
        <div className="flex gap-2 items-center">
          <Badge variant="outline">{campaign.status === 'running' ? 'Sending' : campaign.status === 'alert_paused' ? 'Paused for safety' : campaign.status.replace('_', ' ')}</Badge>
          <Button variant="outline" asChild><Link href={`/app/blast?campaign=${encodeURIComponent(campaign.id)}`}>Open campaign</Link></Button>
        </div>
      </div>
      <div className="pt-3 border-t border-gray-100 dark:border-gray-800">
        <CampaignCsvDownloads
          campaignId={campaign.id}
          notSentCount={campaign.pendingCount}
          sentCount={campaign.sentCount}
          failedCount={campaign.bouncedCount}
          unsubscribedCount={campaign.unsubscribedCount ?? campaign.skippedCount}
          totalCount={campaign.totalRecipients}
          compact
        />
      </div>
    </CardContent></Card>)}
  </div>;
}
