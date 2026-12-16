// 45차 지도: map_daily_links(그날 기준 센 링크 — 누구나, 도시마다, 날짜 검사, 압축 배열) · map_center_set(관리자, 도시 기본 위치)
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-08T09:00:00Z'); // 리야드 2026-11-08

async function setup(t: TestContext) {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, () => {});
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  const surveyorToken = await tokenFor(e, '조사자', eSurveyor);
  const call = async (token: string, body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  await call(adminToken, { action: 'me' }); // users 표 채우기
  const [{ id: a }] = (await pg.query("insert into cities (name) values ('가') returning id")) as { id: number }[];
  const [{ id: b }] = (await pg.query("insert into cities (name) values ('나') returning id")) as { id: number }[];
  await pg.query(
    `insert into counted_links (city_id, kind, link_idx, bid, first_day, reason) values
       ($1, 'alley', 10, 'B1', '2026-11-05', 'rst'), ($1, 'alley', 3, 'B1', '2026-11-06', 'rst'), ($1, 'main', 7, 'M1', '2026-11-06', 'gps'),
       ($1, 'main', 3, 'M1', '2026-11-06', 'rst'), ($1, 'alley', 20, 'B2', '2026-11-07', 'done'),
       ($2, 'alley', 99, 'X', '2026-11-01', 'rst')`,
    [a, b],
  );
  return { pg, call, adminToken, surveyorToken, a, b };
}

test('map_daily_links: 그날까지 센 링크(종류 합침·중복 없음, 차이 압축) + 그날 센 링크, 도시마다', async (t) => {
  const { call, surveyorToken, a, b } = await setup(t);
  const r = await call(surveyorToken, { action: 'map_daily_links', city_id: a, day: '2026-11-06' });
  assert.equal(r.status, 200);
  // ≤ 11/06 = {3, 7, 10} → 차이 [3, 4, 3] · 그날 = {3, 7} → [3, 4]
  assert.deepEqual(r.json, { day: '2026-11-06', done: [3, 4, 3], on: [3, 4] });
  const early = await call(surveyorToken, { action: 'map_daily_links', city_id: a, day: '2026-11-04' });
  assert.deepEqual(early.json, { day: '2026-11-04', done: [], on: [] });
  const other = await call(surveyorToken, { action: 'map_daily_links', city_id: b, day: '2026-11-08' });
  assert.deepEqual(other.json, { day: '2026-11-08', done: [99], on: [] });
});

test('map_daily_links: 날짜·도시 검사 — 미래·깨진 날짜 400, 없는 도시 404, 로그인 필요', async (t) => {
  const { call, surveyorToken, a } = await setup(t);
  for (const day of ['2026-11-09', '2026-13-01', '20261106', null, 5]) {
    assert.equal((await call(surveyorToken, { action: 'map_daily_links', city_id: a, day })).status, 400, String(day));
  }
  assert.equal((await call(surveyorToken, { action: 'map_daily_links', city_id: 'x', day: '2026-11-06' })).status, 400);
  assert.equal((await call(surveyorToken, { action: 'map_daily_links', city_id: 99999, day: '2026-11-06' })).status, 404);
  assert.equal((await call('bad', { action: 'map_daily_links', city_id: a, day: '2026-11-06' })).status, 401);
});

test('map_daily_links: 쉬는(비활성) 사용자는 못 본다', async (t) => {
  const { pg, call, surveyorToken, a } = await setup(t);
  await pg.query("update users set active = false where name = '조사자'");
  assert.notEqual((await call(surveyorToken, { action: 'map_daily_links', city_id: a, day: '2026-11-06' })).status, 200);
});

