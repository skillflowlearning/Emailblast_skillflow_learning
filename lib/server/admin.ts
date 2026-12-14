import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

export function adminApp() {
  const name = 'mailflow-server';
  const projectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const storageBucket = process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || process.env.FIREBASE_STORAGE_BUCKET;
  return getApps().find((app) => app.name === name) || initializeApp({
    projectId,
    ...(storageBucket ? { storageBucket } : {}),
    credential: process.env.FIREBASE_ADMIN_CLIENT_EMAIL && process.env.FIREBASE_ADMIN_PRIVATE_KEY
      ? cert({ projectId,
        clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_ADMIN_PRIVATE_KEY.replace(/^["']|["']$/g, '').replace(/\\n/g, '\n') })
      : applicationDefault(),
  }, name);
}
export const adminAuth = () => getAuth(adminApp());
export const adminDatabase = () => getFirestore(adminApp());
export const adminStorage = () => getStorage(adminApp());
