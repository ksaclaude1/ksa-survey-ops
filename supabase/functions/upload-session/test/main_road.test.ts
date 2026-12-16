// 메인도로·골목길 1단계(DB 자리, 실제 PGlite): boundaries.kind·week, cities.main_road_k, bid 접두어 규칙,
// city_set_main_road_k, assign_apply/undo의 week·한 종류 규칙, engine_record의 kind(정보용).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDb } from '../db.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-03T00:00:00Z');
const POLYGON = [[[0, 0], [1, 0], [1, 1], [0, 0]]];
const PARAMS = { people: [{ name: '조사자', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [] }] };

type Call = (token: string, body: unknown) => Promise<Response>;

async function setup(t: TestContext): Promise<{ pg: Pg; call: Call; e: Env; admin: string; surveyor: string; cityId: number }> {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const call: Call = (token, body) =>
    handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  const admin = await tokenFor(e, '배준호', eAdmin);
  const surveyor = await tokenFor(e, '조사자', eSurveyor);
  await call(admin, { action: 'me' }); // users 표 채우기
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  return { pg, call, e, admin, surveyor, cityId };
}

const row = (bid: string, kind?: string) => ({ bid, polygon: POLYGON, link_count: 1, length_m: 10, ...(kind === undefined ? {} : { kind }) });

async function kinds(pg: Pg, cityId: number): Promise<Record<string, unknown>[]> {
  return (await pg.query('select bid, kind, assignee, week from boundaries where city_id = $1 order by bid', [cityId])) as Record<string, unknown>[];
}

test('upsert_kind: 기본 alley, M- 접두어는 main만, 재가져오기는 kind를 지킨다', async (t) => {
  const { pg, call, admin, cityId } = await setup(t);

  const ok = await call(admin, { action: 'boundaries_upsert', city_id: cityId, rows: [row('B1'), row('M-9978-7170-14', 'main')] });
  assert.equal(ok.status, 200);
  assert.deepEqual((await kinds(pg, cityId)).map((r) => [r.bid, r.kind]), [['B1', 'alley'], ['M-9978-7170-14', 'main']]);

  // kind 없이 재가져오기 — 기존 main 행은 main 그대로(M- 접두어도 통과)
  const again = await call(admin, { action: 'boundaries_upsert', city_id: cityId, rows: [row('M-9978-7170-14'), row('B1')] });
  assert.deepEqual(await again.json(), { inserted: 0, updated: 2 });
  assert.deepEqual((await kinds(pg, cityId)).map((r) => r.kind), ['alley', 'main']);

  for (const rows of [
    [row('M-1-2-3')], // 새 행, kind 없음 = alley인데 M- 접두어
    [row('M-1-2-3', 'alley')],
    [row('M-9978-7170-14', 'alley')], // 기존 main을 alley로
    [row('B2', 'main')], // main인데 M- 아님
    [row('B2', 'road')], // 틀린 kind
    [row('B2', 1 as unknown as string)],
  ]) {
    const res = await call(admin, { action: 'boundaries_upsert', city_id: cityId, rows });
    assert.equal(res.status, 400, JSON.stringify(rows));
    assert.deepEqual(await res.json(), { error: 'bad_request' });
  }
  // SQL 이중 방어(TS를 거치지 않은 틀린 kind)
  const db = makeDb(env(), pg.fetch, quiet);
  await assert.rejects(() => db.rpc('app_boundaries_upsert', { p_actor: '배준호', p_city: cityId, p_rows: [row('B2', 'road')] }), /bad_request/);
  assert.equal((await kinds(pg, cityId)).length, 2);
});

