import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { makeDb } from '../db.ts';
import { resetTokenCache, type FetchFn } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const E1 = await pinEntry('1111');
const E2 = await pinEntry('2222', 'cd'.repeat(16));
const SEED_ENV: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: E1, 김봉근: E2 }) };
const quiet = () => {};

type Setup = { pg: Pg; rpcs: string[]; handler: (req: Request) => Promise<Response> };

async function setup(t: TestContext, e: Env = SEED_ENV): Promise<Setup> {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const rpcs: string[] = [];
  const spy: FetchFn = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.startsWith('/rest/v1/rpc/')) rpcs.push(path.slice('/rest/v1/rpc/'.length));
    return pg.fetch(url, init);
  };
  return { pg, rpcs, handler: makeHandler(e, spy, () => new Date('2026-11-03T00:00:00Z'), quiet) };
}

function post(body: unknown, token?: string): Request {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  return new Request('https://x.test/', { method: 'POST', headers, body: JSON.stringify(body) });
}

async function names(s: Setup): Promise<unknown> {
  return (await s.handler(post({ action: 'names' }))).json();
}

test('seed_from_env_once: an empty users table is seeded from SURVEYOR_PINS once, 배준호 is admin', async (t) => {
  const s = await setup(t);
  const token = await tokenFor(SEED_ENV, '배준호', E1);

  assert.equal((await s.handler(post({ action: 'whoami' }, token))).status, 200);
  assert.deepEqual(s.rpcs, ['app_roster', 'app_seed_users', 'app_roster']);
  assert.deepEqual(await names(s), { names: ['김봉근', '배준호'] });
  assert.deepEqual(await s.pg.query('select name, pin_entry, is_admin, is_surveyor, active from users order by name'), [
    { name: '김봉근', pin_entry: E2, is_admin: false, is_surveyor: true, active: true },
    { name: '배준호', pin_entry: E1, is_admin: true, is_surveyor: true, active: true },
  ]);

  s.rpcs.length = 0;
  assert.equal((await s.handler(post({ action: 'whoami' }, token))).status, 200);
  assert.deepEqual(s.rpcs, ['app_roster']);
  const db = makeDb(SEED_ENV, s.pg.fetch, quiet);
  assert.deepEqual(await db.rpc('app_seed_users', { p_entries: { 홍길동: E1 } }), { inserted: 0 });
  assert.equal((await s.pg.query('select name from users')).length, 2);
});

test('existing_token_still_valid: a token minted from SURVEYOR_PINS before the seed works after it', async (t) => {
  const token = await tokenFor(SEED_ENV, '배준호', E1); // seed 전, env 항목으로 만든 토큰
  const s = await setup(t);

  const res = await s.handler(post({ action: 'whoami' }, token));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { name: '배준호' });

  // seed 뒤엔 env가 없어도(명단은 DB에서) 같은 토큰이 통한다.
  const { SURVEYOR_PINS: _, ...noPins } = SEED_ENV;
  const later = makeHandler(noPins, s.pg.fetch, () => new Date(), quiet);
  assert.equal((await later(post({ action: 'whoami' }, token))).status, 200);
});

test('inactive_user_rejected: deactivating a user kills their token and hides them from names', async (t) => {
  const s = await setup(t);
  const token = await tokenFor(SEED_ENV, '김봉근', E2);
  assert.equal((await s.handler(post({ action: 'whoami' }, token))).status, 200);

  await s.pg.query("update users set active = false where name = '김봉근'");

  const res = await s.handler(post({ action: 'whoami' }, token));
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'unauthorized' });
  assert.deepEqual(await names(s), { names: ['배준호'] });
  const login = await s.handler(post({ action: 'login', name: '김봉근', pin: '2222' }));
  assert.equal(login.status, 401);
});

test('names seeds too, so the very first exe start already sees the roster', async (t) => {
  const s = await setup(t);
  assert.deepEqual(await names(s), { names: ['김봉근', '배준호'] });
});

test('no SURVEYOR_PINS (or malformed) and no users: empty roster, no seed call, no error', async (t) => {
  for (const e of [env(), { ...env(), SURVEYOR_PINS: '{oops' }, { ...env(), SURVEYOR_PINS: '[]' }]) {
    const s = await setup(t, e);
    assert.deepEqual(await names(s), { names: [] });
    assert.deepEqual(s.rpcs, ['app_roster', 'app_names']);
  }
});

