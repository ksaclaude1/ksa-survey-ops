// 11차 A: [전체] 탭 — app_overview(실제 PGlite). 도시별 KPI가 그 도시 dashboard로 화면이 계산하는 값(combinedKpi)과 같은지,
// 시트 도시 포함, 조사자도 보는지.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-05T00:00:00Z');
const POLY = JSON.stringify([[[46.7, 24.7], [46.71, 24.7], [46.71, 24.71], [46.7, 24.7]]]);

async function setup(t: TestContext) {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, () => {});
  const admin = await tokenFor(e, '배준호', eAdmin);
  const surveyor = await tokenFor(e, '조사자', eSurveyor);
  const call = async (token: string, body: unknown) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  await call(admin, { action: 'me' });
  await call(surveyor, { action: 'me' });
  return { pg, call, admin, surveyor };
}

type B = { kind: string | null; status: string; length_m: number; done_m: number | null };

// web/js/lib/format.js combinedKpi와 같은 규칙(TS 테스트는 웹 JS를 못 불러와 여기 다시 적는다). 119차: 골목길 미완료는 0.
function screenKpi(boundaries: B[], totalM: number | null, totalSrc: string | null) {
  const part = (rows: B[]) => rows.reduce((s, b) => s + (b.status === '완료' ? b.length_m : b.kind !== 'main' ? 0 : Math.min(b.done_m ?? 0, b.length_m)), 0);
  const alley = boundaries.filter((b) => b.kind !== 'main');
  const main = boundaries.filter((b) => b.kind === 'main');
  const alleyTotal = totalM ?? alley.reduce((s, b) => s + b.length_m, 0);
  const total_m = totalSrc === '시트' ? alleyTotal : alleyTotal + main.reduce((s, b) => s + b.length_m, 0);
  return { total_m, done_m: part(alley) + part(main) };
}

