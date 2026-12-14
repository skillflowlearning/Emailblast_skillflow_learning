import { OAuth2Client } from 'google-auth-library';
import { randomBytes } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { equalSecret, seal, unseal } from './secrets';
import type { WorkspaceStore } from './model';
import { BLAST_CONFIG } from '../config/blastConfig';
import { recalculateDue } from './schedule';

const SEND = 'https://www.googleapis.com/auth/gmail.send';
const READ = 'https://www.googleapis.com/auth/gmail.readonly';

export const MISSING_REFRESH_TOKEN_ERROR =
  'Google did not give a new login token. Remove the app at myaccount.google.com/permissions and connect again';

export interface GoogleOAuthDeps {
  exchangeCode?: (code: string, codeVerifier: string) => Promise<{
    access_token?: string | null;
    refresh_token?: string | null;
    id_token?: string | null;
    scope?: string | null;
  }>;
  verifyIdToken?: (idToken: string) => Promise<{ email_verified?: boolean; hd?: string; email?: string } | undefined>;
  fetchProfile?: (accessToken: string) => Promise<{ emailAddress: string }>;
  refreshToken?: (refreshToken: string) => Promise<{
    access_token?: string | null;
    refresh_token?: string | null;
    expiry_date?: number | null;
  }>;
}

export interface ParsedGoogleOAuthError {
  httpStatus?: number;
  error: string;
  description?: string;
  hint?: string;
  isInvalidGrant: boolean;
  isPermanentGrantFailure: boolean;
  displayMessage: string;
}