test('dashboard_kind_week_road_k: 바운더리 kind·week와 도시 main_road_k를 돌려준다', async (t) => {
  const { pg, call, admin, cityId } = await setup(t);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, kind, week) values ($1, 'B1', $2::jsonb, 'alley', null), ($1, 'M-1-2-3', $2::jsonb, 'main', 2)`,
    [cityId, JSON.stringify(POLYGON)],
  );

  const body = (await (await call(admin, { action: 'dashboard', city_id: cityId })).json()) as {
    main_road_k: number[];
    boundaries: Record<string, unknown>[];
  };
  assert.deepEqual(body.main_road_k, [1, 2, 3]);
  assert.deepEqual(body.boundaries.map((b) => [b.bid, b.kind, b.week]), [['B1', 'alley', null], ['M-1-2-3', 'main', 2]]);

  // 리스트 수정 응답(app_boundary_row)도 같은 모양
  const edited = (await (await call(admin, { action: 'set_manual_done', city_id: cityId, bid: 'M-1-2-3', done: true })).json()) as Record<string, unknown>;
  assert.equal(edited.kind, 'main');
  assert.equal(edited.week, 2);
});

test('city_set_main_road_k: 관리자만, 1~9·1개 이상·중복 없음, 정렬해 저장', async (t) => {
  const { pg, call, admin, surveyor, cityId } = await setup(t);

  const ok = await call(admin, { action: 'city_set_main_road_k', city_id: cityId, road_k: [4, 1, 2] });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { main_road_k: [1, 2, 4] });

  for (const road_k of [[], [0], [10], [1, 1], [1.5], ['1'], null, undefined]) {
    const res = await call(admin, { action: 'city_set_main_road_k', city_id: cityId, road_k });
    assert.equal(res.status, 400, JSON.stringify(road_k));
  }
  const forbidden = await call(surveyor, { action: 'city_set_main_road_k', city_id: cityId, road_k: [1] });
  assert.equal(forbidden.status, 403);
  const missing = await call(admin, { action: 'city_set_main_road_k', city_id: cityId + 999, road_k: [1] });
  assert.equal(missing.status, 404);

  // SQL 이중 방어
  const db = makeDb(env(), pg.fetch, quiet);
  for (const p_road_k of [[], [0], [10], [2, 2], [null]]) {
    await assert.rejects(() => db.rpc('app_city_set_main_road_k', { p_actor: '배준호', p_city: cityId, p_road_k }), /bad_request/, JSON.stringify(p_road_k));
  }
  const [{ main_road_k }] = (await pg.query('select main_road_k from cities where id = $1', [cityId])) as { main_road_k: number[] }[];
  assert.deepEqual(main_road_k, [1, 2, 4]);
});

test('assign_week: 확정은 week도 쓰고, 되돌리기는 assignee·week 둘 다 복원한다', async (t) => {
  const { pg, call, admin, cityId } = await setup(t);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, assignee, week) values ($1, 'B1', $2::jsonb, '배준호', 3), ($1, 'B2', $2::jsonb, null, null)`,
    [cityId, JSON.stringify(POLYGON)],
  );

  const apply = await call(admin, {
    action: 'assign_apply',
    city_id: cityId,
    items: [{ bid: 'B2', name: '조사자', week: 2 }, { bid: 'B1', name: '조사자', week: 1 }],
    params: PARAMS,
  });
  assert.equal(apply.status, 200);
  assert.deepEqual((await kinds(pg, cityId)).map((r) => [r.bid, r.assignee, r.week]), [['B1', '조사자', 1], ['B2', '조사자', 2]]);

  const undo = await call(admin, { action: 'assign_undo', city_id: cityId });
  assert.deepEqual(await undo.json(), { restored: 2, skipped: 0 });
  assert.deepEqual((await kinds(pg, cityId)).map((r) => [r.bid, r.assignee, r.week]), [['B1', '배준호', 3], ['B2', null, null]]);

  for (const week of [0, 1.5, '1', 1000, null]) {
    const res = await call(admin, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B2', name: '조사자', week }], params: PARAMS });
    assert.equal(res.status, 400, JSON.stringify(week));
  }
});

test('assign_undo_old_prev: 옛 run(prev = 문자열/null)은 assignee만 복원하고 week는 그대로', async (t) => {
  const { pg, call, admin, cityId } = await setup(t);
  await pg.query(`insert into boundaries (city_id, bid, polygon, assignee, week) values ($1, 'B1', $2::jsonb, '조사자', 4), ($1, 'B2', $2::jsonb, '조사자', null)`, [
    cityId,
    JSON.stringify(POLYGON),
  ]);
  await pg.query(
    `insert into assign_runs (city_id, actor, params, prev, items)
     values ($1, '배준호', '{}', '{"B1": "배준호", "B2": null}', '[{"bid":"B1","name":"조사자"},{"bid":"B2","name":"조사자"}]')`,
    [cityId],
  );

  const undo = await call(admin, { action: 'assign_undo', city_id: cityId });
  assert.deepEqual(await undo.json(), { restored: 2, skipped: 0 });
  assert.deepEqual((await kinds(pg, cityId)).map((r) => [r.bid, r.assignee, r.week]), [['B1', '배준호', 4], ['B2', null, null]]);
});

