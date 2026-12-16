// Plan 4 T2b: 날짜로 정해지는 상태 · 수동 상태 선택 · 완료 동결. SQL 직접(PGlite) + set_status 액션 하나.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);
const D = '2026-11-03';
const D1 = '2026-11-04';

async function setup(t: TestContext): Promise<{ pg: Pg; cityId: number; today: string }> {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin, is_surveyor) values
    ('관리자', 'x', true, false), ('조사자', 'y', false, true), ('다른', 'z', false, true)`);
  const [{ id }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, length_m, status_auto, assignee) values ($1, 'B1', $2::jsonb, 1000, '진행예정', '조사자')`,
    [id, POLYGON],
  );
  const [{ today }] = (await pg.query("select ((now() at time zone 'Asia/Riyadh')::date)::text as today")) as { today: string }[];
  return { pg, cityId: id, today };
}

type View = { status: string; done_m_shown: number; manual_done: boolean; start_date: string | null; end_date: string | null };
async function view(pg: Pg, cityId: number): Promise<View> {
  const [r] = (await pg.query(
    `select status, done_m_shown, manual_done, start_date::text, end_date::text from v_boundaries where city_id = $1 and bid = 'B1'`,
    [cityId],
  )) as View[];
  return r;
}

const setStatus = (pg: Pg, cityId: number, s: string | null, actor = '관리자') =>
  pg.query("select app_set_status($1, $2, 'B1', $3, ((now() at time zone 'Asia/Riyadh')::date))", [actor, cityId, s]);
const setDate = (pg: Pg, cityId: number, which: 'start' | 'end', d: string | null) =>
  pg.query("select app_set_dates('관리자', $1, 'B1', $2, $3)", [cityId, which, d]);

async function compute(pg: Pg, cityId: number, day: string, r: Record<string, unknown>, counted: unknown[] = []): Promise<{ warnings: string[] }> {
  const [{ v: run }] = (await pg.query("select compute_run_start($1, 'manual', null) as v", [day])) as { v: string }[];
  const row = { bid: 'B1', status: '진행중', done_m: 0, done_rk4_m: 0, start: null, end: null, ...r };
  const [{ v }] = (await pg.query("select compute_record($1, $2, $3, $4::jsonb, '[]'::jsonb, $5::jsonb) as v", [
    Number(run), cityId, day, JSON.stringify([row]), JSON.stringify(counted),
  ])) as { v: { warnings: string[] } }[];
  return v;
}
const link = (i: number) => ({ kind: 'alley', link_idx: i, bid: 'B1', name: '조사자', reason: 'gps' });
async function counted(pg: Pg, cityId: number): Promise<number[]> {
  const rows = (await pg.query('select link_idx from counted_links where city_id = $1 order by link_idx', [cityId])) as { link_idx: number }[];
  return rows.map((r) => r.link_idx);
}
async function raw(pg: Pg, cityId: number): Promise<Record<string, unknown>> {
  const [r] = (await pg.query(
    `select status_auto, done_m, done_rk4_m, start_auto::text, end_auto::text from boundaries where city_id = $1 and bid = 'B1'`,
    [cityId],
  )) as Record<string, unknown>[];
  return r;
}

test('b178_clear_auto_end: 자동 완료 → 완료일 비우기(clear) = 날짜 없음·진행중, 같은 계산 다시 돌아도 그대로, ↺는 자동 완료로', async (t) => {
  const { pg, cityId } = await setup(t);
  await compute(pg, cityId, D1, { status: '완료', start: D, end: D1, done_m: 1000 });
  assert.equal((await view(pg, cityId)).status, '완료');
  await pg.query("select app_set_dates('관리자', $1, 'B1', 'end', null, true)", [cityId]);
  let v = await view(pg, cityId);
  assert.deepEqual([v.status, v.end_date], ['진행중', null]);
  await compute(pg, cityId, D1, { status: '완료', start: D, end: D1, done_m: 1000 }); // 같은 자동 완료일 = 다시 덮지 않음
  v = await view(pg, cityId);
  assert.deepEqual([v.status, v.end_date], ['진행중', null]);
  await setDate(pg, cityId, 'end', null); // ↺ 자동 날짜로 되돌리기(clear 없음)
  v = await view(pg, cityId);
  assert.deepEqual([v.status, v.end_date], ['완료', D1]);
  // 진행중을 먼저 골라도 같은 결과
  await setStatus(pg, cityId, '진행중');
  await pg.query("select app_set_dates('관리자', $1, 'B1', 'end', null, true)", [cityId]);
  v = await view(pg, cityId);
  assert.deepEqual([v.status, v.end_date], ['진행중', null]);
});

