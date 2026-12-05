import { NextRequest, NextResponse } from 'next/server';
import { requireOwner } from '@/lib/server/auth';
import { finishGoogleConnection } from '@/lib/server/google';
import { workspaceStore } from '@/lib/server/store';
export const runtime = 'nodejs';
export async function GET(request: NextRequest) {
  try { return await finishGoogleConnection(request, await requireOwner(request), workspaceStore()); }
  catch (error) {
    const reason = error instanceof Error ? error.message : 'Google connection failed.';
    console.error('[google/callback] OAuth connection failed:', reason);
    const dest = new URL('/domains', process.env.NEXT_PUBLIC_APP_URL || request.url);
    dest.searchParams.set('connectionError', '1');
    dest.searchParams.set('connectionMessage', reason);
    const response = NextResponse.redirect(dest);
    response.cookies.delete('mailflow_oauth');
    return response;
  }
}
