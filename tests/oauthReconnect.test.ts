import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  connectedTokenResolver,
  extractGoogleOAuthError,
  finishGoogleConnection,
  MISSING_REFRESH_TOKEN_ERROR,
  startGoogleConnection,
} from '../lib/server/google';
import { newDomain } from '../lib/server/domains';
import { emptyWorkspace, type Workspace, type WorkspaceStore } from '../lib/server/model';
import { seal, unseal } from '../lib/server/secrets';

process.env.BLAST_APP_SECRET = 'test-only-secret-with-at-least-32-characters';

class MemoryStore implements WorkspaceStore {
  records = new Map<string, Workspace>();
  async read(owner: string) {
    return structuredClone(this.records.get(owner) || emptyWorkspace(owner));
  }
  async transact<T>(owner: string, change: (workspace: Workspace) => T) {
    const state = await this.read(owner);
    const result = change(state);
    this.records.set(owner, state);
    return result;
  }
  async dueOwners() {
    return [];
  }
}

async function withGoogleEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'NEXT_PUBLIC_APP_URL'] as const;
  const prior = keys.map((k) => process.env[k]);
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';
  process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
  try {
    return await fn();
  } finally {
    keys.forEach((k, i) => {
      if (prior[i] === undefined) delete process.env[k];
      else process.env[k] = prior[i];
    });
  }
}

function callbackRequest(cookieHeader: string, state: string, code = 'auth-code-1') {
  const url = `http://localhost:3000/api/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`;
  return new NextRequest(url, { headers: { cookie: cookieHeader } });
}

test('Task 1: startGoogleConnection forces prompt=consent, access_type=offline, include_granted_scopes, and passes login_hint', async () => {
  await withGoogleEnv(async () => {
    const response = await startGoogleConnection(
      new NextRequest('http://localhost:3000/api/google/connect?role=sender&login_hint=ayush@skillflowlearning.in'),
      'owner-1',
    );
    const authUrl = new URL(response.headers.get('location')!);
    assert.equal(authUrl.searchParams.get('access_type'), 'offline');
    assert.equal(authUrl.searchParams.get('prompt'), 'consent');
    assert.equal(authUrl.searchParams.get('include_granted_scopes'), 'true');
    assert.equal(authUrl.searchParams.get('login_hint'), 'ayush@skillflowlearning.in');
    assert.ok(authUrl.searchParams.get('scope')?.includes('gmail.send'));
    assert.ok(authUrl.searchParams.get('scope')?.includes('gmail.readonly'));
  });
});

test('Task 1: reconnect with a new refresh_token replaces the old token, resets health to unchecked, and clears old probe jobs', async () => {
  await withGoogleEnv(async () => {
    const store = new MemoryStore();
    await store.transact('owner-1', (ws) => {
      ws.domains.push(newDomain('skillflowlearning.in'));
    });

    const email = 'ayush@skillflowlearning.in';
    const scopes = 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';

    // 1. First connect stores old-refresh-token
    const start1 = await startGoogleConnection(
      new NextRequest('http://localhost:3000/api/google/connect?role=sender'),
      'owner-1',
    );
    const state1 = new URL(start1.headers.get('location')!).searchParams.get('state')!;
    const cookie1 = `mailflow_oauth=${start1.cookies.get('mailflow_oauth')!.value}`;
    await finishGoogleConnection(callbackRequest(cookie1, state1), 'owner-1', store, {
      exchangeCode: async () => ({
        access_token: 'access-1',
        refresh_token: 'old-revoked-refresh-token',
        id_token: 'id-1',
        scope: scopes,
      }),
      verifyIdToken: async () => ({ email_verified: true, hd: 'skillflowlearning.in', email }),
      fetchProfile: async () => ({ emailAddress: email }),
    });

    // Simulate failed probe + invalid_grant + leftover healthJob + authError
    await store.transact('owner-1', (ws) => {
      const mbx = ws.mailboxes.find((m) => m.id === email)!;
      mbx.health = { status: 'unhealthy', stage: 'failed', error: 'send failed: invalid_grant: Token has been expired or revoked.' };
      mbx.pauseReason = 'Gmail authentication error: invalid_grant';
      mbx.consecutiveErrors = 2;
      ws.healthJobs.push({
        id: 'old-job-1',
        mailboxId: email,
        seedEmail: 'seed@gmail.com',
        token: 'health-old',
        dueAt: Date.now(),
        attempts: 1,
        status: 'failed',
        stage: 'failed',
        error: 'send failed: invalid_grant: Token has been expired or revoked.',
      });
      // Inject a duplicate stale connection record to confirm deduplication
      ws.connections.push({
        id: `legacy:${email}`,
        email,
        role: 'sender',
        refreshToken: 'stale-dup',
        scopes: [],
        connectedAt: Date.now() - 10000,
      });
      ws.connections[0].authError = 'invalid_grant: Token has been expired or revoked.';
    });

    // 2. Reconnect returns a NEW refresh_token
    const start2 = await startGoogleConnection(
      new NextRequest(`http://localhost:3000/api/google/connect?role=sender&login_hint=${encodeURIComponent(email)}`),
      'owner-1',
    );
    const state2 = new URL(start2.headers.get('location')!).searchParams.get('state')!;
    const cookie2 = `mailflow_oauth=${start2.cookies.get('mailflow_oauth')!.value}`;
    const res2 = await finishGoogleConnection(callbackRequest(cookie2, state2, 'auth-code-2'), 'owner-1', store, {
      exchangeCode: async () => ({
        access_token: 'access-2',
        refresh_token: 'brand-new-refresh-token',
        id_token: 'id-2',
        scope: scopes,
      }),
      verifyIdToken: async () => ({ email_verified: true, hd: 'skillflowlearning.in', email }),
      fetchProfile: async () => ({ emailAddress: email }),
    });

    assert.equal(new URL(res2.headers.get('location')!).searchParams.get('connected'), '1');
    const ws = await store.read('owner-1');
    const conns = ws.connections.filter((c) => c.email === email && c.role === 'sender');
    assert.equal(conns.length, 1);
    assert.equal(conns[0].id, `sender:${email}`);
    assert.equal(conns[0].authError, undefined);
    assert.equal(await unseal<string>(conns[0].refreshToken), 'brand-new-refresh-token');

    const mailboxes = ws.mailboxes.filter((m) => m.email === email);
    assert.equal(mailboxes.length, 1);
    assert.equal(mailboxes[0].id, email);
    assert.deepEqual(mailboxes[0].health, { status: 'unchecked' });
    assert.equal(mailboxes[0].pauseReason, undefined);
    assert.equal(mailboxes[0].consecutiveErrors, 0);
    assert.equal(ws.healthJobs.filter((j) => j.mailboxId === email).length, 0);
  });
});

