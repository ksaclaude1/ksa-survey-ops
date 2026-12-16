// Plan 4 T6 리뷰 I1: 러너 읽기 RPC(compute_ok_days·compute_city_boundaries) — SQL 직접(PGlite).
// Plan 4 T8 리뷰 I2: compute_day_ok(--if-not-done이 쓰는, 20261105000700)도 같이.
// 6차 C: compute_late_manual_days(20261105001100) — 그날 계산 뒤 사람이 완료한 바운더리.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makePg, type Pg } from './pg.ts';

const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

async function setup(t: TestContext): Promise<{ pg: Pg; cityId: number }> {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query("insert into users (name, pin_entry, is_admin, is_surveyor) values ('조사자', 'y', false, true)");
  const [{ id }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  return { pg, cityId: id };
}

test('compute_ok_days: 끝난 실행(ok·failed)이 있는 날만, 범위 (after, until], 오름차순·중복 없음', async (t) => {
  const { pg } = await setup(t);
  for (const [day, status] of [
    ['2026-11-04', 'ok'], ['2026-11-08', 'ok'], ['2026-11-06', 'failed'], ['2026-11-06', 'ok'],
    ['2026-11-07', 'queued'], ['2026-11-09', 'running'], ['2026-11-10', 'ok'], ['2026-11-05', 'ok'],
  ]) {
    await pg.query("insert into compute_runs (day, reason, status) values ($1, 'manual', $2)", [day, status]);
  }
  const [{ v }] = (await pg.query("select compute_ok_days('2026-11-05', '2026-11-09')::text[] as v")) as { v: string[] }[];
  assert.deepEqual(v, ['2026-11-06', '2026-11-08']);
  const [{ e }] = (await pg.query("select compute_ok_days('2026-12-01', '2026-12-31')::text[] as e")) as { e: string[] }[];
  assert.deepEqual(e, []);
});

test('compute_city_boundaries: 보이는 상태·날짜(사람 날짜가 이김), 그 도시만, bid 순', async (t) => {
  const { pg, cityId } = await setup(t);
  const [{ id: other }] = (await pg.query("insert into cities (name) values ('다른시') returning id")) as { id: number }[];
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, length_m, status_auto, assignee, start_auto) values
       ($1, 'B2', $2::jsonb, 2000, '진행예정', null, null), ($1, 'B1', $2::jsonb, 1000, '진행중', '조사자', '2026-11-01'),
       ($3, 'X1', $2::jsonb, 5, '진행중', null, null)`,
    [cityId, POLYGON, other],
  );
  await pg.query("update boundaries set start_manual = '2026-10-30', start_manual_at = now() where bid = 'B1' -- 사람이 나중에 고침");
  const [{ v }] = (await pg.query('select compute_city_boundaries($1) as v', [cityId])) as { v: unknown[] }[];
  assert.deepEqual(v, [
    { bid: 'B1', kind: 'alley', assignee: '조사자', length_m: 1000, status: '진행중', sheet_status: '진행중', start_date: '2026-10-30', end_date: null },
    { bid: 'B2', kind: 'alley', assignee: null, length_m: 2000, status: '진행예정', sheet_status: '진행예정', start_date: null, end_date: null },
  ]);
});

test('compute_day_ok: 그 날 상태 ok인 실행이 있을 때만 true(failed·running은 다시 시도해야 하니 false)', async (t) => {
  const { pg } = await setup(t);
  for (const [day, status] of [['2026-11-05', 'failed'], ['2026-11-05', 'running'], ['2026-11-05', 'queued']]) {
    await pg.query("insert into compute_runs (day, reason, status) values ($1, 'manual', $2)", [day, status]);
  }
  const [{ v: before }] = (await pg.query("select compute_day_ok('2026-11-05') as v")) as { v: boolean }[];
  assert.equal(before, false);
  await pg.query("insert into compute_runs (day, reason, status) values ('2026-11-05', 'deadline', 'ok')");
  const [{ v: after }] = (await pg.query("select compute_day_ok('2026-11-05') as v")) as { v: boolean }[];
  assert.equal(after, true);
  const [{ v: other }] = (await pg.query("select compute_day_ok('2026-11-06') as v")) as { v: boolean }[];
  assert.equal(other, false);
});

test('compute_queued_runs: queued인 run만 id 오름차순 {id, day, reason} (최종 리뷰 I1)', async (t) => {
  const { pg } = await setup(t);
  const ids: number[] = [];
  for (const [day, status, reason] of [
    ['2026-11-05', 'queued', 'late'], ['2026-11-04', 'ok', 'manual'], ['2026-11-03', 'queued', 'manual'],
    ['2026-11-05', 'running', 'all_done'], ['2026-11-05', 'failed', 'all_done'],
  ]) {
    const [{ id }] = (await pg.query('insert into compute_runs (day, reason, status) values ($1, $2, $3) returning id',
      [day, reason, status])) as { id: number }[];
    ids.push(Number(id));
  }
  const [{ v }] = (await pg.query('select compute_queued_runs() as v')) as { v: unknown }[];
  assert.deepEqual(v, [{ id: ids[0], day: '2026-11-05', reason: 'late' }, { id: ids[2], day: '2026-11-03', reason: 'manual' }]);
});

test('compute_late_manual_days: 사람 완료일 중 처리 표시(manual_rk4_day)가 다른 것만, [after, until), 날짜·bid 순', async (t) => {
  const { pg, cityId } = await setup(t);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, length_m, status_auto) values
       ($1, 'L2', $2::jsonb, 1, '진행중'), ($1, 'L1', $2::jsonb, 1, '진행중'), ($1, 'DONE', $2::jsonb, 1, '진행중'),
       ($1, 'END', $2::jsonb, 1, '진행중'), ($1, 'OLD', $2::jsonb, 1, '진행중'), ($1, 'AUTO', $2::jsonb, 1, '완료'),
       ($1, 'UNDONE', $2::jsonb, 1, '진행중'), ($1, 'MOVED', $2::jsonb, 1, '진행중')`,
    [cityId, POLYGON],
  );
  // 리야드 = UTC+3. 15:00Z = 18:00 리야드.
  const done = (bid: string, at: string) =>
    pg.query("update boundaries set status_manual = '완료', status_manual_at = $2 where bid = $1", [bid, at]);
  await done('L2', '2026-11-05T15:00:00Z');
  await done('L1', '2026-11-05T15:30:00Z');
  await done('DONE', '2026-11-05T13:00:00Z');
  await pg.query("update boundaries set manual_rk4_day = '2026-11-05' where bid = 'DONE'"); // 처리됨
  await done('OLD', '2026-11-03T15:00:00Z'); // p_after 밖
  await done('UNDONE', '2026-11-05T15:00:00Z');
  await pg.query("update boundaries set status_manual = '진행중', status_manual_at = '2026-11-05T15:10:00Z' where bid = 'UNDONE'");
  await done('MOVED', '2026-11-04T15:00:00Z');
  await pg.query("update boundaries set manual_rk4_day = '2026-11-04' where bid = 'MOVED'");
  await done('MOVED', '2026-11-05T16:00:00Z'); // 다른 날 다시 완료 → 다시 늦은 날
  await pg.query("update boundaries set end_manual = '2026-11-04', end_manual_at = '2026-11-04T16:00:00Z' where bid = 'END'");
  await pg.query("update boundaries set end_auto = '2026-11-05', end_auto_at = '2026-11-05T15:00:00Z' where bid = 'AUTO'"); // 자동 완료
  const [{ v }] = (await pg.query("select compute_late_manual_days('2026-11-04', '2026-11-07') as v")) as { v: unknown }[];
  assert.deepEqual(v, [
    { day: '2026-11-04', city_id: cityId, bid: 'END' },
    { day: '2026-11-05', city_id: cityId, bid: 'L1' },
    { day: '2026-11-05', city_id: cityId, bid: 'L2' },
    { day: '2026-11-05', city_id: cityId, bid: 'MOVED' },
  ]);
  const [{ v: until }] = (await pg.query("select compute_late_manual_days('2026-11-01', '2026-11-05') as v")) as { v: unknown }[];
  assert.deepEqual(until, [{ day: '2026-11-03', city_id: cityId, bid: 'OLD' }, { day: '2026-11-04', city_id: cityId, bid: 'END' }]);
});

