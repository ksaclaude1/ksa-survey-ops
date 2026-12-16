import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor } from '../auth.ts';
import type { Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-02T00:00:00.000Z');
const DAY = '20261102';
const NAME = '배준호';
const ENTRY = await pinEntry('1234');
const AUTHED_ENV: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ [NAME]: ENTRY }) };
const TOKEN = await tokenFor(AUTHED_ENV, NAME, ENTRY);

function request(init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Request {
  return new Request('https://x.test/', { method: init.method ?? 'POST', headers: init.headers, body: init.body });
}

const quiet = () => {};

// 명단은 PGlite의 users(첫 요청에서 SURVEYOR_PINS가 옮겨짐), 그 밖의 요청은 FakeDrive로 간다.
async function setup(t: TestContext, next?: typeof fetch): Promise<{ drive: FakeDrive; pg: Pg }> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(next ?? drive.fetch);
  t.after(() => pg.close());
  return { drive, pg };
}

test('GET is rejected with 405', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(env(), pg.fetch, () => NOW, quiet);

  const res = await handler(request({ method: 'GET' }));

  assert.equal(res.status, 405);
  assert.deepEqual(await res.json(), { error: 'method_not_allowed' });
});

test('an oversized body with a valid token is rejected with 413', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, quiet);

  const res = await handler(request({ headers: { Authorization: `Bearer ${TOKEN}` }, body: 'x'.repeat(4 * 1024 * 1024 + 1) }));

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
  assert.equal(drive.calls.length, 0);
});

test('malformed JSON is rejected with 400 once authenticated', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, quiet);

  const res = await handler(request({ headers: { Authorization: `Bearer ${TOKEN}` }, body: 'not json' }));

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('auth is checked before the action is looked at — an unknown token 401s even with an unknown action', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(env(), pg.fetch, () => NOW, quiet);

  const res = await handler(
    request({ headers: { Authorization: 'Bearer nope' }, body: JSON.stringify({ action: 'this-action-does-not-exist' }) }),
  );

  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'unauthorized' });
  assert.equal(drive.calls.length, 0);
});

test('a missing Authorization header 401s', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(env(), pg.fetch, () => NOW, quiet);

  const res = await handler(request({ body: JSON.stringify({ action: 'whoami' }) }));

  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'unauthorized' });
  assert.equal(drive.calls.length, 0);
});

test('every request logs exactly one audit line with name, action, day and status — never the token or body', async (t) => {
  const { drive, pg } = await setup(t);
  const logs: unknown[][] = [];
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, (...args: unknown[]) => logs.push(args));
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const secretBody = JSON.stringify({ action: 'nope', day: 'BODY-SECRET', md5: 'f'.repeat(32) });

  await handler(request({ method: 'GET' }));
  await handler(request({ headers: { Authorization: 'Bearer wrong-token' }, body: secretBody }));
  await handler(request({ headers: auth, body: JSON.stringify({ action: 'whoami' }) }));
  await handler(request({ headers: auth, body: secretBody }));
  await handler(request({ headers: auth, body: JSON.stringify({ action: 'sessions', day: DAY, files: [{ rel: 'bogus/x', size: 1, md5: 'a'.repeat(32) }] }) }));

  assert.deepEqual(logs, [
    ['req', '-', '-', '-', 405],
    ['req', '-', '-', '-', 401],
    ['req', NAME, 'whoami', '-', 200],
    ['req', NAME, '-', '-', 400],
    ['req', NAME, 'sessions', DAY, 400],
  ]);
  const text = JSON.stringify(logs);
  for (const secret of [TOKEN, 'wrong-token', 'Bearer', 'BODY-SECRET', 'f'.repeat(32), 'bogus', 'https://']) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('a non-numeric Content-Length header is rejected with 400', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(env(), pg.fetch, () => NOW, quiet);

  const res = await handler(request({ headers: { 'Content-Length': 'not-a-number' } }));

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
  assert.equal(drive.calls.length, 0);
});

test('a Content-Length over the cap rejects with 413 without ever reading the body', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(env(), pg.fetch, () => NOW, quiet);
  // 주의: Node의 fetch 구현은 duplex 스트림 바디를 내부적으로 teeing해 둬서, 커스텀 pull()이 handler와
  // 무관하게 백그라운드에서 불릴 수 있다(확인됨) — 그래서 pull 호출 여부가 아니라, handler 자신이 리더를
  // 붙였는지를 뜻하는 req.bodyUsed/req.body.locked로 "안 읽었음"을 확인한다.
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });

  const req = new Request('https://x.test/', {
    method: 'POST',
    headers: { 'Content-Length': '262145' },
    body,
    duplex: 'half',
  });
  const res = await handler(req);

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
  assert.equal(req.bodyUsed, false);
  assert.equal(req.body?.locked, false);
  assert.equal(drive.calls.length, 0);
});

