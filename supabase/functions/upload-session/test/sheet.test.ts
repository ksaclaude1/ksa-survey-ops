// app_sheet_import (실제 PGlite). 권한은 SQL에서 관리자만 — 여기선 가져온 값이 모두 수동(수정됨)이 되는지,
// 없는 bid·없는 이름을 적용하지 않고 모으는지, 효과 날짜 역전 행을 건너뛰는지, 일일거리 출처가 '시트'인지만
// 본다. in_progress_can_complete_later(이관 후 engine_record로 완료 전환)는 record.test.ts에 있다(Ruling R2).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-03T00:00:00Z');
const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

async function fullSetup(t: TestContext): Promise<{
  pg: Pg;
  handler: (req: Request) => Promise<Response>;
  adminToken: string;
  surveyorToken: string;
  cityId: number;
}> {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  const surveyorToken = await tokenFor(e, '조사자', eSurveyor);
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${adminToken}` })); // users 표 채우기
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  return { pg, handler, adminToken, surveyorToken, cityId };
}

function request(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://x.test/', { method: 'POST', headers, body: JSON.stringify(body) });
}

function call(handler: (req: Request) => Promise<Response>, token: string, body: unknown): Promise<Response> {
  return handler(request(body, { Authorization: `Bearer ${token}` }));
}

async function insertBoundary(pg: Pg, cityId: number, bid: string, cols: Record<string, unknown> = {}): Promise<void> {
  const base: Record<string, unknown> = {
    assignee: null,
    status_auto: '진행예정',
    start_auto: null,
    start_flag: null,
    end_auto: null,
    end_flag: null,
    end_manual: null,
    manual_done: false,
    note: '',
    ...cols,
  };
  const keys = Object.keys(base);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, ${keys.join(', ')}) values ($1, $2, $3::jsonb, ${keys.map((_, i) => `$${i + 4}`).join(', ')})`,
    [cityId, bid, POLYGON, ...keys.map((k) => base[k])],
  );
}

// pg.query는 PostgREST를 거치지 않는 직접 SQL이라 date 컬럼이 JS Date로 온다(API 응답의 jsonb 직렬화와
// 다름) — start_date/end_date만 to_char로 'YYYY-MM-DD' 문자열로 맞춰 다른 테스트 파일의 날짜 문자열
// 비교와 같게 한다.
async function vrow(pg: Pg, cityId: number, bid: string): Promise<Record<string, unknown>> {
  const [row] = (await pg.query(
    `select bid, assignee, status, status_auto, manual_done, note,
            to_char(start_date, 'YYYY-MM-DD') as start_date, start_kind,
            to_char(end_date, 'YYYY-MM-DD') as end_date, end_kind
       from v_boundaries where city_id = $1 and bid = $2`,
    [cityId, bid],
  )) as Record<string, unknown>[];
  return row;
}

test('sheet_values_are_manual: 완료 행은 manual_done, 날짜는 수정됨으로 들어온다', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');

  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: '조사자', status: '완료', start: '2026-10-01', end: '2026-10-05', note: '시트 메모' }],
    daily: [],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { updated: 1, daily: 0, unknown_bids: [], unknown_names: [], bad_rows: [] });
  const row = await vrow(pg, cityId, 'B1');
  assert.equal(row.assignee, '조사자');
  assert.equal(row.status, '완료');
  assert.equal(row.manual_done, true);
  assert.equal(row.start_date, '2026-10-01');
  assert.equal(row.start_kind, '수정됨');
  assert.equal(row.end_date, '2026-10-05');
  assert.equal(row.end_kind, '수정됨');
  assert.equal(row.note, '시트 메모');
});

test('in_progress_sets_status_auto_only: 진행중은 status_auto만, manual_done은 그대로', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');

  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: null, status: '진행중', start: null, end: null, note: '' }],
    daily: [],
  });

  assert.equal(res.status, 200);
  const row = await vrow(pg, cityId, 'B1');
  assert.equal(row.status, '진행중');
  assert.equal(row.status_auto, '진행중');
  assert.equal(row.manual_done, false);
});

