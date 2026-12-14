import { NextRequest, NextResponse } from 'next/server';
import { requireOwner } from '@/lib/server/auth';
import { uploadEmailImage } from '@/lib/server/imageUpload';
import { failure } from '@/lib/server/responses';

export const runtime = 'nodejs';
export const maxDuration = 30;

export async function POST(request: NextRequest) {
  try {
    const owner = await requireOwner(request);
    const formData = await request.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'Choose an image file to upload.' }, { status: 400 });
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await uploadEmailImage(owner, {
      name: file.name,
      type: file.type,
      size: file.size,
      bytes,
    });
    return NextResponse.json(result);
  } catch (error) {
    return failure(error);
  }
}
