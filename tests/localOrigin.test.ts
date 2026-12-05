import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { sameOrigin } from '../lib/server/auth';

test('local requests use the active port while production keeps the canonical origin', () => {
  const previous = { NODE_ENV: process.env.NODE_ENV, BLAST_STORAGE: process.env.BLAST_STORAGE, NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL };
  const config = process.env as Record<string, string | undefined>;
  const request = (url: string, origin: string, site = 'same-origin') => new NextRequest(url, {
    method: 'POST', headers: { origin, 'sec-fetch-site': site },
  });
  try {
    config.NODE_ENV = 'development';
    config.BLAST_STORAGE = 'memory';
    config.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
    assert.doesNotThrow(() => sameOrigin(request('http://localhost:3002/api/temporary-test', 'http://localhost:3002')));
    assert.throws(() => sameOrigin(request('http://localhost:3002/api/temporary-test', 'http://localhost:3000')));
    assert.throws(() => sameOrigin(request('http://localhost:3002/api/temporary-test', 'https://other.example')));
    assert.throws(() => sameOrigin(request('http://localhost:3002/api/temporary-test', 'http://localhost:3002', 'cross-site')));
    config.NODE_ENV = 'production';
    config.NEXT_PUBLIC_APP_URL = 'https://mail.example';
    assert.doesNotThrow(() => sameOrigin(request('https://mail.example/api/temporary-test', 'https://mail.example')));
    assert.throws(() => sameOrigin(request('http://localhost:3002/api/temporary-test', 'http://localhost:3002')));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete config[key]; else config[key] = value;
    }
  }
});
