// 6차 A: 숨은 admin 계정(docs/deploy-b6.md의 SQL 그대로) · 지난 날 일일 완료 현황. 11차 B: [시트 업로드](FakeSheets).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { a1Tab, forbiddenReason } from '../sheets.ts';
import { FakeDrive } from './fake_drive.ts';
import { FakeSheets } from './fake_sheets.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const E1 = await pinEntry('1111');
const E2 = await pinEntry('2222', 'cd'.repeat(16));
const SEED_ENV: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: E1, 김봉근: E2 }) };
const SHEET = '11Kv_1MlfTgpPpQ2vJRq_TsHYbaz4ZWA7Aw8Cch2p7kg'; // 마이그레이션 기본값
// 12-19 최종 리뷰 C1: docs/는 공개 저장소에 안 올린다(gitignore) — 문서 SQL로 admin을 만드는 시험은 GitHub 러너(ai-fix 시험)에선 건너뛰고
// 이 PC에선 그대로 돈다. 파일은 시험 안에서 읽는다(모듈을 읽을 때 던지지 않게).
const DOC = new URL('../../../../docs/deploy-b6.md', import.meta.url);
const NO_DOC = !existsSync(DOC) && 'docs/deploy-b6.md 없음(공개 저장소)';
const docTest = (name: string, fn: (t: TestContext) => Promise<void>) => test(name, { skip: NO_DOC }, fn);
const docSql = () => /```sql\n([\s\S]*?)```/.exec(readFileSync(DOC, 'utf8'))![1];
const quiet = () => {};

type Setup = { pg: Pg; sheets: FakeSheets; call: (body: Record<string, unknown>, token?: string) => Promise<{ status: number; body: any }> };