test('compute_record: 사람 완료일 기록이 성공하면 manual_rk4_day 표시 — run 요청 뒤 완료·실패한 기록·다른 날은 표시 안 함', async (t) => {
  const { pg, cityId } = await setup(t);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, length_m, status_auto) values
       ($1, 'B1', $2::jsonb, 1, '진행중'), ($1, 'B2', $2::jsonb, 1, '진행중'), ($1, 'B3', $2::jsonb, 1, '진행중')`,
    [cityId, POLYGON],
  );
  const done = (bid: string, at: string) =>
    pg.query("update boundaries set status_manual = '완료', status_manual_at = $2 where bid = $1", [bid, at]);
  await done('B1', '2026-11-05T15:00:00Z');
  await done('B2', '2026-11-05T17:00:00Z'); // run 요청(16:00Z) 뒤 — compute_targets가 못 봤을 수 있음
  await done('B3', '2026-11-04T15:00:00Z'); // 다른 날
  const [{ id: run }] = (await pg.query(
    "insert into compute_runs (day, reason, status, requested_at) values ('2026-11-05', 'late', 'running', '2026-11-05T16:00:00Z') returning id",
  )) as { id: number }[];
  const rk4 = async () => Object.fromEntries(((await pg.query('select bid, manual_rk4_day::text as d from boundaries order by bid')) as
    { bid: string; d: string | null }[]).map((r) => [r.bid, r.d]));
  await assert.rejects(pg.query(
    "select compute_record($1, $2, '2026-11-05', '[{\"bid\":\"B1\",\"status\":\"bogus\",\"done_m\":0,\"done_rk4_m\":0}]', '[]', '[]')",
    [run, cityId]));
  assert.deepEqual(await rk4(), { B1: null, B2: null, B3: null }); // 실패한 기록 → 표시 없음(다음 계산이 다시)
  await pg.query("select compute_record($1, $2, '2026-11-05', '[]', '[]', '[]')", [run, cityId]);
  assert.deepEqual(await rk4(), { B1: '2026-11-05', B2: null, B3: null });
  const [{ v }] = (await pg.query("select compute_late_manual_days('2026-11-01', '2026-11-06') as v")) as { v: unknown }[];
  assert.deepEqual(v, [{ day: '2026-11-04', city_id: cityId, bid: 'B3' }, { day: '2026-11-05', city_id: cityId, bid: 'B2' }]);
});

test('late_manual 백필(리뷰 C1): 끝난 실행 없는 지난 날·실행 전 행동 → 처리됨, 실행 뒤 행동·오늘 → 안 됨', async (t) => {
  const { pg, cityId } = await setup(t);
  const sql = readFileSync(new URL('../../../migrations/20261105001100_late_manual.sql', import.meta.url), 'utf8');
  const backfill = sql.slice(sql.indexOf('-- backfill:begin'), sql.indexOf('-- backfill:end'));
  assert.ok(backfill.includes('update public.boundaries'));
  const [{ today, d3, d2 }] = (await pg.query(
    `select r::text as today, (r - 3)::text as d3, (r - 2)::text as d2
       from (select (now() at time zone 'Asia/Riyadh')::date as r) as x`)) as { today: string; d3: string; d2: string }[];
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, length_m, status_auto) values
       ($1, 'PRE', $2::jsonb, 1, '진행중'), ($1, 'AFTER', $2::jsonb, 1, '진행중'), ($1, 'BEFORE', $2::jsonb, 1, '진행중'),
       ($1, 'TODAY', $2::jsonb, 1, '진행중')`,
    [cityId, POLYGON],
  );
  // 리야드 = UTC+3 — T06:00Z = 09:00 리야드(같은 날)
  const done = (bid: string, day: string, hh: string) =>
    pg.query(`update boundaries set status_manual = '완료', status_manual_at = $2::timestamptz where bid = $1`,
      [bid, `${day}T${hh}:00:00Z`]);
  await done('PRE', d3, '06'); // 파이프라인 전 — 그날 실행 없음
  await pg.query("insert into compute_runs (day, reason, status, requested_at) values ($1, 'deadline', 'ok', $2)", [d2, `${d2}T05:00:00Z`]);
  await done('AFTER', d2, '06'); // 그날 계산 뒤 완료 → 늦음
  await done('BEFORE', d2, '04'); // 그날 계산 전 완료 → 이미 셈
  await done('TODAY', today, '00'); // 오늘 — 오늘 계산 몫
  await pg.query("update boundaries set manual_rk4_day = null");
  await pg.query(backfill);
  const rows = (await pg.query('select bid, manual_rk4_day::text as d from boundaries order by bid')) as { bid: string; d: string | null }[];
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.bid, r.d])), { AFTER: null, BEFORE: d2, PRE: d3, TODAY: null });
});

