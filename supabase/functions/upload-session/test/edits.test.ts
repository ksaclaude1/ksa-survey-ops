// app_set_assignee / app_set_manual_done / app_set_dates (실제 PGlite). 권한은 SQL에서 본다 —
// 여기선 관리자·담당자·남(비담당)이 각각 뭘 할 수 있는지, 날짜 규칙(end_manual 보존, 자동으로 되돌리기,
// 시작일>완료일 거부)만 확인한다.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { riyadhToday } from '../validate.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const POLYGON = JSON.stringify([
  [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
  ],
]);

async function setup(t: TestContext, e: Env, now: Date): Promise<{ pg: Pg; handler: (req: Request) => Promise<Response> }> {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  return { pg, handler: makeHandler(e, pg.fetch, () => now, quiet) };
}

// 관리자 배준호 + 조사자 둘(조사자·다른조사자) + 도시 하나. users 표는 첫 인증 요청에서 SURVEYOR_PINS로부터 채워진다.
async function fullSetup(
  t: TestContext,
  now: Date,
): Promise<{ pg: Pg; handler: (req: Request) => Promise<Response>; adminToken: string; surveyorToken: string; otherToken: string; cityId: number }> {
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const eOther = await pinEntry('3333', 'ef'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor, 다른조사자: eOther }) };
  const { pg, handler } = await setup(t, e, now);
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  const surveyorToken = await tokenFor(e, '조사자', eSurveyor);
  const otherToken = await tokenFor(e, '다른조사자', eOther);

  await handler(request({ action: 'me' }, { Authorization: `Bearer ${adminToken}` })); // users 표 채우기
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  return { pg, handler, adminToken, surveyorToken, otherToken, cityId };
}

function request(body: unknown, headers: Record<string, string> = {}, method = 'POST'): Request {
  return new Request('https://x.test/', { method, headers, body: method === 'OPTIONS' ? undefined : JSON.stringify(body) });
}

function call(handler: (req: Request) => Promise<Response>, token: string, body: unknown): Promise<Response> {
  return handler(request(body, { Authorization: `Bearer ${token}` }));
}

