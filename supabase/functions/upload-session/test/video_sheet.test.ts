// 174차 영상조사 관리시트 → 영상 조사 현황: 줄 고르기 · SQL 반영 규칙 · 업로드 끝 연동(실패해도 업로드 성공 + 실패 로그).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { makeDriveStorage } from '../drive.ts';
import { resetTokenCache } from '../google_token.ts';
import { videoDbDir } from '../paths.ts';
import { videoSheetRows } from '../video_sheet.ts';
import { FakeDrive } from './fake_drive.ts';
import { FakeSheets } from './fake_sheets.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const HEAD = ['조사일', '영상폴더명', '조사자', '파일수', '용량(GB)', '완료일', '담당 작업자', '작업상태', '비고'];
const SHEET = '1dAyO2geiUvCW1jMbEygrf2iovtbpu87odeXbhxPkwx0';
const POLY = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

test('b174_video_sheet_rows', () => {
  const rows = videoSheetRows([
    ['영상조사 관리'], // 위 제목 줄
    HEAD,
    ['2026-11-17', 'x', '말릭1', '1', '1', '2026. 11. 26', '맹수영', '완료', ''],
    ['2026-11-17', 'x', '말릭2', '1', '1', '', '김봉근', '미착수', ''],
    ['2026-11-13', 'x', '말릭1', '1', '1', '', '정범구', '진행중', ''],
    ['2026-11-18(수)', 'x', '우스만', '1', '1', '', '', ' 완료 ', ''],
    ['2026-11-17', 'x', '말릭1', '1', '1', '2026-11-25', '배준호', '완료', ''], // 같은 키 — 이른 완료일, 먼저 나온 작업자
    ['메모', 'x', '말릭1', '', '', '', '', '완료', ''], // 날짜 아님
    ['2026-11-31', 'x', '말릭2', '', '', '', '', '완료', ''], // 달력에 없는 조사일 → 그 줄만 건너뜀
    ['2026-11-19', 'x', '갈립', '', '', '2026. 2. 30', '', '완료', ''], // 달력에 없는 완료일 → null(오늘)
  ]);
  assert.deepEqual(rows, [
    { p: '말릭1', d: '2026-11-17', ok: true, c: '2026-11-25', w: '맹수영' },
    { p: '말릭2', d: '2026-11-17', ok: false, c: null, w: '김봉근' }, // 175차: 완료 아닌 줄도 보낸다
    { p: '말릭1', d: '2026-11-13', ok: false, c: null, w: '정범구' },
    { p: '우스만', d: '2026-11-18', ok: true, c: null, w: null },
    { p: '갈립', d: '2026-11-19', ok: true, c: null, w: null },
  ]);
  // 같은 날 폴더 둘 — 하나라도 완료가 아니면 그날은 아직
  assert.deepEqual(videoSheetRows([HEAD, ['2026-11-20', 'a', '갈립', '', '', '', '', '완료', ''], ['2026-11-20', 'b', '갈립', '', '', '', '', '진행중', '']])
    .map((r) => r.ok), [false]);
  assert.throws(() => videoSheetRows([['조사일', '조사자']]), /video_sheet_header/);
});