test('overview: 도시별 KPI = 그 도시 dashboard의 combinedKpi, 시트 도시 포함, 조사자도', async (t) => {
  const { pg, call, admin, surveyor } = await setup(t);
  const [{ id: a }] = (await pg.query(
    "insert into cities (name, total_m, total_src, period_from, period_to, last_processed_day) values ('제다', 5000, '메시', '2026-11-01', '2026-11-30', '2026-11-04') returning id",
  )) as { id: number }[];
  const [{ id: b }] = (await pg.query("insert into cities (name, total_m, total_src, sheet_only) values ('담맘', 900, '시트', true) returning id")) as { id: number }[];
  const [{ id: c }] = (await pg.query("insert into cities (name) values ('나무시') returning id")) as { id: number }[]; // 바운더리 없음
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, kind, length_m, done_m, status_auto) values
       ($1, 'A1', $3::jsonb, 'alley', 1000, 0,   '완료'),
       ($1, 'A2', $3::jsonb, 'alley', 800,  500, '진행중'),
       ($1, 'A3', $3::jsonb, 'alley', 300,  900, '진행중'),
       ($1, 'A4', $3::jsonb, 'alley', 400,  0,   '진행예정'),
       ($1, 'M-1-2-3', $3::jsonb, 'main', 2000, 700, '진행중'),
       ($2, 'Z1', '[]'::jsonb, 'alley', 500, 0, '완료'),
       ($2, 'M-9-9-9', '[]'::jsonb, 'main', 700, 100, '진행예정')`,
    [a, b, POLY],
  );

  const ov = await call(surveyor, { action: 'overview' });
  assert.equal(ov.status, 200);
  const cities = ov.body.rows as Record<string, unknown>[];
  assert.deepEqual(cities.map((x) => x.name), ['나무시', '담맘', '제다'].sort()); // 이름순
  assert.ok('last_run' in ov.body);
  // 헤더용 값 — dashboard와 같은 모양(도시 id순), sheet_id는 관리자에게만
  const dash0 = (await call(admin, { action: 'dashboard' })).body;
  assert.deepEqual(ov.body.cities, dash0.cities);
  assert.deepEqual([ov.body.me.name, ov.body.surveyors, ov.body.deadline], ['조사자', dash0.surveyors, dash0.deadline]);
  assert.equal('sheet_id' in ov.body, false);
  assert.equal((await call(admin, { action: 'overview' })).body.sheet_id, dash0.sheet_id);

  for (const id of [a, b, c]) {
    const dash = (await call(admin, { action: 'dashboard', city_id: id })).body;
    const want = screenKpi(dash.boundaries, dash.total_m, dash.total_src);
    const got = cities.find((x) => x.id === id)!;
    assert.ok(Math.abs((got.total_m as number) - want.total_m) < 1e-6, `${id} total ${got.total_m} vs ${want.total_m}`);
    assert.ok(Math.abs((got.done_m as number) - want.done_m) < 1e-6, `${id} done ${got.done_m} vs ${want.done_m}`);
    assert.equal((got.boundaries as unknown[]).length, dash.boundaries.length);
  }

  const ja = cities.find((x) => x.id === a)!;
  assert.equal(ja.total_m, 7000); // 5000(메시, 골목) + 메인 2000
  assert.equal(ja.done_m, 1000 + 0 + 0 + 0 + 700); // 119차: 골목 진행중(A2·A3)은 안 셈, 메인 진행중은 그대로
  assert.deepEqual(ja.counts, { 진행예정: 1, 진행중: 3, 완료: 1 });
  assert.equal(ja.period_from, '2026-11-01');
  assert.equal(ja.last_processed_day, '2026-11-04');
  assert.deepEqual(Object.keys((ja.boundaries as Record<string, unknown>[])[0]).sort(), ['alley_length_m', 'bid', 'done_m', 'done_rk4_m', 'kind', 'length_m', 'length_src', 'polygon', 'rk4_length_m', 'rk4_total_m', 'status']); // 49차 3구분 + 51차 rk4_length_m + 56차 alley_length_m·length_src

  // 좌표 소수 6자리로, 링·점 순서 그대로
  const a1 = (ja.boundaries as { bid: string; polygon: number[][][] }[]).find((x) => x.bid === 'A1')!;
  assert.deepEqual(a1.polygon, [[[46.7, 24.7], [46.71, 24.7], [46.71, 24.71], [46.7, 24.7]]]);
  await pg.query("update boundaries set polygon = '[[[46.12345678, 24.98765432], [1, 2]], [[3, 4]]]' where bid = 'A2'");
  const ov2 = (await call(surveyor, { action: 'overview' })).body;
  const a2 = ov2.rows.find((x: { id: number }) => x.id === a).boundaries.find((x: { bid: string }) => x.bid === 'A2');
  assert.deepEqual(a2.polygon, [[[46.123457, 24.987654], [1, 2]], [[3, 4]]]);

  // polygons: false — 폴리곤만 빠지고 나머지는 같다(60초 새로고침용)
  const light = await call(surveyor, { action: 'overview', polygons: false });
  assert.equal(light.status, 200);
  const strip = (rows: { boundaries: Record<string, unknown>[] }[]) =>
    rows.map((r) => ({ ...r, boundaries: r.boundaries.map(({ polygon: _p, ...rest }) => rest) }));
  assert.deepEqual(light.body.rows, strip(ov2.rows));
  assert.equal(JSON.stringify(light.body).includes('polygon'), false);
  // 12차: 같은 poly_rev, 한 도시 폴리곤이 바뀌면 다른 rev
  assert.match(light.body.poly_rev, /^o[0-9a-f]{16}$/); // 17차: DB 판 번호 묶음(o…) — 옛 TS 해시와 모양이 달라 옛 보관본은 한 번 다시 받는다
  assert.equal(light.body.poly_rev, ov2.poly_rev);
  assert.notEqual(ov2.poly_rev, ov.body.poly_rev);
  assert.equal((await call(surveyor, { action: 'overview', polygons: 'no' })).status, 400);

  const dm = cities.find((x) => x.id === b)!;
  assert.equal(dm.sheet_only, true);
  assert.equal(dm.total_m, 900); // 시트 = 전체 지역 수치, 메인 칸 안 더함
  assert.equal(dm.done_m, 600);

  const empty = cities.find((x) => x.id === c)!;
  assert.deepEqual([empty.total_m, empty.done_m, empty.boundaries], [0, 0, []]);
});

test('overview: 비활성 사용자는 not_found', async (t) => {
  const { pg, call, surveyor } = await setup(t);
  await pg.query("update users set active = false where name = '조사자'");
  assert.notEqual((await call(surveyor, { action: 'overview' })).status, 200);
});

// 17차: [전체] 전체 호출 = app_overview(폴리곤 포함)와 글자 그대로 같다(미리 반올림해 둔 polygon6을 붙여도) —
// 가벼운 호출은 폴리곤을 아예 안 읽는다(폴리곤을 읽으면 깨지는 값으로 확인), 판 번호는 폴리곤·bid·도시가 바뀔 때만 바뀐다.
test('overview_rev: 전체 = app_overview(true), 가벼운 호출은 폴리곤을 안 읽음, 판 번호 규칙', async (t) => {
  const { pg, call, surveyor } = await setup(t);
  const [{ id: a }] = (await pg.query("insert into cities (name) values ('제다') returning id")) as { id: number }[];
  const [{ id: b }] = (await pg.query("insert into cities (name) values ('담맘') returning id")) as { id: number }[];
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, kind, length_m) values
       ($1, 'A1', '[[[46.123456789, 24.987654321], [46.2, 24.1], [46.123456789, 24.987654321]], [[1, 2]]]'::jsonb, 'alley', 10),
       ($1, 'A2', '[]'::jsonb, 'alley', 5),
       ($1, 'M-1-2-3', $3::jsonb, 'main', 20),
       ($2, 'Z1', $3::jsonb, 'alley', 7)`,
    [a, b, POLY],
  );
  const [{ ov }] = (await pg.query("select app_overview('조사자', true) as ov")) as { ov: Record<string, unknown> }[];
  const full = await call(surveyor, { action: 'overview' });
  const { poly_rev, notice_latest, ...rest } = full.body; // 149차: 최신 공지 한 줄은 Edge가 붙인다(SQL 응답엔 없음)
  assert.equal(notice_latest, null);
  assert.deepEqual(rest, ov);
  assert.match(poly_rev, /^o[0-9a-f]{16}$/);

  const rev = async () => (await call(surveyor, { action: 'overview', polygons: false })).body.poly_rev;
  assert.equal(await rev(), poly_rev);
  // 상태·배정·연장만 바뀌면 그대로(폴리곤 안 바뀜)
  await pg.query("update boundaries set assignee = '조사자', length_m = 99, manual_done = true where bid = 'A1'");
  assert.equal(await rev(), poly_rev);
  // 다른 도시 폴리곤 / bid 이름 / 새 행 / 지움 / 도시 삭제 → 매번 다른 판
  const seen = new Set([poly_rev]);
  for (const sql of [
    `update boundaries set polygon = '[[[0,0],[1,1],[0,0]]]' where bid = 'Z1'`,
    `update boundaries set bid = 'A9' where bid = 'A2'`,
    `insert into boundaries (city_id, bid, polygon) values (${b}, 'Z2', '[]')`,
    `delete from boundaries where bid = 'Z2'`,
    `delete from cities where id = ${b}`,
  ]) {
    await pg.query(sql);
    seen.add(await rev());
  }
  assert.equal(seen.size, 6);
  // 전체 호출의 폴리곤도 바뀐 값(미리 반올림해 둔 값이 따라옴)
  await pg.query(`update boundaries set polygon = '[[[1.23456789, 2], [3, 4.5555555]]]' where bid = 'A9'`);
  const a9 = (await call(surveyor, { action: 'overview' })).body.rows[0].boundaries.find((x: { bid: string }) => x.bid === 'A9');
  assert.deepEqual(a9.polygon, [[[1.234568, 2], [3, 4.555556]]]);

  // 폴리곤을 읽으면 깨지는 값(배열이 아닌 jsonb)을 트리거 없이 넣는다 — 가벼운 호출은 그래도 200, 전체 호출은 실패.
  await pg.query("set session_replication_role = replica");
  await pg.query(`update boundaries set polygon = '"x"', polygon6 = null where bid = 'A1'`);
  await pg.query("set session_replication_role = origin");
  const light = await call(surveyor, { action: 'overview', polygons: false });
  assert.equal(light.status, 200);
  assert.equal(light.body.rows[0].boundaries.length, 3);
  assert.notEqual((await call(surveyor, { action: 'overview' })).status, 200);
});

