// 6차 D: 시트에서 도시 만들기 — sheet_tabs·sheet_values(관리자만, 가짜 Sheets API), 폴리곤 없는 바운더리
// (sheet_city_boundaries → sheet_only), sheet_only_city_ids(러너가 건너뛰는 목록).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { FakeSheets } from './fake_sheets.ts';
import { DEFAULT_SHEET_ID } from '../actions/sheets.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-05T00:00:00Z');
const TABS: Record<string, string[][]> = {
  "리야드 1차": [['NO', 'SRC_FILE', '조사관리'], ['1', 'RY_1', '완료', '', 'extra']],
  "it's": [['a']],
};

async function setup(t: TestContext, tabs = TABS) {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const sheets = new FakeSheets(DEFAULT_SHEET_ID, pg.fetch, tabs);
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, sheets.fetch, () => NOW, quiet);
  const admin = await tokenFor(e, '배준호', eAdmin);
  const surveyor = await tokenFor(e, '조사자', eSurveyor);
  const call = async (token: string, body: unknown) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  await call(admin, { action: 'me' });
  await call(surveyor, { action: 'me' });
  return { pg, call, admin, surveyor, sheets };
}

async function newCity(pg: Pg, name: string): Promise<number> {
  const [{ id }] = (await pg.query('insert into cities (name) values ($1) returning id', [name])) as { id: number }[];
  return id;
}

test('sheet_tabs·sheet_values: 관리자만, 탭 목록과 표시값(빈 칸은 그대로 짧은 행)', async (t) => {
  const { call, admin, surveyor, sheets } = await setup(t);
  assert.equal((await call(surveyor, { action: 'sheet_tabs' })).status, 403);
  assert.equal((await call(surveyor, { action: 'sheet_values', tab: '리야드 1차' })).status, 403);
  assert.equal(sheets.urls.length, 0); // 권한 없으면 구글에 묻지도 않는다

  const tabs = await call(admin, { action: 'sheet_tabs' });
  assert.equal(tabs.status, 200);
  assert.deepEqual(tabs.body, { tabs: [{ title: '리야드 1차', gid: 0 }, { title: "it's", gid: 100 }] });
  assert.ok(sheets.urls[0].includes('/11Kv_1MlfTgpPpQ2vJRq_TsHYbaz4ZWA7Aw8Cch2p7kg?')); // 기본 시트

  const v = await call(admin, { action: 'sheet_values', tab: '리야드 1차' });
  assert.equal(v.status, 200);
  assert.deepEqual(v.body.values, TABS['리야드 1차']);
  assert.ok(sheets.urls.at(-1)!.includes('valueRenderOption=FORMATTED_VALUE'));
  assert.equal((await call(admin, { action: 'sheet_values', tab: "it's" })).status, 200); // 홑따옴표 이스케이프
  const missing = await call(admin, { action: 'sheet_values', tab: '없는 탭' });
  assert.deepEqual([missing.status, missing.body.error], [404, 'sheet_not_found']);
  assert.equal((await call(admin, { action: 'sheet_values', tab: '' })).status, 400);
  assert.equal((await call(admin, { action: 'sheet_tabs', sheet_id: 'bad id!' })).status, 400);
});

// 6차 통합(I2): 화면이 settings.sheet_id를 실어 보내고, 오류 코드는 내보내기(sheets.ts)와 한 벌.
test('sheet_tabs: 요청의 sheet_id를 쓰고, 오류 코드는 내보내기와 같다', async (t) => {
  const { call, admin, sheets } = await setup(t);
  const other = 'X'.repeat(30);
  assert.deepEqual((await call(admin, { action: 'sheet_tabs', sheet_id: other })).body, { error: 'sheet_not_found' }); // 가짜는 기본 ID만 안다
  assert.ok(sheets.urls.at(-1)!.includes(`/${other}?`));
  sheets.status = 403;
  sheets.reason = 'SERVICE_DISABLED';
  assert.deepEqual((await call(admin, { action: 'sheet_tabs' })).body, { error: 'sheet_api_disabled' });
  sheets.reason = 'PERMISSION_DENIED';
  assert.deepEqual((await call(admin, { action: 'sheet_values', tab: '리야드 1차' })).body, { error: 'sheet_forbidden' });
});

