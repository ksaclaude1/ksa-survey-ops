// 104차 upload_rename(실제 PGlite + FakeDrive): 그날 한 사람 업로드(Drive 세 곳 + 제출)만 새 이름으로, 다른 날·다른 사람은 그대로,
// 관리자만, 새 이름이 그날 이미 있으면 409, Drive를 손으로 먼저 바꾼 경우는 제출만 옮김, 끝나면 그날 다시 계산 요청.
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
// 105차: SQL은 진짜 오늘(now(), 리야드)로 '최근 7일'을 본다 → '2026-11-16 = 리야드 오늘'로 날짜를 옮겨 쓴다(간격 그대로).
const TODAY = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const SHIFT = Date.parse(TODAY) - Date.parse('2026-11-16');
const D = (day: string) => new Date(Date.parse(day) + SHIFT).toISOString().slice(0, 10);
const C = (ymd: string) => D(`${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`).replaceAll('-', '');
const NOW = new Date(`${TODAY}T09:00:00Z`);
const ENV: Env = { ...env(), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: 'ghp_x' };

type S = { pg: Pg; storage: Storage; dispatches: unknown[]; lose: Set<string>; call: (body: Record<string, unknown>, who?: string) => Promise<{ status: number; body: any }> };

async function setup(t: TestContext): Promise<S> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const dispatches: unknown[] = [];
  const lose = new Set<string>(); // 이 RPC는 DB에서 끝난 뒤 응답만 잃는다
  const fetch: FetchFn = async (url, init) => {
    if (String(url).startsWith('https://api.github.com/')) {
      dispatches.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }
    const res = await pg.fetch(url, init);
    const fn = new URL(String(url)).pathname.split('/rest/v1/rpc/')[1];
    return fn && lose.has(fn) ? new Response('{"message":"boom"}', { status: 500 }) : res;
  };
  const tokens: Record<string, string> = {};
  for (const [i, [name, admin]] of ([['관리', true], ['가', false], ['나', false], ['다', false]] as const).entries()) {
    const entry = await pinEntry(String(1000 + i), String(i).repeat(32));
    await pg.query('insert into users (name, pin_entry, is_admin, is_surveyor) values ($1, $2, $3, true)', [name, entry, admin]);
    tokens[name] = await tokenFor(ENV, name, entry);
  }
  const storage = makeDriveStorage(ENV, drive.fetch, quiet);
  for (const day of [C('20261115'), C('20261116')]) {
    for (const who of ['가', '다']) {
      await storage.putSmall(await storage.ensurePath(dbDir(day, who)), 'link_md5.txt', who);
      await storage.putSmall(await storage.ensurePath(rstDir(day, who)), 'a.rst', who);
      await storage.putSmall(await storage.ensurePath(etcDir(day)), `${day}_${who}_etc.db`, who);
      await pg.query("insert into submissions (day, name, state, rst_files) values ($1, $2, '완료', 1)", [`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`, who]);
    }
  }
  const handler = makeHandler(ENV, fetch, () => NOW, quiet);
  return {
    pg, storage, dispatches, lose,
    call: async (body, who = '관리') => {
      const res = await handler(new Request('https://x.test/', {
        method: 'POST', headers: { Authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body),
      }));
      return { status: res.status, body: await res.json() };
    },
  };
}

async function has(s: S, day: string, who: string): Promise<boolean[]> {
  const etc = await s.storage.findPath(etcDir(day));
  return [!!(await s.storage.findPath(dbDir(day, who))), !!(await s.storage.findPath(rstDir(day, who))),
    !!(etc && (await s.storage.findFile(etc, `${day}_${who}_etc.db`)))];
}

const subs = async (pg: Pg, day: string) =>
  ((await pg.query('select name from submissions where day = $1 order by name', [day])) as { name: string }[]).map((r) => r.name);

test('upload_rename: 그날 가 → 나 (Drive 세 곳·제출), 다른 날·다른 사람은 그대로, 그날 다시 계산 요청', async (t) => {
  const s = await setup(t);
  const r = await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.drive_renamed, 3);
  assert.equal(r.body.submissions, 1);
  assert.equal(r.body.compute, 'requested');
  assert.deepEqual(await has(s, C('20261115'), '가'), [false, false, false]);
  assert.deepEqual(await has(s, C('20261115'), '나'), [true, true, true]);
  assert.deepEqual(await has(s, C('20261116'), '가'), [true, true, true]);
  assert.deepEqual(await has(s, C('20261115'), '다'), [true, true, true]);
  assert.deepEqual(await subs(s.pg, D('2026-11-15')), ['나', '다']);
  assert.deepEqual(await subs(s.pg, D('2026-11-16')), ['가', '다']);
  assert.equal(s.dispatches.length, 1);
  assert.equal((s.dispatches[0] as any).client_payload.day, D('2026-11-15'));
});

test('upload_rename: 조사자 403 · 새 이름이 그날 이미 있으면 409(아무것도 안 바뀜) · 없는 사람·같은 이름·미래·날짜 없음 거절', async (t) => {
  const s = await setup(t);
  assert.equal((await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' }, '가')).status, 403);
  const c = await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '다' });
  assert.equal(c.status, 409);
  assert.deepEqual(await has(s, C('20261115'), '가'), [true, true, true]);
  assert.deepEqual(await subs(s.pg, D('2026-11-15')), ['가', '다']);
  assert.equal((await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '없는이' })).status, 404);
  assert.equal((await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '가' })).status, 400);
  assert.equal((await s.call({ action: 'upload_rename', day: D('2026-11-17'), name: '가', new_name: '나' })).status, 400);
  assert.equal((await s.call({ action: 'upload_rename', name: '가', new_name: '나' })).status, 400);
  assert.equal((await s.call({ action: 'upload_rename', day: D('2026-11-14'), name: '가', new_name: '나' })).status, 404); // 그날 올린 것 없음
  assert.equal(s.dispatches.length, 0);
});