test('map_center_set: 관리자만, 도시마다 저장(서로 덮지 않음)·지우기, map_settings로 누구나 읽는다', async (t) => {
  const { call, adminToken, surveyorToken, a, b } = await setup(t);
  assert.deepEqual((await call(surveyorToken, { action: 'map_settings' })).json.map_centers, {});
  const ca = { lat: 24.7136, lon: 46.6753, zoom: 12 };
  assert.equal((await call(adminToken, { action: 'map_center_set', city_id: a, center: ca })).status, 200);
  assert.equal((await call(adminToken, { action: 'map_center_set', city_id: b, center: { lat: 21.5, lon: 39.2, zoom: 11 } })).status, 200);
  assert.deepEqual((await call(surveyorToken, { action: 'map_settings' })).json.map_centers, { [a]: ca, [b]: { lat: 21.5, lon: 39.2, zoom: 11 } });
  assert.equal((await call(adminToken, { action: 'map_center_set', city_id: b, center: null })).status, 200);
  assert.deepEqual((await call(surveyorToken, { action: 'map_settings' })).json.map_centers, { [a]: ca });
  assert.equal((await call(surveyorToken, { action: 'map_center_set', city_id: a, center: ca })).status, 403);
  assert.equal((await call(adminToken, { action: 'map_center_set', city_id: 99999, center: ca })).status, 404);
  for (const center of [{ lat: 91, lon: 46, zoom: 12 }, { lat: 24, lon: 181, zoom: 12 }, { lat: 24, lon: 46, zoom: 1.5 }, { lat: 24, lon: 46, zoom: 25 },
    { lat: 24, lon: 46, zoom: 12, x: 1 }, { lat: '24', lon: 46, zoom: 12 }, [24, 46, 12], undefined]) {
    assert.equal((await call(adminToken, { action: 'map_center_set', city_id: a, center })).status, 400, JSON.stringify(center));
  }
});

// 47차 재리뷰 N2(20261108000400_alley_rule.sql): 'migrate'(새 규칙 첫 날 이미 끝났던 링크)는 그날 센 링크(on)에서 빼고, 그날까지 완료(done)엔 넣는다.
test('map_daily_links: migrate는 on에서 빠지고 done엔 듦', async (t) => {
  const { pg, call, surveyorToken, a } = await setup(t);
  await pg.query("insert into counted_links (city_id, kind, link_idx, bid, first_day, reason) values ($1, 'alley', 5, 'B1', '2026-11-06', 'migrate')", [a]);
  const r = await call(surveyorToken, { action: 'map_daily_links', city_id: a, day: '2026-11-06' });
  // ≤ 11/06 = {3, 5, 7, 10} → [3, 2, 2, 3] · 그날(migrate 뺌) = {3, 7} → [3, 4]
  assert.deepEqual(r.json, { day: '2026-11-06', done: [3, 2, 2, 3], on: [3, 4] });
});

// 49차 B: 위에 보일 것(바운더리·링크) — 관리자만, 도시마다, map_settings로 누구나.
test('map_order_set: 관리자만, 도시마다, 값 검사, map_settings map_order', async (t) => {
  const { call, adminToken, surveyorToken, a, b } = await setup(t);
  assert.deepEqual((await call(surveyorToken, { action: 'map_settings' })).json.map_order, {}); // 없음 = 바운더리 위(화면 기본)
  assert.deepEqual((await call(adminToken, { action: 'map_order_set', city_id: a, top: 'link' })).json, { [a]: 'link' });
  assert.equal((await call(adminToken, { action: 'map_order_set', city_id: b, top: 'boundary' })).status, 200);
  assert.deepEqual((await call(surveyorToken, { action: 'map_settings' })).json.map_order, { [a]: 'link', [b]: 'boundary' });
  assert.equal((await call(surveyorToken, { action: 'map_order_set', city_id: a, top: 'boundary' })).status, 403);
  assert.equal((await call(adminToken, { action: 'map_order_set', city_id: 99999, top: 'link' })).status, 404);
  for (const top of ['LINK', '', null, 1, undefined, ['link']]) {
    assert.equal((await call(adminToken, { action: 'map_order_set', city_id: a, top })).status, 400, JSON.stringify(top));
  }
});

