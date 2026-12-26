import { NextRequest, NextResponse } from 'next/server';
import { requireOwner } from '@/lib/server/auth';
import { workspaceStore } from '@/lib/server/store';
import { campaignState } from '@/lib/server/campaigns';
import { failure } from '@/lib/server/responses';
import {
  buildSafeExportFilename,
  createCampaignCsvStream,
  parseExportFilter,
  type CampaignExportFilter,
} from '@/lib/services/campaignExport';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

type Context = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: Context) {
  try {
    const owner = await requireOwner(request);
    const { id } = await context.params;
    let filter: CampaignExportFilter;
    try {
      filter = parseExportFilter(request.nextUrl.searchParams.get('filter'));
    } catch {
      return NextResponse.json({ error: 'Invalid export filter.' }, { status: 400 });
    }

    const workspace = await workspaceStore().read(owner);
    if (!workspace.campaigns[id]) {
      return NextResponse.json({ error: 'Campaign not found.' }, { status: 404 });
    }

    const state = campaignState(workspace, id);
    const stream = createCampaignCsvStream(state, workspace, filter, Date.now());
    const filename = buildSafeExportFilename(state.campaign.name, filter);

    return new NextResponse(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return failure(error);
  }
}