test('compute_late_manual_skip(리뷰 M4): 그 날 사람 완료인 바운더리만 처리됨 표시, 다시 부르면 0', async (t) => {
  const { pg, cityId } = await setup(t);
  await pg.query("insert into boundaries (city_id, bid, polygon, length_m, status_auto) values ($1, 'S1', $2::jsonb, 1, '진행중')",
    [cityId, POLYGON]);
  await pg.query("update boundaries set status_manual = '완료', status_manual_at = '2026-10-20T10:00:00Z' where bid = 'S1'");
  const skip = async (day: string) =>
    ((await pg.query('select compute_late_manual_skip($1, $2, $3) as n', [cityId, 'S1', day])) as { n: number }[])[0].n;
  assert.equal(await skip('2026-10-19'), 0); // 다른 날(사람이 그새 바꿈) — 안 건드림
  assert.equal(await skip('2026-10-20'), 1);
  assert.equal(await skip('2026-10-20'), 0);
  const [{ v }] = (await pg.query("select compute_late_manual_days('2026-10-01', '2026-11-01') as v")) as { v: unknown }[];
  assert.deepEqual(v, []);
});

test("compute_run_start: 'late_manual' 받음(리뷰 M1)", async (t) => {
  const { pg } = await setup(t);
  const [{ id }] = (await pg.query("select compute_run_start('2026-11-05', 'late_manual', null) as id")) as { id: number }[];
  const [r] = (await pg.query('select reason, status from compute_runs where id = $1', [id])) as { reason: string; status: string }[];
  assert.deepEqual(r, { reason: 'late_manual', status: 'queued' });
  await assert.rejects(pg.query("select compute_run_start('2026-11-05', 'bogus', null)"));
});