test('start_date_makes_in_progress: 시작일(오늘 이하)만 넣으면 진행중', async (t) => {
  const { pg, cityId } = await setup(t);
  await setDate(pg, cityId, 'start', '2026-01-01');
  assert.equal((await view(pg, cityId)).status, '진행중');
});

test('end_date_makes_done: 완료일을 넣으면 완료', async (t) => {
  const { pg, cityId } = await setup(t);
  await setDate(pg, cityId, 'end', '2026-01-05');
  const v = await view(pg, cityId);
  assert.equal(v.status, '완료');
  assert.equal(v.manual_done, false); // 날짜 규칙으로 완료 — 수동 선택 아님
});

test('no_dates_planned: 날짜 없음·미래 시작일 → 진행예정', async (t) => {
  const { pg, cityId } = await setup(t);
  assert.equal((await view(pg, cityId)).status, '진행예정');
  await setDate(pg, cityId, 'start', '2099-01-01');
  assert.equal((await view(pg, cityId)).status, '진행예정');
});

test('rst_done_fills_end_auto_done: 계산이 완료로 판정(end_auto) → 완료, 진행중 판정 → 진행중', async (t) => {
  const { pg, cityId } = await setup(t);
  await compute(pg, cityId, D, { status: '진행중', start: D });
  assert.equal((await view(pg, cityId)).status, '진행중');
  await compute(pg, cityId, D1, { status: '완료', start: D, end: D1, done_m: 1000 });
  const v = await view(pg, cityId);
  assert.equal(v.status, '완료');
  assert.equal(v.end_date, D1);
  assert.equal(v.manual_done, false);
});

test('set_status_lower_keeps_rk4_only: 진행중·진행예정으로 내리면 완료 연장 = RK4만 (뷰·대시보드·행 응답)', async (t) => {
  const { pg, cityId } = await setup(t);
  await compute(pg, cityId, D, { status: '진행중', start: D, done_m: 800, done_rk4_m: 300 });
  assert.equal((await view(pg, cityId)).done_m_shown, 800);
  await setStatus(pg, cityId, '진행중');
  assert.deepEqual(await view(pg, cityId), { status: '진행중', done_m_shown: 300, manual_done: false, start_date: D, end_date: null });
  const [{ row }] = (await pg.query("select app_set_status('관리자', $1, 'B1', '진행예정', '2026-11-05') as row", [cityId])) as any[];
  assert.equal(row.status, '진행예정');
  assert.equal(row.done_m, 300);
  const [{ v }] = (await pg.query("select app_dashboard('관리자', $1, '2026-11-05') as v", [cityId])) as any[];
  assert.equal(v.boundaries[0].done_m, 300);
  assert.equal(v.boundaries[0].status, '진행예정');
});

test('set_status_complete_fills_dates: 완료 선택 = 빈 시작일·완료일 오늘로', async (t) => {
  const { pg, cityId, today } = await setup(t);
  await setStatus(pg, cityId, '완료');
  assert.deepEqual(await view(pg, cityId), { status: '완료', done_m_shown: 0, manual_done: true, start_date: today, end_date: today });
});

test('set_status_lower_clears_filled_dates: 진행중 = 채운 완료일만, 진행예정 = 채운 둘 다 지움(사용자 날짜는 그대로)', async (t) => {
  const { pg, cityId, today } = await setup(t);
  await setStatus(pg, cityId, '완료');
  await setStatus(pg, cityId, '진행중');
  assert.deepEqual(await view(pg, cityId), { status: '진행중', done_m_shown: 0, manual_done: false, start_date: today, end_date: null });
  await setStatus(pg, cityId, '진행예정');
  assert.deepEqual(await view(pg, cityId), { status: '진행예정', done_m_shown: 0, manual_done: false, start_date: null, end_date: null });

  await setDate(pg, cityId, 'start', '2026-01-01'); // 사용자 시작일
  await setStatus(pg, cityId, '완료');
  await setStatus(pg, cityId, '진행예정');
  const v = await view(pg, cityId);
  assert.equal(v.status, '진행예정');
  assert.equal(v.start_date, '2026-01-01');
  assert.equal(v.end_date, null);
});