async function setup(t: TestContext): Promise<Setup> {
  resetTokenCache();
  const drive = new FakeDrive();
  const sheets = new FakeSheets(SHEET, drive.fetch);
  const pg = await makePg(sheets.fetch);
  t.after(() => pg.close());
  const handler = makeHandler(SEED_ENV, pg.fetch, () => new Date('2026-11-05T09:00:00Z'), quiet);
  const call = async (body: Record<string, unknown>, token?: string) => {
    const res = await handler(new Request('https://x.test/', {
      method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  };
  await call({ action: 'names' }); // 빈 표 → SURVEYOR_PINS로 채움(배준호 소유자)
  return { pg, sheets, call };
}

// 문서의 SQL을 PIN 자리만 바꿔 그대로 돌린다 — 운영에서 사람이 돌릴 것과 같은 것.
async function runDocSql(s: Setup, pin: string): Promise<void> {
  for (const stmt of docSql().replaceAll('<PIN>', pin).split(/;\s*\n/).map((x) => x.trim()).filter(Boolean)) await s.pg.query(stmt);
}

async function makeAdmin(s: Setup, pin = '7531'): Promise<string> {
  await runDocSql(s, pin);
  const res = await s.call({ action: 'login', name: 'admin', pin });
  assert.equal(res.status, 200);
  return res.body.token;
}

const tok = (name: string, entry: string) => tokenFor(SEED_ENV, name, entry);

docTest('doc_sql_rejects_unedited_or_bad_pin', async (t) => {
  const s = await setup(t);
  for (const pin of ['<PIN>', '12ab', '1234567']) {
    await assert.rejects(runDocSql(s, pin), /PIN은 숫자 1~6자리/);
    await s.pg.query('rollback'); // SQL Editor처럼 — 오류 난 트랜잭션은 통째로 되돌려진다
    assert.deepEqual(await s.pg.query("select name from users where name = 'admin' or is_owner"), [{ name: '배준호' }]);
  }
});

docTest('doc_sql_transfers_owner_and_hides_admin', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  assert.deepEqual(await s.pg.query("select name, is_owner, is_admin, is_surveyor, hidden from users order by name"), [
    { name: 'admin', is_owner: true, is_admin: true, is_surveyor: false, hidden: true },
    { name: '김봉근', is_owner: false, is_admin: false, is_surveyor: true, hidden: false },
    { name: '배준호', is_owner: false, is_admin: false, is_surveyor: true, hidden: false },
  ]);
  const entry = (await s.pg.query("select pin_entry from users where name = 'admin'"))[0] as { pin_entry: string };
  assert.match(entry.pin_entry, /^[0-9a-f]{32}:[0-9a-f]{64}$/); // scripts/new_pin.py와 같은 모양

  // 숨김: 이름 목록·사용자 관리·대시보드 조사자에 없다
  assert.deepEqual((await s.call({ action: 'names' })).body, { names: ['김봉근', '배준호'] });
  assert.deepEqual((await s.call({ action: 'users' }, admin)).body.users.map((u: { name: string }) => u.name), ['김봉근', '배준호']);
  const me = (await s.call({ action: 'me' }, admin)).body;
  assert.deepEqual(me, { name: 'admin', is_admin: true, is_surveyor: false, owner: true, is_field: false, is_viewer: false });

  // 소유자 규칙이 이름이 아니라 is_owner를 따른다: admin은 관리자를 줄 수 있고, 배준호(이제 조사자)는 관리 불가
  assert.equal((await s.call({ action: 'user_save', name: '김봉근', admin: true, is_surveyor: true, active: true }, admin)).status, 200);
  assert.equal((await s.call({ action: 'users' }, await tok('배준호', E1))).status, 403);
  // 숨은 사람을 [추가]로 다시 만들려 하면 '이미 있음'(conflict)이 아니라 bad_request — 존재가 드러나지 않게
  const again = await s.call({ action: 'user_save', name: 'admin', admin: false, is_surveyor: true, active: true, pin: '1', create: true }, admin);
  assert.deepEqual([again.status, again.body], [400, { error: 'bad_request' }]);
  assert.equal((await s.call({ action: 'user_save', name: '김봉근', admin: false, is_surveyor: true, active: true, pin: '1', create: true }, admin)).status, 409);
});

docTest('hidden_surveyor_left_out_of_dashboard', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  await s.pg.query("update users set hidden = true where name = '김봉근'");
  await s.pg.query("insert into submissions (day, name, state, rst_files) values ('2026-11-05', '김봉근', '완료', 1), ('2026-11-05', '배준호', '없음', 0)");
  const dash = (await s.call({ action: 'dashboard' }, admin)).body;
  assert.deepEqual(dash.surveyors, []); // 도시가 없으면 빈 명단 — 도시를 만든 뒤 다시
  assert.equal(dash.sheet_id, SHEET); // 도시 없는 분기에도(리뷰 M3)
  await s.call({ action: 'city_create', name: '제다' }, admin);
  const d2 = (await s.call({ action: 'dashboard' }, admin)).body;
  assert.deepEqual(d2.surveyors, ['배준호']);
  assert.deepEqual(d2.submissions.map((x: { name: string }) => x.name), ['배준호']);
  assert.equal(d2.sheet_id, SHEET);
  // 조사자 응답엔 sheet_id 없음
  assert.equal('sheet_id' in (await s.call({ action: 'dashboard' }, await tok('배준호', E1))).body, false);
});

async function seedCity(s: Setup, admin: string): Promise<number> {
  const { body } = await s.call({ action: 'city_create', name: '제다' }, admin);
  const sq = [[0, 0], [0, 1], [1, 1], [0, 0]];
  await s.call({ action: 'boundaries_upsert', city_id: body.id, rows: [
    { bid: 'ZD_001', polygon: [sq], link_count: 1, length_m: 1500 },
    { bid: 'ZD_002', polygon: [sq], link_count: 1, length_m: 2500 },
    { bid: 'M-1', polygon: [sq], link_count: 1, length_m: 1000, kind: 'main' },
  ] }, admin);
  await s.pg.query("update boundaries set assignee = '김봉근', week = 2, done_m = 700, note = '메모' where bid = 'ZD_001'");
  assert.equal((await s.call({ action: 'set_status', city_id: body.id, bid: 'ZD_002', status: '완료' }, admin)).status, 200);
  return body.id;
}

// 11차 B [시트 업로드]: 익명 리야드 모양 탭(요약 줄 → 라벨 줄 → SRC_FILE 줄, 일자 표 오른쪽, M열 SQL 헬퍼, 표 아래 잔여 라벨 G5).
const TAB = '제다 V1 2차';
const riyadhTab = () => [
  ['K', '전체 연장', '', '', '', '', '', '', '', '', '', '', ''],
  ['NO', '바운더리', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '비고', '일자', '김봉근', '배준호', '', ''],
  ['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '', '2026-11-03(화)', '5', '', '', '"SRC_FILE" in ('],
  ['1', 'ZD_001', '', '1.5', '진행중', '군사지역', '', '사람 메모', '2026-11-04(수)', '', '', '', "'ZD_001'"],
  ['', '', '', '', '', '', '조사완료일', '', '', '', '', '', ')'],
];

docTest('sheet_upload_preview_then_overwrite_existing_tab', async (t) => {
  const s = await setup(t);
  s.sheets.tabs.set(TAB, { gid: 7, values: riyadhTab() });
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  await s.pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-03', '김봉근', 12.4, '자동'), ($1, '2026-11-04', '배준호', 3, '시트')`, [city]);
  const dash = (await s.call({ action: 'dashboard', city_id: city }, admin)).body;
  const zd2 = dash.boundaries.find((b: { bid: string }) => b.bid === 'ZD_002');
  const dot = (iso: string | null) => (iso ? iso.split('-').map(Number).join('. ') : '');

  // 관리자만 — 시트는 안 부른다
  for (const body of [{ action: 'sheet_upload', city_id: city, tab: TAB }, { action: 'city_sheet_tab', city_id: city }, { action: 'city_set_sheet_tab', city_id: city, tab: TAB }]) {
    assert.equal((await s.call(body, await tok('배준호', E1))).status, 403, body.action);
  }
  assert.deepEqual(s.sheets.calls, []);

  // 탭을 안 골랐으면 409 — 화면이 고르게 한다
  assert.deepEqual((await s.call({ action: 'sheet_upload', city_id: city }, admin)).body, { error: 'sheet_tab_missing' });
  assert.deepEqual((await s.call({ action: 'sheet_upload', city_id: city, tab: '없는 탭' }, admin)).body, { error: 'sheet_tab_not_found' });

  // 미리 보기: 쓰지 않는다
  s.sheets.calls.length = 0;
  const pre = await s.call({ action: 'sheet_upload', city_id: city, tab: TAB }, admin);
  assert.equal(pre.status, 200);
  const zd2Dates = [zd2.start_date, zd2.end_date].filter(Boolean).length;
  assert.deepEqual(pre.body, {
    tab: TAB, cells: 2 + 4 + zd2Dates + 2, boundary_rows: 2, daily_cells: 2, new_rows: 1, new_cols: 0,
    warnings: ['시트에 없던 바운더리 1개 표 끝에 추가: ZD_002', '앱에 값이 없어 시트 값을 그대로 둔 칸 1개'],
  });
  assert.ok(!s.sheets.calls.some((c) => c.startsWith('write')));
  assert.deepEqual(s.sheets.tabs.get(TAB)!.values, riyadhTab());
  assert.deepEqual((await s.call({ action: 'city_sheet_tab', city_id: city }, admin)).body, { sheet_tab: null, sheet_only: false });

  // 업로드: 바뀌는 칸만, 한 번에
  s.sheets.calls.length = 0;
  const up = await s.call({ action: 'sheet_upload', city_id: city, tab: TAB, apply: true }, admin);
  assert.equal(up.status, 200);
  assert.equal(up.body.url, `https://docs.google.com/spreadsheets/d/${SHEET}/edit#gid=7`);
  assert.equal(up.body.cells, pre.body.cells);
  assert.deepEqual(s.sheets.calls.filter((c) => c.startsWith('write')), [`write ${pre.body.cells}`]);
  const want: string[][] = riyadhTab();
  want[3][2] = '김봉근'; // 조사자
  want[3][4] = '진행예정'; // 보이는 상태
  // 조사시작일 '군사지역'(앱엔 날짜 없음)은 그대로, 비고·M열 SQL 헬퍼·잔여 라벨 G5도 그대로
  want[2][9] = '12.4'; // 11-03 김봉근
  want[3][10] = '3'; // 11-04 배준호
  want.push(['2', 'ZD_002', '', '2.5', '완료', dot(zd2.start_date), dot(zd2.end_date)]); // 잔여 줄 다음 6행. 메인도로 M-1은 안 씀
  assert.deepEqual(s.sheets.tabs.get(TAB)!.values, want);
  assert.deepEqual(s.sheets.tabs.get('기존탭')!.values, [['손대면 안 됨']]); // 다른 탭은 그대로

  // 고른 탭이 도시에 저장 → 다음엔 탭 없이, 바뀐 게 없으면 0칸
  assert.deepEqual((await s.call({ action: 'city_sheet_tab', city_id: city }, admin)).body, { sheet_tab: TAB, sheet_only: false });
  const again = await s.call({ action: 'sheet_upload', city_id: city, apply: true }, admin);
  assert.deepEqual([again.body.tab, again.body.cells], [TAB, 0]);

  // 오류 코드는 그대로(시트 읽기와 한 벌)
  s.sheets.status = 403;
  assert.deepEqual((await s.call({ action: 'sheet_upload', city_id: city }, admin)).body, { error: 'sheet_forbidden' });
  s.sheets.reason = 'SERVICE_DISABLED';
  assert.deepEqual((await s.call({ action: 'sheet_upload', city_id: city }, admin)).body, { error: 'sheet_api_disabled' });
  s.sheets.status = 200;
  assert.equal((await s.call({ action: 'sheet_id_set', sheet_id: 'x'.repeat(30) }, admin)).status, 200);
  assert.deepEqual((await s.call({ action: 'sheet_upload', city_id: city }, admin)).body, { error: 'sheet_not_found' });
  assert.equal((await s.call({ action: 'sheet_upload', city_id: 999 }, admin)).status, 404);
  assert.equal((await s.call({ action: 'sheet_upload', city_id: city, tab: 'x'.repeat(101) }, admin)).status, 400);
});

// 173차: 다른 시트 파일(주소의 sheet_id·gid) + only='boundary' — 있는 바운더리 행의 조사자·조사관리·시작일·완료일만.
// 연장·일일 표·새 행·비고·사람 메모는 안 건드리고, 그 탭을 도시에 저장하지도 않는다.
docTest('b173_sheet_upload_other_sheet_boundary_only', async (t) => {
  const s = await setup(t);
  const OTHER = '1VcaRp3hvWEdsxDVd5ZChwlTFx5FSqjv1fVMPEQpjQxM';
  s.sheets.sheetId = OTHER; // 기본 시트는 없음 — 주소로 준 시트에만 닿아야 한다
  s.sheets.tabs.set(TAB, { gid: 1623733549, values: riyadhTab() });
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  await s.pg.query("update boundaries set length_m = 9900 where bid = 'ZD_001'");
  await s.pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-03', '김봉근', 12.4, '자동')`, [city]);
  const body = { action: 'sheet_upload', city_id: city, sheet_id: OTHER, gid: 1623733549, only: 'boundary' };
  assert.equal((await s.call({ ...body, only: 'x' }, admin)).status, 400);
  assert.equal((await s.call({ ...body, gid: -1 }, admin)).status, 400);
  assert.deepEqual((await s.call({ ...body, gid: 5 }, admin)).body, { error: 'sheet_tab_not_found' });
  const pre = (await s.call(body, admin)).body;
  assert.deepEqual(pre, {
    tab: TAB, cells: 2, boundary_rows: 1, daily_cells: 0, new_rows: 0, new_cols: 0,
    warnings: ['앱에 값이 없어 시트 값을 그대로 둔 칸 1개', '시트에 없는 바운더리 1개는 건너뜀(새 행 안 만듦)'],
  });
  const up = await s.call({ ...body, apply: true }, admin);
  assert.equal(up.body.url, `https://docs.google.com/spreadsheets/d/${OTHER}/edit#gid=1623733549`);
  const want: string[][] = riyadhTab();
  want[3][2] = '김봉근';
  want[3][4] = '진행예정'; // 연장 1.5(앱 9.9)·일일 12.4·ZD_002 새 행은 안 씀
  assert.deepEqual(s.sheets.tabs.get(TAB)!.values, want);
  assert.deepEqual((await s.call({ action: 'city_sheet_tab', city_id: city }, admin)).body, { sheet_tab: null, sheet_only: false });
});

// 리뷰 fix 1차: 비활성 조사자도 시트에 이미 열이 있으면 일일 값을 쓴다(M1), 시트가 날짜를 ISO로 보여도 같은 날이면 안 바뀜(M3),
// 앱에서 배정 해제 → 시트의 사용자 이름은 비우고 사람 메모는 남김(I2 다듬기).
docTest('sheet_upload_inactive_column_iso_dates_and_unassign', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  await s.pg.query("update boundaries set start_manual = '2026-10-01' where bid = 'ZD_002'");
  await s.pg.query("update users set active = false where name = '김봉근'");
  await s.pg.query("update boundaries set assignee = null where bid = 'ZD_001'");
  await s.pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-03', '김봉근', 7, '자동')`, [city]);
  const dash = (await s.call({ action: 'dashboard', city_id: city }, admin)).body;
  const zd2 = dash.boundaries.find((b: { bid: string }) => b.bid === 'ZD_002');
  s.sheets.tabs.set(TAB, { gid: 7, values: [
    ['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '', '일자', '김봉근'],
    ['1', 'ZD_001', '배준호', '1.5', '진행예정', '군사지역', '', '', '2026-11-03(화)', ''],
    ['2', 'ZD_002', '', '2.5', zd2.status, zd2.start_date ?? '', zd2.end_date ?? ''],
  ] });
  const up = await s.call({ action: 'sheet_upload', city_id: city, tab: TAB, apply: true }, admin);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const g = s.sheets.tabs.get(TAB)!.values;
  assert.equal(g[1][9], '7'); // 비활성 김봉근 — 이미 있는 열이라 씀
  assert.equal(g[1][2], ''); // 배정 해제 → 사용자 이름 비움
  assert.equal(g[1][5], '군사지역'); // 사람 메모는 남김
  assert.equal(g[2][5], '2026-10-01'); // ISO로 보이는 같은 날짜는 다시 안 씀
  assert.equal(up.body.boundary_rows, 1, JSON.stringify(up.body));
});

docTest('city_set_sheet_tab_validates_and_clears', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  assert.equal((await s.call({ action: 'city_set_sheet_tab', city_id: city, tab: '' }, admin)).status, 400);
  assert.equal((await s.call({ action: 'city_set_sheet_tab', city_id: city, tab: 'x'.repeat(101) }, admin)).status, 400);
  assert.equal((await s.call({ action: 'city_set_sheet_tab', city_id: 999, tab: 'a' }, admin)).status, 404);
  assert.deepEqual((await s.call({ action: 'city_set_sheet_tab', city_id: city, tab: '리야드 V37 2차' }, admin)).body, { sheet_tab: '리야드 V37 2차' });
  // 매일 계산이 읽는 문맥(service_role만) — 도시 id 문자열 → 탭, 사용자 이름 전부(숨김·비활성 포함)
  const [{ v }] = await s.pg.query('select public.sheet_write_context() as v') as { v: { tabs: Record<string, string>; users: string[] } }[];
  assert.deepEqual(v.tabs, { [String(city)]: '리야드 V37 2차' });
  assert.deepEqual(v.users, ['admin', '김봉근', '배준호']);
  assert.deepEqual((await s.call({ action: 'city_set_sheet_tab', city_id: city, tab: null }, admin)).body, { sheet_tab: null });
  assert.equal((await s.call({ action: 'export_sheet', city_id: city, what: 'overall' }, admin)).status, 400); // 옛 새 탭 내보내기는 없앰
});

test('forbidden_reason_only_identifiers', () => {
  assert.equal(forbiddenReason({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }), 'SERVICE_DISABLED');
  assert.equal(forbiddenReason({ error: { errors: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } }), 'ACCESS_TOKEN_SCOPE_INSUFFICIENT');
  assert.equal(forbiddenReason({ error: { status: 'PERMISSION_DENIED' } }), 'PERMISSION_DENIED');
  assert.equal(forbiddenReason({ error: { details: [{ reason: 'has spaces / url' }] } }), 'unknown'); // 원문 조각은 로그에 안 남긴다
  assert.equal(forbiddenReason(null), 'unknown');
});

test('a1_tab_quotes', () => {
  assert.equal(a1Tab('현황_제다'), "'현황_제다'");
  assert.equal(a1Tab("O'Hare 시"), "'O''Hare 시'");
});

docTest('daily_done_for_any_past_day', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  const kim = await tok('김봉근', E2);
  await s.pg.query(`insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, '2026-09-01', '김봉근', 500, 1)`, [city]);
  await s.pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, '2026-09-01', '김봉근', 4.5, '자동')`, [city]);
  const r = await s.call({ action: 'daily_done_for', city_id: city, day: '2026-09-01' }, kim); // 조사자도 본다
  assert.deepEqual(r.body, {
    day: '2026-09-01', computed: true,
    daily_done: [{ day: '2026-09-01', name: '김봉근', done_m: 500, done_boundaries: 1, main_m: null, rk4_m: null, alley_m: null }],
    daily: [{ day: '2026-09-01', name: '김봉근', km: 4.5 }],
  });
  const empty = (await s.call({ action: 'daily_done_for', city_id: city, day: '2026-08-01' }, kim)).body;
  assert.equal(empty.computed, false); // run도 last_processed_day도 없음
  await s.pg.query("insert into compute_runs (day, reason, status, finished_at) values ('2026-08-01', 'manual', 'ok', now())");
  assert.equal((await s.call({ action: 'daily_done_for', city_id: city, day: '2026-08-01' }, kim)).body.computed, true);
  assert.equal((await s.call({ action: 'daily_done_for', city_id: city, day: '2026-11-06' }, kim)).status, 400);
  assert.equal((await s.call({ action: 'daily_done_for', city_id: 999, day: '2026-11-01' }, kim)).status, 404);
});

docTest('b101_progress_as_of_uses_snapshots_and_end_dates', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  const kim = await tok('김봉근', E2);
  await s.pg.query("update boundaries set end_manual = '2026-11-03', end_manual_at = now() where bid = 'ZD_002'");
  await s.pg.query("update boundaries set kind = 'main', done_m = 300 where bid = 'ZD_001'"); // 119차: 부분 완료 값은 메인도로만
  await s.pg.query("select compute_snapshot_day($1, '2026-11-02')", [city]);
  await s.pg.query("update boundaries set done_m = 700 where bid = 'ZD_001'");
  await s.pg.query("select compute_snapshot_day($1, '2026-11-04')", [city]);
  const at = async (day: string) => {
    const r = await s.call({ action: 'progress_as_of', city_id: city, day }, kim); // 조사자도 본다
    assert.equal(r.status, 200);
    return Object.fromEntries((r.body as { done: { bid: string; done_m: number }[] }).done.map((d) => [d.bid, d.done_m]));
  };
  assert.deepEqual(await at('2026-11-01'), { 'M-1': 0, ZD_001: 0, ZD_002: 0 }); // 찍은 값 없음
  assert.deepEqual(await at('2026-11-02'), { 'M-1': 0, ZD_001: 300, ZD_002: 0 }); // 찍을 땐 완료였지만 완료일 11-03 → 그 날엔 아직
  assert.deepEqual(await at('2026-11-03'), { 'M-1': 0, ZD_001: 300, ZD_002: 2500 });
  assert.deepEqual(await at('2026-11-05'), { 'M-1': 0, ZD_001: 700, ZD_002: 2500 });
  await s.pg.query("update boundaries set kind = 'alley' where bid = 'ZD_001'"); // 119차: 골목길 미완료는 찍은 값이 있어도 0
  assert.deepEqual(await at('2026-11-05'), { 'M-1': 0, ZD_001: 0, ZD_002: 2500 });
  assert.equal((await s.call({ action: 'progress_as_of', city_id: city, day: '2026-11-06' }, kim)).status, 400);
});

docTest('b101_submissions_for_past_day', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  await seedCity(s, admin);
  const kim = await tok('김봉근', E2);
  await s.pg.query("insert into submissions (day, name, state, rst_files) values ('2026-11-02', '김봉근', '완료', 3)");
  const r = await s.call({ action: 'submissions_for', day: '2026-11-02' }, kim);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { day: '2026-11-02', submissions: [{ name: '김봉근', state: '완료', rst_files: 3 }], no_plan: [], video_done: [] }); // 155차 video_done
  assert.deepEqual((await s.call({ action: 'submissions_for', day: '2026-11-03' }, kim)).body.submissions, []);
  assert.equal((await s.call({ action: 'submissions_for', day: '2026-11-06' }, kim)).status, 400);
});

docTest('b101_snapshot_keeps_past_value_follows_rename_and_shown_done', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  const kim = await tok('김봉근', E2);
  const at = async (day: string) => Object.fromEntries(((await s.call({ action: 'progress_as_of', city_id: city, day }, kim)).body as
    { done: { bid: string; done_m: number }[] }).done.map((d) => [d.bid, d.done_m]));
  // Codex P1: 11-02 300 m 찍음 → 11-04에 완료 → 11-02를 다시 계산(지금은 완료 잠김)해도 11-02 값은 300 m 그대로
  await s.pg.query("update boundaries set kind = 'main', done_m = 300 where bid = 'ZD_001'"); // 119차: 부분 값은 메인도로만
  await s.pg.query("select compute_snapshot_day($1, '2026-11-02')", [city]);
  await s.pg.query("update boundaries set status_auto = '완료', status_auto_at = now(), end_auto = '2026-11-04', end_auto_at = now(), done_m = 1500 where bid = 'ZD_001'");
  await s.pg.query("select compute_snapshot_day($1, '2026-11-02')", [city]);
  assert.equal((await at('2026-11-02')).ZD_001, 300);
  assert.equal((await at('2026-11-04')).ZD_001, 1500);
  // Codex P2: 이름을 바꾸면 찍은 값도 따라간다
  await s.pg.query("update boundaries set kind = 'alley' where bid = 'ZD_001'"); // 이름 바꾸기는 골목 이름 규칙 — 바꾼 뒤 다시 메인으로 봐서 찍은 값 확인
  assert.equal((await s.call({ action: 'boundary_rename', city_id: city, bid: 'ZD_001', new_bid: 'ZD_901' }, admin)).status, 200);
  await s.pg.query("update boundaries set kind = 'main' where bid = 'ZD_901'");
  assert.equal((await at('2026-11-02')).ZD_901, 300);
  // Codex P2: 사람이 고른 미완료 상태면 보이는 값(RK4 몫)으로 찍는다
  await s.pg.query("update boundaries set status_manual = '진행중', status_manual_at = now() + interval '1 second', done_m = 800, done_rk4_m = 200 where bid = 'M-1'");
  await s.pg.query("select compute_snapshot_day($1, '2026-11-03')", [city]);
  assert.equal((await at('2026-11-03'))['M-1'], 200);
});

docTest('b101_snapshot_only_recorded_bids_and_undated_done', async (t) => {
  const s = await setup(t);
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  const kim = await tok('김봉근', E2);
  const at = async (day: string) => Object.fromEntries(((await s.call({ action: 'progress_as_of', city_id: city, day }, kim)).body as
    { done: { bid: string; done_m: number }[] }).done.map((d) => [d.bid, d.done_m]));
  // Codex 101 2차 P1: 11-02 300 m → 뒤 날 700 m → 11-02를 다시 계산했는데 ZD_001은 그 날 기록 안 됨(p_bids 밖) → 300 그대로
  await s.pg.query("update boundaries set kind = 'main', done_m = 300 where bid = 'ZD_001'"); // 119차: 부분 값은 메인도로만
  await s.pg.query("select compute_snapshot_day($1, '2026-11-02', array['ZD_001'])", [city]);
  await s.pg.query("update boundaries set done_m = 700 where bid = 'ZD_001'");
  await s.pg.query("select compute_snapshot_day($1, '2026-11-02', array['M-1'])", [city]);
  assert.equal((await at('2026-11-02')).ZD_001, 300);
  assert.equal((await at('2026-11-03')).ZD_001, 300); // 다음 날 찍은 게 없으면 앞 날 값을 이어 쓴다
  // P2: 완료인데 완료일 모름(시트 가져오기 — 완료 칸이 비어 있음) → 기록 안 된 bid여도 찍고, 그 날부터 연장 전부
  await s.pg.query("update boundaries set end_manual = null, end_auto = null where bid = 'ZD_002'");
  await s.pg.query("select compute_snapshot_day($1, '2026-11-02', array['M-1'])", [city]);
  assert.equal((await at('2026-11-02')).ZD_002, 2500);
  assert.equal((await at('2026-11-01')).ZD_002, 0);
});

docTest('b101_manual_done_day_is_entered_end_date', async (t) => {
  // 101차-2: 11-15에 완료일 11-14를 넣으면 사람 완료일 = 11-14(남은 실적이 11-14로). 미래 날짜는 넣은 날까지만.
  const s = await setup(t);
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  const mdd = async () => ((await s.pg.query("select public.manual_done_day(b)::text as d from boundaries as b where city_id = $1 and bid = 'M-1'", [city])) as { d: string }[])[0].d;
  await s.pg.query("update boundaries set end_manual = '2026-11-03', end_manual_at = '2026-11-05 06:19:00+00' where bid = 'M-1'");
  assert.equal(await mdd(), '2026-11-03');
  await s.pg.query("update boundaries set end_manual = '2026-11-09', end_manual_at = '2026-11-05 06:19:00+00' where bid = 'M-1'");
  assert.equal(await mdd(), '2026-11-05');
});

docTest('b102_sheet_upload_field_done_is_done', async (t) => {
  // 102차: 현장 조사자 바운더리가 현장 완료면 시트 조사관리 칸 = 완료(앱 상태는 진행중), 완료일 = 현장 완료일
  const s = await setup(t);
  s.sheets.tabs.set(TAB, { gid: 7, values: riyadhTab() });
  const admin = await makeAdmin(s);
  const city = await seedCity(s, admin);
  await s.pg.query("update users set is_field = true where name = '김봉근'");
  await s.pg.query("update boundaries set field_done = true, field_done_at = '2026-11-04 09:00:00+00' where bid = 'ZD_001'");
  const zd1 = (await s.call({ action: 'dashboard', city_id: city }, admin)).body.boundaries.find((b: { bid: string }) => b.bid === 'ZD_001');
  assert.deepEqual([zd1.status, zd1.end_date], ['진행중', '2026-11-04']);
  assert.equal((await s.call({ action: 'sheet_upload', city_id: city, tab: TAB, apply: true }, admin)).status, 200);
  const row = s.sheets.tabs.get(TAB)!.values[3];
  assert.deepEqual([row[1], row[4], row[6]], ['ZD_001', '완료', '2026. 11. 4']);
});