// 56차: 가져오기 연장 칸 고르기 기억 — 관리자만 읽고 씀, 도시·종류마다, 값 검사(칸 이름 1~32자·null, km|m, 메인은 전체만).
test('len_map_set: 관리자만, 도시·종류마다, 값 검사', async (t) => {
  const { call, adminToken, surveyorToken, a, b } = await setup(t);
  assert.deepEqual((await call(adminToken, { action: 'len_map', city_id: a })).json, {});
  const m = { total: 'SUM_LEN', rk4: 'RK4_LEN', alley: null, unit: 'km' };
  assert.deepEqual((await call(adminToken, { action: 'len_map_set', city_id: a, kind: 'alley', map: m })).json, { alley: m });
  assert.deepEqual((await call(adminToken, { action: 'len_map_set', city_id: a, kind: 'main', map: { total: 'LEN', unit: 'm' } })).json,
    { alley: m, main: { total: 'LEN', rk4: null, alley: null, unit: 'm' } });
  assert.deepEqual((await call(adminToken, { action: 'len_map', city_id: b })).json, {}); // 다른 도시는 그대로
  assert.deepEqual((await call(adminToken, { action: 'len_map', city_id: a })).json.alley, m);
  assert.equal((await call(surveyorToken, { action: 'len_map', city_id: a })).status, 403);
  assert.equal((await call(surveyorToken, { action: 'len_map_set', city_id: a, kind: 'alley', map: m })).status, 403);
  assert.equal((await call(adminToken, { action: 'len_map_set', city_id: 99999, kind: 'alley', map: m })).status, 404);
  for (const [kind, map] of [['alley', { ...m, unit: 'mm' }], ['alley', { ...m, extra: 1 }], ['alley', { ...m, total: '' }], ['alley', { ...m, total: 'x'.repeat(33) }],
    ['alley', { ...m, rk4: 3 }], ['main', { ...m }], ['other', m], ['alley', null], ['alley', [m]]] as [unknown, unknown][]) {
    assert.equal((await call(adminToken, { action: 'len_map_set', city_id: a, kind, map })).status, 400, JSON.stringify([kind, map]));
  }
});

// 58차: [일일 현황]은 그날 끝난 링크만 — only_on: true면 done을 안 보낸다(응답 크기). 없거나 false면 예전 그대로.
test('map_daily_links: only_on이면 on만, 틀린 값 400', async (t) => {
  const { call, surveyorToken, a } = await setup(t);
  assert.deepEqual((await call(surveyorToken, { action: 'map_daily_links', city_id: a, day: '2026-11-06', only_on: true })).json, { day: '2026-11-06', on: [3, 4] });
  assert.deepEqual((await call(surveyorToken, { action: 'map_daily_links', city_id: a, day: '2026-11-06', only_on: false })).json,
    { day: '2026-11-06', done: [3, 4, 3], on: [3, 4] });
  for (const only_on of ['yes', 1, null]) {
    assert.equal((await call(surveyorToken, { action: 'map_daily_links', city_id: a, day: '2026-11-06', only_on })).status, 400, String(only_on));
  }
});