test('Task 1: reconnect without a new refresh_token throws clear error and does not keep/mark mailbox connected', async () => {
  await withGoogleEnv(async () => {
    const store = new MemoryStore();
    const email = 'ayush@skillflowlearning.in';
    const oldSealed = await seal('old-revoked-token');
    await store.transact('owner-1', (ws) => {
      ws.domains.push(newDomain('skillflowlearning.in'));
      ws.connections.push({
        id: `sender:${email}`,
        email,
        role: 'sender',
        refreshToken: oldSealed,
        scopes: ['openid', 'email'],
        connectedAt: 1000,
        authError: 'invalid_grant: Token has been expired or revoked.',
      });
      ws.mailboxes.push({
        id: email,
        email,
        connectionId: `sender:${email}`,
        displayName: 'ayush',
        domainId: 'skillflowlearning.in',
        dailyCap: 10,
        sentToday: 0,
        totalSent: 0,
        bouncesCount: 0,
        bounceRate: 0,
        recentSeedPlacements: [],
        assignedRecipientCount: 0,
        status: 'paused',
        health: { status: 'unhealthy', stage: 'failed', error: 'send failed: invalid_grant' },
      });
    });

    const start = await startGoogleConnection(
      new NextRequest(`http://localhost:3000/api/google/connect?role=sender&login_hint=${encodeURIComponent(email)}`),
      'owner-1',
    );
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cookie = `mailflow_oauth=${start.cookies.get('mailflow_oauth')!.value}`;

    await assert.rejects(
      finishGoogleConnection(callbackRequest(cookie, state), 'owner-1', store, {
        exchangeCode: async () => ({
          access_token: 'access-no-refresh',
          refresh_token: undefined,
          id_token: 'id-no-refresh',
          scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
        }),
        verifyIdToken: async () => ({ email_verified: true, hd: 'skillflowlearning.in', email }),
        fetchProfile: async () => ({ emailAddress: email }),
      }),
      (err: Error) => err.message === MISSING_REFRESH_TOKEN_ERROR,
    );

    const ws = await store.read('owner-1');
    const conn = ws.connections.find((c) => c.email === email)!;
    assert.equal(conn.connectedAt, 1000);
    assert.equal(conn.authError, 'invalid_grant: Token has been expired or revoked.');
    assert.equal(ws.mailboxes[0].health?.status, 'unhealthy');
  });
});

test('Task 1: connectedTokenResolver surfaces real Google invalid_grant reason without secrets and records authError', async () => {
  const store = new MemoryStore();
  const email = 'ayush@skillflowlearning.in';
  const sealedToken = await seal('1//0gSuperSecretRefreshToken');
  await store.transact('owner-1', (ws) => {
    ws.connections.push({
      id: `sender:${email}`,
      email,
      role: 'sender',
      refreshToken: sealedToken,
      scopes: ['openid', 'email'],
      connectedAt: Date.now(),
    });
  });

  const resolver = connectedTokenResolver('owner-1', store, {
    refreshToken: async () => {
      const gaxiosErr = Object.assign(new Error('invalid_grant'), {
        response: {
          status: 400,
          data: {
            error: 'invalid_grant',
            error_description: 'Token has been expired or revoked.',
          },
        },
      });
      throw gaxiosErr;
    },
  });

  await assert.rejects(resolver(email), (err: Error) => {
    assert.equal(err.message, 'invalid_grant: Token has been expired or revoked.');
    assert.ok(!err.message.includes('1//0gSuperSecretRefreshToken'));
    return true;
  });

  const ws = await store.read('owner-1');
  assert.equal(ws.connections[0].authError, 'invalid_grant: Token has been expired or revoked.');
  assert.ok(ws.connections[0].authErrorAt);

  const parsed = extractGoogleOAuthError({
    message: 'Request failed with refresh_token=1//secretToken',
    response: { status: 400, data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } },
  });
  assert.equal(parsed.isInvalidGrant, true);
  assert.equal(parsed.isPermanentGrantFailure, true);
  assert.ok(!parsed.displayMessage.includes('secretToken'));
});
