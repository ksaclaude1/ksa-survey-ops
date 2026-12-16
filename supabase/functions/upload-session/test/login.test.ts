import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import type { Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry, SERVICE_KEY } from './helpers.ts';

const NAME = '배준호';
const PIN = '4821';
const WRONG = '0000';
const T0 = new Date('2026-11-02T00:00:00.000Z');
const DAY = '20261102';

type Setup = {
  pg: Pg;
  failWith: number; // 0이 아니면 그 상태 코드로 모든 PostgREST 요청을 실패시킨다
  logs: unknown[][];
  clock: { now: Date };
  handler: (req: Request) => Promise<Response>;
};
type Row = { fails: number; locked_until: string | null; lock_count: number };

async function rosterEnv(): Promise<Env> {
  const pins = { 이영희: await pinEntry('1111'), [NAME]: await pinEntry(PIN), 김철수: await pinEntry('2222') };
  return { ...env(), SURVEYOR_PINS: JSON.stringify(pins) };
}

// 실제 login_charge·login_reset SQL(PGlite)로 돈다. users는 비어 있어 첫 요청에서 SURVEYOR_PINS가 옮겨진다.
async function setup(t: TestContext, e: Env): Promise<Setup> {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const logs: unknown[][] = [];
  const s = { pg, failWith: 0, logs, clock: { now: T0 } } as Setup;
  const fetchFn: typeof fetch = async (url, init) =>
    s.failWith && String(url).includes('/rest/v1/') ? new Response('{"message":"boom"}', { status: s.failWith }) : pg.fetch(url, init);
  s.handler = makeHandler(e, fetchFn, () => s.clock.now, (...args: unknown[]) => logs.push(args));
  return s;
}

async function rows(s: Setup): Promise<Map<string, Row>> {
  const all = (await s.pg.query('select name, fails, locked_until, lock_count from login_failures')) as (Row & {
    name: string;
    locked_until: Date | null;
  })[];
  return new Map(all.map((r) => [r.name, { fails: r.fails, locked_until: r.locked_until?.toISOString() ?? null, lock_count: r.lock_count }]));
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://x.test/', { method: 'POST', headers, body: JSON.stringify(body) });
}

async function login(s: Setup, name: unknown, pin: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await s.handler(post({ action: 'login', name, pin }));
  return { status: res.status, body: await res.json() };
}

test('a correct PIN returns a token that authenticates sessions end-to-end', async (t) => {
  const s = await setup(t, await rosterEnv());

  const { status, body } = await login(s, NAME, PIN);
  assert.equal(status, 200);
  assert.equal(typeof body.token, 'string');

  const files = [{ rel: 'DB/etc.db', size: 10, md5: 'a'.repeat(32) }];
  const res = await s.handler(post({ action: 'sessions', day: DAY, files }, { Authorization: `Bearer ${body.token}` }));
  assert.equal(res.status, 200);
});

test('5 wrong PINs lock the name for 15 minutes, even against the correct PIN', async (t) => {
  const s = await setup(t, await rosterEnv());

  for (let i = 0; i < 5; i++) assert.deepEqual(await login(s, NAME, WRONG), { status: 401, body: { error: 'unauthorized' } });
  assert.deepEqual(await login(s, NAME, PIN), { status: 429, body: { error: 'locked' } });
  assert.deepEqual((await rows(s)).get(NAME), { fails: 0, locked_until: '2026-11-02T00:15:00.000Z', lock_count: 1 });

  s.clock.now = new Date('2026-11-02T00:14:59.000Z');
  assert.equal((await login(s, NAME, PIN)).status, 429);

  s.clock.now = new Date('2026-11-02T00:15:00.001Z');
  assert.equal((await login(s, NAME, PIN)).status, 200);
});

