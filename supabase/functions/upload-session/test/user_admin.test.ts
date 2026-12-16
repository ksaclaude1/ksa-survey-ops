// 74차 user_rename / user_delete_info / user_delete (실제 PGlite + FakeDrive). 이름이 든 모든 곳이 함께 바뀌는지(다른 사람은 그대로),
// 같은 이름·권한 거절, Drive 먼저 → SQL, 실패하면 Drive 되돌리기, 삭제의 개수·미배정·기록 남김·본인/마지막 관리자 금지.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache, type FetchFn } from '../google_token.ts';
import { makeDriveStorage, type Storage } from '../drive.ts';
import { dbDir, etcDir, rstDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-10T09:00:00Z');
const POLY = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);
const E1 = await pinEntry('1111');
const E2 = await pinEntry('2222', 'cd'.repeat(16));
const E3 = await pinEntry('3333', 'ef'.repeat(16));
const ENV: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: E1, 김봉근: E2, 다른이: E3 }) };
const ENTRY: Record<string, string> = { 배준호: E1, 김봉근: E2, 다른이: E3, 김일: E2, 관리2: E3 };

type S = {
  pg: Pg; drive: FakeDrive; storage: Storage; city: number;
  failRpc: Set<string>; failPatchAt: { n: number }; onRpc: Map<string, () => void>;
  call: (body: Record<string, unknown>, who: string) => Promise<{ status: number; body: any }>;
};