test('compute_targets: frozen = compute_record가 동결하는 것, frozen_counted = 그 바운더리의 그날 센 링크', async (t) => {
  const { pg, cityId } = await setup(t);
  const DAY = '2026-11-05';
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, length_m, status_auto, done_auto_day) values
       ($1, 'F', $2::jsonb, 1, '완료', '2026-11-03'), ($1, 'AUTO_TODAY', $2::jsonb, 1, '완료', $3),
       ($1, 'MAN_TODAY', $2::jsonb, 1, '진행중', null), ($1, 'MAN_OTHER', $2::jsonb, 1, '진행중', null),
       ($1, 'OPEN', $2::jsonb, 1, '진행중', null)`,
    [cityId, POLYGON, DAY],
  );
  await pg.query("update boundaries set end_auto = '2026-11-03', end_auto_at = now() where bid in ('F', 'AUTO_TODAY')");
  await pg.query("update boundaries set status_manual = '완료', status_manual_at = '2026-11-05T10:00:00Z' where bid = 'MAN_TODAY'");
  await pg.query("update boundaries set status_manual = '완료', status_manual_at = '2026-11-04T10:00:00Z' where bid = 'MAN_OTHER'");
  await pg.query(
    `insert into counted_links (city_id, kind, link_idx, bid, first_day, name, reason) values
       ($1, 'alley', 1, 'F', $2, '조사자', 'rst'), ($1, 'alley', 2, 'F', '2026-11-03', '조사자', 'rst'),
       ($1, 'alley', 3, 'OPEN', $2, '조사자', 'rst'), ($1, 'alley', 4, 'MAN_OTHER', $2, null, 'done')`,
    [cityId, DAY],
  );
  const [{ v }] = (await pg.query('select compute_targets($1) as v', [DAY])) as { v: any }[];
  const frozen = Object.fromEntries(v.cities[0].boundaries.map((b: any) => [b.bid, b.frozen]));
  assert.deepEqual(frozen, { AUTO_TODAY: false, F: true, MAN_OTHER: true, MAN_TODAY: false, OPEN: false });
  // 102차: MAN_OTHER의 'done' 링크는 사람 완료일(11-04)과 다른 날(11-05)에 있어 남기지 않는다 — 11-04로 옮김.
  assert.deepEqual(v.frozen_counted, [
    { city_id: cityId, kind: 'alley', link_idx: 1, bid: 'F', name: '조사자' },
  ]);
});

test('compute_reads_service_role_only: anon·authenticated는 실행 못 함', async (t) => {
  const { pg } = await setup(t);
  for (const fn of ['compute_ok_days(date, date)', 'compute_city_boundaries(bigint)', 'compute_day_ok(date)', 'compute_queued_runs()',
    'compute_late_manual_days(date, date)', 'compute_late_manual_skip(bigint, text, date)']) {
    const [r] = (await pg.query(
      `select has_function_privilege('anon', 'public.${fn}', 'execute') as a,
              has_function_privilege('authenticated', 'public.${fn}', 'execute') as u,
              has_function_privilege('service_role', 'public.${fn}', 'execute') as s`,
    )) as { a: boolean; u: boolean; s: boolean }[];
    assert.deepEqual(r, { a: false, u: false, s: true });
  }
});
