export const MAX_EMAIL_IMAGE_BYTES = 1024 * 1024; // 1 MB

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

const EXT_TO_MIME: Record<string, AllowedImageMimeType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const MIME_TO_EXT: Record<AllowedImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export function detectImageMimeFromBytes(bytes: Uint8Array): AllowedImageMimeType | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF87a or GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export function validateImageClientFile(file: { name: string; type?: string; size: number }): {
  ok: true;
  mimeType: AllowedImageMimeType;
  ext: string;
} | { ok: false; error: string } {
  if (!file || file.size <= 0) {
    return { ok: false, error: 'Selected image file is empty.' };
  }
  if (file.size > MAX_EMAIL_IMAGE_BYTES) {
    return { ok: false, error: 'Image must be 1 MB or smaller.' };
  }
  const normalizedType = (file.type || '').toLowerCase().trim();
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const mimeFromExt = EXT_TO_MIME[ext];

  let resolvedMime: AllowedImageMimeType | undefined;
  if (normalizedType) {
    const matched = normalizedType === 'image/jpg' ? 'image/jpeg' : normalizedType;
    if ((ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(matched)) {
      resolvedMime = matched as AllowedImageMimeType;
    } else {
      return { ok: false, error: 'Unsupported image type. Upload a PNG, JPG, GIF, or WEBP file.' };
    }
  } else if (mimeFromExt) {
    resolvedMime = mimeFromExt;
  }

  if (!resolvedMime) {
    return { ok: false, error: 'Unsupported image type. Upload a PNG, JPG, GIF, or WEBP file.' };
  }
  if (mimeFromExt && mimeFromExt !== resolvedMime) {
    return { ok: false, error: 'Image file extension does not match its content type.' };
  }

  return { ok: true, mimeType: resolvedMime, ext: MIME_TO_EXT[resolvedMime] };
}

export function validateImageUploadPayload(input: {
  name: string;
  type?: string;
  size: number;
  bytes: Uint8Array;
}): { ok: true; mimeType: AllowedImageMimeType; ext: string } | { ok: false; error: string } {
  const basic = validateImageClientFile(input);
  if (!basic.ok) return basic;
  if (input.bytes.byteLength !== input.size) {
    return { ok: false, error: 'Uploaded image size mismatch.' };
  }
  if (input.bytes.byteLength > MAX_EMAIL_IMAGE_BYTES) {
    return { ok: false, error: 'Image must be 1 MB or smaller.' };
  }
  const sniffed = detectImageMimeFromBytes(input.bytes);
  if (!sniffed) {
    return { ok: false, error: 'Invalid image file. Upload a valid PNG, JPG, GIF, or WEBP image.' };
  }
  if (sniffed !== basic.mimeType) {
    return { ok: false, error: 'Image content does not match the declared file type.' };
  }
  return { ok: true, mimeType: sniffed, ext: MIME_TO_EXT[sniffed] };
}