test('upload_rename: Drive를 손으로 먼저 바꿨으면 제출만 옮긴다', async (t) => {
  const s = await setup(t);
  // 손으로 바꾼 것처럼: Drive 세 곳을 가 → 나
  const r1 = await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' });
  assert.equal(r1.status, 200);
  await s.pg.query(`update submissions set name = '가' where day = '${D('2026-11-15')}' and name = '나'`);
  const r2 = await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.drive_renamed, 0);
  assert.equal(r2.body.submissions, 1);
  assert.deepEqual(await subs(s.pg, D('2026-11-15')), ['나', '다']);
});

test('upload_rename: 새 이름 자료가 옛 이름 없는 자리(rst)에만 있어도 409 · 새 이름이 다른 도시를 골랐으면 409 · 7일 지난 날 400', async (t) => {
  const s = await setup(t);
  await s.storage.ensurePath(rstDir(C('20261115'), '나')); // 나 = rst부터 올리던 중(제출 없음)
  const r = await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' });
  assert.equal(r.status, 409);
  assert.deepEqual(await has(s, C('20261115'), '가'), [true, true, true]);
  assert.deepEqual(await subs(s.pg, D('2026-11-15')), ['가', '다']);

  const ids = ((await s.pg.query("insert into cities (name) values ('갑'), ('을') returning id")) as { id: number }[]).map((x) => x.id);
  await s.pg.query(`insert into upload_city (name, day, city_id) values ('가', '${D('2026-11-16')}', $1), ('나', '${D('2026-11-16')}', $2)`, ids);
  assert.equal((await s.call({ action: 'upload_rename', day: D('2026-11-16'), name: '가', new_name: '나' })).status, 409);
  assert.deepEqual(await has(s, C('20261116'), '가'), [true, true, true]);
  assert.equal((await s.call({ action: 'upload_rename', day: D('2026-11-09'), name: '가', new_name: '나' })).status, 400);
  assert.equal(s.dispatches.length, 0);
});

test('upload_rename: 그날 업로드로 센 링크(rst·gps)는 새 이름으로, 사람 완료 몫(done)은 그대로', async (t) => {
  const s = await setup(t);
  const [{ id }] = (await s.pg.query("insert into cities (name) values ('갑') returning id")) as { id: number }[];
  await s.pg.query("insert into boundaries (city_id, bid, polygon) values ($1, 'B1', '[[[0,0],[1,0],[1,1],[0,0]]]'::jsonb)", [id]);
  await s.pg.query(`insert into counted_links (city_id, kind, link_idx, bid, first_day, name, reason) values
    ($1, 'alley', 1, 'B1', '${D('2026-11-15')}', '가', 'rst'), ($1, 'alley', 2, 'B1', '${D('2026-11-15')}', '가', 'done'),
    ($1, 'alley', 3, 'B1', '${D('2026-11-16')}', '가', 'rst')`, [id]);
  const r = await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' });
  assert.equal(r.status, 200);
  assert.equal(r.body.counted_links, 1);
  const rows = (await s.pg.query('select link_idx, name from counted_links order by link_idx')) as { link_idx: number; name: string }[];
  assert.deepEqual(rows.map((x) => x.name), ['나', '가', '가']);
});

test('upload_rename: DB는 끝났는데 응답만 잃으면 Drive를 되돌리지 않는다(갈라지지 않음)', async (t) => {
  const s = await setup(t);
  s.lose.add('app_upload_rename');
  const r = await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await has(s, C('20261115'), '나'), [true, true, true]);
  assert.deepEqual(await subs(s.pg, D('2026-11-15')), ['나', '다']);
});

test('upload_rename: 같은 날 그 이름을 바꾸는 중(잠금)이면 409, 끝나면 잠금이 풀린다 · SQL 결과를 모르면(500) Drive를 되돌리지 않고 잠금은 푼다', async (t) => {
  const s = await setup(t);
  await s.pg.query(`insert into upload_rename_locks (day, name) values ('${D('2026-11-15')}', '나')`);
  assert.equal((await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' })).status, 409);
  assert.deepEqual(await has(s, C('20261115'), '가'), [true, true, true]);
  await s.pg.query('delete from upload_rename_locks');

  // SQL이 커밋 전에 실패(약속 안 된 500) — Drive는 새 이름 그대로, 잠금은 풀림
  await s.pg.query(`create or replace function public.app_upload_rename(p_actor text, p_day date, p_old text, p_new text)
    returns jsonb language plpgsql as $f$ begin raise exception 'boom'; end $f$`);
  const r = await s.call({ action: 'upload_rename', day: D('2026-11-15'), name: '가', new_name: '나' });
  assert.equal(r.status, 500);
  assert.deepEqual(await has(s, C('20261115'), '나'), [true, true, true]);
  assert.equal(((await s.pg.query('select count(*)::int n from upload_rename_locks')) as { n: number }[])[0].n, 0);
});