function sanitizeOAuthString(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/refresh_token=[^\s&"']+/gi, 'refresh_token=[redacted]')
    .replace(/client_secret=[^\s&"']+/gi, 'client_secret=[redacted]')
    .replace(/access_token=[^\s&"']+/gi, 'access_token=[redacted]')
    .replace(/ya29\.[A-Za-z0-9\-_]+/g, '[redacted-access-token]')
    .replace(/1\/\/[A-Za-z0-9\-_]+/g, '[redacted-refresh-token]')
    .trim();
}

export function extractGoogleOAuthError(err: unknown): ParsedGoogleOAuthError {
  const obj = (err && typeof err === 'object' ? err : {}) as {
    message?: unknown;
    code?: unknown;
    status?: unknown;
    response?: { status?: number; data?: { error?: unknown; error_description?: unknown } };
  };
  const httpStatus = typeof obj.response?.status === 'number'
    ? obj.response.status
    : typeof obj.status === 'number'
      ? obj.status
      : undefined;
  const rawError = sanitizeOAuthString(obj.response?.data?.error);
  const rawDesc = sanitizeOAuthString(obj.response?.data?.error_description);
  const rawMsg = sanitizeOAuthString(err instanceof Error ? err.message : String(err || ''));

  const combined = `${rawError} ${rawDesc} ${rawMsg}`.trim();
  const isInvalidGrant =
    rawError === 'invalid_grant' || /\binvalid_grant\b/i.test(combined);
  const isInvalidClient =
    rawError === 'invalid_client' || /\binvalid_client\b/i.test(combined);
  const isUnauthorizedClient =
    rawError === 'unauthorized_client' || /\bunauthorized_client\b/i.test(combined);
  const isDeletedClient =
    rawError === 'deleted_client' || /\bdeleted_client\b/i.test(combined);

  const errorCode =
    rawError ||
    (isInvalidGrant
      ? 'invalid_grant'
      : isInvalidClient
        ? 'invalid_client'
        : isUnauthorizedClient
          ? 'unauthorized_client'
          : isDeletedClient
            ? 'deleted_client'
            : rawMsg || 'oauth_error');

  let hint: string | undefined;
  if (isInvalidGrant) {
    if (/expired or revoked/i.test(combined)) {
      hint =
        'Token was revoked by the user/admin, expired after 7 days in Testing mode, or exceeded the per-client token limit.';
    } else if (/jwt|clock|time|iat|exp|skew/i.test(combined)) {
      hint = 'Server clock skew or malformed assertion detected.';
    } else if (/client/i.test(combined)) {
      hint = 'Token was issued to a different OAuth client ID/secret.';
    } else {
      hint =
        'Token is expired, revoked, issued to another OAuth client, or invalidated by a password/security change.';
    }
  } else if (isInvalidClient || isDeletedClient) {
    hint = 'Check GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET match the OAuth client.';
  } else if (isUnauthorizedClient) {
    hint = 'OAuth client is not authorized for this grant or consent screen configuration.';
  }

  const description = rawDesc && rawDesc.toLowerCase() !== errorCode.toLowerCase()
    ? rawDesc
    : !rawError && rawMsg && rawMsg.toLowerCase() !== errorCode.toLowerCase()
      ? rawMsg
      : undefined;

  const displayMessage = description ? `${errorCode}: ${description}` : errorCode;

  return {
    httpStatus,
    error: errorCode,
    description,
    hint,
    isInvalidGrant,
    isPermanentGrantFailure: isInvalidGrant || isInvalidClient || isUnauthorizedClient || isDeletedClient,
    displayMessage,
  };
}

export function configuredAppUrl() {
  const raw = process.env.NEXT_PUBLIC_APP_URL || '';
  if (!raw) return '';
  if (raw.startsWith('NEXT_PUBLIC_APP_URL=')) {
    console.error('[google] NEXT_PUBLIC_APP_URL contains duplicate key prefix; strip "NEXT_PUBLIC_APP_URL=" from env config.');
    return raw.replace(/^NEXT_PUBLIC_APP_URL=/, '');
  }
  return raw;
}

export function googleConfigured() {
  return Boolean(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET && configuredAppUrl());
}

function oauthClient() {
  const appUrl = configuredAppUrl();
  if (!googleConfigured()) throw new Error('Configure GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, and NEXT_PUBLIC_APP_URL.');
  return new OAuth2Client(
    process.env.GOOGLE_OAUTH_CLIENT_ID,
    process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    new URL('/api/google/callback', appUrl).href,
  );
}

export async function startGoogleConnection(request: NextRequest, owner: string) {
  const role = request.nextUrl.searchParams.get('role') === 'seed' ? 'seed' : 'sender';
  const rawHint = (request.nextUrl.searchParams.get('login_hint') || request.nextUrl.searchParams.get('email') || '').trim().toLowerCase();
  const loginHint = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawHint) ? rawHint : undefined;
  const nonce = randomBytes(24).toString('base64url');
  const client = oauthClient();
  const pkce = await client.generateCodeVerifierAsync();
  const url = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: true,
    ...(loginHint ? { login_hint: loginHint } : {}),
    state: nonce,
    scope: ['openid', 'email', READ, ...(role === 'sender' ? [SEND] : [])],
    code_challenge: pkce.codeChallenge,
    code_challenge_method: 'S256' as never,
  });
  const response = NextResponse.redirect(url);
  response.cookies.set(
    'mailflow_oauth',
    await seal({ owner, nonce, role, verifier: pkce.codeVerifier, expectedEmail: loginHint, expires: Date.now() + 600000 }),
    { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/api/google', maxAge: 600 },
  );
  return response;
}

export async function finishGoogleConnection(
  request: NextRequest,
  owner: string,
  store: WorkspaceStore,
  deps?: GoogleOAuthDeps,
) {
  const pending = await unseal<{
    owner: string;
    nonce: string;
    role: 'sender' | 'seed';
    verifier: string;
    expectedEmail?: string;
    expires: number;
  }>(request.cookies.get('mailflow_oauth')?.value || '');
  if (
    pending.owner !== owner ||
    pending.expires < Date.now() ||
    !equalSecret(pending.nonce, request.nextUrl.searchParams.get('state') || '')
  ) {
    throw new Error('Google connection request expired. Start again.');
  }
  if (request.nextUrl.searchParams.has('error')) {
    const oauthErr = sanitizeOAuthString(request.nextUrl.searchParams.get('error'));
    const oauthDesc = sanitizeOAuthString(request.nextUrl.searchParams.get('error_description'));
    throw new Error(oauthDesc ? `Google permission was not granted (${oauthErr}: ${oauthDesc}).` : `Google permission was not granted (${oauthErr || 'denied'}).`);
  }

  const client = deps?.exchangeCode && deps?.verifyIdToken ? undefined : oauthClient();
  let tokens: {
    access_token?: string | null;
    refresh_token?: string | null;
    id_token?: string | null;
    scope?: string | null;
  };
  try {
    const code = request.nextUrl.searchParams.get('code') || '';
    tokens = deps?.exchangeCode
      ? await deps.exchangeCode(code, pending.verifier)
      : (await client!.getToken({ code, codeVerifier: pending.verifier })).tokens;
  } catch (err) {
    const parsed = extractGoogleOAuthError(err);
    console.error('[google/callback] token exchange failed:', {
      role: pending.role,
      httpStatus: parsed.httpStatus,
      error: parsed.error,
      description: parsed.description,
      hint: parsed.hint,
    });
    throw new Error(`Google token exchange failed (${parsed.displayMessage}).`);
  }

  if (!tokens.id_token || !tokens.access_token) {
    throw new Error('Google did not return the required tokens.');
  }

  const identity = deps?.verifyIdToken
    ? await deps.verifyIdToken(tokens.id_token)
    : (await client!.verifyIdToken({ idToken: tokens.id_token, audience: process.env.GOOGLE_OAUTH_CLIENT_ID })).getPayload();
  if (!identity?.email_verified || (pending.role === 'sender' && !identity.hd)) {
    throw new Error('Connect a Google Workspace sending mailbox. Seed inboxes may also use an owned personal Gmail account.');
  }

  let profileData: { emailAddress: string };
  if (deps?.fetchProfile) {
    profileData = await deps.fetchProfile(tokens.access_token);
  } else {
    const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!profile.ok) throw new Error('Gmail read permission could not be verified.');
    profileData = (await profile.json()) as { emailAddress: string };
  }

  const email = profileData.emailAddress.trim().toLowerCase();
  if (pending.expectedEmail && email !== pending.expectedEmail.toLowerCase()) {
    throw new Error(
      `You signed in as ${email}, but started reconnect for ${pending.expectedEmail}. Sign in as ${pending.expectedEmail} and try again.`,
    );
  }

  const scopes = (tokens.scope || '').split(' ').filter(Boolean);
  if (!scopes.includes(READ) || (pending.role === 'sender' && !scopes.includes(SEND))) {
    throw new Error('Required Gmail permissions were not granted.');
  }

  const rawRefreshToken = typeof tokens.refresh_token === 'string' ? tokens.refresh_token.trim() : '';
  if (!rawRefreshToken) {
    console.warn('[google/callback] missing refresh_token on OAuth connect/reconnect:', {
      email,
      role: pending.role,
    });
    throw new Error(MISSING_REFRESH_TOKEN_ERROR);
  }

  const encrypted = await seal(rawRefreshToken);

  await store.transact(owner, (workspace) => {
    if (workspace.connections.some((connection) => connection.email.toLowerCase() === email && connection.role !== pending.role && !connection.revoked)) {
      throw new Error('Use a separate owned account for seed checks and sending.');
    }
    const id = `${pending.role}:${email}`;
    // Remove any previous connection records for this email + role so stale tokens never linger.
    workspace.connections = workspace.connections.filter(
      (connection) => connection.id !== id && !(connection.email.toLowerCase() === email && connection.role === pending.role),
    );
    workspace.connections.push({
      id,
      email,
      role: pending.role,
      refreshToken: encrypted,
      scopes,
      connectedAt: Date.now(),
    });

    if (pending.role === 'sender') {
      const domain = workspace.domains.find((d) => d.name === email.split('@')[1]);
      if (!domain) throw new Error('Add this mailbox’s exact sending domain before connecting it.');

      // Keep one stable mailbox record keyed by email and clear prior failed health + probe jobs.
      const existing = workspace.mailboxes.find((m) => m.id.toLowerCase() === email || m.email.toLowerCase() === email);
      workspace.mailboxes = workspace.mailboxes.filter(
        (m) => m.id.toLowerCase() !== email && m.email.toLowerCase() !== email,
      );

      if (existing) {
        const authPauseReason =
          existing.pauseReason && /invalid_grant|invalid_client|auth|token|reconnect|revoked/i.test(existing.pauseReason);
        workspace.mailboxes.push({
          ...existing,
          id: email,
          email,
          connectionId: id,
          status: 'paused',
          lastControlAt: Date.now(),
          consecutiveErrors: 0,
          ...(authPauseReason ? { pauseReason: undefined, pausedAt: undefined } : {}),
          health: { status: 'unchecked' },
        });
      } else {
        workspace.mailboxes.push({
          id: email,
          email,
          connectionId: id,
          displayName: email.split('@')[0],
          domainId: domain.id,
          dailyCap: BLAST_CONFIG.INITIAL_WARMUP_DAILY_CAP,
          sentToday: 0,
          totalSent: 0,
          bouncesCount: 0,
          bounceRate: 0,
          recentSeedPlacements: [],
          assignedRecipientCount: 0,
          status: 'paused',
          health: { status: 'unchecked' },
        });
      }

      // Clear old probe jobs for this mailbox so stale invalid_grant errors do not stick in UI/state.
      workspace.healthJobs = workspace.healthJobs.filter((job) => job.mailboxId.toLowerCase() !== email);
      recalculateDue(workspace);
    }
  });

  const response = NextResponse.redirect(new URL('/domains?connected=1', configuredAppUrl() || request.url));
  response.cookies.delete('mailflow_oauth');
  return response;
}

export function connectedTokenResolver(owner: string, store: WorkspaceStore, deps?: GoogleOAuthDeps) {
  const cache = new Map<string, { token: string; expires: number }>();
  return async (email: string) => {
    const lookupEmail = email.trim().toLowerCase();
    const existing = cache.get(lookupEmail);
    if (existing && existing.expires > Date.now() + 60000) return existing.token;

    const workspace = await store.read(owner);
    const connection = workspace.connections.find(
      (item) => item.email.toLowerCase() === lookupEmail && !item.revoked,
    );
    if (!connection || !connection.refreshToken) {
      throw new Error('Reconnect this Google Workspace mailbox.');
    }

    const rawRefresh = await unseal<string>(connection.refreshToken);
    let credentials: {
      access_token?: string | null;
      refresh_token?: string | null;
      expiry_date?: number | null;
    };
    try {
      if (deps?.refreshToken) {
        credentials = await deps.refreshToken(rawRefresh);
      } else {
        const client = oauthClient();
        client.setCredentials({ refresh_token: rawRefresh });
        ({ credentials } = await client.refreshAccessToken());
      }
    } catch (err) {
      const parsed = extractGoogleOAuthError(err);
      console.error('[google/oauth] token refresh failed:', {
        email: lookupEmail,
        connectionId: connection.id,
        role: connection.role,
        httpStatus: parsed.httpStatus,
        error: parsed.error,
        description: parsed.description,
        hint: parsed.hint,
      });
      if (parsed.isPermanentGrantFailure) {
        await store.transact(owner, (ws) => {
          const current = ws.connections.find((item) => item.id === connection.id);
          if (current) {
            current.authError = parsed.displayMessage;
            current.authErrorAt = Date.now();
          }
        }).catch(() => {});
      }
      throw new Error(parsed.displayMessage);
    }

    if (!credentials.access_token) {
      throw new Error('Google authorization expired. Reconnect the mailbox.');
    }

    cache.set(lookupEmail, {
      token: credentials.access_token,
      expires: credentials.expiry_date || Date.now() + 300000,
    });

    if (credentials.refresh_token || connection.authError) {
      const rotated = credentials.refresh_token ? await seal(credentials.refresh_token) : undefined;
      await store.transact(owner, (ws) => {
        const current = ws.connections.find((item) => item.id === connection.id);
        if (!current) return;
        if (rotated) current.refreshToken = rotated;
        current.authError = undefined;
        current.authErrorAt = undefined;
      });
    }

    return credentials.access_token;
  };
}