test('pending_status_leaves_status_columns_untouched: 진행예정은 manual_done·status_auto를 안 건드린다', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1', { status_auto: '진행중' });

  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: null, status: '진행예정', start: null, end: null, note: '그대로' }],
    daily: [],
  });

  assert.equal(res.status, 200);
  const row = await vrow(pg, cityId, 'B1');
  assert.equal(row.status_auto, '진행중'); // 안 바뀜
  assert.equal(row.manual_done, false);
  assert.equal(row.note, '그대로'); // note는 여전히 덮어씀
});

test('unknown_reported_not_applied: 없는 bid·없는 이름은 모으고, 이름만 빼고 나머지는 적용', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1', { note: '원래메모' });

  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [
      { bid: '없는바운더리', assignee: null, status: '진행예정', start: null, end: null, note: 'x' },
      { bid: 'B1', assignee: '없는사람', status: '진행중', start: null, end: null, note: '새 메모' },
    ],
    daily: [],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { updated: 1, daily: 0, unknown_bids: ['없는바운더리'], unknown_names: ['없는사람'], bad_rows: [] });
  const row = await vrow(pg, cityId, 'B1');
  assert.equal(row.assignee, null); // 그대로
  assert.equal(row.note, '새 메모'); // 나머지는 적용
  assert.equal(row.status, '진행중');
});

test('bad_rows_not_applied: 효과 날짜가 역전되면 행 전체를 건너뛴다(raise 안 함)', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1', { note: '원래메모' });

  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: '조사자', status: '완료', start: '2026-10-20', end: '2026-10-05', note: '새 메모' }],
    daily: [],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { updated: 0, daily: 0, unknown_bids: [], unknown_names: [], bad_rows: ['B1'] });
  const row = await vrow(pg, cityId, 'B1');
  assert.equal(row.assignee, null); // 행 전체가 적용되지 않았다
  assert.equal(row.note, '원래메모');
  assert.equal(row.manual_done, false);
});

test('sheet_dates_are_last_action: 계산이 자동 날짜를 찍은 뒤 가져온 날짜가 보이고 수정됨 (최종 리뷰 I2)', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1', { status_auto: '완료', start_auto: '2026-10-01', end_auto: '2026-10-02', end_flag: '자동' });
  await pg.query("update boundaries set start_auto_at = now() - interval '1 hour', end_auto_at = now() - interval '1 hour'");

  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: null, status: '완료', start: null, end: '2026-10-07', note: '' }],
    daily: [],
  });
  assert.deepEqual(await res.json(), { updated: 1, daily: 0, unknown_bids: [], unknown_names: [], bad_rows: [] });
  const row = await vrow(pg, cityId, 'B1');
  assert.equal(row.end_date, '2026-10-07');
  assert.equal(row.end_kind, '수정됨');
  assert.equal(row.start_date, '2026-10-01'); // 시작일은 안 바뀜 → 수동 at 안 찍음, 자동 값 그대로
  const [at] = (await pg.query('select start_manual_at, end_manual_at from boundaries')) as Record<string, unknown>[];
  assert.equal(at.start_manual_at, null);
  assert.ok(at.end_manual_at);
});

test('sheet_bad_rows_use_visible_dates: 보이는 시작일(자동이 이김)이 가져온 완료일보다 늦으면 건너뜀 (최종 리뷰 I2)', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1', { start_auto: '2026-10-20', start_flag: '자동' });
  // 예전에 넣은 수동 시작일 10-01 — 그 뒤 계산이 10-20을 찍어 자동이 이긴다
  await pg.query(`update boundaries set start_manual = '2026-10-01', start_manual_at = now() - interval '2 hour',
                                        start_auto_at = now() - interval '1 hour'`);
  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [{ bid: 'B1', assignee: null, status: '진행중', start: '2026-10-01', end: '2026-10-05', note: '' }],
    daily: [],
  });
  assert.deepEqual(await res.json(), { updated: 0, daily: 0, unknown_bids: [], unknown_names: [], bad_rows: ['B1'] });
});

test('daily_source_sheet: 일일거리가 출처 시트로 들어오고, 재전송하면 덮어쓴다', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);

  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [],
    daily: [{ day: '2026-11-01', name: '조사자', km: 12.5 }],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { updated: 0, daily: 1, unknown_bids: [], unknown_names: [], bad_rows: [] });
  const [row1] = (await pg.query('select km, source from daily_km where city_id = $1 and day = $2 and name = $3', [cityId, '2026-11-01', '조사자'])) as Record<string, unknown>[];
  assert.equal(row1.km, 12.5);
  assert.equal(row1.source, '시트');

  const res2 = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [],
    daily: [{ day: '2026-11-01', name: '조사자', km: 20 }],
  });
  assert.equal(res2.status, 200);
  const [row2] = (await pg.query('select km from daily_km where city_id = $1 and day = $2 and name = $3', [cityId, '2026-11-01', '조사자'])) as Record<string, unknown>[];
  assert.equal(row2.km, 20);
});