async function insertBoundary(pg: Pg, cityId: number, bid: string, cols: Record<string, unknown> = {}): Promise<void> {
  const base: Record<string, unknown> = {
    assignee: null,
    status_auto: '진행중',
    start_auto: null,
    start_flag: null,
    end_auto: null,
    end_flag: null,
    end_manual: null,
    manual_done: false,
    ...cols,
  };
  const keys = Object.keys(base);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, ${keys.join(', ')}) values ($1, $2, $3::jsonb, ${keys.map((_, i) => `$${i + 4}`).join(', ')})`,
    [cityId, bid, POLYGON, ...keys.map((k) => base[k])],
  );
}

test('surveyor_cannot_assign: 조사자는 배정할 수 없다 (403)', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, surveyorToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1');

  const res = await call(handler, surveyorToken, { action: 'set_assignee', city_id: cityId, bid: 'B1', name: '조사자' });

  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'forbidden' });
});

test('surveyor_manual_done_own_only: 남의 바운더리는 403, 내 것은 200·완료일=오늘', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, surveyorToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'MINE', { assignee: '조사자' });
  await insertBoundary(pg, cityId, 'THEIRS', { assignee: '다른조사자' });

  const forbidden = await call(handler, surveyorToken, { action: 'set_manual_done', city_id: cityId, bid: 'THEIRS', done: true });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), { error: 'forbidden' });

  const ok = await call(handler, surveyorToken, { action: 'set_manual_done', city_id: cityId, bid: 'MINE', done: true });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as Record<string, unknown>;
  assert.equal(body.manual_done, true);
  assert.equal(body.status, '완료');
  assert.equal(body.end_date, riyadhToday(NOW));
  assert.equal(body.end_kind, '수정됨');
});

test('manual_done_keeps_existing_end: end_auto가 있으면 end_manual을 넣지 않는다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1', { end_auto: '2026-10-20', end_flag: '자동' });

  const res = await call(handler, adminToken, { action: 'set_manual_done', city_id: cityId, bid: 'B1', done: true });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.manual_done, true);
  assert.equal(body.end_date, '2026-10-20');
  assert.equal(body.end_kind, '자동'); // end_manual을 안 넣었으니 자동 값이 그대로 보인다
});

test('undo_manual_clears_filled_dates: 완료 처리가 채운 시작일·완료일은 되돌리기로 지워진다([자동으로] 버튼도 사라짐)', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1'); // 시작일·완료일 모두 없음

  const done = await call(handler, adminToken, { action: 'set_manual_done', city_id: cityId, bid: 'B1', done: true });
  assert.equal(done.status, 200);
  const d = (await done.json()) as Record<string, unknown>;
  assert.equal(d.end_date, riyadhToday(NOW));
  assert.equal(d.start_date, riyadhToday(NOW)); // 시작일이 비어 있으면 오늘
  assert.equal(d.start_kind, '수정됨');

  const undo = await call(handler, adminToken, { action: 'set_manual_done', city_id: cityId, bid: 'B1', done: false });

  assert.equal(undo.status, 200);
  const body = (await undo.json()) as Record<string, unknown>;
  assert.equal(body.manual_done, false);
  assert.equal(body.end_date, null);
  assert.equal(body.end_kind, null);
  assert.equal(body.start_date, null);
  assert.equal(body.start_kind, null);
});

test('undo_manual_keeps_user_dates: 사용자가 넣은 시작일, 완료 뒤 손으로 고친 완료일은 되돌리기 후에도 남는다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1', { start_manual: '2026-10-30' });

  assert.equal((await call(handler, adminToken, { action: 'set_manual_done', city_id: cityId, bid: 'B1', done: true })).status, 200);
  const fix = await call(handler, adminToken, { action: 'set_dates', city_id: cityId, bid: 'B1', which: 'end', date: '2026-11-01' });
  assert.equal(fix.status, 200);
  const undo = await call(handler, adminToken, { action: 'set_manual_done', city_id: cityId, bid: 'B1', done: false });

  const body = (await undo.json()) as Record<string, unknown>;
  assert.equal(body.start_date, '2026-10-30');
  assert.equal(body.end_date, '2026-11-01');
});

test('dates_clear_returns_to_auto: 날짜를 null로 지우면 start_kind가 수정됨→자동으로 돌아간다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1', { start_auto: '2026-10-01', start_flag: '자동' });

  const set = await call(handler, adminToken, { action: 'set_dates', city_id: cityId, bid: 'B1', which: 'start', date: '2026-10-15' });
  assert.equal(set.status, 200);
  assert.equal(((await set.json()) as Record<string, unknown>).start_kind, '수정됨');

  const clear = await call(handler, adminToken, { action: 'set_dates', city_id: cityId, bid: 'B1', which: 'start', date: null });

  assert.equal(clear.status, 200);
  const body = (await clear.json()) as Record<string, unknown>;
  assert.equal(body.start_kind, '자동');
  assert.equal(body.start_date, '2026-10-01');
});

test('start_after_end_rejected: 시작일을 완료일보다 뒤로 두면 400', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1', { end_auto: '2026-10-10', end_flag: '자동' });

  const res = await call(handler, adminToken, { action: 'set_dates', city_id: cityId, bid: 'B1', which: 'start', date: '2026-10-20' });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('invalid_calendar_date_400: 실재하지 않는 날짜(2월 30일)는 400 — Postgres 캐스트 오류(500)로 새지 않는다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1');

  const res = await call(handler, adminToken, { action: 'set_dates', city_id: cityId, bid: 'B1', which: 'start', date: '2026-02-30' });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('assign_inactive_rejected: 비활성 사용자에게 배정하면 400', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1');
  await pg.query("update users set active = false where name = '다른조사자'");

  const res = await call(handler, adminToken, { action: 'set_assignee', city_id: cityId, bid: 'B1', name: '다른조사자' });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('unknown_bid_404: 없는 바운더리를 바꾸려 하면 404', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { handler, adminToken, cityId } = await fullSetup(t, NOW);

  const res = await call(handler, adminToken, { action: 'set_assignee', city_id: cityId, bid: '없음', name: null });

  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not_found' });
});

test('manual_done_before_start_rejected: 시작일이 오늘보다 뒤면 오늘 완료로 찍지 않고 400, 아무것도 안 바뀜', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1', { start_manual: '2026-11-10' });
  await insertBoundary(pg, cityId, 'B2', { start_auto: '2026-11-05' });

  for (const bid of ['B1', 'B2']) {
    const res = await call(handler, adminToken, { action: 'set_manual_done', city_id: cityId, bid, done: true });
    assert.equal(res.status, 400, bid);
    assert.deepEqual(await res.json(), { error: 'bad_request' });
  }
  const rows = (await pg.query('select manual_done, end_manual from boundaries where city_id = $1 order by bid', [cityId])) as unknown[];
  assert.deepEqual(rows, [
    { manual_done: false, end_manual: null },
    { manual_done: false, end_manual: null },
  ]);
});

test('manual_done_start_today_ok: 시작일이 오늘이면 완료일=오늘로 200', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1', { start_manual: riyadhToday(NOW) });

  const res = await call(handler, adminToken, { action: 'set_manual_done', city_id: cityId, bid: 'B1', done: true });

  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as Record<string, unknown>).end_date, riyadhToday(NOW));
});

test('status_by_start_date: 시작일이 오늘(리야드) 이하면 진행예정도 진행중으로 보이고, 미래·없음은 진행예정 그대로', async (t) => {
  const NOW = new Date();
  const { pg, cityId } = await fullSetup(t, NOW);
  const today = riyadhToday(NOW);
  const future = riyadhToday(new Date(NOW.getTime() + 10 * 86_400_000));
  await insertBoundary(pg, cityId, 'P_TODAY', { status_auto: '진행예정', start_manual: today });
  await insertBoundary(pg, cityId, 'P_AUTO_PAST', { status_auto: '진행예정', start_auto: '2026-01-01', start_flag: '자동' });
  await insertBoundary(pg, cityId, 'P_FUTURE', { status_auto: '진행예정', start_manual: future });
  await insertBoundary(pg, cityId, 'P_NONE', { status_auto: '진행예정' });
  await insertBoundary(pg, cityId, 'P_DONE', { status_auto: '진행예정', start_manual: today, manual_done: true });
  const rows = (await pg.query('select bid, status from v_boundaries where city_id = $1 order by bid', [cityId])) as { bid: string; status: string }[];
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.bid, r.status])), {
    P_AUTO_PAST: '진행중',
    P_DONE: '완료',
    P_FUTURE: '진행예정',
    P_NONE: '진행예정',
    P_TODAY: '진행중',
  });
});

test('end_before_filled_start_pulls_start: 완료 처리가 채운 시작일보다 앞 완료일로 고치면 시작일도 같이 당겨진다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, adminToken, cityId } = await fullSetup(t, NOW);
  await insertBoundary(pg, cityId, 'B1'); // 날짜 없음 → 완료 처리가 시작·완료 둘 다 오늘로
  await insertBoundary(pg, cityId, 'B2', { start_manual: '2026-11-02' }); // 사용자 시작일은 당기지 않는다
  for (const bid of ['B1', 'B2']) {
    assert.equal((await call(handler, adminToken, { action: 'set_manual_done', city_id: cityId, bid, done: true })).status, 200);
  }

  const res = await call(handler, adminToken, { action: 'set_dates', city_id: cityId, bid: 'B1', which: 'end', date: '2026-10-20' });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.start_date, '2026-10-20');
  assert.equal(body.end_date, '2026-10-20');

  const bad = await call(handler, adminToken, { action: 'set_dates', city_id: cityId, bid: 'B2', which: 'end', date: '2026-10-20' });
  assert.equal(bad.status, 400);
});