test('later_date_edit_overrides_manual_status: 수동 선택 뒤 날짜를 넣으면 날짜 규칙', async (t) => {
  const { pg, cityId } = await setup(t);
  await setDate(pg, cityId, 'start', '2026-01-01');
  await setStatus(pg, cityId, '진행예정');
  assert.equal((await view(pg, cityId)).status, '진행예정');
  await setDate(pg, cityId, 'end', '2026-01-10');
  assert.equal((await view(pg, cityId)).status, '완료');
});

test('later_auto_change_overrides_manual_status: 수동 선택 뒤 자동 값이 바뀌면 자동·날짜 규칙', async (t) => {
  const { pg, cityId } = await setup(t);
  await setStatus(pg, cityId, '진행예정');
  await compute(pg, cityId, D, { status: '진행예정', done_m: 500, done_rk4_m: 100 }); // 아무 자동 값도 안 바뀜(done_m은 비교 대상 아님)
  assert.equal((await view(pg, cityId)).done_m_shown, 100);
  await compute(pg, cityId, D, { status: '진행중', start: D, done_m: 500, done_rk4_m: 100 });
  const v = await view(pg, cityId);
  assert.equal(v.status, '진행중');
  assert.equal(v.done_m_shown, 500);
});

test('surveyor_only_own: 조사자는 자기 바운더리만, 잘못된 상태는 bad_request', async (t) => {
  const { pg, cityId } = await setup(t);
  await assert.rejects(setStatus(pg, cityId, '완료', '다른'), /forbidden/);
  await setStatus(pg, cityId, '완료', '조사자');
  assert.equal((await view(pg, cityId)).status, '완료');
  await assert.rejects(setStatus(pg, cityId, '끝', '관리자'), /bad_request/);
});