async function setup(t: TestContext) {
  resetTokenCache();
  const drive = new FakeDrive();
  const sheets = new FakeSheets(SHEET, drive.fetch, { 영상조사_관리: [HEAD] });
  const pg = await makePg(sheets.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-11-27T09:00:00Z'), () => {});
  const tok = await tokenFor(e, '배준호', eA);
  const call = async (body: Record<string, unknown>, token = tok) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as any };
  };
  await call({ action: 'me' });
  await pg.query(`insert into users (name, pin_entry, is_field) values ('말릭1', $1, true), ('김봉근', $1, false)`, [eA]);
  const city = (await call({ action: 'city_create', name: '시' })).body.id as number;
  // A: 11-17 현장 완료 · B: 11-17 시작, 안 끝남 · B2: 11-18 완료 · C: 11-17 완료 + 이미 영상 완료 · K: 비현장 조사자 11-17 완료
  await pg.query(`insert into boundaries (city_id, bid, polygon, status_auto, assignee) values
    ($1,'A',$2::jsonb,'진행중','말릭1'), ($1,'B',$2::jsonb,'진행중','말릭1'), ($1,'B2',$2::jsonb,'진행중','말릭1'),
    ($1,'C',$2::jsonb,'진행중','말릭1'), ($1,'K',$2::jsonb,'진행중','김봉근')`, [city, POLY]);
  await pg.query(`update boundaries set start_manual = '2026-11-17' where city_id = $1`, [city]);
  await pg.query(`update boundaries set field_done = true, field_done_at = '2026-11-17T10:00:00Z' where city_id = $1 and bid in ('A','C','K')`, [city]);
  await pg.query(`update boundaries set field_done = true, field_done_at = '2026-11-18T10:00:00Z' where city_id = $1 and bid = 'B2'`, [city]);
  await pg.query(`update boundaries set video_done = true, video_done_at = '2026-11-20', video_note = '최호진' where city_id = $1 and bid = 'C'`, [city]);
  return { pg, sheets, drive, e, call, city };
}

const vrow = async (pg: any, city: number, bid: string) =>
  ((await pg.query(`select video_done, video_done_at::text at, video_note note, video_done_by by from boundaries where city_id = $1 and bid = $2`, [city, bid])) as any[])[0];

test('b174_apply_marks_only_same_day_field_done', async (t) => {
  const { pg, city } = await setup(t);
  const rows = [{ p: '말릭1', d: '2026-11-17', c: '2026-11-26', w: '맹수영' }, { p: '김봉근', d: '2026-11-17', c: null, w: 'x' }];
  const [{ r }] = (await pg.query(`select public.app_video_sheet_apply($1, $2::jsonb, '2026-11-27') r`, [city, JSON.stringify(rows)])) as any[];
  assert.deepEqual(r, { applied: ['A'] });
  assert.deepEqual(await vrow(pg, city, 'A'), { video_done: true, at: '2026-11-26', note: '맹수영', by: '영상시트' });
  assert.equal((await vrow(pg, city, 'B')).video_done, false); // 시작만
  assert.equal((await vrow(pg, city, 'B2')).video_done, false); // 18일에 끝남
  assert.deepEqual(await vrow(pg, city, 'C'), { video_done: true, at: '2026-11-20', note: '최호진', by: null }); // 그대로
  assert.equal((await vrow(pg, city, 'K')).video_done, false); // 비현장 조사자
  // 다시 돌려도 그대로, 18일 줄(완료일 비움)은 오늘로
  const [{ r: r2 }] = (await pg.query(`select public.app_video_sheet_apply($1, $2::jsonb, '2026-11-27') r`,
    [city, JSON.stringify([...rows, { p: '말릭1', d: '2026-11-18' }])])) as any[];
  assert.deepEqual(r2, { applied: ['B2'] });
  assert.equal((await vrow(pg, city, 'B2')).at, '2026-11-27');
});

// 175차: 시작일~완료일 사이 시트 줄이 전부 완료여야. 시트에 줄이 없는 날(주말)은 안 따진다.
test('b175_range_all_videos_done', async (t) => {
  const { pg, city } = await setup(t);
  await pg.query(`insert into boundaries (city_id, bid, polygon, status_auto, assignee, start_manual) values ($1,'R',$2::jsonb,'진행중','말릭1','2026-11-19')`, [city, POLY]);
  await pg.query(`update boundaries set field_done = true, field_done_at = '2026-11-24T10:00:00Z' where city_id = $1 and bid = 'R'`, [city]);
  const apply = async (rows: unknown[]) =>
    ((await pg.query(`select public.app_video_sheet_apply($1, $2::jsonb, '2026-11-27') r`, [city, JSON.stringify(rows)])) as any[])[0].r;
  const d = (day: string, ok: boolean) => ({ p: '말릭1', d: day, ok, c: '2026-11-26', w: '맹수영' });
  // 끝난 날(24)은 완료지만 20일 영상이 미착수 → 아직
  assert.deepEqual(await apply([d('2026-11-19', true), d('2026-11-20', false), d('2026-11-24', true)]), { applied: [] });
  // 끝난 날 줄이 미착수 → 아직
  assert.deepEqual(await apply([d('2026-11-19', true), d('2026-11-20', true), d('2026-11-24', false)]), { applied: [] });
  // 기간 밖(18일) 미착수는 상관없음, 21~23일(주말 등) 줄 없음도 상관없음 → 완료
  assert.deepEqual(await apply([d('2026-11-18', false), d('2026-11-19', true), d('2026-11-20', true), d('2026-11-24', true)]), { applied: ['R'] });
  assert.equal((await vrow(pg, city, 'R')).at, '2026-11-26');
});

