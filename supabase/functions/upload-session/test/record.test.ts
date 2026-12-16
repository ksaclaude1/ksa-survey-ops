// 제출 상태(app_skip_today·app_record_upload)와 Plan 4 결과 기록 입구(engine_record), 실제 PGlite.
// 핵심: 자동 결과 기록은 사람 값(manual_done·*_manual·assignee·note·시트 이관 값)을 절대 덮어쓰지 않는다.
// engine_record는 Plan 4가 PostgREST로 직접 부르므로 여기서도 makeDb(서비스 키 rpc)로 부른다.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { makeDb, type Db } from '../db.ts';
import { makeDriveStorage } from '../drive.ts';
import { resetTokenCache } from '../google_token.ts';
import { HttpError } from '../errors.ts';
import { dbDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-03T00:00:00Z'); // 리야드 2026-11-03
const TODAY = '2026-11-03';
const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

type Setup = {
  pg: Pg;
  db: Db;
  drive: FakeDrive;
  e: Env;
  handler: (req: Request) => Promise<Response>;
  adminToken: string;
  surveyorToken: string;
  cityId: number;
};

async function setup(t: TestContext): Promise<Setup> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  const surveyorToken = await tokenFor(e, '조사자', eSurveyor);
  await call(handler, adminToken, { action: 'me' }); // users 표 채우기
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  return { pg, db: makeDb(e, pg.fetch, quiet), drive, e, handler, adminToken, surveyorToken, cityId };
}

function call(handler: (req: Request) => Promise<Response>, token: string, body: unknown): Promise<Response> {
  return handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
}