// 58차: 바운더리 선 색·굵기 — 관리자만, 도시마다(서로 덮지 않음)·지우기(null = 기본), map_settings map_stroke로 누구나.
// 59차: 상태마다 {done, doing, planned, main?, width} — 58차 옛 모양도 받아 새 모양으로 저장.
test('map_stroke_set: 관리자만, 도시마다, 새·옛 모양(옛 = 모든 칸 그 색), 값 검사, map_settings map_stroke', async (t) => {
  const { call, adminToken, surveyorToken, a, b } = await setup(t);
  assert.deepEqual((await call(surveyorToken, { action: 'map_settings' })).json.map_stroke, {});
  const sa = { done: 'status', doing: '#E03131', planned: '#000000', main: '#00B8D9', width: 3 };
  const sbOld = { boundary_stroke: 'status', boundary_stroke_w: 2 }; // 58차 옛 모양
  const sb = { done: 'status', doing: 'status', planned: 'status', main: 'status', width: 2 };
  assert.deepEqual((await call(adminToken, { action: 'map_stroke_set', city_id: a, stroke: sa })).json, { [a]: sa });
  assert.deepEqual((await call(adminToken, { action: 'map_stroke_set', city_id: b, stroke: sbOld })).json, { [a]: sa, [b]: sb });
  assert.deepEqual((await call(surveyorToken, { action: 'map_settings' })).json.map_stroke, { [a]: sa, [b]: sb });
  const noMain = { done: '#FF0000', doing: 'status', planned: 'status', width: null }; // main 없음 = 상태 색
  assert.deepEqual((await call(adminToken, { action: 'map_stroke_set', city_id: b, stroke: noMain })).json, { [a]: sa, [b]: { ...noMain, main: 'status' } });
  assert.deepEqual((await call(adminToken, { action: 'map_stroke_set', city_id: b, stroke: { boundary_stroke: '#FF0000', boundary_stroke_w: null } })).json,
    { [a]: sa, [b]: { done: '#FF0000', doing: '#FF0000', planned: '#FF0000', main: '#FF0000', width: null } });
  assert.deepEqual((await call(adminToken, { action: 'map_stroke_set', city_id: b, stroke: null })).json, { [a]: sa });
  assert.equal((await call(surveyorToken, { action: 'map_stroke_set', city_id: a, stroke: sb })).status, 403);
  assert.equal((await call(surveyorToken, { action: 'map_stroke_set', city_id: a, stroke: sbOld })).status, 403);
  assert.equal((await call(adminToken, { action: 'map_stroke_set', city_id: 99999, stroke: sa })).status, 404);
  for (const stroke of [{ boundary_stroke: 'red', boundary_stroke_w: 2 }, { boundary_stroke: 'Status', boundary_stroke_w: 2 }, { boundary_stroke: '#fff', boundary_stroke_w: 2 }, { boundary_stroke: '#ffffff', boundary_stroke_w: 5 },
    { boundary_stroke: '#ffffff', boundary_stroke_w: 0 }, { boundary_stroke: '#ffffff', boundary_stroke_w: 1.5 }, { boundary_stroke: '#ffffff' },
    { boundary_stroke: '#ffffff', boundary_stroke_w: 2, x: 1 }, ['#ffffff', 2], '#ffffff', undefined,
    { ...sa, doing: '#fff' }, { ...sa, done: 'red' }, { ...sa, main: '#GGGGGG' }, { ...sa, planned: null }, { ...sa, width: 5 }, { ...sa, width: '2' },
    { ...sa, x: 1 }, { done: 'status', doing: 'status', width: null }, { done: 'status', doing: 'status', planned: 'status', main: 'status' },
    { ...sa, boundary_stroke: '#ffffff', boundary_stroke_w: 2 }]) {
    assert.equal((await call(adminToken, { action: 'map_stroke_set', city_id: a, stroke })).status, 400, JSON.stringify(stroke));
  }
  assert.deepEqual((await call(surveyorToken, { action: 'map_settings' })).json.map_stroke, { [a]: sa });
});

// 59차 SQL 검사(Edge를 거치지 않고) — 새 모양(main 있거나 없음)·58차 옛 모양만, 관리자만.
test('app_map_stroke_set(SQL): 새·옛 모양만 받고 틀린 색·키·굵기는 bad_request, 조사자 forbidden', async (t) => {
  const { pg, a } = await setup(t);
  const set = (actor: string, v: unknown) => pg.query('select public.app_map_stroke_set($1, $2, $3::jsonb) as v', [actor, a, JSON.stringify(v)]);
  for (const v of [{ done: 'status', doing: '#E03131', planned: '#000000', main: '#00B8D9', width: 3 }, { done: 'status', doing: 'status', planned: 'status', width: null },
    { boundary_stroke: '#ABCDEF', boundary_stroke_w: 4 }, null]) {
    await set('배준호', v);
  }
  for (const v of [{ done: 'status', doing: '#fff', planned: 'status', width: null }, { done: 'status', doing: 'status', planned: 'status', main: 1, width: null },
    { done: 'status', doing: 'status', planned: 'status', width: 5 }, { done: 'status', doing: 'status', planned: 'status', width: null, x: 1 },
    { done: 'status', doing: 'status', width: null }, { boundary_stroke: 'red', boundary_stroke_w: 2 }, ['status'], 'status']) {
    await assert.rejects(set('배준호', v), /bad_request/, JSON.stringify(v));
  }
  await assert.rejects(set('조사자', { done: 'status', doing: 'status', planned: 'status', width: null }), /forbidden/);
});