test('unsafe or over-long names in SURVEYOR_PINS are not seeded; the rest are', async (t) => {
  const pins = { 배준호: E1, '../x': E1, CON: E1, 가나다라마바사아자차카타파하가나다라마바사: E1, 숫자: 5 };
  const s = await setup(t, { ...env(), SURVEYOR_PINS: JSON.stringify(pins) });
  assert.deepEqual(await names(s), { names: ['배준호'] });
});

test('a bad name already in users never authenticates', async (t) => {
  const s = await setup(t, env());
  await s.pg.query("insert into users (name, pin_entry) values ('CON', $1), ('배준호', $1)", [E1]);
  assert.equal((await s.handler(post({ action: 'whoami' }, await tokenFor(env(), 'CON', E1)))).status, 401);
  assert.equal((await s.handler(post({ action: 'whoami' }, await tokenFor(env(), '배준호', E1)))).status, 200);
});

test('app_me, is_admin and is_surveyor follow the active flag and roles', async (t) => {
  const s = await setup(t, env());
  await s.pg.query(
    `insert into users (name, pin_entry, is_admin, is_surveyor, active) values
       ('관리', 'x', true, false, true), ('조사', 'x', false, true, true), ('퇴사', 'x', true, true, false)`,
  );
  const db = makeDb(env(), s.pg.fetch, quiet);

  assert.deepEqual(await db.rpc('app_me', { p_actor: '관리' }), { name: '관리', is_admin: true, is_surveyor: false, owner: false, is_field: false, is_viewer: false });
  assert.deepEqual(await db.rpc('app_me', { p_actor: '조사' }), { name: '조사', is_admin: false, is_surveyor: true, owner: false, is_field: false, is_viewer: false });
  for (const who of ['퇴사', '없음']) {
    await assert.rejects(() => db.rpc('app_me', { p_actor: who }), { status: 404, code: 'not_found' });
  }
  assert.deepEqual(await s.pg.query("select is_admin('관리') a, is_surveyor('관리') s"), [{ a: true, s: false }]);
  assert.deepEqual(await s.pg.query("select is_admin('조사') a, is_surveyor('조사') s"), [{ a: false, s: true }]);
  assert.deepEqual(await s.pg.query("select is_admin('퇴사') a, is_surveyor('퇴사') s"), [{ a: false, s: false }]);
  assert.deepEqual(await db.rpc('app_names', {}), { names: ['관리', '조사'] });
});

test('app_seed_users rejects a non-object or non-string entries with bad_request', async (t) => {
  const s = await setup(t, env());
  const db = makeDb(env(), s.pg.fetch, quiet);
  for (const p_entries of [[], 'x', { 배준호: 5 }]) {
    await assert.rejects(() => db.rpc('app_seed_users', { p_entries }), { status: 400, code: 'bad_request' });
  }
  assert.deepEqual(await s.pg.query('select name from users'), []);
});

test('db.rpc maps RPC error codes to HttpError, everything else to 500 internal logging only the status', async () => {
  const logs: unknown[][] = [];
  const reply = (status: number, body: string): FetchFn => async () => new Response(body, { status });
  const call = (f: FetchFn) => makeDb(env(), f, (...a: unknown[]) => logs.push(a)).rpc('x', {});
  const cases: [string, number][] = [['forbidden', 403], ['not_found', 404], ['bad_request', 400], ['stale', 409], ['conflict', 409]];
  for (const [code, status] of cases) {
    await assert.rejects(() => call(reply(400, JSON.stringify({ code: 'P0001', message: code }))), { status, code });
  }
  assert.deepEqual(logs, []);

  await assert.rejects(() => call(reply(400, '{"code":"P0001","message":"constructor"}')), { status: 500, code: 'internal' });
  // 12-17 점검: 502·503·504와 연결 끊김 = 잠깐 뒤 다시(503 upstream_busy), 로그에 어떤 함수였는지(원문·주소 없이)
  await assert.rejects(() => call(reply(503, 'not json')), { status: 503, code: 'upstream_busy' });
  await assert.rejects(() => call(reply(200, 'not json')), { status: 500, code: 'internal' });
  await assert.rejects(() => call(async () => { throw new Error('secret url'); }), { status: 503, code: 'upstream_busy' });
  assert.deepEqual(logs, [['db', 'x', 400], ['db', 'x', 503], ['db', 'shape'], ['db', 'x', 'Error']]);
});