test('a streamed body over the cap without Content-Length is cancelled before being fully read', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, quiet);
  const TOTAL_CHUNKS = 50;
  const CHUNK_BYTES = 100_000; // 50 * 100_000 = 5,000,000 bytes, over the 4 MiB cap
  let produced = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= TOTAL_CHUNKS) {
        controller.close();
        return;
      }
      produced++;
      controller.enqueue(new Uint8Array(CHUNK_BYTES));
    },
    cancel() {
      cancelled = true;
    },
  });

  const req = new Request('https://x.test/', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body,
    duplex: 'half',
  });
  const res = await handler(req);

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
  assert.equal(cancelled, true);
  assert.ok(produced < TOTAL_CHUNKS, `expected cancellation before all ${TOTAL_CHUNKS} chunks, got ${produced}`);
});

test('a missing body or a JSON null body with a valid token is rejected with 400', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, quiet);
  const auth = { Authorization: `Bearer ${TOKEN}` };

  for (const body of [undefined, 'null']) {
    const res = await handler(request({ headers: auth, body }));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'bad_request' });
  }
  assert.equal(drive.calls.length, 0);
});

test('an invalid-UTF-8 body with a valid token is rejected with 400', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, quiet);

  const req = new Request('https://x.test/', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: new Uint8Array([0xff, 0xfe, 0x00]),
  });
  const res = await handler(req);

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('an unexpected (non-HttpError) failure hides its message and logs only the error name', async (t) => {
  // 다른 테스트처럼 토큰 캐시를 초기화해, 이전 테스트가 캐시해 둔 access token에 좌우되지 않게 한다.
  const logs: unknown[][] = [];
  // 토큰 교환은 성공하지만, 그다음 Drive 검색 호출이 올바르지 않은 JSON을 돌려줘 res.json()이 SyntaxError를
  // 던지게 한다 — drive.ts는 res.ok 응답의 json() 파싱 실패를 감싸지 않으므로 handler의 catch-all을 그대로 탄다.
  const brokenFetch: typeof fetch = async (url) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    return new Response('not json', { status: 200 });
  };
  const { pg } = await setup(t, brokenFetch);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, (...args: unknown[]) => logs.push(args));

  const res = await handler(
    request({
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ action: 'sessions', day: DAY, files: [{ rel: 'DB/etc.db', size: 10, md5: 'a'.repeat(32) }] }),
    }),
  );

  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'internal' });
  assert.deepEqual(logs, [
    ['min_uploader', 'unreadable'], // 111차: 업로더 판을 못 읽으면 막지 않고(fail open) 로그 한 줄 — 원문 없이
    ['handler', 'sessions', 'SyntaxError'], // 12-17: 어떤 액션인지도(원문 없이)
    ['req', NAME, 'sessions', DAY, 500],
  ]);
});

test('responses carry no CORS headers', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(env(), pg.fetch, () => NOW, quiet);

  const res = await handler(request({ method: 'GET' }));

  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(res.headers.get('Access-Control-Allow-Methods'), null);
  assert.equal(res.headers.get('Access-Control-Allow-Headers'), null);
});

test('whoami happy path returns the authenticated name', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, quiet);

  const res = await handler(
    request({ headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ action: 'whoami' }) }),
  );

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { name: NAME });
  assert.equal(res.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('sessions happy path returns a resumable upload url per file', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, quiet);

  const res = await handler(
    request({
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ action: 'sessions', day: DAY, files: [{ rel: 'DB/etc.db', size: 10, md5: 'a'.repeat(32) }] }),
    }),
  );

  assert.equal(res.status, 200);
  const data = (await res.json()) as { results: { rel: string; url: string }[] };
  assert.equal(data.results.length, 1);
  assert.equal(data.results[0].rel, 'DB/etc.db');
  assert.ok(data.results[0].url.length > 0);
});

test('complete happy path reports missing files', async (t) => {
  const { drive, pg } = await setup(t);
  const handler = makeHandler(AUTHED_ENV, pg.fetch, () => NOW, quiet);

  const res = await handler(
    request({
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        action: 'complete',
        day: DAY,
        files: [{ rel: 'DB/etc.db', size: 10, md5: 'a'.repeat(32) }],
      }),
    }),
  );

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { missing: ['DB/etc.db'] });
});
