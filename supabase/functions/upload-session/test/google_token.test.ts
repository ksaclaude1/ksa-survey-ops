import test from 'node:test';
import assert from 'node:assert/strict';
import { getAccessToken, resetTokenCache } from '../google_token.ts';
import { HttpError } from '../errors.ts';
import { env } from './helpers.ts';
import { FakeDrive } from './fake_drive.ts';

test('access token is fetched once and reused on the next call', async () => {
  resetTokenCache();
  const drive = new FakeDrive();

  const first = await getAccessToken(env(), drive.fetch);
  const second = await getAccessToken(env(), drive.fetch);

  assert.equal(first, drive.accessToken);
  assert.equal(second, drive.accessToken);
  assert.equal(drive.calls.filter((c) => c.url.startsWith('https://oauth2.googleapis.com/token')).length, 1);
});

test('invalid_grant maps to HttpError(503, google_auth)', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.tokenFails = true;

  await assert.rejects(
    () => getAccessToken(env(), drive.fetch, () => {}),
    (e: unknown) => e instanceof HttpError && e.status === 503 && e.code === 'google_auth',
  );
});

// 12-17 점검: 연결 끊김 = 잠깐 뒤 다시(503 upstream_busy) — 예전엔 버그와 같은 500 internal
test('a network failure is logged as (google_token, network) without any secret, then mapped to 503 upstream_busy', async () => {
  resetTokenCache();
  const logged: unknown[][] = [];
  const failingFetch: typeof fetch = async () => {
    throw new Error('ECONNRESET');
  };

  await assert.rejects(
    () => getAccessToken(env(), failingFetch, (...args: unknown[]) => logged.push(args)),
    (e: unknown) => e instanceof HttpError && e.status === 503 && e.code === 'upstream_busy',
  );

  assert.ok(logged.some((args) => args[0] === 'google_token' && args[1] === 'network'));
  const loggedText = logged.flat().join(' ');
  for (const secret of [env().GOOGLE_CLIENT_SECRET, env().GOOGLE_REFRESH_TOKEN]) {
    assert.ok(!loggedText.includes(secret));
  }
});

test('a non-ok, non-invalid_grant response is logged as (google_token, status, error code) without secrets', async () => {
  resetTokenCache();
  const logged: unknown[][] = [];
  const badFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ error: 'invalid_client' }), { status: 400 });

  await assert.rejects(
    () => getAccessToken(env(), badFetch, (...args: unknown[]) => logged.push(args)),
    (e: unknown) => e instanceof HttpError && e.status === 500 && e.code === 'internal',
  );

  assert.ok(logged.some((args) => args[0] === 'google_token' && args[1] === 400 && args[2] === 'invalid_client'));
  const loggedText = logged.flat().join(' ');
  for (const secret of [env().GOOGLE_CLIENT_SECRET, env().GOOGLE_REFRESH_TOKEN]) {
    assert.ok(!loggedText.includes(secret));
  }
});

test('a 200 response without an access_token string is rejected and never cached', async () => {
  resetTokenCache();
  const logged: unknown[][] = [];
  const fetchFn: typeof fetch = async () => new Response(JSON.stringify({ expires_in: 3600 }), { status: 200 });

  await assert.rejects(
    () => getAccessToken(env(), fetchFn, (...args: unknown[]) => logged.push(args)),
    (e: unknown) => e instanceof HttpError && e.status === 500 && e.code === 'internal',
  );

  assert.ok(logged.some((args) => args[0] === 'google_token' && args[1] === 'no access_token'));
});
