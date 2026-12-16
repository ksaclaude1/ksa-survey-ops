// 113차: 업로더 창 "오늘 계산 결과" — app_my_day_result(이름·날) + Edge my_day_result(이름은 토큰에서만).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);
const DAY = '2026-11-24';
const NOW = new Date('2026-11-24T12:00:00Z');

type R = {
  day: string; submitted_at: string | null; covers_upload: boolean;
  run: { id: number; status: string; requested_at: string; finished_at: string | null } | null;
  km: { km: number; source: string } | null;
  done: { done_m: number; main_m: number; rk4_m: number; alley_m: number; done_boundaries: number } | null;
  boundaries: { bid: string; kind: string; links: number; reasons: string[]; status: string; prev_status: string | null; done_m: number; length_m: number }[];
  warnings: string[];
};

/** 제다(1)에 가의 B1(진행예정→진행중, 링크 3: rst 2·gps 1)·B2(진행중→완료, done 1), 나의 B3. 가는 10:00에 제출. */
async function seed(pg: Pg): Promise<number> {
  await pg.query("insert into users (name, pin_entry) values ('가', 'x'), ('나', 'y') on conflict do nothing");
  const [{ id }] = (await pg.query("insert into cities (name) values ('제다') returning id")) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon, length_m, assignee, status_auto, done_m, start_auto) values
    ($1, 'B1', $2::jsonb, 1000, '가', '진행중', 300, '2026-11-24'),
    ($1, 'B2', $2::jsonb, 2000, '가', '완료', 2000, '2026-11-20'),
    ($1, 'B3', $2::jsonb, 500, '나', '진행중', 100, '2026-11-24')`, [id, POLYGON]);
  await pg.query(`insert into counted_links (city_id, kind, link_idx, bid, first_day, name, reason) values
    ($1, 'alley', 1, 'B1', $2, '가', 'rst'), ($1, 'alley', 2, 'B1', $2, '가', 'rst'), ($1, 'alley', 3, 'B1', $2, '가', 'gps'),
    ($1, 'alley', 4, 'B2', $2, '가', 'done'), ($1, 'alley', 5, 'B2', '2026-11-23', '가', 'rst'),
    ($1, 'alley', 6, 'B3', $2, '나', 'rst')`, [id, DAY]);
  await pg.query(`insert into boundary_days (city_id, day, bid, status, done_m) values
    ($1, '2026-11-23', 'B2', '진행중', 1500), ($1, $2, 'B2', '완료', 2000), ($1, $2, 'B1', '진행중', 300)`, [id, DAY]);
  await pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, $2, '가', 112.5, '시트'), ($1, $2, '나', 40, '자동')`, [id, DAY]);
  await pg.query(`insert into daily_done (city_id, day, name, done_m, done_boundaries, main_m, rk4_m, alley_m) values
    ($1, $2, '가', 2800, 1, 500, 300, 2000)`, [id, DAY]);
  await pg.query(`insert into submissions (day, name, state, at) values ($1, '가', '완료', '2026-11-24T10:00:00Z')`, [DAY]);
  return id;
}

async function result(pg: Pg, name: string, day = DAY): Promise<R> {
  const [{ v }] = (await pg.query('select app_my_day_result($1, $2) as v', [name, day])) as { v: R }[];
  return v;
}

async function run(pg: Pg, status: string, requested: string, finished: string | null, warnings: string[] = []): Promise<void> {
  await pg.query('insert into compute_runs (day, reason, status, requested_at, finished_at, warnings) values ($1, $2, $3, $4, $5, $6::jsonb)',
    [DAY, 'late', status, requested, finished, JSON.stringify(warnings)]);
}