test('set_status_action: 액션 set_status는 세 값만 받는다(400)·조사자 남의 것 403', async (t) => {
  resetTokenCache();
  const eAdmin = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eS }) };
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-11-03T00:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eAdmin);
  const surveyor = await tokenFor(e, '조사자', eS);
  const call = (tok: string, body: unknown) =>
    handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) }));
  await call(admin, { action: 'me' });
  const [{ id }] = (await pg.query("insert into cities (name) values ('시') returning id")) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon, status_auto) values ($1, 'B1', $2::jsonb, '진행예정')`, [id, POLYGON]);

  assert.equal((await call(admin, { action: 'set_status', city_id: id, bid: 'B1', status: 'done' })).status, 400);
  assert.equal((await call(surveyor, { action: 'set_status', city_id: id, bid: 'B1', status: '완료' })).status, 403);
  const ok = await call(admin, { action: 'set_status', city_id: id, bid: 'B1', status: '완료' });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as Record<string, unknown>;
  assert.equal(body.status, '완료');
  assert.equal(body.end_date, '2026-11-03');
});

test('manual_done_compat: app_set_manual_done = 완료 선택/선택 없음, manual_done만 켜는 예전 경로도 완료 선택', async (t) => {
  const { pg, cityId, today } = await setup(t);
  await pg.query("select app_set_manual_done('관리자', $1, 'B1', true, $2)", [cityId, today]);
  let v = await view(pg, cityId);
  assert.equal(v.status, '완료');
  assert.equal(v.manual_done, true);
  await pg.query("select app_set_manual_done('관리자', $1, 'B1', false, $2)", [cityId, today]);
  v = await view(pg, cityId);
  assert.deepEqual(v, { status: '진행예정', done_m_shown: 0, manual_done: false, start_date: null, end_date: null });
  const [{ sm }] = (await pg.query('select status_manual as sm from boundaries where city_id = $1', [cityId])) as any[];
  assert.equal(sm, null); // 되돌리기 = 선택 없음(자동·날짜 규칙)

  await pg.query("update boundaries set manual_done = true, manual_by = '관리자', manual_at = now()"); // 시트 가져오기 경로
  v = await view(pg, cityId);
  assert.equal(v.status, '완료');
  assert.equal(v.manual_done, true);
  await setDate(pg, cityId, 'start', '2026-01-01'); // 뒤의 날짜 행동이 이긴다 → manual_done도 내려간다
  v = await view(pg, cityId);
  assert.equal(v.status, '진행중');
  assert.equal(v.manual_done, false);
});

// 완료 동결(사용자 2026-11-05 "자동이든 수동이든 완료처리 된 바운더리는 rst가 들어와도 덮어쓰지 않게").
test('frozen_auto_done_next_day: D에 자동 완료 → D+1 계산은 아무것도 안 바꾸고 경고', async (t) => {
  const { pg, cityId } = await setup(t);
  await compute(pg, cityId, D, { status: '완료', start: D, end: D, done_m: 800, done_rk4_m: 300 }, [link(1)]);
  const before = await raw(pg, cityId);
  const r = await compute(pg, cityId, D1, { status: '완료', start: D1, end: D1, done_m: 900, done_rk4_m: 400 }, [link(2)]);
  assert.deepEqual(await raw(pg, cityId), before);
  assert.deepEqual(await counted(pg, cityId), [1]);
  assert.deepEqual(r.warnings, ['B1 완료된 바운더리 — 계산값 무시']);
  // 같은 값이면 경고 없음
  const same = await compute(pg, cityId, D1, { status: '완료', start: null, end: null, done_m: 800, done_rk4_m: 300 });
  assert.deepEqual(same.warnings, []);
  // 지난 날(D-1) 재계산도 D에 센 링크·값을 지우지 않는다
  await compute(pg, cityId, '2026-11-02', { status: '진행중', done_m: 1 });
  assert.deepEqual(await raw(pg, cityId), before);
});

test('frozen_manual_done: 사람이 완료 처리 → 다른 날 계산은 아무것도 안 바꿈, 그날 계산은 완료 연장·센 링크만', async (t) => {
  const { pg, cityId, today } = await setup(t);
  await setStatus(pg, cityId, '완료');
  const before = await raw(pg, cityId);
  const r = await compute(pg, cityId, '2026-01-02', { status: '진행중', start: '2026-01-02', done_m: 50 }, [link(1)]);
  assert.deepEqual(await raw(pg, cityId), before);
  assert.deepEqual(await counted(pg, cityId), []);
  assert.deepEqual(r.warnings, ['B1 완료된 바운더리 — 계산값 무시']);

  await compute(pg, cityId, today, { status: '진행중', start: today, end: null, done_m: 600, done_rk4_m: 200 }, [link(1)]);
  assert.deepEqual(await raw(pg, cityId), { ...before, done_m: 600, done_rk4_m: 200 }); // 상태·날짜는 그대로
  assert.deepEqual(await counted(pg, cityId), [1]);
  assert.equal((await view(pg, cityId)).status, '완료');
});

test('same_day_recompute_updates: 자동 완료된 그날(D) 재계산은 다시 쓴다(멱등)', async (t) => {
  const { pg, cityId } = await setup(t);
  await compute(pg, cityId, D, { status: '완료', start: D, end: D, done_m: 800, done_rk4_m: 300 }, [link(1)]);
  const r = await compute(pg, cityId, D, { status: '완료', start: D, end: D, done_m: 850, done_rk4_m: 350 }, [link(2)]);
  assert.deepEqual(r.warnings, []);
  assert.equal((await raw(pg, cityId)).done_m, 850);
  assert.deepEqual(await counted(pg, cityId), [2]);
});

test('lowered_unfreezes: 사람이 내리면 다음 계산이 다시 적용된다', async (t) => {
  const { pg, cityId } = await setup(t);
  await compute(pg, cityId, D, { status: '완료', start: D, end: D, done_m: 800, done_rk4_m: 300 });
  await setStatus(pg, cityId, '진행중');
  const r = await compute(pg, cityId, D1, { status: '완료', end: D1, done_m: 900, done_rk4_m: 400 }, [link(5)]);
  assert.deepEqual(r.warnings, []);
  const x = await raw(pg, cityId);
  assert.equal(x.done_m, 900);
  assert.equal(x.end_auto, D1);
  assert.deepEqual(await counted(pg, cityId), [5]);
  assert.equal((await view(pg, cityId)).status, '완료'); // 자동 완료일이 바뀜 = 뒤의 자동 행동이 이김
});

// ---- 리뷰 1차 ----
test('set_dates_unassigned_admin_only: 미배정 바운더리 날짜는 관리자만(조사자 forbidden)', async (t) => {
  const { pg, cityId } = await setup(t);
  await pg.query("update boundaries set assignee = null");
  await assert.rejects(pg.query("select app_set_dates('조사자', $1, 'B1', 'end', '2026-01-05')", [cityId]), /forbidden/);
  await assert.rejects(setStatus(pg, cityId, '완료', '조사자'), /forbidden/);
  await setDate(pg, cityId, 'end', '2026-01-05'); // 관리자
  assert.equal((await view(pg, cityId)).end_date, '2026-01-05');
});

test('assign_apply_uses_visible_status: 자동 완료 → 진행예정으로 내림은 배분됨, 완료일 넣은 것은 stale', async (t) => {
  const { pg, cityId } = await setup(t);
  await pg.query(`insert into boundaries (city_id, bid, polygon, status_auto) values ($1, 'B2', $2::jsonb, '진행예정')`, [cityId, POLYGON]);
  await compute(pg, cityId, D, { status: '완료', start: D, end: D, done_m: 10 });
  await setStatus(pg, cityId, '진행예정');
  await pg.query("select app_assign_apply('관리자', $1, $2::jsonb, '{}'::jsonb)", [cityId, JSON.stringify([{ bid: 'B1', name: '다른' }])]);
  const [{ a }] = (await pg.query("select assignee as a from boundaries where bid = 'B1'")) as any[];
  assert.equal(a, '다른');
  await pg.query("select app_set_dates('관리자', $1, 'B2', 'end', '2026-01-05')", [cityId]);
  await assert.rejects(
    pg.query("select app_assign_apply('관리자', $1, $2::jsonb, '{}'::jsonb)", [cityId, JSON.stringify([{ bid: 'B2', name: '다른' }])]),
    /stale/,
  );
});

test('rk4_float_tolerance: rk4가 부동소수점 오차만큼 크면 받고 done_m으로 깎음, 진짜로 크면 bad_request', async (t) => {
  const { pg, cityId } = await setup(t);
  await compute(pg, cityId, D, { done_m: 0.3, done_rk4_m: 0.1 + 0.2 });
  assert.equal((await raw(pg, cityId)).done_rk4_m, 0.3);
  await assert.rejects(compute(pg, cityId, D, { done_m: 0.3, done_rk4_m: 0.5 }), /bad_request/);
});

test('end_date_entered_today_is_manual_same_day: 사람이 오늘 완료일을 넣으면 그날 계산이 RK4 done을 센다', async (t) => {
  const { pg, cityId, today } = await setup(t);
  await setDate(pg, cityId, 'end', today);
  const [{ v }] = (await pg.query('select compute_targets($1) as v', [today])) as any[];
  assert.equal(v.cities[0].boundaries[0].manual_done, true);
  assert.equal(v.cities[0].boundaries[0].manual_day, today);
  assert.equal(v.cities[0].boundaries[0].assignee, '조사자'); // 'done' 링크를 담당자 몫으로(엔진)
  const before = await raw(pg, cityId);
  const r = await compute(pg, cityId, today, { status: '진행중', start: today, done_m: 700, done_rk4_m: 200 }, [{ ...link(1), reason: 'done' }]);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(await raw(pg, cityId), { ...before, done_m: 700, done_rk4_m: 200 }); // 상태·날짜는 그대로
  assert.deepEqual(await counted(pg, cityId), [1]);
});

test('complete_then_start_edit_same_day: 완료 선택 뒤 같은 날 시작일을 고쳐도 그날 예외 유지', async (t) => {
  const { pg, cityId, today } = await setup(t);
  await setStatus(pg, cityId, '완료');
  await setDate(pg, cityId, 'start', '2026-01-01');
  const v = await view(pg, cityId);
  assert.equal(v.status, '완료');
  await compute(pg, cityId, today, { status: '진행중', done_m: 400, done_rk4_m: 100 }, [{ ...link(3), reason: 'done' }]);
  assert.equal((await raw(pg, cityId)).done_m, 400);
  assert.deepEqual(await counted(pg, cityId), [3]);
});

test('status_by_hand: 사람이 고른 상태(내린 것 포함)만 표시, 날짜 규칙 완료는 아님', async (t) => {
  const { pg, cityId } = await setup(t);
  const row = async () => ((await pg.query("select app_boundary_row($1, 'B1') as r", [cityId])) as any[])[0].r;
  await setDate(pg, cityId, 'end', '2026-01-05');
  assert.equal((await row()).status_by_hand, false);
  await setStatus(pg, cityId, '진행중');
  const r = await row();
  assert.equal(r.status, '진행중');
  assert.equal(r.status_by_hand, true);
});

test('frozen_warning_once_per_bid: 같은 bid가 여러 번 와도 경고는 한 번', async (t) => {
  const { pg, cityId } = await setup(t);
  await compute(pg, cityId, D, { status: '완료', start: D, end: D, done_m: 800 });
  const r = await compute(pg, cityId, D1, { status: '완료', done_m: 900 }, [link(1), link(2)]);
  assert.deepEqual(r.warnings, ['B1 완료된 바운더리 — 계산값 무시']);
});