test('daily_unknown_name_skipped: 없는 이름은 unknown_names에 모으고 daily_km에 넣지 않는다', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);

  const res = await call(handler, adminToken, {
    action: 'sheet_import',
    city_id: cityId,
    rows: [],
    daily: [{ day: '2026-11-01', name: '없는사람', km: 5 }],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { updated: 0, daily: 0, unknown_bids: [], unknown_names: ['없는사람'], bad_rows: [] });
  const rows = (await pg.query('select 1 from daily_km where city_id = $1 and name = $2', [cityId, '없는사람'])) as unknown[];
  assert.equal(rows.length, 0);
});

test('sheet_rows_chunk_limit: rows 201개는 413', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);
  const rows = Array.from({ length: 201 }, (_, i) => ({ bid: `B${i}`, assignee: null, status: '진행예정', start: null, end: null, note: '' }));

  const res = await call(handler, adminToken, { action: 'sheet_import', city_id: cityId, rows, daily: [] });

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
});

test('sheet_daily_chunk_limit: daily 201개는 413', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);
  const daily = Array.from({ length: 201 }, (_, i) => ({ day: '2026-11-01', name: `이름${i}`, km: 1 }));

  const res = await call(handler, adminToken, { action: 'sheet_import', city_id: cityId, rows: [], daily });

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
});

test('surveyor_cannot_sheet_import: 조사자는 403', async (t) => {
  const { handler, surveyorToken, cityId } = await fullSetup(t);

  const res = await call(handler, surveyorToken, { action: 'sheet_import', city_id: cityId, rows: [], daily: [] });

  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'forbidden' });
});

test('unknown_city_404: 없는 도시는 404', async (t) => {
  const { handler, adminToken } = await fullSetup(t);

  const res = await call(handler, adminToken, { action: 'sheet_import', city_id: 999_999, rows: [], daily: [] });

  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not_found' });
});

test('sheet_import_stamps_imported_at: 가져오기 뒤 dashboard가 그 시각을 돌려준다(R9 재가져오기 경고용)', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);

  const before = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  assert.equal(((await before.json()) as { sheet_imported_at: unknown }).sheet_imported_at, null);

  const res = await call(handler, adminToken, { action: 'sheet_import', city_id: cityId, rows: [], daily: [] }); // 행 0개여도 찍힌다
  assert.equal(res.status, 200);

  const after = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  const stamped = ((await after.json()) as { sheet_imported_at: unknown }).sheet_imported_at;
  assert.notEqual(stamped, null); // SQL의 now()는 실제 벽시계라 NOW(모의 시각)와 비교하지 않는다
  assert.equal(Number.isNaN(new Date(stamped as string).getTime()), false);
});

test('bad_row_fields_400: 각 필드 검증 — 잘못된 값은 500이 아니라 400/413', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);
  const base = { bid: 'B1', assignee: null, status: '진행예정', start: null, end: null, note: '' };
  const bodies = [
    { action: 'sheet_import', city_id: cityId, rows: [{ ...base, status: '알수없음' }], daily: [] }, // 상태 밖 값
    { action: 'sheet_import', city_id: cityId, rows: [{ ...base, start: '2026-02-30' }], daily: [] }, // 실재하지 않는 날짜
    { action: 'sheet_import', city_id: cityId, rows: [{ ...base, note: 'x'.repeat(501) }], daily: [] }, // note 상한
    { action: 'sheet_import', city_id: cityId, rows: [{ ...base, bid: '' }], daily: [] }, // bid 길이
    { action: 'sheet_import', city_id: cityId, rows: [], daily: [{ day: '2026-02-30', name: '조사자', km: 1 }] }, // daily 날짜
    { action: 'sheet_import', city_id: cityId, rows: [], daily: [{ day: '2026-11-01', name: '조사자', km: -1 }] }, // km 음수
  ];
  for (const body of bodies) {
    const res = await call(handler, adminToken, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: 'bad_request' });
  }
});
