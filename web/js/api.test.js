import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// 브라우저 localStorage 대역 — api.js를 불러오기 전에 깔아 둔다(Node 기본 localStorage는 경고를 낸다).
const store = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
});

const { call, callBytes, ApiError, onUnauthorized, timeoutFor, onChanged, changed, CHANGED_MS, isWrite } = await import('./api.js');

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  store.clear();
  onUnauthorized(() => {});
});

test('inflight_dedup: 같은 key 두 번 → fetch 1번, 같은 Promise', async (t) => {
  let n = 0;
  let release;
  t.mock.method(globalThis, 'fetch', () => {
    n++;
    return new Promise((r) => (release = () => r(json(200, { ok: 1 }))));
  });
  const a = call('set_dates', { bid: 'B1' }, { key: 'edit:B1:end' });
  const b = call('set_dates', { bid: 'B1' }, { key: 'edit:B1:end' });
  assert.equal(a, b);
  release();
  assert.deepEqual(await a, { ok: 1 });
  assert.equal(n, 1);
  // 끝난 뒤엔 같은 key로 다시 보낼 수 있다
  const c = call('set_dates', { bid: 'B1' }, { key: 'edit:B1:end' });
  release();
  await c;
  assert.equal(n, 2);
});

test('timeout_vs_offline: 15초 안에 답이 없으면 timeout(느린 서버), 네트워크 실패는 offline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', (_url, init) => new Promise((_r, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const p = call('dashboard');
  t.mock.timers.tick(15_000);
  await assert.rejects(p, (e) => e instanceof ApiError && e.code === 'timeout' && e.status === 0);

  globalThis.fetch.mock.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));
  await assert.rejects(call('dashboard'), (e) => e instanceof ApiError && e.code === 'offline');
});

test('slow_actions_wait_90s: asset_sessions 등은 15초에 안 끊고 90초까지, opts.timeout이 먼저', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = 0;
  t.mock.method(globalThis, 'fetch', (_url, init) => new Promise((_r, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted++;
      reject(new DOMException('aborted', 'AbortError'));
    });
  }));
  const p = call('asset_sessions', { city_id: 1, files: [] });
  t.mock.timers.tick(15_000);
  await Promise.resolve();
  assert.equal(aborted, 0);
  t.mock.timers.tick(75_000);
  await assert.rejects(p, (e) => e.code === 'timeout');
  assert.equal(timeoutFor('dashboard'), 15_000);
  for (const a of ['asset_sessions', 'boundaries_upsert', 'city_create', 'sheet_import', 'city_set_total', 'download_list']) assert.equal(timeoutFor(a), 90_000, a);
  assert.equal(timeoutFor('dashboard', { timeout: 3000 }), 3000);
});

test('unauthorized_clears_token: 토큰 붙여 보냈는데 401이면 토큰 지우고 콜백', async (t) => {
  store.set('ksa_token', 'tok-1');
  let seenAuth;
  t.mock.method(globalThis, 'fetch', (_url, init) => {
    seenAuth = new Headers(init.headers).get('Authorization');
    return Promise.resolve(json(401, { error: 'unauthorized' }));
  });
  let called = 0;
  onUnauthorized(() => called++);
  await assert.rejects(call('dashboard'), (e) => e.code === 'unauthorized' && e.status === 401);
  assert.equal(seenAuth, 'Bearer tok-1');
  assert.equal(store.has('ksa_token'), false);
  assert.equal(called, 1);

  // 토큰 없이(로그인 PIN 틀림) 401은 콜백을 부르지 않는다 — 로그인 화면의 오류 문구가 지워지지 않게
  await assert.rejects(call('login', { name: 'a', pin: '0000' }), (e) => e.code === 'unauthorized');
  assert.equal(called, 1);
});

test('error_code_passthrough: {"error": code}를 그대로, 몸통이 깨졌으면 internal', async (t) => {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(json(409, { error: 'stale' })));
  await assert.rejects(call('set_dates'), (e) => e instanceof ApiError && e.code === 'stale' && e.status === 409);
  globalThis.fetch.mock.mockImplementation(() => Promise.resolve(json(429, { error: 'locked' })));
  await assert.rejects(call('login'), (e) => e.code === 'locked' && e.status === 429);
  globalThis.fetch.mock.mockImplementation(() => Promise.resolve(new Response('<html>', { status: 502 })));
  await assert.rejects(call('dashboard'), (e) => e.code === 'internal' && e.status === 502);
});

// 5차 B 리뷰: 바이트 받기는 헤더가 온 뒤 본문이 멈춰도 시간 제한에 걸린다(진짜 fetch처럼 signal이 본문을 끊는다).
test('call_bytes_timeout_covers_body', async (t) => {
  t.mock.method(globalThis, 'fetch', (_url, init) => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        init.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  });
  await assert.rejects(callBytes('asset_get', {}, { timeout: 30 }), (e) => e instanceof ApiError && e.code === 'timeout');
});

test('call_bytes_short_body_is_offline', async (t) => {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'Content-Length': '5' } })));
  await assert.rejects(callBytes('asset_get', {}), (e) => e.code === 'offline');
});

test('call_bytes_returns_buffer', async (t) => {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(new Uint8Array([7, 8]), { status: 200 })));
  assert.deepEqual([...new Uint8Array(await callBytes('asset_get', {}))], [7, 8]);
});

// 67차: 쓰기 성공 → 잠깐 모아서 강제 새로고침 한 번(onChanged). 읽기·실패는 부르지 않는다.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
test('changed_debounce: 쓰기 두 번 연달아 → 한 번, 읽기·실패 → 0번', async (t) => {
  let n = 0;
  onChanged(() => n++);
  let fail = false;
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(fail ? json(400, { error: 'bad_request' }) : json(200, { ok: 1 })));
  await call('set_status', { bid: 'A' });
  await call('set_dates', { bid: 'B' });
  assert.equal(n, 0); // 아직 모으는 중
  await wait(CHANGED_MS + 50);
  assert.equal(n, 1);
  await call('dashboard', {});
  await call('sheet_upload', { city_id: 1 }); // 미리 보기 = 읽기
  fail = true;
  await call('set_status', { bid: 'C' }).catch(() => {});
  await wait(CHANGED_MS + 50);
  assert.equal(n, 1);
  assert.equal(isWrite('sheet_upload', { apply: true }), true);
  onChanged(() => {});
});

test('changed_waits_for_inflight_write: 진행 중인 쓰기가 끝난 뒤에 한 번', async (t) => {
  let n = 0;
  onChanged(() => n++);
  let release;
  t.mock.method(globalThis, 'fetch', () => new Promise((r) => (release = () => r(json(200, { ok: 1 })))));
  changed(); // REFRESH_EVENT
  const p = call('set_assignee', { bid: 'A' });
  await wait(CHANGED_MS + 50);
  assert.equal(n, 0); // 쓰기가 아직 안 끝났다
  release();
  await p;
  await wait(CHANGED_MS + 50);
  assert.equal(n, 1);
  onChanged(() => {});
});