test('assign_mixed_kinds: 골목·메인이 섞이면 400, 아무것도 안 바뀜', async (t) => {
  const { pg, call, admin, cityId } = await setup(t);
  await pg.query(`insert into boundaries (city_id, bid, polygon, kind) values ($1, 'B1', $2::jsonb, 'alley'), ($1, 'M-1-2-3', $2::jsonb, 'main')`, [
    cityId,
    JSON.stringify(POLYGON),
  ]);

  const res = await call(admin, {
    action: 'assign_apply',
    city_id: cityId,
    items: [{ bid: 'B1', name: '조사자' }, { bid: 'M-1-2-3', name: '조사자' }],
    params: PARAMS,
  });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
  assert.deepEqual((await kinds(pg, cityId)).map((r) => r.assignee), [null, null]);
  assert.equal(((await pg.query('select count(*)::int as n from assign_runs')) as { n: number }[])[0].n, 0);

  const mainOnly = await call(admin, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'M-1-2-3', name: '조사자', week: 1 }], params: PARAMS });
  assert.equal(mainOnly.status, 200);
});

test('engine_record_kind_informational: 행의 kind는 받기만 하고 boundaries.kind를 바꾸지 않는다', async (t) => {
  const { pg, cityId } = await setup(t);
  await pg.query(`insert into boundaries (city_id, bid, polygon) values ($1, 'B1', $2::jsonb)`, [cityId, JSON.stringify(POLYGON)]);
  const db = makeDb(env(), pg.fetch, quiet);

  const res = await db.rpc('engine_record', {
    p_city: cityId,
    p_day: '2026-11-02',
    p_first: false,
    p_rows: [{ bid: 'B1', status: '진행중', done_m: 1, length_m: null, kind: 'main' }],
    p_daily: [],
  });
  assert.deepEqual(res, { rows: 1, daily: 0, unknown_bids: [], unknown_names: [] });
  assert.equal((await kinds(pg, cityId))[0].kind, 'alley');
});

test('set_assignee_clears_week: 손으로 담당자를 바꾸면(미배정 포함) 주차를 지운다', async (t) => {
  const { pg, call, admin, cityId } = await setup(t);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, assignee, week) values ($1, 'B1', $2::jsonb, '배준호', 3), ($1, 'B2', $2::jsonb, '조사자', 2)`,
    [cityId, JSON.stringify(POLYGON)],
  );

  const res = await call(admin, { action: 'set_assignee', city_id: cityId, bid: 'B1', name: '조사자' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { week: unknown }).week, null);
  await call(admin, { action: 'set_assignee', city_id: cityId, bid: 'B2', name: null });
  assert.deepEqual((await kinds(pg, cityId)).map((r) => [r.bid, r.assignee, r.week]), [['B1', '조사자', null], ['B2', null, null]]);
});

test('main_period: kind=main은 메인도로 조사기간만 바꾸고 대시보드가 돌려준다(관리자만·같은 검사)', async (t) => {
  const { call, admin, surveyor, cityId } = await setup(t);
  const set = await call(admin, { action: 'city_set_period', city_id: cityId, kind: 'main', from: '2026-11-10', to: '2026-11-20' });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { main_period_from: '2026-11-10', main_period_to: '2026-11-20' });
  await call(admin, { action: 'city_set_period', city_id: cityId, kind: 'alley', from: '2026-11-03', to: '2026-12-01' });

  const body = (await (await call(admin, { action: 'dashboard', city_id: cityId })).json()) as Record<string, unknown>;
  assert.deepEqual([body.period_from, body.period_to, body.main_period_from, body.main_period_to], ['2026-11-03', '2026-12-01', '2026-11-10', '2026-11-20']);

  for (const [token, b, status] of [
    [admin, { kind: 'main', from: '2026-11-20', to: '2026-11-10' }, 400],
    [admin, { kind: 'main', from: '2026-11-20', to: null }, 400],
    [admin, { kind: 'road', from: null, to: null }, 400],
    [surveyor, { kind: 'main', from: null, to: null }, 403],
  ] as const) {
    const res = await call(token, { action: 'city_set_period', city_id: cityId, ...b });
    assert.equal(res.status, status, JSON.stringify(b));
  }
  const clear = await call(admin, { action: 'city_set_period', city_id: cityId, kind: 'main', from: null, to: null });
  assert.deepEqual(await clear.json(), { main_period_from: null, main_period_to: null });
  const after = (await (await call(admin, { action: 'dashboard', city_id: cityId })).json()) as Record<string, unknown>;
  assert.deepEqual([after.period_from, after.main_period_from], ['2026-11-03', null]);
});

test('last_assign: 종류별 마지막 미취소 run의 params, 되돌린 run은 빠진다', async (t) => {
  const { pg, call, admin, cityId } = await setup(t);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, kind) values ($1, 'B1', $2::jsonb, 'alley'), ($1, 'M-1-2-3', $2::jsonb, 'main'), ($1, 'M-1-2-4', $2::jsonb, 'main')`,
    [cityId, JSON.stringify(POLYGON)],
  );
  const lastAssign = async () =>
    ((await (await call(admin, { action: 'dashboard', city_id: cityId })).json()) as { last_assign: unknown }).last_assign;
  assert.deepEqual(await lastAssign(), { main: null, alley: null });

  const mainParams = { mode: 'weeks', people: [{ name: '조사자', from: '2026-11-10', to: '2026-11-14', exclude_weekdays: [0, 1] }] };
  const apply = (bid: string, params: unknown) => call(admin, { action: 'assign_apply', city_id: cityId, items: [{ bid, name: '조사자', week: 1 }], params });
  assert.equal((await apply('M-1-2-3', mainParams)).status, 200);
  assert.equal((await apply('B1', PARAMS)).status, 200);
  assert.deepEqual(await lastAssign(), { main: mainParams, alley: PARAMS });

  await call(admin, { action: 'assign_undo', city_id: cityId }); // 골목 run 취소
  assert.deepEqual(await lastAssign(), { main: mainParams, alley: null });
  await call(admin, { action: 'assign_undo', city_id: cityId }); // 메인 run 취소
  assert.deepEqual(await lastAssign(), { main: null, alley: null });
});

