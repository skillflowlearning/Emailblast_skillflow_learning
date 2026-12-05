import { NextRequest, NextResponse } from 'next/server';
import { unseal } from '@/lib/server/secrets';
import { workspaceStore } from '@/lib/server/store';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token') || '';
  try {
    const data = await unseal<{ owner: string; campaignId: string; recipientId: string; url: string; expires: number }>(token);
    if (!data.owner || !data.campaignId || !data.recipientId || data.expires < Date.now()) {
      return NextResponse.json({ error: 'Invalid or expired link.' }, { status: 400 });
    }
    const destination = new URL(data.url);
    if (!['http:', 'https:'].includes(destination.protocol)) {
      return NextResponse.json({ error: 'Unsupported redirect target.' }, { status: 400 });
    }
    await workspaceStore().transact(data.owner, (ws) => {
      const recipient = ws.campaigns[data.campaignId]?.state.recipients.find((r) => r.id === data.recipientId);
      if (recipient) {
        if (!recipient.clickedAt) recipient.clickedAt = Date.now();
        if (!recipient.openedAt) recipient.openedAt = Date.now();
      }
    });
    return NextResponse.redirect(destination.href);
  } catch {
    return NextResponse.json({ error: 'Invalid or expired link.' }, { status: 400 });
  }
}