async function setup(t: TestContext): Promise<S> {
  resetTokenCache();
  const drive = new FakeDrive();
  const failPatchAt = { n: 0 };
  let patches = 0;
  // n번째 이름 바꾸기 PATCH만 500(중간 실패)
  const driveFetch: FetchFn = async (url, init) => {
    if (init?.method === 'PATCH' && String(init.body ?? '').includes('"name"') && failPatchAt.n && ++patches === failPatchAt.n) {
      return new Response('{"error":{"message":"backendError"}}', { status: 500 });
    }
    return drive.fetch(url, init);
  };
  const pg = await makePg(driveFetch);
  t.after(() => pg.close());
  const failRpc = new Set<string>();
  const onRpc = new Map<string, () => void>();
  const fetch: FetchFn = async (url, init) => {
    const fn = new URL(String(url)).pathname.split('/rest/v1/rpc/')[1];
    if (fn && onRpc.has(fn)) onRpc.get(fn)!();
    if (fn && failRpc.has(fn)) return new Response('{"message":"boom"}', { status: 500 });
    return pg.fetch(url, init);
  };
  const handler = makeHandler(ENV, fetch, () => NOW, quiet);
  const raw = async (body: Record<string, unknown>, token?: string) => {
    const res = await handler(new Request('https://x.test/', {
      method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  };
  await raw({ action: 'names' }); // SURVEYOR_PINS → 배준호(소유자·관리자), 김봉근·다른이(조사자)
  await pg.query("update users set is_owner = true where name = '배준호'");
  const [{ id }] = (await pg.query("insert into cities (name) values ('시') returning id")) as { id: number }[];
  return {
    pg, drive, storage: makeDriveStorage(ENV, drive.fetch, quiet), city: id, failRpc, failPatchAt, onRpc,
    call: async (body, who) => raw(body, await tokenFor(ENV, who, ENTRY[who])),
  };
}

// 김봉근·다른이 둘 다 같은 모양의 기록을 깐다 — 다른이 것은 그대로여야 한다.
async function seed(s: S): Promise<void> {
  for (const [who, p] of [['김봉근', 'K'], ['다른이', 'D']] as const) {
    await s.pg.query(
      `insert into boundaries (city_id, bid, polygon, status_auto, assignee, manual_by, field_done, field_done_by, field_done_at, video_note_by, video_done_by)
       values ($1, $2, $3::jsonb, '진행중', $4, $4, true, $4, now(), $4, $4),
              ($1, $5, $3::jsonb, '진행예정', $4, null, false, null, null, null, null)`,
      [s.city, `${p}1`, POLY, who, `${p}2`],
    );
    await s.pg.query("insert into submissions (day, name, state) values ('2026-11-09', $1, '완료')", [who]);
    await s.pg.query("insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-09', $2, 1.5, '자동')", [s.city, who]);
    await s.pg.query("insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, '2026-11-09', $2, 10, 1)", [s.city, who]);
    await s.pg.query(`insert into counted_links (city_id, kind, link_idx, bid, first_day, name, reason) values ($1, 'alley', $2, $3, '2026-11-09', $4, 'rst')`,
      [s.city, p === 'K' ? 1 : 2, `${p}1`, who]);
    await s.pg.query("insert into compute_runs (day, reason, status, requested_by) values ('2026-11-09', 'manual', 'ok', $1)", [who]);
    await s.pg.query("insert into api_keys (label, key_hash, key_tail, created_by) values ($1, $2, 'abcd', $3)", [p, (p === 'K' ? 'a' : 'b').repeat(64), who]);
    await s.pg.query("insert into api_webhooks (label, url, secret, events, created_by) values ($1, 'https://h.test/x', 's', '{compute.finished}', $2)", [p, who]);
    await s.pg.query('insert into login_failures (name, fails) values ($1, 2)', [who]);
    for (const day of ['20261108', '20261109']) {
      const db = await s.storage.ensurePath(dbDir(day, who));
      await s.storage.putSmall(db, 'link_md5.txt', 'x');
      await s.storage.ensurePath(rstDir(day, who));
      await s.storage.putSmall(await s.storage.ensurePath(etcDir(day)), `${day}_${who}_etc.db`, 'e');
    }
  }
  const params = { mode: 'weeks', people: [{ name: '김봉근', from: '2026-11-01', to: '2026-11-30', pins: ['K2'] }, { name: '다른이', from: '2026-11-01', to: '2026-11-30' }],
    weeks: [{ week: 1, people: [{ name: '김봉근', bids: ['K2'] }, { name: '다른이', bids: ['D2'] }] }] };
  await s.pg.query(`insert into assign_runs (city_id, actor, params, prev, items) values ($1, '김봉근', $2::jsonb, $3::jsonb, $4::jsonb), ($1, '배준호', '{"people":[]}', '{}', '[]')`,
    [s.city, JSON.stringify(params), JSON.stringify({ K2: '김봉근', D2: null }), JSON.stringify([{ bid: 'K2', name: '김봉근' }, { bid: 'D2', name: '다른이' }])]);
  await s.pg.query("insert into control_info_par (url, saved_by) values ('https://x', '김봉근')");
}

// 이름이 들어갈 수 있는 모든 곳에서 그 이름이 몇 번 나오는지
async function refs(pg: Pg, name: string): Promise<Record<string, number>> {
  const n = async (sql: string) => Number(((await pg.query(sql, [name])) as { n: number }[])[0].n);
  return {
    users: await n('select count(*) n from users where name = $1'),
    assignee: await n('select count(*) n from boundaries where assignee = $1'),
    manual_by: await n('select count(*) n from boundaries where manual_by = $1'),
    field_done_by: await n('select count(*) n from boundaries where field_done_by = $1'),
    video_by: await n('select count(*) n from boundaries where video_note_by = $1 and video_done_by = $1'),
    submissions: await n('select count(*) n from submissions where name = $1'),
    daily_km: await n('select count(*) n from daily_km where name = $1'),
    daily_done: await n('select count(*) n from daily_done where name = $1'),
    counted_links: await n('select count(*) n from counted_links where name = $1'),
    compute_runs: await n('select count(*) n from compute_runs where requested_by = $1'),
    api_keys: await n('select count(*) n from api_keys where created_by = $1'),
    api_webhooks: await n('select count(*) n from api_webhooks where created_by = $1'),
    login_failures: await n('select count(*) n from login_failures where name = $1'),
    control_info_par: await n('select count(*) n from control_info_par where saved_by = $1'),
    assign_actor: await n('select count(*) n from assign_runs where actor = $1'),
    assign_json: await n(`select count(*) n from assign_runs, lateral (select (params::text || items::text || prev::text) t) x
                           where position(to_jsonb($1::text)::text in x.t) > 0`),
  };
}

async function driveNames(s: S, who: string): Promise<boolean[]> {
  const out: boolean[] = [];
  for (const day of ['20261108', '20261109']) {
    out.push(!!(await s.storage.findPath(dbDir(day, who))), !!(await s.storage.findPath(rstDir(day, who))));
    const etc = await s.storage.findPath(etcDir(day));
    out.push(!!(etc && (await s.storage.findFile(etc, `${day}_${who}_etc.db`))));
  }
  return out;
}

const ALL = [true, true, true, true, true, true];
const NONE = [false, false, false, false, false, false];

test('user_rename: 이름이 든 모든 곳(DB·Drive)이 한 번에 바뀌고 다른 사람·다른 열은 그대로, 옛 토큰은 끝·새 이름으로 로그인', async (t) => {
  const s = await setup(t);
  await seed(s);
  const before = await refs(s.pg, '김봉근');
  const otherBefore = await refs(s.pg, '다른이');
  assert.ok(Object.values(before).every((v) => v > 0), JSON.stringify(before)); // 모든 자리에 실제로 이름이 있다(빈 비교 아님)
  const userBefore = (await s.pg.query("select to_jsonb(u) - 'name' j from users u where name = '김봉근'")) as { j: unknown }[];
  const fieldBefore = await s.pg.query("select bid, field_done, field_done_at from boundaries where bid = 'K1'");

  const r = await s.call({ action: 'user_rename', name: '김봉근', new_name: '김일' }, '배준호');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.name, '김일');
  assert.equal(r.body.old_name, '김봉근');
  assert.equal(r.body.changed, true);
  assert.equal(r.body.drive_renamed, 6);

  assert.deepEqual(await refs(s.pg, '김일'), before); // 옛 이름이 있던 곳 그대로 새 이름으로
  assert.ok(Object.values(await refs(s.pg, '김봉근')).every((v) => v === 0));
  assert.deepEqual(await refs(s.pg, '다른이'), otherBefore);
  assert.deepEqual(await s.pg.query("select to_jsonb(u) - 'name' j from users u where name = '김일'"), userBefore); // PIN·역할·생성일 그대로
  assert.deepEqual(await s.pg.query("select bid, field_done, field_done_at from boundaries where bid = 'K1'"), fieldBefore); // 현장 완료 안 풀림
  const [run] = (await s.pg.query("select params, items, prev from assign_runs where actor = '김일'")) as any[];
  assert.deepEqual(run.params.people.map((p: any) => p.name), ['김일', '다른이']);
  assert.deepEqual(run.params.people[0].pins, ['K2']);
  assert.deepEqual(run.params.weeks[0].people.map((p: any) => p.name), ['김일', '다른이']);
  assert.deepEqual(run.items, [{ bid: 'K2', name: '김일' }, { bid: 'D2', name: '다른이' }]);
  assert.deepEqual(run.prev, { K2: '김일', D2: null });

  assert.deepEqual(await driveNames(s, '김일'), ALL);
  assert.deepEqual(await driveNames(s, '김봉근'), NONE);
  assert.deepEqual(await driveNames(s, '다른이'), ALL);
  const kept = await s.storage.findPath(dbDir('20261109', '김일'));
  assert.ok(await s.storage.findFile(kept!, 'link_md5.txt')); // 안의 파일은 그대로 따라감

  assert.equal((await s.call({ action: 'me' }, '김봉근')).status, 401); // 옛 이름 토큰 끝
  assert.equal((await s.call({ action: 'me' }, '김일')).status, 200);
  assert.equal((await s.call({ action: 'login', name: '김일', pin: '2222' }, '배준호')).status, 200);
  // 현황: 새 이름
  const dash = (await s.call({ action: 'dashboard', city_id: s.city }, '배준호')).body;
  assert.deepEqual(dash.boundaries.filter((b: any) => b.bid.startsWith('K')).map((b: any) => b.assignee), ['김일', '김일']);
  assert.ok(dash.surveyors.includes('김일') && !dash.surveyors.includes('김봉근'));

  // 같은 이름으로 다시(재시도) = 바뀌는 것 없음
  const again = await s.call({ action: 'user_rename', name: '김일', new_name: '김일' }, '배준호');
  assert.equal(again.status, 200);
  assert.equal(again.body.changed, false);
});

test('user_rename 거절: 같은 이름(대소문자·공백 무시)·숨은 계정·없는 이름·이름 규칙 — Drive는 손대지 않는다', async (t) => {
  const s = await setup(t);
  await seed(s);
  await s.pg.query("insert into users (name, pin_entry, is_surveyor) values ('Kim Il', $1, true)", [E2]);
  await s.pg.query("insert into users (name, pin_entry, is_admin, is_surveyor, active, hidden) values ('admin', 'x', true, false, true, true)");
  const patches = () => s.drive.calls.filter((c) => c.method === 'PATCH').length;
  const p0 = patches();
  const rename = (to: unknown, from: unknown = '김봉근') => s.call({ action: 'user_rename', name: from, new_name: to }, '배준호');
  for (const dup of ['다른이', '다른 이', 'kimil', 'KIM IL', ' 다른이 ']) assert.deepEqual(await rename(dup), { status: 409, body: { error: 'conflict' } }, dup);
  assert.deepEqual(await rename('ADMIN'), { status: 400, body: { error: 'bad_request' } }); // 숨은 계정은 드러나지 않게
  for (const bad of ['', 'a/b', 'x'.repeat(21), 'a.', 3, null]) assert.equal((await rename(bad)).status, 400, String(bad));
  assert.equal((await rename('새이름', '없는이')).status, 404);
  assert.equal((await rename('새이름', 'admin')).status, 404);
  assert.equal(patches(), p0);
  assert.deepEqual(await driveNames(s, '김봉근'), ALL);
  assert.equal((await refs(s.pg, '김봉근')).users, 1);
});

test('user_rename·user_delete 권한: 관리자만, 본인·소유자 안 됨, 관리자 계정은 소유자만', async (t) => {
  const s = await setup(t);
  await seed(s);
  await s.pg.query("insert into users (name, pin_entry, is_admin, is_surveyor) values ('관리2', $1, true, false)", [E3]);
  const p0 = s.drive.calls.filter((c) => c.method === 'PATCH').length;
  assert.equal((await s.call({ action: 'user_rename', name: '다른이', new_name: '새이름' }, '김봉근')).status, 403);
  assert.equal((await s.call({ action: 'user_rename', name: '배준호', new_name: '새이름' }, '관리2')).status, 403); // 소유자
  assert.equal((await s.call({ action: 'user_rename', name: '관리2', new_name: '새이름' }, '관리2')).status, 403); // 본인
  assert.equal((await s.call({ action: 'user_rename', name: '배준호', new_name: '새이름' }, '배준호')).status, 403); // 본인(소유자)
  assert.equal(s.drive.calls.filter((c) => c.method === 'PATCH').length, p0);
  assert.equal((await s.call({ action: 'user_delete_info', name: '다른이' }, '김봉근')).status, 403);
  assert.equal((await s.call({ action: 'user_delete', name: '다른이', confirm_name: '다른이' }, '김봉근')).status, 403);
  assert.equal((await s.call({ action: 'user_delete', name: '배준호', confirm_name: '배준호' }, '관리2')).status, 403);
  // 소유자 아닌 관리자도 조사자 이름은 바꾼다
  assert.equal((await s.call({ action: 'user_rename', name: '다른이', new_name: '새이름' }, '관리2')).status, 200);
  // 관리자 계정은 소유자만
  assert.equal((await s.call({ action: 'user_rename', name: '관리2', new_name: '관리3' }, '배준호')).status, 200);
});

test('user_rename Drive 실패: 처음부터 실패 = 아무것도 안 바뀜, 중간 실패 = 바꾼 것 되돌림, SQL 실패 = Drive 되돌림, 되돌리기 실패 = rename_split', async (t) => {
  const s = await setup(t);
  await seed(s);
  const call = () => s.call({ action: 'user_rename', name: '김봉근', new_name: '김일' }, '배준호');

  s.drive.failRenames = true;
  assert.deepEqual(await call(), { status: 500, body: { error: 'drive_rename_failed' } });
  s.drive.failRenames = false;
  assert.deepEqual(await driveNames(s, '김봉근'), ALL);
  assert.equal((await refs(s.pg, '김봉근')).users, 1);

  s.failPatchAt.n = 4; // 4번째 이름 바꾸기에서 실패 → 앞 3개를 되돌림
  assert.deepEqual(await call(), { status: 500, body: { error: 'drive_rename_failed' } });
  s.failPatchAt.n = 0;
  assert.deepEqual(await driveNames(s, '김봉근'), ALL);
  assert.deepEqual(await driveNames(s, '김일'), NONE);

  s.failRpc.add('app_user_rename');
  assert.deepEqual(await call(), { status: 500, body: { error: 'internal' } });
  assert.deepEqual(await driveNames(s, '김봉근'), ALL); // Drive 되돌림
  assert.equal((await refs(s.pg, '김봉근')).assignee, 2);

  s.onRpc.set('app_user_rename', () => { s.drive.failRenames = true; }); // SQL 실패 + 되돌리기도 실패
  assert.deepEqual(await call(), { status: 500, body: { error: 'rename_split', detail: 'left_6' } });
  assert.deepEqual(await driveNames(s, '김일'), ALL);
  // 다시 하면(같은 이름) 남은 것만 맞추고 SQL까지 끝난다
  s.onRpc.clear();
  s.failRpc.clear();
  s.drive.failRenames = false;
  const r = await call();
  assert.equal(r.status, 200);
  assert.equal(r.body.drive_renamed, 0);
  assert.equal((await refs(s.pg, '김일')).assignee, 2);
});

test('user_rename: 같은 자리에 새 이름 폴더가 이미 있으면 409 drive_conflict(아무것도 안 바뀜)', async (t) => {
  const s = await setup(t);
  await seed(s);
  await s.storage.ensurePath(dbDir('20261109', '김일'));
  assert.deepEqual(await s.call({ action: 'user_rename', name: '김봉근', new_name: '김일' }, '배준호'), { status: 409, body: { error: 'drive_conflict' } });
  assert.deepEqual(await driveNames(s, '김봉근'), ALL);
  assert.equal((await refs(s.pg, '김봉근')).users, 1);
});

test('user_delete: 개수, 진행예정만 미배정, 진행중·완료·일일 기록·Drive 그대로, 이름표로 남아 로그인·명단에서 빠짐', async (t) => {
  const s = await setup(t);
  await seed(s);
  await s.pg.query(`insert into boundaries (city_id, bid, polygon, status_auto, assignee) values ($1, 'K3', $2::jsonb, '완료', '김봉근'), ($1, 'K4', $2::jsonb, '진행예정', '김봉근')`, [s.city, POLY]);
  await s.pg.query("update boundaries set week = 2 where bid = 'K2'");
  const info = await s.call({ action: 'user_delete_info', name: '김봉근' }, '배준호');
  assert.deepEqual(info.body, { name: '김봉근', planned: 2, doing: 1, done: 1 });
  const before = await refs(s.pg, '김봉근');
  const otherBefore = await refs(s.pg, '다른이');

  assert.deepEqual((await s.call({ action: 'user_delete', name: '김봉근', confirm_name: '김봉' }, '배준호')).status, 400); // 확인 이름 틀림
  const r = await s.call({ action: 'user_delete', name: '김봉근', confirm_name: '김봉근' }, '배준호');
  assert.deepEqual(r, { status: 200, body: { deleted: '김봉근', unassigned: 2, doing: 1, done: 1, kept_name: true } });

  assert.deepEqual(await s.pg.query("select bid, assignee, week from boundaries where bid like 'K%' order by bid"), [
    { bid: 'K1', assignee: '김봉근', week: null }, { bid: 'K2', assignee: null, week: null },
    { bid: 'K3', assignee: '김봉근', week: null }, { bid: 'K4', assignee: null, week: null },
  ]);
  const after = await refs(s.pg, '김봉근');
  assert.deepEqual({ ...after, assignee: 0, login_failures: 0 }, { ...before, assignee: 0, login_failures: 0 }); // 기록 그대로
  assert.equal(after.assignee, 2);
  assert.equal(after.login_failures, 0);
  assert.deepEqual(await s.pg.query("select active, hidden, placeholder, is_admin from users where name = '김봉근'"),
    [{ active: false, hidden: true, placeholder: true, is_admin: false }]);
  assert.deepEqual(await driveNames(s, '김봉근'), ALL); // Drive 안 건드림
  assert.equal((await s.call({ action: 'me' }, '김봉근')).status, 401);
  assert.equal((await s.call({ action: 'login', name: '김봉근', pin: '2222' }, '배준호')).status, 401);
  assert.ok(!(await s.call({ action: 'users' }, '배준호')).body.users.some((u: any) => u.name === '김봉근'));
  const dash = (await s.call({ action: 'dashboard', city_id: s.city }, '배준호')).body;
  assert.ok(!dash.surveyors.includes('김봉근'));
  assert.equal(dash.boundaries.find((b: any) => b.bid === 'K1').assignee, '김봉근'); // 기록으로 이름이 남는다
  assert.equal((await s.call({ action: 'set_assignee', city_id: s.city, bid: 'D2', name: '김봉근' }, '배준호')).status, 400);
  // 같은 이름으로 다시 [추가] → 이름표라고 알려 준다(기록이 섞이지 않게)
  assert.equal((await s.call({ action: 'user_save', name: '김봉근', admin: false, is_surveyor: true, active: true, pin: '1', create: true }, '배준호')).body.error, 'placeholder_name');
  assert.equal((await s.call({ action: 'user_delete_info', name: '김봉근' }, '배준호')).status, 404);
  assert.equal((await s.call({ action: 'user_rename', name: '김봉근', new_name: '다시' }, '배준호')).status, 404);
  assert.deepEqual(await refs(s.pg, '다른이'), otherBefore);
});

test('user_delete: 기록이 없는 사람은 행을 지운다 · 본인 안 됨', async (t) => {
  const s = await setup(t);
  await s.pg.query("insert into users (name, pin_entry, is_surveyor) values ('빈사람', $1, true)", [E2]);
  const r = await s.call({ action: 'user_delete', name: '빈사람', confirm_name: '빈사람' }, '배준호');
  assert.deepEqual(r.body, { deleted: '빈사람', unassigned: 0, doing: 0, done: 0, kept_name: false });
  assert.equal((await s.pg.query("select 1 from users where name = '빈사람'")).length, 0);
  assert.equal((await s.call({ action: 'user_save', name: '빈사람', admin: false, is_surveyor: true, active: true, pin: '1', create: true }, '배준호')).status, 200);
  assert.deepEqual(await s.call({ action: 'user_delete', name: '배준호', confirm_name: '배준호' }, '배준호'), { status: 409, body: { error: 'conflict' } });
  // 마지막 활성 관리자: 부르는 사람이 늘 다른 활성 관리자라 본인 금지(위)로 막힌다 — SQL에 방어로만 남긴다.
});

// 리뷰 I: assign_runs.prev는 20261104000300 이후 {bid: {"assignee", "week"}} — 이름 바꾼 뒤 [되돌리기]가 새 이름으로(옛 이름 FK 오류 아님),
// 지운 사람(이름표·행 삭제)이 prev면 그 바운더리는 미배정 + unassigned_deleted.
async function runOn(s: S, bid: string, prev: unknown): Promise<void> {
  await s.pg.query("insert into boundaries (city_id, bid, polygon, status_auto, assignee, week) values ($1, $2, $3::jsonb, '진행예정', '다른이', 9)", [s.city, bid, POLY]);
  await s.pg.query("insert into assign_runs (city_id, actor, params, prev, items) values ($1, '배준호', '{\"people\":[]}', $2::jsonb, $3::jsonb)",
    [s.city, JSON.stringify({ [bid]: prev }), JSON.stringify([{ bid, name: '다른이', week: 9 }])]);
}
const undo = (s: S) => s.call({ action: 'assign_undo', city_id: s.city }, '배준호');
const bnd = async (s: S, bid: string) => (await s.pg.query('select assignee, week from boundaries where city_id = $1 and bid = $2', [s.city, bid]))[0];

test('user_rename: prev 객체 모양({assignee, week})도 바뀌고 [되돌리기]는 새 이름으로', async (t) => {
  const s = await setup(t);
  await seed(s);
  await runOn(s, 'U1', { assignee: '김봉근', week: 3 });
  assert.equal((await s.call({ action: 'user_rename', name: '김봉근', new_name: '김일' }, '배준호')).status, 200);
  const [{ prev }] = (await s.pg.query("select prev from assign_runs order by id desc limit 1")) as any[];
  assert.deepEqual(prev, { U1: { assignee: '김일', week: 3 } });
  const r = await undo(s);
  assert.deepEqual(r, { status: 200, body: { restored: 1, skipped: 0 } });
  assert.deepEqual(await bnd(s, 'U1'), { assignee: '김일', week: 3 });
});

test('assign_undo: 되돌릴 담당자가 지워진 사람(이름표·행 삭제)이면 미배정 + unassigned_deleted', async (t) => {
  const s = await setup(t);
  await seed(s);
  await s.pg.query("insert into users (name, pin_entry, is_surveyor) values ('빈사람', $1, true)", [E2]);
  assert.equal((await s.call({ action: 'user_delete', name: '김봉근', confirm_name: '김봉근' }, '배준호')).body.kept_name, true); // 이름표
  await runOn(s, 'U1', { assignee: '김봉근', week: 3 });
  assert.deepEqual((await undo(s)).body, { restored: 1, skipped: 0, unassigned_deleted: 1 });
  assert.deepEqual(await bnd(s, 'U1'), { assignee: null, week: null });

  assert.equal((await s.call({ action: 'user_delete', name: '빈사람', confirm_name: '빈사람' }, '배준호')).body.kept_name, false); // 행 삭제
  await runOn(s, 'U2', '빈사람'); // 옛 모양(글자)
  await runOn(s, 'U3', { assignee: '다른이', week: 4 }); // 살아 있는 사람은 그대로 — 같은 run이 아니라 마지막 run만 되돌리므로 따로
  assert.deepEqual((await undo(s)).body, { restored: 1, skipped: 0 }); // U3 run
  assert.deepEqual(await bnd(s, 'U3'), { assignee: '다른이', week: 4 });
  assert.deepEqual((await undo(s)).body, { restored: 1, skipped: 0, unassigned_deleted: 1 }); // U2 run
  assert.deepEqual(await bnd(s, 'U2'), { assignee: null, week: null });
});