// 175차: 174차 처음 반영 중 새 규칙에 안 맞는 ZD_016·ZD_004 — 연동이 넣은 것만 되돌린다.
test('b175_undo_two_from_backfill', async (t) => {
  const { pg } = await setup(t);
  const sql = readFileSync(new URL('../../../migrations/20261130000100_video_sheet_range.sql', import.meta.url), 'utf8');
  await pg.query(`insert into cities (id, name) overriding system value values (11, '제다')`);
  await pg.query(`insert into boundaries (city_id, bid, polygon, status_auto, assignee) values (11,'ZD_016',$1::jsonb,'진행중','말릭1'), (11,'ZD_004',$1::jsonb,'진행중','말릭1'), (11,'ZD_020',$1::jsonb,'진행중','말릭1')`, [POLY]);
  await pg.query(`update boundaries set field_done = true, field_done_at = '2026-11-17T10:00:00Z' where city_id = 11`);
  await pg.query(`update boundaries set video_done = true, video_done_at = '2026-11-26', video_done_by = '영상시트', video_note = '맹수영', video_note_by = '영상시트' where city_id = 11 and bid in ('ZD_016', 'ZD_020')`);
  await pg.query(`update boundaries set video_done = true, video_done_at = '2026-11-28', video_done_by = '배준호' where city_id = 11 and bid = 'ZD_004'`); // 사람이 완료
  await pg.query(sql.slice(sql.lastIndexOf('do $$')));
  assert.deepEqual(await vrow(pg, 11, 'ZD_016'), { video_done: false, at: null, note: null, by: null });
  assert.equal((await vrow(pg, 11, 'ZD_004')).by, '배준호'); // 사람 것은 그대로
  assert.equal((await vrow(pg, 11, 'ZD_020')).video_done, true); // 목록 밖은 그대로
});

test('b174_backfill_block_on_jeddah', async (t) => {
  const { pg } = await setup(t);
  const sql = readFileSync(new URL('../../../migrations/20261129000300_video_sheet.sql', import.meta.url), 'utf8');
  const block = sql.slice(sql.lastIndexOf('do $$'));
  await pg.query(`insert into cities (id, name) overriding system value values (11, '제다')`);
  await pg.query(`insert into boundaries (city_id, bid, polygon, status_auto, assignee) values (11,'J1',$1::jsonb,'진행중','말릭1'), (11,'J2',$1::jsonb,'진행중','말릭1')`, [POLY]);
  await pg.query(`update boundaries set field_done = true, field_done_at = '2026-11-17T10:00:00Z' where city_id = 11 and bid = 'J1'`);
  await pg.query(`update boundaries set field_done = true, field_done_at = '2026-11-13T10:00:00Z' where city_id = 11 and bid = 'J2'`); // 13일 = 진행중 줄
  await pg.query(block);
  assert.deepEqual(await vrow(pg, 11, 'J1'), { video_done: true, at: '2026-11-26', note: '맹수영', by: '영상시트' });
  assert.equal((await vrow(pg, 11, 'J2')).video_done, false);
  assert.deepEqual(await pg.query(`select video_sheet_id, video_sheet_gid::int g from cities where id = 11`), [{ video_sheet_id: SHEET, g: 603848338 }]);
});

