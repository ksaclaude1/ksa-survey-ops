// 23차: 시트 도시의 등록 안 된 조사자 이름 — 계정 없이(users.placeholder 이름표) 현황·API·[시트 업로드]에 시트 글자 그대로.
// 로그인·이름 목록·[사용자 관리]·조사자 명단엔 안 나온다. 옛 비활성 계정(6~7차 sheet_city_users)은 마이그레이션이 이름표로 바꾼다.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { FakeSheets } from './fake_sheets.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const E1 = await pinEntry('1111');
const E2 = await pinEntry('2222', 'cd'.repeat(16));
const ENV: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: E1, 김봉근: E2 }) };
const SHEET = '11Kv_1MlfTgpPpQ2vJRq_TsHYbaz4ZWA7Aw8Cch2p7kg';
const BASE = 'https://proj.supabase.test/functions/v1/upload-session';
const MIGRATION = readFileSync(new URL('../../../migrations/20261106000200_sheet_names.sql', import.meta.url), 'utf8');
const LONG = 'Abdullah Mohammed Al-Qahtani'; // 20자 넘음 — 계정 이름 규칙으론 못 만든다
const SLASH = 'USMAN/ALI'; // 폴더 이름으론 안 되는 글자
const TAB = '리야드 V37 2차';

type Res = { status: number; body: any };
type Setup = { pg: Pg; sheets: FakeSheets; call: (body: Record<string, unknown>, token?: string) => Promise<Res>; get: (path: string, key: string) => Promise<Res>; admin: string };