async function insertBoundary(pg: Pg, cityId: number, bid: string, cols: Record<string, unknown> = {}): Promise<void> {
  const keys = Object.keys(cols);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon${keys.map((k) => `, ${k}`).join('')}) values ($1, $2, $3::jsonb${keys.map((_, i) => `, $${i + 4}`).join('')})`,
    [cityId, bid, POLYGON, ...keys.map((k) => cols[k])],
  );
}

// 사람 값·자동 값·화면 값(v_boundaries)을 한 번에. 날짜는 'YYYY-MM-DD' 문자열로.
async function row(pg: Pg, cityId: number, bid: string): Promise<Record<string, unknown>> {
  const [r] = (await pg.query(
    `select assignee, note, manual_done, manual_by, status_auto, status, done_m, length_m,
            to_char(start_auto, 'YYYY-MM-DD') as start_auto, start_flag, to_char(start_manual, 'YYYY-MM-DD') as start_manual,
            to_char(end_auto, 'YYYY-MM-DD') as end_auto, end_flag, to_char(end_manual, 'YYYY-MM-DD') as end_manual,
            to_char(start_date, 'YYYY-MM-DD') as start_date, start_kind, to_char(end_date, 'YYYY-MM-DD') as end_date, end_kind
       from v_boundaries where city_id = $1 and bid = $2`,
    [cityId, bid],
  )) as Record<string, unknown>[];
  return r;
}

function record(
  db: Db,
  cityId: number,
  day: string,
  rows: unknown[],
  opts: { first?: boolean; daily?: unknown[] } = {},
): Promise<unknown> {
  return db.rpc('engine_record', { p_city: cityId, p_day: day, p_first: opts.first ?? false, p_rows: rows, p_daily: opts.daily ?? [] });
}

async function submission(pg: Pg, day: string, name: string): Promise<Record<string, unknown> | undefined> {
  const [r] = (await pg.query('select state, rst_files from submissions where day = $1 and name = $2', [day, name])) as Record<string, unknown>[];
  return r;
}

const isHttp = (status: number, code: string) => (e: unknown) => e instanceof HttpError && e.status === status && e.code === code;

// --- engine_record ---

test('engine_record_keeps_manual: 사람 값이 있는 행에 다른 날짜·상태로 기록해도 사람 값과 화면 값은 그대로', async (t) => {
  const { pg, db, handler, adminToken, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');
  // 시트 이관(수동 완료·수동 날짜·배정·비고) + 별도의 수동 시작일
  const imp = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: '조사자', status: '완료', start: '2026-10-01', end: '2026-10-05', note: '사람 메모' }],
    daily: [],
  });
  assert.equal(imp.status, 200);
  const before = await row(pg, cityId, 'B1');

  await record(db, cityId, '2026-11-04', [{ bid: 'B1', status: '진행중', done_m: 120, length_m: 900 }], { first: true });
  await record(db, cityId, '2026-11-05', [{ bid: 'B1', status: '진행예정', done_m: 0, length_m: null }]);
  await record(db, cityId, '2026-11-06', [{ bid: 'B1', status: '완료', done_m: 900, length_m: null }]);

  const after = await row(pg, cityId, 'B1');
  for (const k of ['assignee', 'note', 'manual_done', 'manual_by', 'start_manual', 'end_manual']) {
    assert.deepEqual(after[k], before[k], `사람 값 ${k}`);
  }
  for (const k of ['status', 'start_date', 'start_kind', 'end_date', 'end_kind']) {
    assert.deepEqual(after[k], before[k], `화면 값 ${k}`);
  }
  assert.equal(after.status, '완료');
  assert.equal(after.start_kind, '수정됨');
  // 자동 값은 자기 컬럼에만 쌓인다
  assert.equal(after.status_auto, '완료');
  assert.equal(after.done_m, 900);
  assert.equal(after.length_m, 900);
  assert.equal(after.start_auto, '2026-11-04');
  assert.equal(after.start_flag, '추정');
  assert.equal(after.end_auto, '2026-11-06');
  assert.equal(after.end_flag, '자동');
});

test('sheet_in_progress_not_lowered: 시트 진행중 뒤에 엔진 진행예정이 와도 진행중 그대로, start_manual 유지', async (t) => {
  const { pg, db, handler, adminToken, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');
  const imp = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: null, status: '진행중', start: '2026-10-20', end: null, note: '' }],
    daily: [],
  });
  assert.equal(imp.status, 200);

  await record(db, cityId, '2026-11-02', [{ bid: 'B1', status: '진행예정', done_m: 0, length_m: null }]);

  const r = await row(pg, cityId, 'B1');
  assert.equal(r.status_auto, '진행중');
  assert.equal(r.status, '진행중');
  assert.equal(r.start_manual, '2026-10-20');
  assert.equal(r.start_date, '2026-10-20');
  assert.equal(r.start_kind, '수정됨');
});

test('completed_not_lowered: 엔진 완료 뒤 진행중이 와도 완료 그대로, end_auto·done_m 유지', async (t) => {
  const { pg, db, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');

  await record(db, cityId, '2026-11-01', [{ bid: 'B1', status: '완료', done_m: 800, length_m: 800 }]);
  await record(db, cityId, '2026-11-02', [{ bid: 'B1', status: '진행중', done_m: 300, length_m: null }]);

  const r = await row(pg, cityId, 'B1');
  assert.equal(r.status_auto, '완료');
  assert.equal(r.status, '완료');
  assert.equal(r.end_auto, '2026-11-01');
  assert.equal(r.end_flag, '자동');
  assert.equal(r.done_m, 800);
});

test('start_set_once: 둘째 날 다시 진행중이 와도 start_auto는 첫날 그대로', async (t) => {
  const { pg, db, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');

  await record(db, cityId, '2026-11-01', [{ bid: 'B1', status: '진행중', done_m: 10, length_m: null }]);
  await record(db, cityId, '2026-11-02', [{ bid: 'B1', status: '진행중', done_m: 30, length_m: null }]);

  const r = await row(pg, cityId, 'B1');
  assert.equal(r.start_auto, '2026-11-01');
  assert.equal(r.start_flag, '자동');
  assert.equal(r.start_kind, '자동');
  assert.equal(r.done_m, 30);
  assert.equal(r.end_auto, null);
  assert.equal(r.status, '진행중');
});

test('first_day_flag_estimated: 첫 처리일(p_first)엔 시작일·완료일이 추정', async (t) => {
  const { pg, db, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');

  await record(db, cityId, '2026-11-01', [{ bid: 'B1', status: '완료', done_m: 500, length_m: 500 }], { first: true });

  const r = await row(pg, cityId, 'B1');
  assert.equal(r.start_auto, '2026-11-01');
  assert.equal(r.start_flag, '추정');
  assert.equal(r.end_auto, '2026-11-01');
  assert.equal(r.end_flag, '추정');
  assert.equal(r.end_kind, '추정');
});

test('end_on_complete: 완료가 오는 날 end_auto, 이후 다시 와도 그대로', async (t) => {
  const { pg, db, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');

  await record(db, cityId, '2026-11-01', [{ bid: 'B1', status: '진행중', done_m: 10, length_m: null }]);
  const r1 = await row(pg, cityId, 'B1');
  assert.equal(r1.end_auto, null);

  await record(db, cityId, '2026-11-02', [{ bid: 'B1', status: '완료', done_m: 50, length_m: null }]);
  await record(db, cityId, '2026-11-03', [{ bid: 'B1', status: '완료', done_m: 50, length_m: null }]);

  const r = await row(pg, cityId, 'B1');
  assert.equal(r.start_auto, '2026-11-01');
  assert.equal(r.end_auto, '2026-11-02');
  assert.equal(r.end_flag, '자동');
  assert.equal(r.status, '완료');
});

test('in_progress_can_complete_later: 시트 이관으로 진행중이 된 행이 나중에 엔진 완료로 바뀐다(시트 날짜 유지)', async (t) => {
  const { pg, db, handler, adminToken, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');
  const imp = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: null, status: '진행중', start: '2026-10-20', end: null, note: '' }],
    daily: [],
  });
  assert.equal(imp.status, 200);
  assert.equal((await row(pg, cityId, 'B1')).status_auto, '진행중');

  await record(db, cityId, '2026-11-02', [{ bid: 'B1', status: '완료', done_m: 700, length_m: null }]);

  const r = await row(pg, cityId, 'B1');
  assert.equal(r.status, '완료');
  assert.equal(r.manual_done, false);
  assert.equal(r.end_auto, '2026-11-02');
  assert.equal(r.end_date, '2026-11-02');
  assert.equal(r.end_kind, '자동');
  assert.equal(r.start_manual, '2026-10-20'); // 시트에서 온 시작일 그대로
  assert.equal(r.start_date, '2026-10-20');
  assert.equal(r.start_kind, '수정됨');
});

// 106차(사용자 11-24 「시트로 밀어넣는 건 시트 값 사용되게」): 예전엔 그날 자동 값이 시트 값을 바꿨다 → 이제 시트 값이 남는다.
test('daily_sheet_wins_same_day: 그날 시트 값은 자동 값이 바꾸지 않고, 없는 이름은 건너뛰고 알린다', async (t) => {
  const { pg, db, cityId } = await setup(t);
  await pg.query("insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-02', '조사자', 3, '시트'), ($1, '2026-11-01', '조사자', 7, '시트')", [cityId]);

  const res = await record(db, cityId, '2026-11-02', [], { daily: [{ name: '조사자', km: 12.5 }, { name: '없는사람', km: 1 }] });

  assert.deepEqual(res, { rows: 0, daily: 1, unknown_bids: [], unknown_names: ['없는사람'] });
  const rows = (await pg.query("select to_char(day, 'YYYY-MM-DD') as day, km, source from daily_km where city_id = $1 order by day", [cityId])) as Record<string, unknown>[];
  assert.deepEqual(rows, [
    { day: '2026-11-01', km: 7, source: '시트' }, // 다른 날은 그대로
    { day: '2026-11-02', km: 3, source: '시트' }, // 시트 값 그대로(106차)
  ]);
});

test('unknown bids are collected, known rows still applied', async (t) => {
  const { pg, db, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');

  const res = await record(db, cityId, '2026-11-02', [
    { bid: '없는바운더리', status: '완료', done_m: 1, length_m: null },
    { bid: 'B1', status: '진행중', done_m: 5, length_m: 40 },
  ]);

  assert.deepEqual(res, { rows: 1, daily: 0, unknown_bids: ['없는바운더리'], unknown_names: [] });
  assert.equal((await row(pg, cityId, 'B1')).status_auto, '진행중');
});

test('last_processed_day_monotonic: 더 이른 날을 다시 처리해도 last_processed_day는 뒤로 안 간다', async (t) => {
  const { pg, db, cityId } = await setup(t);
  const lpd = async () =>
    ((await pg.query("select to_char(last_processed_day, 'YYYY-MM-DD') as d from cities where id = $1", [cityId])) as { d: string | null }[])[0].d;

  await record(db, cityId, '2026-11-05', []);
  assert.equal(await lpd(), '2026-11-05');
  await record(db, cityId, '2026-11-03', []);
  assert.equal(await lpd(), '2026-11-05');
  await record(db, cityId, '2026-11-06', []);
  assert.equal(await lpd(), '2026-11-06');
});

test('engine_record bad input is a clear 400 and writes nothing; unknown city is 404', async (t) => {
  const { pg, db, cityId } = await setup(t);
  await insertBoundary(pg, cityId, 'B1');
  const good = { bid: 'B1', status: '진행중', done_m: 1, length_m: null };

  const bad: unknown[][] = [
    [{ ...good, status: '끝' }],
    [{ ...good, done_m: -1 }],
    [{ ...good, done_m: 'abc' }],
    [{ ...good, done_m: null }],
    [{ ...good, length_m: -5 }],
    [{ ...good, length_m: '9' }],
    [{ ...good, bid: 7 }],
    [good, 'not-an-object'],
  ];
  for (const rows of bad) {
    await assert.rejects(() => record(db, cityId, '2026-11-02', rows), isHttp(400, 'bad_request'), JSON.stringify(rows));
  }
  for (const daily of [[{ name: '조사자', km: -1 }], [{ name: '조사자', km: 'x' }], [{ name: null, km: 1 }], [3]]) {
    await assert.rejects(() => record(db, cityId, '2026-11-02', [good], { daily }), isHttp(400, 'bad_request'), JSON.stringify(daily));
  }
  await assert.rejects(
    () => db.rpc('engine_record', { p_city: cityId, p_day: '2026-11-02', p_first: false, p_rows: {}, p_daily: [] }),
    isHttp(400, 'bad_request'),
  );
  await assert.rejects(
    () => db.rpc('engine_record', { p_city: cityId, p_day: '2026-11-02', p_first: null, p_rows: [], p_daily: [] }),
    isHttp(400, 'bad_request'),
  );
  await assert.rejects(() => record(db, cityId + 999, '2026-11-02', []), isHttp(404, 'not_found'));
  // JSON.stringify로는 못 만드는 double 범위 밖 숫자 — 직접 SQL로(캐스트 오류가 500으로 새지 않게)
  for (const [rows, daily] of [
    ['[{"bid":"B1","status":"완료","done_m":1e400}]', '[]'],
    ['[]', '[{"name":"조사자","km":1e400}]'],
  ]) {
    await assert.rejects(
      () => pg.query("select engine_record($1, '2026-11-02', false, $2::jsonb, $3::jsonb)", [cityId, rows, daily]),
      /bad_request/,
    );
  }

  const r = await row(pg, cityId, 'B1');
  assert.equal(r.status_auto, '진행예정'); // 앞 행(good)도 적용되지 않았다 — 한 트랜잭션
  assert.equal(r.start_auto, null);
  const [{ d }] = (await pg.query('select last_processed_day as d from cities where id = $1', [cityId])) as { d: unknown }[];
  assert.equal(d, null);
});

// --- 제출 상태 ---

test('skip_today records 없음 for a surveyor; a non-surveyor is forbidden', async (t) => {
  const { pg, handler, adminToken, surveyorToken } = await setup(t);

  const res = await call(handler, surveyorToken, { action: 'skip_today' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { name: '조사자', state: '없음', rst_files: 0 });
  assert.deepEqual(await submission(pg, TODAY, '조사자'), { state: '없음', rst_files: 0 });

  await pg.query("update users set is_surveyor = false where name = '배준호'");
  const res2 = await call(handler, adminToken, { action: 'skip_today' });
  assert.equal(res2.status, 403);
  assert.deepEqual(await res2.json(), { error: 'forbidden' });
});

test('skip_after_upload_conflict: 그날 이미 완료면 skip_today는 409, 상태는 완료 그대로', async (t) => {
  const { pg, db, handler, surveyorToken } = await setup(t);
  await db.rpc('app_record_upload', { p_name: '조사자', p_day: TODAY, p_skipped: false, p_rst_files: 3 });

  const res = await call(handler, surveyorToken, { action: 'skip_today' });

  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'conflict' });
  assert.deepEqual(await submission(pg, TODAY, '조사자'), { state: '완료', rst_files: 3 });
});

test('upload_after_skip_becomes_done: 없음 뒤에 업로드가 오면 완료로 올라간다', async (t) => {
  const { pg, db, handler, surveyorToken } = await setup(t);
  assert.equal((await call(handler, surveyorToken, { action: 'skip_today' })).status, 200);

  await db.rpc('app_record_upload', { p_name: '조사자', p_day: TODAY, p_skipped: false, p_rst_files: 2 });

  assert.deepEqual(await submission(pg, TODAY, '조사자'), { state: '완료', rst_files: 2 });
});

test('a skipped record never downgrades 완료', async (t) => {
  const { pg, db } = await setup(t);
  await db.rpc('app_record_upload', { p_name: '조사자', p_day: TODAY, p_skipped: false, p_rst_files: 4 });
  await db.rpc('app_record_upload', { p_name: '조사자', p_day: TODAY, p_skipped: true, p_rst_files: 0 });

  assert.deepEqual(await submission(pg, TODAY, '조사자'), { state: '완료', rst_files: 4 });
  await assert.rejects(
    () => db.rpc('app_record_upload', { p_name: '조사자', p_day: TODAY, p_skipped: false, p_rst_files: -1 }),
    isHttp(400, 'bad_request'),
  );
});

test('complete_records_submission: complete 성공 → 대시보드 submissions에 완료와 rst 파일 수', async (t) => {
  const { pg, drive, e, handler, surveyorToken } = await setup(t);
  const day = '20261103';
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const files = [];
  for (const [rel, content] of [['DB/etc.db', 'db'], ['rst/a.rst', 'aa'], ['rst/b.txt', 'bbb'], ['Log/20261103_x.gwl', 'log']]) {
    const segs = rel.split('/');
    const fileName = segs.pop()!;
    const folder = await storage.ensurePath([...dbDir(day, '조사자'), ...segs]);
    await storage.putSmall(folder, fileName, content);
    const f = (await storage.findFile(folder, fileName))!;
    files.push({ rel, size: f.size, md5: f.md5 });
  }

  const res = await call(handler, surveyorToken, { action: 'complete', day, files });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { missing: [] });

  const dash = await call(handler, surveyorToken, { action: 'dashboard' });
  const data = (await dash.json()) as { submissions: unknown[] };
  assert.deepEqual(data.submissions, [{ name: '조사자', state: '완료', rst_files: 2 }]);
  assert.deepEqual(await submission(pg, TODAY, '조사자'), { state: '완료', rst_files: 2 });
});

test('complete returns 500 (so the exe retries) when the submission row cannot be written', async (t) => {
  const { pg, drive, e, handler, surveyorToken } = await setup(t);
  const day = '20261103';
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath([...dbDir(day, '조사자'), 'DB']);
  await storage.putSmall(folder, 'etc.db', 'db');
  const f = (await storage.findFile(folder, 'etc.db'))!;
  await pg.query('drop function app_record_upload(text, date, boolean, int)');

  const res = await call(handler, surveyorToken, { action: 'complete', day, files: [{ rel: 'DB/etc.db', size: f.size, md5: f.md5 }] });

  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'internal' });
});

// --- 48차: 오늘 조사 없음이면 업로드 막기 ---

test('b48_marked_none_blocks_upload_even_edit_until_unskip', async (t) => {
  const { handler, surveyorToken } = await setup(t);
  const files = [{ rel: 'DB/etc.db', size: 10, md5: 'a'.repeat(32) }];
  const state = async () => (await (await call(handler, surveyorToken, { action: 'day_state', day: '20261103' })).json()) as { state: string | null };
  assert.deepEqual(await state(), { state: null });
  assert.equal((await call(handler, surveyorToken, { action: 'skip_today' })).status, 200);
  assert.deepEqual(await state(), { state: '없음' });

  const res = await call(handler, surveyorToken, { action: 'sessions', day: '20261103', files });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, 'marked_none');
  // edit:true여도 막힌다(옛 exe v20은 지난 날을 늘 edit로 보낸다) — 이유 글자는 detail로
  const ed = await call(handler, surveyorToken, { action: 'sessions', day: '20261103', files, edit: true });
  assert.equal(ed.status, 409);
  assert.deepEqual(await ed.json(), { error: 'marked_none', detail: "그날은 '조사 없음'으로 제출돼 있어 올릴 수 없습니다 — 홈페이지 [조사DB 수정]에서 바꾼 뒤 다시 올리세요" });
  // [조사DB 수정] → 다시 올리기: 먼저 day_unskip(없음 지움) → 그 뒤 업로드는 받는다
  const un = await call(handler, surveyorToken, { action: 'day_unskip', day: '20261103' });
  assert.deepEqual(await un.json(), { removed: 1 });
  assert.deepEqual(await state(), { state: null });
  const ok = await call(handler, surveyorToken, { action: 'sessions', day: '20261103', files, edit: true });
  assert.equal(ok.status, 200);
  assert.equal((await call(handler, surveyorToken, { action: 'sessions', day: '20261103', files })).status, 200);
  // 두 번째 unskip은 0, 완료는 지우지 않는다
  assert.deepEqual(await (await call(handler, surveyorToken, { action: 'day_unskip', day: '20261103' })).json(), { removed: 0 });
  // 다른 날(제출 없음)은 그대로
  assert.equal((await call(handler, surveyorToken, { action: 'sessions', day: '20261102', files })).status, 200);
  // day_state 날짜 모양·범위 검사
  assert.equal((await call(handler, surveyorToken, { action: 'day_state', day: '2026-11-03' })).status, 400);
  assert.equal((await call(handler, surveyorToken, { action: 'day_state' })).status, 400);
});

test('b48 리뷰 I1: 올리는 도중 없음을 눌러도 다음 묶음은 받고, complete가 완료로 덮어쓴다', async (t) => {
  const { pg, drive, e, handler, surveyorToken } = await setup(t);
  const day = '20261103';
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  // 첫 묶음이 이미 올라감(조사DB) → 그 사이 홈페이지에서 [오늘 조사 없음]
  const folder = await storage.ensurePath([...dbDir(day, '조사자'), 'DB']);
  await storage.putSmall(folder, 'etc.db', 'db');
  const f = (await storage.findFile(folder, 'etc.db'))!;
  assert.equal((await call(handler, surveyorToken, { action: 'skip_today' })).status, 200);
  // 다음 묶음(edit 아님 · edit 둘 다) 받는다
  const next = await call(handler, surveyorToken, { action: 'sessions', day, files: [{ rel: 'Log/20261103_x.gwl', size: 3, md5: 'a'.repeat(32) }] });
  assert.equal(next.status, 200);
  const res = await call(handler, surveyorToken, { action: 'complete', day, files: [{ rel: 'DB/etc.db', size: f.size, md5: f.md5 }] });
  assert.equal(res.status, 200);
  assert.deepEqual(await submission(pg, TODAY, '조사자'), { state: '완료', rst_files: 0 });
});

test('b48 리뷰 I3: day_unskip_for — 관리자만, 활성 조사자만, 없음만 지운다', async (t) => {
  const { pg, db, handler, adminToken, surveyorToken } = await setup(t);
  assert.equal((await call(handler, surveyorToken, { action: 'skip_today' })).status, 200);
  // 조사자는 못 한다(남의 것도 자기 것도 — 본인은 exe day_unskip)
  const bySurveyor = await call(handler, surveyorToken, { action: 'day_unskip_for', name: '조사자', day: TODAY });
  assert.equal(bySurveyor.status, 403);
  assert.equal((await call(handler, adminToken, { action: 'day_unskip_for', name: '없는사람', day: TODAY })).status, 403);
  assert.equal((await call(handler, adminToken, { action: 'day_unskip_for', name: '조사자', day: '2026-13-01' })).status, 400);
  assert.deepEqual(await submission(pg, TODAY, '조사자'), { state: '없음', rst_files: 0 });
  const ok = await call(handler, adminToken, { action: 'day_unskip_for', name: '조사자', day: TODAY });
  assert.deepEqual(await ok.json(), { removed: 1 });
  assert.equal(await submission(pg, TODAY, '조사자'), undefined);
  // 완료는 지우지 않는다
  await db.rpc('app_record_upload', { p_name: '조사자', p_day: TODAY, p_skipped: false, p_rst_files: 1 });
  assert.deepEqual(await (await call(handler, adminToken, { action: 'day_unskip_for', name: '조사자', day: TODAY })).json(), { removed: 0 });
  assert.deepEqual(await submission(pg, TODAY, '조사자'), { state: '완료', rst_files: 1 });
});
