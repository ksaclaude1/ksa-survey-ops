// Plan 4 T2: compute_targets·compute_record·실행 기록·관리자 RPC. SQL 직접(PGlite).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makePg, type Pg } from './pg.ts';

const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);
const DAY = '2026-11-05';
const YESTERDAY = '2026-11-04';

async function setup(t: TestContext): Promise<{ pg: Pg; cityId: number; run: number }> {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query("insert into users (name, pin_entry, is_admin) values ('관리자', 'x', true), ('조사자', 'y', false)");
  const [{ id }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, length_m, status_auto) values ($1, 'B1', $2::jsonb, 1234.5, '진행예정')`,
    [id, POLYGON],
  );
  return { pg, cityId: id, run: await runStart(pg, DAY) };
}

async function runStart(pg: Pg, day: string): Promise<number> {
  const [{ v }] = (await pg.query("select compute_run_start($1, 'all_done', null) as v", [day])) as { v: string }[];
  return Number(v);
}

type Rec = { rows: number; daily: number; counted: number; unknown_bids: string[]; unknown_names: string[]; warnings: string[] };
async function record(
  pg: Pg, run: number, cityId: number, day: string,
  rows: unknown[], daily: unknown[] = [], counted: unknown[] = [],
): Promise<Rec> {
  const [{ v }] = (await pg.query('select compute_record($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb) as v', [
    run, cityId, day, JSON.stringify(rows), JSON.stringify(daily), JSON.stringify(counted),
  ])) as { v: Rec }[];
  return v;
}

async function b1(pg: Pg, cityId: number): Promise<Record<string, unknown>> {
  const [r] = (await pg.query(
    `select status_auto, done_m, length_m, start_auto::text, start_auto_at, start_flag, end_auto::text, done_m_at
       from boundaries where city_id = $1 and bid = 'B1'`,
    [cityId],
  )) as Record<string, unknown>[];
  return r;
}

const row = (extra: Record<string, unknown> = {}) => ({ bid: 'B1', status: '진행중', done_m: 0, done_rk4_m: 0, start: null, end: null, ...extra });

test('compute_record_status_up_only: 완료 뒤 진행중 요청은 무시', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await record(pg, run, cityId, DAY, [row({ status: '완료' })]);
  await record(pg, run, cityId, DAY, [row({ status: '진행중' })]);
  assert.equal((await b1(pg, cityId)).status_auto, '완료');
});

test('compute_record_keeps_length_m: 총 연장은 안 건드림', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await record(pg, run, cityId, DAY, [row({ done_m: 500, length_m: 99 })]);
  const r = await b1(pg, cityId);
  assert.equal(r.length_m, 1234.5);
  assert.equal(r.done_m, 500);
});

test('compute_record_dates_only_stamp_on_change: 같은 값 두 번 → start_auto_at 그대로, null은 지우지 않음', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await record(pg, run, cityId, DAY, [row({ start: '2026-11-01', done_m: 10 })]);
  const first = await b1(pg, cityId);
  assert.equal(first.start_auto, '2026-11-01');
  assert.equal(first.start_flag, '자동');
  await pg.query("update boundaries set start_auto_at = '2026-10-01T00:00:00Z', done_m_at = '2026-10-01T00:00:00Z'");
  await record(pg, run, cityId, DAY, [row({ start: '2026-11-01', done_m: 10 })]);
  await record(pg, run, cityId, DAY, [row({ start: null, done_m: 10 })]);
  const again = await b1(pg, cityId);
  assert.equal(again.start_auto, '2026-11-01');
  assert.deepEqual(again.start_auto_at, new Date('2026-10-01T00:00:00Z'));
  assert.deepEqual(again.done_m_at, new Date('2026-10-01T00:00:00Z'));
  // 사람이 나중에 고친 시작일은 같은 자동 값이 다시 와도 유지된다(Review Focus 3).
  await pg.query("select app_set_dates('관리자', $1, 'B1', 'start', '2026-11-03')", [cityId]);
  await record(pg, run, cityId, DAY, [row({ start: '2026-11-01', done_m: 10 })]);
  const [v] = (await pg.query('select start_date::text, start_kind from v_boundaries where city_id = $1', [cityId])) as {
    start_date: string; start_kind: string;
  }[];
  assert.deepEqual(v, { start_date: '2026-11-03', start_kind: '수정됨' });
  // 자동 값이 실제로 바뀌면 at이 찍혀 자동이 이긴다.
  await record(pg, run, cityId, DAY, [row({ start: '2026-11-02', done_m: 10 })]);
  const [w] = (await pg.query('select start_date::text from v_boundaries where city_id = $1', [cityId])) as { start_date: string }[];
  assert.equal(w.start_date, '2026-11-02');
});

test('compute_record_idempotent_same_day: 같은 p_day 두 번 → counted·daily 개수 같음', async (t) => {
  const { pg, cityId, run } = await setup(t);
  const daily = [{ name: '조사자', km: 3.5, done_m: 120, done_boundaries: 1 }, { name: '모르는이', km: 1, done_m: 0, done_boundaries: 0 }];
  const counted = [
    { kind: 'alley', link_idx: 1, bid: 'B1', name: '조사자', reason: 'gps' },
    { kind: 'alley', link_idx: 2, bid: 'B1', name: '조사자', reason: 'done' },
  ];
  const a = await record(pg, run, cityId, DAY, [row(), row({ bid: 'NOPE' })], daily, counted);
  const b = await record(pg, run, cityId, DAY, [row()], daily, counted.slice(0, 1)); // 재계산이 하나만 냄 → 그날 것은 하나
  assert.deepEqual(a, { rows: 1, daily: 1, counted: 2, unknown_bids: ['NOPE'], unknown_names: ['모르는이'], warnings: [] });
  assert.equal(b.counted, 1);
  const counts = (await pg.query(
    `select (select count(*) from counted_links)::int as c, (select count(*) from daily_km)::int as k,
            (select count(*) from daily_done)::int as d`,
  )) as { c: number; k: number; d: number }[];
  assert.deepEqual(counts[0], { c: 1, k: 1, d: 1 });
  await record(pg, run, cityId, DAY, [row()], daily, counted);
  const [{ c }] = (await pg.query('select count(*)::int as c from counted_links')) as { c: number }[];
  assert.equal(c, 2);
});

test('12-19 compute_rebuild: 러너는 그 도시·그날 목록만 읽고 읽은 것만 지운다 · 비서(ai_writer)는 못 씀', async (t) => {
  const { pg, cityId } = await setup(t);
  await pg.query(`insert into boundaries (city_id, bid, polygon, length_m) values ($1, 'B2', $2::jsonb, 1)`, [cityId, POLYGON]);
  await pg.query(`insert into compute_rebuild (city_id, day, bid) values ($1, $2, 'B1'), ($1, $2, 'B2'), ($1, $3, 'B1')`, [cityId, DAY, YESTERDAY]);
  const bids = async (day: string) => ((await pg.query('select compute_rebuild_bids($1, $2) as v', [cityId, day])) as { v: string[] }[])[0].v;
  assert.deepEqual(await bids(DAY), ['B1', 'B2']);
  await pg.query(`select compute_rebuild_done($1, $2, array['B1'])`, [cityId, DAY]);
  assert.deepEqual(await bids(DAY), ['B2']);
  assert.deepEqual(await bids(YESTERDAY), ['B1']);
  const [p] = await pg.query(`select has_table_privilege('ai_writer', 'public.compute_rebuild', 'insert') as w,
                                     has_table_privilege('ai_writer', 'public.compute_rebuild', 'delete') as d`);
  assert.deepEqual(p, { w: false, d: false });
});

test('compute_record_counted_first_day_wins: 어제 센 링크를 오늘 다시 보내도 first_day 어제', async (t) => {
  const { pg, cityId, run } = await setup(t);
  const link = { kind: 'alley', link_idx: 7, bid: 'B1', name: '조사자', reason: 'gps' };
  await record(pg, run, cityId, YESTERDAY, [], [], [link]);
  const r = await record(pg, run, cityId, DAY, [], [], [link]);
  assert.equal(r.counted, 0);
  const [{ first_day }] = (await pg.query('select first_day::text from counted_links')) as { first_day: string }[];
  assert.equal(first_day, YESTERDAY);
});

test('compute_record_bad_shape: 잘못된 모양은 bad_request, 앞 행도 안 남음', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await assert.rejects(record(pg, run, cityId, DAY, [row({ status: '완료' }), row({ done_m: 'x' })]), /bad_request/);
  await assert.rejects(record(pg, run, cityId, DAY, [], [], [{ kind: 'alley', link_idx: 1.5, bid: 'B1', reason: 'gps' }]), /bad_request/);
  await assert.rejects(record(pg, run, cityId, DAY, [row({ start: 'not-a-date' })]), /bad_request/);
  for (const bad of ['today', 'infinity', 'epoch', '2026-11-5']) {
    await assert.rejects(record(pg, run, cityId, DAY, [row({ end: bad })]), /bad_request/);
  }
  assert.equal((await b1(pg, cityId)).status_auto, '진행예정');
});

test('compute_targets_excludes_today_counted: 그날 센 링크는 빼고 준다', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await pg.query("insert into submissions (day, name, state, rst_files) values ($1, '조사자', '완료', 2)", [DAY]);
  await record(pg, run, cityId, YESTERDAY, [], [], [{ kind: 'alley', link_idx: 1, bid: 'B1', name: '조사자', reason: 'rst' }]);
  await record(pg, run, cityId, DAY, [], [], [{ kind: 'main', link_idx: 2, bid: 'B1', name: '조사자', reason: 'rst' }]);
  // 완료 처리는 기록 뒤에(T2b: 완료된 바운더리는 지난 날 계산값을 받지 않는다 — 동결).
  await pg.query("update boundaries set manual_done = true, manual_at = '2026-11-04T22:00:00Z'"); // 리야드 11-05 01:00
  const [{ v }] = (await pg.query('select compute_targets($1) as v', [DAY])) as { v: any }[];
  assert.deepEqual(v.counted, [{ city_id: cityId, kind: 'alley', link_idx: 1, bid: 'B1', first_day: YESTERDAY, reason: 'rst' }]);
  assert.deepEqual(v.submissions, [{ name: '조사자', state: '완료' }]);
  assert.deepEqual(v.frozen_counted, []);
  assert.equal(v.cities.length, 1);
  const c = v.cities[0];
  assert.equal(c.main_calc, 'rst');
  assert.equal(c.network_md5, null);
  assert.deepEqual(c.boundaries[0], {
    bid: 'B1', kind: 'alley', polygon: JSON.parse(POLYGON), length_m: 1234.5, status_auto: '진행예정',
    start_auto: null, end_auto: null, manual_done: true, manual_day: DAY, assignee: null, done_m: 0, done_rk4_m: 0, frozen: false, field: false,
    field_done: false, field_off: false, link_idx: null, link_stale: false, // 63차: 메인 링크 묶음 목록(없으면 null)·옛 링크 기준
  });
});

test('compute_request_admin_only: 조사자는 forbidden(403)', async (t) => {
  const { pg } = await setup(t);
  await assert.rejects(pg.query("select app_compute_request('조사자', (now() at time zone 'Asia/Riyadh')::date)"), /forbidden/);
  await assert.rejects(pg.query("select app_city_set_main_calc('조사자', 1, 'gps')"), /forbidden/);
  const [{ v }] = (await pg.query("select app_compute_request('관리자', (now() at time zone 'Asia/Riyadh')::date) as v")) as {
    v: { run_id: number };
  }[];
  const [r] = (await pg.query('select reason, status, requested_by from compute_runs where id = $1', [v.run_id])) as unknown[];
  assert.deepEqual(r, { reason: 'manual', status: 'queued', requested_by: '관리자' });
});

test('compute_request_too_old_400: 리야드 오늘−6일보다 이전·미래는 bad_request', async (t) => {
  const { pg } = await setup(t);
  const today = "(now() at time zone 'Asia/Riyadh')::date";
  await assert.rejects(pg.query(`select app_compute_request('관리자', ${today} - 7)`), /bad_request/);
  await assert.rejects(pg.query(`select app_compute_request('관리자', ${today} + 1)`), /bad_request/);
  await pg.query(`select app_compute_request('관리자', ${today} - 6)`);
});

test('dashboard_has_last_run_and_main_calc: 마지막 run·계산 방식·daily_done 14일', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await pg.query("select app_city_set_main_calc('관리자', $1, 'gps')", [cityId]);
  await assert.rejects(pg.query("select app_city_set_main_calc('관리자', $1, 'xx')", [cityId]), /bad_request/);
  await record(pg, run, cityId, DAY, [], [{ name: '조사자', km: 2, done_m: 50, done_boundaries: 0 }]);
  await record(pg, run, cityId, '2026-10-20', [], [{ name: '조사자', km: 1, done_m: 10, done_boundaries: 0 }]); // 14일 밖
  const run2 = await runStart(pg, DAY);
  await pg.query("select compute_run_finish($1, 'failed', '[\"탭 없음\"]'::jsonb, '도시 A 실패')", [run2]);
  const [{ v }] = (await pg.query("select app_dashboard('관리자', $1, $2) as v", [cityId, DAY])) as { v: any }[];
  assert.equal(v.main_calc, 'gps');
  assert.equal(v.last_run.id, run2);
  assert.equal(v.last_run.status, 'failed');
  assert.equal(v.last_run.reason, 'all_done');
  assert.equal(v.last_run.day, DAY);
  assert.deepEqual(v.last_run.warnings, ['탭 없음']);
  assert.equal(v.last_run.error, '도시 A 실패');
  assert.ok(v.last_run.finished_at);
  assert.deepEqual(v.daily_done, [{ day: DAY, name: '조사자', done_m: 50, done_boundaries: 0, main_m: null, rk4_m: null, alley_m: null }]);
});

test('compute_targets_lists_later_counted: 뒤 날짜에 센 링크도 주고, 지난 날 재계산은 다시 넣지 않음 (I1)', async (t) => {
  const { pg, cityId, run } = await setup(t);
  const link = { kind: 'alley', link_idx: 9, bid: 'B1', name: '조사자', reason: 'gps' };
  await record(pg, run, cityId, YESTERDAY, [], [], [link]); // D−1
  const D3 = '2026-11-02';
  const [{ v }] = (await pg.query('select compute_targets($1) as v', [D3])) as { v: any }[];
  assert.deepEqual(v.counted, [{ city_id: cityId, kind: 'alley', link_idx: 9, bid: 'B1', first_day: YESTERDAY, reason: 'gps' }]);
  const r = await record(pg, run, cityId, D3, [], [], [link]);
  assert.equal(r.counted, 0);
  const rows = (await pg.query('select first_day::text from counted_links')) as { first_day: string }[];
  assert.deepEqual(rows, [{ first_day: YESTERDAY }]);
});

test('compute_record_rerun_drops_missing_names: [A,B] 다음 [A] → A만, 시트 줄은 그대로 (I2)', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await pg.query("insert into users (name, pin_entry) values ('조사자2', 'z')");
  await pg.query("insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-01', '조사자2', 5, '시트')", [cityId]);
  const d = (name: string) => ({ name, km: 1, done_m: 10, done_boundaries: 0 });
  await record(pg, run, cityId, DAY, [], [d('조사자'), d('조사자2')]);
  await record(pg, run, cityId, DAY, [], [d('조사자')]);
  const km = (await pg.query('select day::text, name, source from daily_km order by day, name')) as unknown[];
  assert.deepEqual(km, [
    { day: '2026-11-01', name: '조사자2', source: '시트' },
    { day: DAY, name: '조사자', source: '자동' },
  ]);
  const done = (await pg.query('select name from daily_done')) as unknown[];
  assert.deepEqual(done, [{ name: '조사자' }]);
});

test('compute_record_warns_start_after_end: 자동 시작일 > 보이는 완료일이면 경고만 (M1)', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await pg.query("update boundaries set end_manual = '2026-11-01', end_manual_at = '2026-10-01T00:00:00Z'");
  // T2b: 완료일이 있으면 완료(동결)라 계산값을 안 받는다 — 사람이 진행중으로 내린 뒤라야 이 경고가 생길 수 있다.
  await pg.query("update boundaries set status_manual = '진행중', status_manual_at = '2026-10-02T00:00:00Z'");
  const r = await record(pg, run, cityId, DAY, [row({ start: '2026-11-03' })]);
  assert.equal(r.rows, 1);
  assert.deepEqual(r.warnings, ['B1 자동 시작일이 완료일보다 늦음']);
});

test('compute_run_finish_only_open: 끝난 run은 stale, 없는 run은 not_found (M4)', async (t) => {
  const { pg, run } = await setup(t);
  await pg.query("select compute_run_finish($1, 'running', null, null)", [run]);
  await pg.query("select compute_run_finish($1, 'ok', '[]'::jsonb, null)", [run]);
  await assert.rejects(pg.query("select compute_run_finish($1, 'running', null, null)", [run]), /stale/);
  await assert.rejects(pg.query("select compute_run_finish(99999, 'ok', null, null)"), /not_found/);
  const [r] = (await pg.query('select status from compute_runs where id = $1', [run])) as unknown[];
  assert.deepEqual(r, { status: 'ok' });
});

test('dashboard_last_run_surveyor_no_error: 조사자는 오류·경고 글을 못 봄 (M5)', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await pg.query("update users set is_surveyor = true where name = '조사자'");
  await pg.query("select compute_run_finish($1, 'failed', '[\"경고\"]'::jsonb, '실패 이유')", [run]);
  const [{ v }] = (await pg.query("select app_dashboard('조사자', $1, $2) as v", [cityId, DAY])) as { v: any }[];
  assert.deepEqual(Object.keys(v.last_run).sort(), ['day', 'finished_at', 'id', 'reason', 'requested_at', 'status']);
  assert.equal(v.last_run.status, 'failed');
});

// 47차 리뷰 I4(20261108000400_alley_rule.sql): 'migrate'로 센 링크를 받고(이름 없음), 도시마다 새 규칙 첫 실행 날짜를 남긴다.
test('compute_record_accepts_migrate_and_alley_rule_mark', async (t) => {
  const { pg, cityId, run } = await setup(t);
  const migrate = { kind: 'alley', link_idx: 7, bid: 'B1', name: null, reason: 'migrate' };
  const r = await record(pg, run, cityId, DAY, [row({ done_m: 100 })], [], [migrate]);
  assert.equal(r.counted, 1);
  const got = (await pg.query('select reason, name, first_day::text as d from counted_links where city_id = $1', [cityId])) as Record<string, unknown>[];
  assert.deepEqual(got, [{ reason: 'migrate', name: null, d: DAY }]);
  await assert.rejects(pg.query("insert into counted_links (city_id, kind, link_idx, bid, first_day, reason) values ($1, 'alley', 8, 'B1', $2, 'bogus')", [cityId, DAY]));

  const done = async () => ((await pg.query('select compute_alley_rule_done() as v')) as { v: Record<string, string> }[])[0].v;
  assert.deepEqual(await done(), {});
  await pg.query('select compute_alley_rule_mark($1, $2)', [cityId, DAY]);
  await pg.query('select compute_alley_rule_mark($1, $2)', [cityId, '2026-11-09']); // 처음 날짜 그대로
  assert.deepEqual(await done(), { [String(cityId)]: DAY }); // 재리뷰 N1: 도시 → 첫 날(러너가 day <= 첫 날이면 migrate)
  const [{ value }] = (await pg.query("select value from settings where key = 'alley_rule_v2'")) as { value: Record<string, string> }[];
  assert.deepEqual(value, { [String(cityId)]: DAY });
  await assert.rejects(pg.query('select compute_alley_rule_mark($1, $2)', [999999, DAY]), /bad_request/);
  // 51차 보정 3: LINK_K 규칙(v3) 첫 실행 표시 — v2와 따로(같은 모양), 처음 날짜가 이김
  const v3 = async () => ((await pg.query('select compute_alley_rule_v3_done() as v')) as { v: Record<string, string> }[])[0].v;
  assert.deepEqual(await v3(), {});
  await pg.query('select compute_alley_rule_v3_mark($1, $2)', [cityId, '2026-11-09']);
  await pg.query('select compute_alley_rule_v3_mark($1, $2)', [cityId, '2026-11-10']);
  assert.deepEqual(await v3(), { [String(cityId)]: '2026-11-09' });
  assert.deepEqual(await done(), { [String(cityId)]: DAY }); // v2 표시는 그대로
  await assert.rejects(pg.query('select compute_alley_rule_v3_mark($1, $2)', [999999, DAY]), /bad_request/);
});

// 49차 D: p_rk4 = {bid: 배정 RK4 길이 합} → boundaries.rk4_total_m(모든 바운더리, 바뀐 것만). 옛 6인자 호출도 그대로.
test('compute_record_writes_rk4_total_m_and_dashboards_show_it', async (t) => {
  const { pg, cityId, run } = await setup(t);
  await pg.query(`insert into boundaries (city_id, bid, polygon, length_m, kind) values ($1, 'M-1', $2::jsonb, 500, 'main')`, [cityId, POLYGON]);
  const rk4 = async () => (await pg.query('select bid, rk4_total_m, done_m_at from boundaries where city_id = $1 order by bid', [cityId])) as any[];
  assert.deepEqual((await rk4()).map((r) => r.rk4_total_m), [null, null]); // 계산 전 = null
  await record(pg, run, cityId, DAY, []); // 옛 러너(p_rk4 없음) — 손대지 않음
  assert.deepEqual((await rk4()).map((r) => r.rk4_total_m), [null, null]);
  const call = (v: unknown) => pg.query('select compute_record($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb) as v',
    [run, cityId, DAY, '[]', '[]', '[]', JSON.stringify(v)]);
  await call({ B1: 300.5, 'M-1': 0, NOPE: 1 }); // 없는 bid는 무시, rst 행 없어도 기록
  const got = await rk4();
  assert.deepEqual(got.map((r) => [r.bid, r.rk4_total_m]), [['B1', 300.5], ['M-1', 0]]);
  assert.deepEqual(got.map((r) => r.done_m_at), [null, null]); // 완료 연장 시각은 안 건드림
  for (const bad of [{ B1: -1 }, { B1: '3' }, [1], { B1: null }]) await assert.rejects(call(bad), /bad_request/);
  for (const fn of ['app_dashboard', 'app_dashboard_light']) {
    const [{ v }] = (await pg.query(`select ${fn}('관리자', $1, $2) as v`, [cityId, DAY])) as { v: any }[];
    const b = v.boundaries.find((x: any) => x.bid === 'B1');
    assert.deepEqual([b.rk4_total_m, b.done_rk4_m], [300.5, 0], fn);
  }
  const [{ ov }] = (await pg.query("select app_overview('조사자', false) as ov")) as { ov: any }[];
  const ob = ov.rows[0].boundaries.find((x: any) => x.bid === 'B1');
  assert.deepEqual([ob.rk4_total_m, ob.done_rk4_m], [300.5, 0]);
  // 리뷰 I1·I2: 러너가 계산하는 도시(도로망 있음·시트 전용 아님)인지, 도시 총 연장이 있는지
  const flags = async () => {
    const [{ v }] = (await pg.query("select app_dashboard_light('관리자', $1, $2) as v", [cityId, DAY])) as { v: any }[];
    const [{ o }] = (await pg.query("select app_overview('조사자', false) as o")) as { o: any }[];
    return [v.rk4_ready, o.rows[0].rk4_ready, o.rows[0].has_city_total];
  };
  assert.deepEqual(await flags(), [false, false, false]); // 도로망 없음
  await pg.query("update cities set network_md5 = 'abc', total_m = 5000 where id = $1", [cityId]);
  assert.deepEqual(await flags(), [true, true, true]);
  await pg.query('update cities set sheet_only = true where id = $1', [cityId]);
  assert.deepEqual((await flags()).slice(0, 2), [false, false]); // 시트 전용은 계산 안 함
});

test('b102_done_links_move_with_end_date: 실적 잡힌 뒤 완료일을 바꾸면 남은 링크 실적이 새 완료일로', async (t) => {
  const { pg, cityId } = await setup(t);
  const link = { kind: 'alley', link_idx: 1, bid: 'B1', name: '조사자', reason: 'done' };
  const where = async () => ((await pg.query("select first_day::text as d from counted_links where city_id = $1 and link_idx = 1", [cityId])) as { d: string }[]).map((r) => r.d);
  const targets = async (day: string) => ((await pg.query('select compute_targets($1) as v', [day])) as { v: any }[])[0].v;
  const late = async () => ((await pg.query("select compute_late_manual_days('2026-11-01', '2026-11-08') as v")) as { v: any[] }[])[0].v.map((x) => x.day);
  // 11-05에 완료일 11-05 → 11-05 계산이 남은 링크를 11-05 실적으로
  await pg.query("update boundaries set assignee = '조사자', end_manual = '2026-11-05', end_manual_at = '2026-11-05 12:00:00+00' where bid = 'B1'");
  await record(pg, await runStart(pg, '2026-11-05'), cityId, '2026-11-05', [], [], [link]);
  assert.deepEqual(await where(), ['2026-11-05']);
  // 완료일을 11-04로 고침 → 따라잡기 = 11-04(새)·11-05(옛). 옛 날 계산은 그 링크를 남기지 않고, 새 날 계산은 다시 센다.
  await pg.query("update boundaries set end_manual = '2026-11-04' where bid = 'B1'");
  assert.deepEqual(await late(), ['2026-11-04', '2026-11-05']);
  assert.equal((await targets('2026-11-05')).frozen_counted.length, 0);
  await record(pg, await runStart(pg, '2026-11-05'), cityId, '2026-11-05', [], [], []);
  assert.deepEqual(await where(), []);
  assert.equal((await targets('2026-11-04')).counted.length, 0);
  await record(pg, await runStart(pg, '2026-11-04'), cityId, '2026-11-04', [], [], [link]);
  assert.deepEqual(await where(), ['2026-11-04']);
  assert.deepEqual(await late(), []); // 옛 날·새 날 다 처리됨
  // 새 날을 먼저 계산해도 옮겨진다(옛 줄이 막지 않음)
  await pg.query("update boundaries set end_manual = '2026-11-03' where bid = 'B1'");
  assert.equal((await targets('2026-11-03')).counted.length, 0);
  await record(pg, await runStart(pg, '2026-11-03'), cityId, '2026-11-03', [], [], [link]);
  assert.deepEqual(await where(), ['2026-11-03']);
});