async function setup(t: TestContext): Promise<Setup> {
  resetTokenCache();
  const sheets = new FakeSheets(SHEET, new FakeDrive().fetch);
  const pg = await makePg(sheets.fetch);
  t.after(() => pg.close());
  const handler = makeHandler(ENV, pg.fetch, () => new Date('2026-11-06T09:00:00Z'), () => {});
  const call = async (body: Record<string, unknown>, token?: string) => {
    const res = await handler(new Request('https://x.test/', {
      method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  };
  const get = async (path: string, key: string) => {
    const res = await handler(new Request(`${BASE}/api/v1/${path}`, { headers: { Authorization: `Bearer ${key}` } }));
    return { status: res.status, body: await res.json() };
  };
  await call({ action: 'names' }); // 빈 표 → SURVEYOR_PINS로 채움
  return { pg, sheets, call, get, admin: await tokenFor(ENV, '배준호', E1) };
}

// 화면(sheet_city.js)이 보내는 순서 그대로: 도시 → 바운더리 → sheet_import → 이름 단계(sheet_city_users → sheet_city_inactive).
async function sheetCity(s: Setup): Promise<number> {
  const { body: { id } } = await s.call({ action: 'city_create', name: '리야드2' }, s.admin);
  await s.call({ action: 'sheet_city_boundaries', city_id: id, rows: [{ bid: 'RY_1', length_m: 1500 }, { bid: 'RY_2', length_m: 2500 }, { bid: 'RY_3', length_m: 1000 }] }, s.admin);
  const rows = [
    { bid: 'RY_1', assignee: LONG, status: '완료', start: null, end: null, note: '' },
    { bid: 'RY_2', assignee: SLASH, status: '완료', start: null, end: null, note: '' },
    { bid: 'RY_3', assignee: '김봉근', status: '완료', start: null, end: null, note: '' },
  ];
  const daily = [{ day: '2026-09-16', name: LONG, km: 97 }, { day: '2026-09-16', name: SLASH, km: 4 }, { day: '2026-09-17', name: SLASH, km: 12 }];
  const imp = await s.call({ action: 'sheet_import', city_id: id, rows, daily }, s.admin);
  assert.deepEqual(imp.body.unknown_names.sort(), [LONG, LONG, SLASH, SLASH, SLASH].sort());
  const u = await s.call({ action: 'sheet_city_users', names: [LONG, SLASH] }, s.admin);
  assert.deepEqual(u.body, { created: [LONG, SLASH], existed: [], skipped: [] });
  const fill = await s.call({ action: 'sheet_city_inactive', city_id: id, rows: rows.slice(0, 2).map(({ bid, assignee }) => ({ bid, assignee })), daily }, s.admin);
  assert.deepEqual(fill.body, { assigned: 2, daily: 3, skipped: 0 });
  return id;
}

test('sheet_names: 이름표는 현황·[전체]·API에 시트 글자 그대로, 계정·명단엔 없다', async (t) => {
  const s = await setup(t);
  const city = await sheetCity(s);

  const dash = (await s.call({ action: 'dashboard', city_id: city }, s.admin)).body;
  const by = Object.fromEntries(dash.boundaries.map((b: { bid: string; assignee: string }) => [b.bid, b.assignee]));
  assert.deepEqual(by, { RY_1: LONG, RY_2: SLASH, RY_3: '김봉근' });
  assert.deepEqual(dash.daily.map((d: { name: string }) => d.name).sort(), [LONG, SLASH, SLASH].sort());
  assert.deepEqual(dash.surveyors, ['김봉근', '배준호']); // 조사자 명단·배분 대화상자 사람
  const light = (await s.call({ action: 'dashboard', city_id: city, polygons: false }, s.admin)).body;
  assert.equal(light.boundaries.find((b: { bid: string }) => b.bid === 'RY_1').assignee, LONG);
  const ov = (await s.call({ action: 'overview' }, s.admin)).body;
  assert.deepEqual(ov.surveyors, ['김봉근', '배준호']);
  assert.equal(ov.rows.find((r: { id: number }) => r.id === city).counts['완료'], 3);

  // 계정 아님: 로그인 이름 목록·[사용자 관리]·로그인
  assert.deepEqual((await s.call({ action: 'names' })).body, { names: ['김봉근', '배준호'] });
  assert.deepEqual((await s.call({ action: 'users' }, s.admin)).body.users.map((u: { name: string }) => u.name), ['김봉근', '배준호']);
  for (const pin of ['0000', '1111']) assert.notEqual((await s.call({ action: 'login', name: SLASH, pin })).status, 200);
  assert.deepEqual(await s.pg.query('select name, placeholder, hidden, active, is_admin, pin_entry from users where placeholder order by name'), [
    { name: LONG, placeholder: true, hidden: true, active: false, is_admin: false, pin_entry: '!' },
    { name: SLASH, placeholder: true, hidden: true, active: false, is_admin: false, pin_entry: '!' },
  ]);
  // DB가 막는다: 이름표를 활성·관리자로 바꿀 수 없다
  await assert.rejects(s.pg.query('update users set active = true where name = $1', [SLASH]), /users_placeholder_check/);
  await assert.rejects(s.pg.query('update users set hidden = false where name = $1', [SLASH]), /users_placeholder_check/);
  // 진짜 사람 이름 규칙(20자)은 그대로
  await assert.rejects(s.pg.query("insert into users (name, pin_entry) values ($1, 'x')", [LONG]), /users_name_check/);

  // 외부 API
  const key = (await s.call({ action: 'api_key_create', label: '테스트' }, s.admin)).body.key;
  const api = await s.get(`boundaries?city=${city}`, key);
  assert.equal(api.status, 200);
  assert.ok(JSON.stringify(api.body).includes(LONG) && JSON.stringify(api.body).includes(SLASH));
  const apiDaily = await s.get(`daily?city=${city}&from=2026-09-01&to=2026-09-30`, key);
  assert.equal(apiDaily.status, 200);
  assert.ok(JSON.stringify(apiDaily.body).includes(LONG));

  // 다시 맞추기(같은 이름 다시) → existed, 바뀌는 것 없음
  assert.deepEqual((await s.call({ action: 'sheet_city_users', names: [LONG] }, s.admin)).body, { created: [], existed: [LONG], skipped: [] });

  // 리뷰 M3: [여러 명 추가]로 이름표 이름을 만들려 하면 '이름 규칙'이 아니라 이름표라고 알려 준다(숨은 진짜 계정은 그대로 400)
  const add = (name: string) => s.call({ action: 'user_save', name, admin: false, is_surveyor: true, active: true, pin: '1234', create: true }, s.admin);
  await s.call({ action: 'sheet_city_users', names: ['LEE'] }, s.admin);
  assert.deepEqual(await add('LEE'), { status: 409, body: { error: 'placeholder_name' } });
  await s.pg.query("insert into users (name, pin_entry, is_admin, is_surveyor, active, hidden) values ('숨은이', 'x', true, false, true, true)");
  assert.deepEqual(await add('숨은이'), { status: 400, body: { error: 'bad_request' } });
  assert.equal((await add('새사람')).status, 200);
});

test('sheet_names: 보통 도시엔 이름표를 배정할 수 없고(FK·인증 그대로), 숨은 진짜 계정·이상한 글자는 skipped', async (t) => {
  const s = await setup(t);
  await sheetCity(s);
  const { body: { id: normal } } = await s.call({ action: 'city_create', name: '제다' }, s.admin);
  const sq = [[[0, 0], [0, 1], [1, 1], [0, 0]]];
  await s.call({ action: 'boundaries_upsert', city_id: normal, rows: [{ bid: 'ZD_1', polygon: sq, link_count: 1, length_m: 10 }] }, s.admin);
  const set = await s.call({ action: 'set_assignee', city_id: normal, bid: 'ZD_1', name: SLASH }, s.admin);
  assert.notEqual(set.status, 200);
  assert.equal((await s.call({ action: 'sheet_city_inactive', city_id: normal, rows: [{ bid: 'ZD_1', assignee: SLASH }], daily: [] }, s.admin)).status, 409);
  assert.equal((await s.call({ action: 'set_assignee', city_id: normal, bid: 'ZD_1', name: '김봉근' }, s.admin)).status, 200);
  await assert.rejects(s.pg.query("update boundaries set assignee = '없는이' where bid = 'ZD_1'"), /foreign key/);
  assert.equal((await s.call({ action: 'login', name: '김봉근', pin: '2222' })).status, 200);

  await s.pg.query("insert into users (name, pin_entry, is_admin, is_surveyor, active, hidden) values ('숨은이', 'x', true, false, true, true)");
  const r = await s.call({ action: 'sheet_city_users', names: ['숨은이', 'a‮b', 'x'.repeat(101), 'tab\tname', 'NEW1'] }, s.admin);
  assert.deepEqual(r.body, { created: ['NEW1'], existed: [], skipped: ['a‮b', '숨은이', 'x'.repeat(101), 'tab\tname'] });
  assert.deepEqual(await s.pg.query("select is_admin, hidden, placeholder from users where name = '숨은이'"), [{ is_admin: true, hidden: true, placeholder: false }]);
  assert.equal((await s.call({ action: 'sheet_city_users', names: ['A'] }, await tokenFor(ENV, '김봉근', E2))).status, 403);
  // 리뷰 M1: 글자가 아닌 이름은 400(이름표 'null'·'123'을 만들지 않는다)
  for (const bad of [[null], [123], [{}]]) assert.equal((await s.call({ action: 'sheet_city_users', names: bad }, s.admin)).status, 400);
  assert.equal((await s.pg.query("select 1 from users where name in ('null', '123')")).length, 0);

  // 리뷰 I2: 채울 수 없는 기존 계정(활성 조사자·관리자, 비활성 비조사자)과 같은 이름은 existed가 아니라 skipped —
  // 화면이 '모르는 이름'·경고로 남긴다. 채울 수 있는 것(이름표, 비활성 조사자)만 existed.
  await s.pg.query("insert into users (name, pin_entry, is_admin, is_surveyor, active) values ('관리', 'x', true, false, true), ('쉬는관리', 'x', false, false, false), ('떠난조사', 'x', false, true, false)");
  const r2 = await s.call({ action: 'sheet_city_users', names: ['관리', '쉬는관리', '김봉근', '떠난조사', SLASH] }, s.admin);
  assert.deepEqual(r2.body, { created: [], existed: ['떠난조사', SLASH], skipped: ['관리', '쉬는관리', '김봉근'] });
});

test('sheet_names: [시트 업로드]가 이름표 이름을 시트 글자 그대로 되쓴다', async (t) => {
  const s = await setup(t);
  const city = await sheetCity(s);
  const header = ['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '비고', '일자', LONG, SLASH, '김봉근'];
  const tab = () => [
    ['NO', '바운더리', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '비고', '일자', LONG, SLASH, '김봉근'],
    [...header.slice(0, 8), '2026-09-16(수)', '97', '4', ''],
    ['1', 'RY_1', LONG, '1.5', '완료', '', '', '', '2026-09-17(목)', '', '12', ''],
    ['2', 'RY_2', SLASH, '2.5', '완료', '', '', ''],
    ['3', 'RY_3', '김봉근', '1', '완료', '', '', ''],
  ];
  s.sheets.tabs.set(TAB, { gid: 3, values: tab() });
  assert.equal((await s.call({ action: 'city_set_sheet_tab', city_id: city, tab: TAB }, s.admin)).status, 200);
  const same = await s.call({ action: 'sheet_upload', city_id: city }, s.admin);
  assert.equal(same.status, 200);
  assert.equal(same.body.cells, 0, JSON.stringify(same.body)); // 시트 그대로 = 앱 그대로

  // 시트에서 이름·거리를 지우면 업로드가 똑같은 글자로 되돌린다
  const cleared = tab();
  cleared[2][2] = '';
  cleared[1][9] = '';
  s.sheets.tabs.set(TAB, { gid: 3, values: cleared });
  const up = await s.call({ action: 'sheet_upload', city_id: city, apply: true }, s.admin);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.cells, 2);
  const after = s.sheets.tabs.get(TAB)!.values;
  assert.equal(after[2][2], LONG);
  assert.equal(String(after[1][9]), '97');
});

test('sheet_names 마이그레이션: 시트로 만든 비활성 계정만 이름표로, 진짜 사람은 그대로(다시 돌려도 같음)', async (t) => {
  const s = await setup(t);
  const { body: { id: sheet } } = await s.call({ action: 'city_create', name: '리야드1' }, s.admin);
  await s.call({ action: 'sheet_city_boundaries', city_id: sheet, rows: ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7'].map((bid) => ({ bid, length_m: 1 })) }, s.admin);
  const { body: { id: normal } } = await s.call({ action: 'city_create', name: '제다' }, s.admin);
  await s.pg.query("insert into boundaries (city_id, bid, polygon, link_count, length_m) values ($1, 'N1', '[]', 0, 1)", [normal]);
  // 옛 6~7차 모양(placeholder 열 기본값 false): 비활성 조사자 + 무작위 pin_entry
  const legacy = [
    ['OLD1', false, false], ['OLD2', false, false], ['REAL_SUB', false, false], ['REAL_BOTH', false, false],
    ['REAL_NONE', false, false], ['ACT', true, false], ['ADM', false, true], ['DONE', false, false], ['REAL_OLD', false, false],
  ] as const;
  for (const [name, active, admin] of legacy) {
    await s.pg.query('insert into users (name, pin_entry, is_admin, is_surveyor, active) values ($1, $2, $3, true, $4)', [name, `${'a'.repeat(32)}:${'b'.repeat(64)}`, admin, active]);
  }
  const assign = async (bid: string, name: string) => s.pg.query('update boundaries set assignee = $1 where bid = $2', [name, bid]);
  await assign('S1', 'OLD1');
  await s.pg.query("insert into daily_km (city_id, day, name, km, source) values ($1, '2026-09-01', 'OLD2', 3, '시트')", [sheet]);
  await assign('S3', 'REAL_SUB');
  await s.pg.query("insert into submissions (day, name, state) values ('2026-11-01', 'REAL_SUB', '완료')");
  await assign('S4', 'REAL_BOTH');
  await assign('N1', 'REAL_BOTH');
  await assign('S5', 'ACT');
  await assign('S6', 'ADM');
  await assign('S7', 'DONE');
  await s.pg.query("insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, '2026-09-01', 'DONE', 1, 1)", [sheet]);
  // 리뷰 I1: 6차 D(시트 이름 자동 계정) 전에 만든 계정은 자동 생성일 수 없다 — 시트 도시에만 배정돼 있어도 진짜 사람
  await s.call({ action: 'sheet_city_boundaries', city_id: sheet, rows: [{ bid: 'S8', length_m: 1 }] }, s.admin);
  await assign('S8', 'REAL_OLD');
  await s.pg.query("update users set created_at = '2026-11-03 23:59+00' where name = 'REAL_OLD'");
  const before = await s.pg.query('select name, pin_entry from users where not placeholder order by name');

  for (let i = 0; i < 2; i++) {
    await s.pg.exec(MIGRATION);
    assert.deepEqual(await s.pg.query('select name from users where placeholder order by name'), [{ name: 'OLD1' }, { name: 'OLD2' }], `run ${i + 1}`);
  }
  assert.deepEqual(await s.pg.query("select hidden, active from users where name in ('OLD1', 'OLD2')"), [{ hidden: true, active: false }, { hidden: true, active: false }]);
  assert.deepEqual(await s.pg.query("select name, hidden, active from users where name in ('REAL_SUB', 'REAL_BOTH', 'REAL_NONE', 'ACT', 'ADM', 'DONE', 'REAL_OLD', '배준호', '김봉근') and not hidden order by name"),
    [['ACT', true], ['ADM', false], ['DONE', false], ['REAL_BOTH', false], ['REAL_NONE', false], ['REAL_OLD', false], ['REAL_SUB', false], ['김봉근', true], ['배준호', true]]
      .map(([name, active]) => ({ name, hidden: false, active })));
  assert.deepEqual(await s.pg.query('select name, pin_entry from users where not placeholder order by name'), before.filter((u) => !['OLD1', 'OLD2'].includes((u as { name: string }).name)));
  const users = (await s.call({ action: 'users' }, s.admin)).body.users.map((u: { name: string }) => u.name);
  assert.ok(!users.includes('OLD1') && !users.includes('OLD2') && users.includes('REAL_NONE'));
  const dash = (await s.call({ action: 'dashboard', city_id: sheet }, s.admin)).body;
  assert.equal(dash.boundaries.find((b: { bid: string }) => b.bid === 'S1').assignee, 'OLD1'); // 현황엔 이름 그대로
});