test('sheet_values: 너무 큰 탭은 413', async (t) => {
  const big = Array.from({ length: 5001 }, () => ['x']);
  const { call, admin } = await setup(t, { 큰탭: big });
  assert.equal((await call(admin, { action: 'sheet_values', tab: '큰탭' })).status, 413);
});

test('sheet_city_boundaries: 폴리곤 없이 저장·sheet_only 표시, 다시 하면 연장만 갱신, 그 뒤 sheet_import가 상태를 넣는다', async (t) => {
  const { pg, call, admin, surveyor } = await setup(t);
  const city = await newCity(pg, '리야드1');

  assert.equal((await call(surveyor, { action: 'sheet_city_boundaries', city_id: city, rows: [] })).status, 403);
  assert.equal((await call(admin, { action: 'sheet_city_boundaries', city_id: city, rows: [{ bid: 'A', length_m: -1 }] })).status, 400);
  assert.equal((await call(admin, { action: 'sheet_city_boundaries', city_id: city, rows: [{ bid: 'A', length_m: 1 }, { bid: 'A', length_m: 2 }] })).status, 400);

  const r1 = await call(admin, { action: 'sheet_city_boundaries', city_id: city, rows: [{ bid: 'RY_1', length_m: 174000 }, { bid: 'RY_2', length_m: 17000 }] });
  assert.deepEqual([r1.status, r1.body], [200, { inserted: 2, updated: 0 }]);
  const imp = await call(admin, {
    action: 'sheet_import', city_id: city,
    rows: [{ bid: 'RY_1', assignee: '조사자', status: '완료', start: '2026-10-01', end: '2026-10-02', note: '' }],
    daily: [{ day: '2026-10-01', name: '조사자', km: 97 }],
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.body.updated, 1);

  const r2 = await call(admin, { action: 'sheet_city_boundaries', city_id: city, rows: [{ bid: 'RY_1', length_m: 175000 }] });
  assert.deepEqual(r2.body, { inserted: 0, updated: 1 });

  assert.deepEqual((await call(surveyor, { action: 'sheet_only_cities' })).body, [city]); // 로그인한 사람 누구나
  const dash = await call(admin, { action: 'dashboard', city_id: city });
  const b1 = dash.body.boundaries.find((b: { bid: string }) => b.bid === 'RY_1');
  assert.deepEqual([b1.polygon, b1.length_m, b1.status, b1.assignee, b1.kind], [[], 175000, '완료', '조사자', 'alley']); // 다시 해도 상태는 그대로
  assert.equal(dash.body.boundaries.length, 2); // 시트에 없는 RY_2는 지우지 않는다
});

// 7차: 시트 도시에도 나중에 바운더리 SHP를 넣는다 — 기존 bid는 시트 연장이 이기고(끄면 SHP 연장), 상태 등은 그대로, 새 bid는 그냥 들어간다.
test('boundaries_upsert: sheet_only 도시 — 시트 연장 유지(기본)·keep_sheet_length false면 덮음·새 bid 추가·409 없음', async (t) => {
  const { pg, call, admin } = await setup(t);
  const city = await newCity(pg, '리야드2');
  await call(admin, { action: 'sheet_city_boundaries', city_id: city, rows: [{ bid: 'RY_1', length_m: 174000 }, { bid: 'RY_2', length_m: 17000 }] });
  await call(admin, { action: 'sheet_import', city_id: city, rows: [{ bid: 'RY_1', assignee: '조사자', status: '완료', start: '2026-10-01', end: '2026-10-02', note: '메모' }], daily: [] });
  const sq = [[[0, 0], [0, 1], [1, 1], [0, 0]]];
  const row = (bid: string, length_m: number) => ({ bid, polygon: sq, link_count: 3, length_m });
  const get = async () => {
    const d = await call(admin, { action: 'dashboard', city_id: city });
    return Object.fromEntries(d.body.boundaries.map((b: Record<string, unknown>) => [b.bid, b]));
  };

  const up = await call(admin, { action: 'boundaries_upsert', city_id: city, rows: [row('RY_1', 5), row('RY_3', 7)] });
  assert.deepEqual([up.status, up.body], [200, { inserted: 1, updated: 1 }]);
  let b = await get();
  assert.deepEqual([b.RY_1.polygon, b.RY_1.length_m, b.RY_1.link_count], [sq, 174000, 3]); // 폴리곤은 들어가고 연장은 시트 값
  assert.deepEqual([b.RY_1.status, b.RY_1.assignee, b.RY_1.start_date, b.RY_1.end_date, b.RY_1.note], ['완료', '조사자', '2026-10-01', '2026-10-02', '메모']);
  assert.equal(b.RY_3.length_m, 7); // 시트에 없던 새 bid는 SHP 연장
  assert.deepEqual([b.RY_2.polygon, b.RY_2.length_m], [[], 17000]); // 이번 SHP에 없던 시트 bid는 그대로

  assert.equal((await call(admin, { action: 'boundaries_upsert', city_id: city, rows: [row('RY_1', 5)], keep_sheet_length: 'no' })).status, 400);
  await call(admin, { action: 'boundaries_upsert', city_id: city, rows: [row('RY_1', 5)], keep_sheet_length: false });
  b = await get();
  assert.deepEqual([b.RY_1.length_m, b.RY_1.status], [5, '완료']);
  assert.deepEqual((await call(admin, { action: 'sheet_only_cities' })).body, [city]); // 여전히 계산 제외
});

// 보통 도시는 keep_sheet_length와 상관없이 SHP 연장 그대로.
test('boundaries_upsert: 보통 도시는 연장을 덮는다', async (t) => {
  const { pg, call, admin } = await setup(t);
  const city = await newCity(pg, '보통2');
  const sq = [[[0, 0], [0, 1], [1, 1], [0, 0]]];
  await call(admin, { action: 'boundaries_upsert', city_id: city, rows: [{ bid: 'A', polygon: sq, link_count: 1, length_m: 10 }] });
  await call(admin, { action: 'boundaries_upsert', city_id: city, rows: [{ bid: 'A', polygon: sq, link_count: 1, length_m: 20 }] });
  const d = await call(admin, { action: 'dashboard', city_id: city });
  assert.equal(d.body.boundaries[0].length_m, 20);
});

test('sheet_city_boundaries: 지도 있는 바운더리가 있는 도시는 409(시트 도시로 바꾸지 않음)', async (t) => {
  const { pg, call, admin } = await setup(t);
  const city = await newCity(pg, '지도시');
  await pg.query("insert into boundaries (city_id, bid, polygon) values ($1, 'Z1', '[[[0,0],[1,0],[1,1],[0,0]]]')", [city]);
  assert.equal((await call(admin, { action: 'sheet_city_boundaries', city_id: city, rows: [{ bid: 'Z2', length_m: 1 }] })).status, 409);
  const [{ sheet_only }] = (await pg.query('select sheet_only from cities where id = $1', [city])) as { sheet_only: boolean }[];
  assert.equal(sheet_only, false);
  assert.deepEqual((await call(admin, { action: 'sheet_only_cities' })).body, []);
});

// 러너(ci/compute.py)는 이 목록으로 sheet_only 도시를 건너뛴다 — compute_targets는 다른 브랜치가 다시 정의하므로 그대로.
test('sheet_only_city_ids: sheet_only 도시만', async (t) => {
  const { pg, call, admin } = await setup(t);
  await newCity(pg, '보통시');
  const sheet = await newCity(pg, '시트시');
  await call(admin, { action: 'sheet_city_boundaries', city_id: sheet, rows: [{ bid: 'S1', length_m: 1 }] });
  const [{ v }] = (await pg.query('select sheet_only_city_ids() as v')) as { v: number[] }[];
  assert.deepEqual(v, [sheet]);
});

test('sheet_city_users + sheet_city_inactive: 앱에 없는 이름을 이름표(계정 아님)로 만들고 배정·일일 거리를 채운다', async (t) => {
  const { pg, call, admin, surveyor } = await setup(t);
  const city = await newCity(pg, '리야드2');
  await call(admin, { action: 'sheet_city_boundaries', city_id: city, rows: [{ bid: 'RY_1', length_m: 1 }, { bid: 'RY_2', length_m: 1 }] });
  assert.equal((await call(surveyor, { action: 'sheet_city_users', names: ['USMAN'] })).status, 403);

  // 23차: 이름표라 폴더 이름 규칙은 안 본다 — 'a/b'도 시트 글자 그대로 만든다(sheet_names.test.ts)
  const u = await call(admin, { action: 'sheet_city_users', names: ['USMAN', '조사자', 'a/b'] });
  assert.deepEqual(u.body, { created: ['USMAN', 'a/b'], existed: [], skipped: ['조사자'] }); // 리뷰 I2: 활성 조사자는 채울 대상이 아니다
  // 6차 통합 m1: 숨은 계정과 같은 이름은 400으로 멈추지 않고 skipped(그 계정은 그대로)
  await pg.query("insert into users (name, pin_entry, is_admin, is_surveyor, active, hidden) values ('숨은이', 'x', true, false, true, true)");
  const h = await call(admin, { action: 'sheet_city_users', names: ['숨은이', 'NEW1'] });
  assert.deepEqual([h.status, h.body], [200, { created: ['NEW1'], existed: [], skipped: ['숨은이'] }]);
  const [hid] = (await pg.query("select is_admin, hidden from users where name = '숨은이'")) as Record<string, unknown>[];
  assert.deepEqual([hid.is_admin, hid.hidden], [true, true]);
  const [row] = (await pg.query("select active, is_surveyor, is_admin, hidden, placeholder, pin_entry from users where name = 'USMAN'")) as Record<string, unknown>[];
  assert.deepEqual([row.active, row.is_surveyor, row.is_admin, row.hidden, row.placeholder], [false, true, false, true, true]); // 23차: 계정 아닌 이름표
  assert.equal(row.pin_entry, '!'); // salt:hash 모양이 아니라 어떤 PIN과도 안 맞는다
  const login = await call('x', { action: 'login', name: 'USMAN', pin: '0000' });
  assert.notEqual(login.status, 200);

  // app_sheet_import는 비활성이라 건너뛰고(unknown_names), sheet_city_inactive가 채운다. 활성 조사자는 건너뛴다(skipped).
  const imp = await call(admin, {
    action: 'sheet_import', city_id: city,
    rows: [{ bid: 'RY_1', assignee: 'USMAN', status: '완료', start: null, end: null, note: '' }], daily: [{ day: '2026-10-01', name: 'USMAN', km: 5 }],
  });
  assert.deepEqual(imp.body.unknown_names, ['USMAN', 'USMAN']);
  const fill = await call(admin, {
    action: 'sheet_city_inactive', city_id: city,
    rows: [{ bid: 'RY_1', assignee: 'USMAN' }, { bid: 'RY_2', assignee: '조사자' }, { bid: 'NO', assignee: 'USMAN' }],
    daily: [{ day: '2026-10-01', name: 'USMAN', km: 5 }],
  });
  assert.deepEqual(fill.body, { assigned: 1, daily: 1, skipped: 2 });
  const dash = await call(admin, { action: 'dashboard', city_id: city });
  assert.equal(dash.body.boundaries.find((b: { bid: string }) => b.bid === 'RY_1').assignee, 'USMAN');
  assert.deepEqual(dash.body.daily, [{ day: '2026-10-01', name: 'USMAN', km: 5 }]);
  assert.ok(!dash.body.surveyors.includes('USMAN')); // 비활성 — 배정 선택지·활성 명단엔 안 나온다

  const normal = await newCity(pg, '보통시');
  assert.equal((await call(admin, { action: 'sheet_city_inactive', city_id: normal, rows: [], daily: [] })).status, 409); // 시트 도시에만
});
