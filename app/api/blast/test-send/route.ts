import { NextRequest, NextResponse } from 'next/server';
import { requireOwner } from '@/lib/server/auth';
import { workspaceStore } from '@/lib/server/store';
import { failure } from '@/lib/server/responses';
import { sendTestEmails } from '@/lib/server/testSend';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  try {
    const owner = await requireOwner(request);
    const body = await request.json();
    const result = await sendTestEmails(owner, body, { store: workspaceStore() });
    return NextResponse.json(result);
  } catch (error) {
    return failure(error);
  }
}