test('b113_ok_after_submission: 제출 뒤 끝난 run → covers_upload, 거리(시트)·실적·바운더리 상태 변화', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await seed(pg);
  await run(pg, 'ok', '2026-11-24T10:00:05Z', '2026-11-24T10:04:00Z');
  const r = await result(pg, '가');
  assert.equal(r.covers_upload, true);
  assert.equal(r.run!.status, 'ok');
  assert.ok(r.submitted_at);
  assert.deepEqual(r.km, { km: 112.5, source: '시트' });
  assert.deepEqual(r.done, { done_m: 2800, main_m: 500, rk4_m: 300, alley_m: 2000, done_boundaries: 1 });
  assert.deepEqual(r.boundaries.map((b) => [b.bid, b.kind, b.links, b.reasons, b.prev_status, b.status, b.done_m, b.length_m]), [
    ['B1', 'alley', 3, ['gps', 'rst'], '진행예정', '진행중', 300, 1000], // 그날 시작 → 진행예정에서
    ['B2', 'alley', 1, ['done'], '진행중', '완료', 2000, 2000], // 전날 찍은 상태에서
  ]);
  assert.ok(!JSON.stringify(r).includes('polygon'));
});

test('b113_run_pending: queued·running·제출 전에 끝난 run은 covers_upload false', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await seed(pg);
  await run(pg, 'ok', '2026-11-24T09:00:00Z', '2026-11-24T09:30:00Z'); // 제출 전에 끝남
  assert.equal((await result(pg, '가')).covers_upload, false);
  await run(pg, 'running', '2026-11-24T10:00:05Z', null);
  let r = await result(pg, '가');
  assert.equal(r.run!.status, 'running');
  assert.equal(r.covers_upload, false);
  await run(pg, 'queued', '2026-11-24T10:10:00Z', null); // 가장 최근 run = queued
  r = await result(pg, '가');
  assert.equal(r.run!.status, 'queued');
  assert.equal(r.covers_upload, false);
});

test('b113_warnings_filter: 그 이름이 든 경고 줄만, 많아야 20줄', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await seed(pg);
  const many = Array.from({ length: 30 }, (_, i) => `가 경고 ${i}`);
  await run(pg, 'ok', '2026-11-24T10:00:05Z', '2026-11-24T10:04:00Z', ['나 link_md5.txt 없음', '가 link_md5.txt 없음', ...many]);
  const r = await result(pg, '가');
  assert.equal(r.warnings.length, 20);
  assert.equal(r.warnings[0], '가 link_md5.txt 없음');
  assert.ok(r.warnings.every((w) => w.includes('가')));
  assert.deepEqual((await result(pg, '나')).warnings, ['나 link_md5.txt 없음']);
});

test('b113_unknown_name: 모르는 이름·기록 없는 날은 빈 모양', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await seed(pg);
  const r = await result(pg, '없는사람');
  assert.deepEqual({ ...r, day: undefined }, {
    day: undefined, submitted_at: null, run: null, covers_upload: false, km: null, done: null, boundaries: [], warnings: [],
  });
  const other = await result(pg, '나');
  assert.deepEqual(other.km, { km: 40, source: '자동' });
  assert.equal(other.done, null);
  assert.deepEqual(other.boundaries.map((b) => b.bid), ['B3']);
});

async function edge(t: TestContext) {
  const pg = await makePg();
  t.after(() => pg.close());
  await seed(pg);
  await run(pg, 'ok', '2026-11-24T10:00:05Z', '2026-11-24T10:04:00Z');
  const e1 = await pinEntry('1111');
  const e2 = await pinEntry('2222', 'cd'.repeat(16));
  await pg.query("update users set pin_entry = case name when '가' then $1 else $2 end", [e1, e2]); // seed가 먼저 만든 사용자
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 가: e1, 나: e2 }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, () => {});
  const call = (token: string, body: unknown) => handler(new Request('https://x.test/', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Uploader-Version': '26' }, body: JSON.stringify(body),
  }));
  return { pg, call, token: await tokenFor(e, '가', e1) };
}

test('b113_edge_action: 이름은 토큰에서(본문 name 무시), 모양 그대로, 날짜 두 모양·기본 오늘, 틀린 날·토큰 없음 거절', async (t) => {
  const { pg, call, token } = await edge(t);
  const want = await result(pg, '가');
  for (const body of [{ action: 'my_day_result', day: '20261124', name: '나' }, { action: 'my_day_result', day: DAY }, { action: 'my_day_result' }]) {
    const res = await call(token, body);
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(await res.json(), want);
  }
  for (const day of ['2026-13-01', '20261001', 'x', 20261124]) {
    assert.equal((await call(token, { action: 'my_day_result', day })).status, 400, String(day));
  }
  assert.equal((await call('bad', { action: 'my_day_result', day: DAY })).status, 401);
});
