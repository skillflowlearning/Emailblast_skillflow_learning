import { NextRequest, NextResponse } from 'next/server';
import { unseal } from '@/lib/server/secrets';
import { workspaceStore } from '@/lib/server/store';

export const runtime = 'nodejs';
const PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token') || '';
  if (token) {
    try {
      const data = await unseal<{ owner: string; campaignId: string; recipientId: string; expires: number }>(token);
      if (data.owner && data.campaignId && data.recipientId && data.expires > Date.now()) {
        await workspaceStore().transact(data.owner, (ws) => {
          const recipient = ws.campaigns[data.campaignId]?.state.recipients.find((r) => r.id === data.recipientId);
          if (recipient && !recipient.openedAt) recipient.openedAt = Date.now();
        });
      }
    } catch {
      // Invalid or expired tracking token; still return pixel cleanly.
    }
  }
  return new NextResponse(PIXEL_GIF, {
    status: 200,
    headers: {
      'Content-Type': 'image/gif',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    },
  });
}