test('b174_video_complete_syncs_sheet', async (t) => {
  const { pg, sheets, drive, e, call, city } = await setup(t);
  // 주소: 관리자만, 모양 검사
  assert.equal((await call({ action: 'city_set_video_sheet', city_id: city, sheet_id: SHEET, gid: -1 })).status, 400);
  assert.equal((await call({ action: 'city_set_video_sheet', city_id: city, sheet_id: SHEET, gid: null })).status, 400);
  const k = await pinEntry('2222', 'cd'.repeat(16));
  await pg.query(`update users set pin_entry = $1 where name = '김봉근'`, [k]);
  assert.equal((await call({ action: 'city_set_video_sheet', city_id: city, sheet_id: SHEET, gid: 0 }, await tokenFor(e, '김봉근', k))).status, 403);
  assert.deepEqual((await call({ action: 'city_set_video_sheet', city_id: city, sheet_id: SHEET, gid: 0 })).body, { sheet_id: SHEET, gid: 0 });
  assert.deepEqual((await call({ action: 'city_video_sheet', city_id: city })).body, { sheet_id: SHEET, gid: 0 });
  sheets.tabs.get('영상조사_관리')!.values.push(['2026-11-17', 'x', '말릭1', '1', '1', '2026-11-26', '맹수영', '완료', '']);

  const storage = makeDriveStorage(e, drive.fetch, () => {});
  const folder = await storage.ensurePath([...videoDbDir('20261125', '말릭1'), 'DB']);
  await storage.putSmall(folder, 'etc.db', 'etc');
  const f = (await storage.findFile(folder, 'etc.db'))!;
  const upload = () => call({ action: 'video_complete', day: '20261125', label: '말릭1', files: [{ rel: 'DB/etc.db', size: f.size, md5: f.md5 }] });

  assert.deepEqual((await upload()).body, { missing: [] });
  assert.deepEqual(await vrow(pg, city, 'A'), { video_done: true, at: '2026-11-26', note: '맹수영', by: '영상시트' });

  // 시트 권한 없음 → 업로드는 그대로 성공, 실패 로그에 '영상 시트'
  sheets.status = 403;
  const r = await upload();
  assert.deepEqual([r.status, r.body], [200, { missing: [] }]);
  const log = (await call({ action: 'failure_log' })).body as { source: string; title: string; message: string }[];
  const mine = log.filter((x) => x.source === '영상 시트');
  assert.equal(mine.length, 1);
  assert.match(mine[0].message, /권한/);
  // 끊기
  assert.deepEqual((await call({ action: 'city_set_video_sheet', city_id: city, sheet_id: null, gid: null })).body, { sheet_id: null, gid: null });
});

// 182차 [시트에서 다시 읽기]: 업로드 없이 그 도시 시트를 지금 반영(관리자만, 주소 없으면 409, 시트 실패는 문구로).
test('b182_video_sheet_sync_button', async (t) => {
  const { pg, sheets, e, call, city } = await setup(t);
  assert.equal((await call({ action: 'city_video_sheet_sync', city_id: city })).status, 409); // 주소 없음
  await call({ action: 'city_set_video_sheet', city_id: city, sheet_id: SHEET, gid: 0 });
  const k = await pinEntry('2222', 'cd'.repeat(16));
  await pg.query(`update users set pin_entry = $1 where name = '김봉근'`, [k]);
  assert.equal((await call({ action: 'city_video_sheet_sync', city_id: city }, await tokenFor(e, '김봉근', k))).status, 403);
  sheets.tabs.get('영상조사_관리')!.values.push(['2026-11-17', 'x', '말릭1', '1', '1', '2026-11-26', '맹수영', '완료', '']);
  assert.deepEqual((await call({ action: 'city_video_sheet_sync', city_id: city })).body, { applied: 1, error: null });
  assert.equal((await vrow(pg, city, 'A')).video_done, true);
  sheets.status = 403;
  const r = await call({ action: 'city_video_sheet_sync', city_id: city });
  assert.equal(r.status, 200);
  assert.match((r.body as { error: string }).error, /권한/);
});
