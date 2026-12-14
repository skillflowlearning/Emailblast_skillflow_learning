import { createHash, randomUUID } from 'node:crypto';
import { adminStorage } from './admin';
import { validateImageUploadPayload } from '../services/imageValidation';

export interface ImageUploadDeps {
  saveObject?: (params: {
    bucketName: string;
    objectPath: string;
    bytes: Buffer;
    contentType: string;
    downloadToken: string;
  }) => Promise<void>;
  bucketName?: string;
}

export function configuredStorageBucket(): string {
  const explicit = (process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET || '').trim();
  if (explicit) return explicit;
  const projectId = (process.env.GOOGLE_CLOUD_PROJECT || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim();
  return projectId && projectId !== 'demo-project' ? `${projectId}.firebasestorage.app` : '';
}

export function hasFirebaseStorageCredentials(): boolean {
  return Boolean(
    configuredStorageBucket() &&
      ((process.env.FIREBASE_ADMIN_CLIENT_EMAIL && process.env.FIREBASE_ADMIN_PRIVATE_KEY) ||
        process.env.GOOGLE_APPLICATION_CREDENTIALS),
  );
}

export async function uploadEmailImage(
  owner: string,
  file: { name: string; type?: string; size: number; bytes: Uint8Array },
  deps?: ImageUploadDeps,
): Promise<{ url: string; contentType: string; size: number }> {
  const check = validateImageUploadPayload(file);
  if (!check.ok) {
    throw new Error(check.error);
  }

  const bucketName = deps?.bucketName || configuredStorageBucket();
  if (!bucketName || (!deps?.saveObject && !hasFirebaseStorageCredentials())) {
    throw new Error(
      'Firebase Storage is not configured. Set NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET and Firebase Admin credentials, or paste an https:// image URL.',
    );
  }

  const ownerHash = createHash('sha256').update(owner).digest('hex').slice(0, 16);
  const objectPath = `email-assets/${ownerHash}/${randomUUID()}.${check.ext}`;
  const downloadToken = randomUUID();
  const buffer = Buffer.from(file.bytes);

  if (deps?.saveObject) {
    await deps.saveObject({
      bucketName,
      objectPath,
      bytes: buffer,
      contentType: check.mimeType,
      downloadToken,
    });
  } else {
    const bucket = adminStorage().bucket(bucketName);
    await bucket.file(objectPath).save(buffer, {
      resumable: false,
      metadata: {
        contentType: check.mimeType,
        cacheControl: 'public, max-age=31536000',
        metadata: {
          firebaseStorageDownloadTokens: downloadToken,
        },
      },
    });
  }

  const url = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucketName)}/o/${encodeURIComponent(objectPath)}?alt=media&token=${encodeURIComponent(downloadToken)}`;
  return {
    url,
    contentType: check.mimeType,
    size: file.size,
  };
}