test('10 concurrent wrong PINs cannot get past the lock', async (t) => {
  const s = await setup(t, await rosterEnv());

  const results = await Promise.all(Array.from({ length: 10 }, () => login(s, NAME, WRONG)));

  assert.deepEqual(results.map((r) => r.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
  assert.deepEqual(await login(s, NAME, PIN), { status: 429, body: { error: 'locked' } });
});

test('each new lock lasts longer: 15 minutes, then 1 hour', async (t) => {
  const s = await setup(t, await rosterEnv());

  for (let i = 0; i < 5; i++) await login(s, NAME, WRONG);
  s.clock.now = new Date('2026-11-02T00:15:00.001Z');
  for (let i = 0; i < 5; i++) await login(s, NAME, WRONG);
  assert.equal((await rows(s)).get(NAME)?.locked_until, '2026-11-02T01:15:00.001Z');

  s.clock.now = new Date('2026-11-02T01:15:00.000Z');
  assert.equal((await login(s, NAME, PIN)).status, 429);
  s.clock.now = new Date('2026-11-02T01:15:00.002Z');
  assert.equal((await login(s, NAME, PIN)).status, 200);
});

test('the 5th guess is still checked, and a success resets fails and the lock but keeps lock_count', async (t) => {
  const s = await setup(t, await rosterEnv());

  for (let i = 0; i < 3; i++) await login(s, NAME, WRONG);
  assert.equal((await login(s, NAME, PIN)).status, 200);
  assert.deepEqual((await rows(s)).get(NAME), { fails: 0, locked_until: null, lock_count: 0 });

  for (let i = 0; i < 4; i++) await login(s, NAME, WRONG);
  assert.equal((await login(s, NAME, PIN)).status, 200); // 5회째 시도가 잠금을 걸지만, 그 시도 자체는 확인된다
  assert.deepEqual((await rows(s)).get(NAME), { fails: 0, locked_until: null, lock_count: 1 });
});

test('unknown name, wrong PIN and malformed PINs all get the same 401, and strangers never reach the table', async (t) => {
  const s = await setup(t, await rosterEnv());
  const expected = { status: 401, body: { error: 'unauthorized' } };

  assert.deepEqual(await login(s, '홍길동', PIN), expected);
  assert.deepEqual(await login(s, NAME, WRONG), expected);
  for (const pin of ['482', '48210', 'abcd', ' 4821', '٤٨٢١', 4821, null]) {
    assert.deepEqual(await login(s, NAME, pin), expected, String(pin));
  }
  assert.deepEqual(await login(s, undefined, PIN), expected);
  assert.equal((await rows(s)).has('홍길동'), false);
});

test('names lists the roster sorted, without auth', async (t) => {
  const s = await setup(t, await rosterEnv());

  const res = await s.handler(post({ action: 'names' }));

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { names: ['김철수', '배준호', '이영희'] });
});

test('names and login still get the method and body-size checks', async (t) => {
  const s = await setup(t, await rosterEnv());

  const get = await s.handler(new Request('https://x.test/', { method: 'GET' }));
  assert.equal(get.status, 405);
  for (const action of ['names', 'login']) {
    const big = await s.handler(post({ action, name: NAME, pin: PIN, pad: 'x'.repeat(262_144) }));
    assert.equal(big.status, 413);
    assert.deepEqual(await big.json(), { error: 'too_large' });
  }
  assert.equal((await rows(s)).size, 0);
});

test('the audit log names a login only for a rostered name and never holds the PIN or the token', async (t) => {
  const s = await setup(t, await rosterEnv());

  const { body } = await login(s, NAME, PIN);
  await login(s, NAME, WRONG);
  await login(s, '홍길동', PIN);
  await s.handler(post({ action: 'names' }));

  assert.deepEqual(s.logs, [
    ['req', NAME, 'login', '-', 200],
    ['req', NAME, 'login', '-', 401],
    ['req', '-', 'login', '-', 401],
    ['req', '-', 'names', '-', 200],
  ]);
  const text = JSON.stringify(s.logs);
  for (const secret of [PIN, WRONG, String(body.token), SERVICE_KEY]) assert.ok(!text.includes(secret), secret);
});

test('malformed SURVEYOR_PINS: login 401, names empty', async (t) => {
  const s = await setup(t, { ...env(), SURVEYOR_PINS: '{oops' });

  assert.deepEqual(await login(s, NAME, PIN), { status: 401, body: { error: 'unauthorized' } });
  const res = await s.handler(post({ action: 'names' }));
  assert.deepEqual(await res.json(), { names: [] });
});

test('a missing TOKEN_SECRET is a 500 and issues no token', async (t) => {
  const s = await setup(t, { ...(await rosterEnv()), TOKEN_SECRET: undefined as unknown as string });

  assert.deepEqual(await login(s, NAME, PIN), { status: 500, body: { error: 'internal' } });
});

// 12-17 점검: DB 점검·과부하(503)는 '잠깐 뒤 다시'(503 upstream_busy) — 로그엔 함수 이름과 상태만
test('a PostgREST 503 is a 503 upstream_busy that logs only the function and status, never the service key', async (t) => {
  const s = await setup(t, await rosterEnv());
  s.failWith = 503;

  assert.deepEqual(await login(s, NAME, PIN), { status: 503, body: { error: 'upstream_busy', detail: 'db' } });
  assert.equal(s.logs.length, 2);
  assert.equal(s.logs[0][0], 'db');
  assert.equal(s.logs[0][2], 503);
  assert.deepEqual(s.logs[1], ['req', '-', 'login', '-', 503]); // 명단을 못 읽었으니 감사 로그에 이름도 없다

  // 명단은 읽혔는데 잠금 확인(login_charge)이 실패해도 로그인시키지 않는다(fail closed).
  s.failWith = 0;
  await s.handler(post({ action: 'names' }));
  const fetchFn: typeof fetch = async (url, init) =>
    String(url).endsWith('/login_charge') ? new Response('{"message":"boom"}', { status: 503 }) : s.pg.fetch(url, init);
  const handler = makeHandler(await rosterEnv(), fetchFn, () => s.clock.now, () => {});
  const res = await handler(post({ action: 'login', name: NAME, pin: PIN }));
  assert.equal(res.status, 503); // 로그인시키지 않는다(토큰 없음)
  assert.ok(!('token' in ((await res.json()) as object)));
});

test('re-issuing a PIN (new salt, even the same digits) revokes old tokens and login yields a new one', async (t) => {
  const s = await setup(t, await rosterEnv());
  const { body: old } = await login(s, NAME, PIN);

  await s.pg.query('update users set pin_entry = $1 where name = $2', [await pinEntry(PIN, 'cd'.repeat(16)), NAME]);

  const stale = await s.handler(post({ action: 'whoami' }, { Authorization: `Bearer ${old.token}` }));
  assert.equal(stale.status, 401);
  const { status, body: fresh } = await login(s, NAME, PIN);
  assert.equal(status, 200);
  assert.notEqual(fresh.token, old.token);
  const ok = await s.handler(post({ action: 'whoami' }, { Authorization: `Bearer ${fresh.token}` }));
  assert.deepEqual(await ok.json(), { name: NAME });
});

test('a token stops working once its name is removed from users', async (t) => {
  const s = await setup(t, await rosterEnv());
  const { body } = await login(s, NAME, PIN);

  await s.pg.query('delete from users where name = $1', [NAME]);
  const res = await s.handler(post({ action: 'whoami' }, { Authorization: `Bearer ${body.token}` }));

  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'unauthorized' });
});

test('anonymous bodies are capped at 4 KB, token holders at 256 KB', async (t) => {
  const s = await setup(t, await rosterEnv());

  const anon = await s.handler(post({ action: 'login', name: NAME, pin: PIN, pad: 'x'.repeat(5_000) }));
  assert.equal(anon.status, 413);
  assert.deepEqual(await anon.json(), { error: 'too_large' });

  const { body } = await login(s, NAME, PIN);
  const files = [{ rel: 'DB/etc.db', size: 10, md5: 'a'.repeat(32) }];
  const big = post({ action: 'sessions', day: DAY, files, pad: 'x'.repeat(200_000) }, { Authorization: `Bearer ${body.token}` });
  assert.equal((await s.handler(big)).status, 200);
});

test('an invalid token is treated as anonymous: login still works, other actions 401', async (t) => {
  const s = await setup(t, await rosterEnv());
  const bogus = { Authorization: 'Bearer not-a-real-token' };

  const res = await s.handler(post({ action: 'login', name: NAME, pin: PIN }, bogus));
  assert.equal(res.status, 200);
  assert.equal(typeof ((await res.json()) as { token?: unknown }).token, 'string');
  assert.equal((await s.handler(post({ action: 'whoami' }, bogus))).status, 401);
});