test('assign_undo_run_id: run_id가 마지막 미취소 run이면 되돌리고, 아니면 409 stale(아무것도 안 바뀜), 없으면 예전대로', async (t) => {
  const { pg, call, admin, cityId } = await setup(t);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, kind) values ($1, 'B1', $2::jsonb, 'alley'), ($1, 'M-1-2-3', $2::jsonb, 'main')`,
    [cityId, JSON.stringify(POLYGON)],
  );
  const apply = async (bid: string) =>
    ((await (await call(admin, { action: 'assign_apply', city_id: cityId, items: [{ bid, name: '조사자', week: 1 }], params: PARAMS })).json()) as { run_id: number }).run_id;
  const mainRun = await apply('M-1-2-3');
  const alleyRun = await apply('B1');
  const assignees = async () => (await kinds(pg, cityId)).map((r) => r.assignee);

  const wrong = await call(admin, { action: 'assign_undo', city_id: cityId, run_id: mainRun }); // 골목 run이 그 뒤에 있다
  assert.equal(wrong.status, 409);
  assert.deepEqual(await wrong.json(), { error: 'stale' });
  assert.deepEqual(await assignees(), ['조사자', '조사자']);

  const ok = await call(admin, { action: 'assign_undo', city_id: cityId, run_id: alleyRun });
  assert.deepEqual(await ok.json(), { restored: 1, skipped: 0 });
  assert.deepEqual(await assignees(), [null, '조사자']);

  const again = await call(admin, { action: 'assign_undo', city_id: cityId, run_id: alleyRun }); // 연타 — 메인을 건드리지 않음
  assert.equal(again.status, 409);
  assert.deepEqual(await assignees(), [null, '조사자']);

  assert.equal((await call(admin, { action: 'assign_undo', city_id: cityId, run_id: 0 })).status, 400);
  const legacy = await call(admin, { action: 'assign_undo', city_id: cityId }); // run_id 없음 = 마지막 run
  assert.deepEqual(await legacy.json(), { restored: 1, skipped: 0 });
  assert.deepEqual(await assignees(), [null, null]);
  const none = await call(admin, { action: 'assign_undo', city_id: cityId, run_id: mainRun }); // 남은 run 없음
  assert.equal(none.status, 409);
});