// 리뷰 I1: Edge가 마이그레이션(20261106000100)보다 먼저 배포돼 새 함수가 없으면 옛 함수로 — 폴리곤 포함·poly_rev 없음
// (브라우저 polystore는 rev 없는 응답을 폴리곤째 쓴다). 함수가 '없는' 경우만 — 다른 실패는 그대로 500.
test('overview_dashboard_fallback: 새 함수가 없으면 옛 app_overview·app_dashboard, 다른 오류는 그대로', async (t) => {
  const { pg, call, admin, surveyor } = await setup(t);
  const [{ id: a }] = (await pg.query("insert into cities (name) values ('제다') returning id")) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon, length_m) values ($1, 'A1', $2::jsonb, 10)`, [a, POLY]);
  const [{ ov }] = (await pg.query("select app_overview('조사자', true) as ov")) as { ov: Record<string, unknown> }[];
  const [{ dash }] = (await pg.query("select app_dashboard('배준호', $1, '2026-11-05') as dash", [a])) as { dash: Record<string, unknown> }[];
  await pg.query('drop function app_overview_rev(text, boolean)');
  await pg.query('drop function app_dashboard_rev(text, bigint, date, boolean)');
  for (const polygons of [true, false]) {
    const o = await call(surveyor, { action: 'overview', polygons });
    assert.deepEqual([o.status, o.body], [200, { ...ov, notice_latest: null }]); // 149차: Edge가 최신 공지 한 줄을 붙인다
    const d = await call(admin, { action: 'dashboard', city_id: a, polygons });
    assert.deepEqual([d.status, d.body], [200, { ...dash, notice_latest: null, video_done: [], // 155차
      holidays_default: dash.holidays, holidays_city: null, // 12-13 도시 휴무(따로 없으면 기본)
      members: [], surveyors_all: dash.surveyors, // 12-17 도시별 투입 조사자(명단 없음 = 전원)
      last_upload: null }]); // 12-20 이 도시에 DB가 올라온 마지막 날(없음)
  }
  await pg.query("create function app_overview_rev(p_actor text, p_polygons boolean default true) returns jsonb language plpgsql as $$ begin raise exception 'boom'; end $$");
  assert.equal((await call(surveyor, { action: 'overview', polygons: false })).status, 500);
});
