// app_assign_apply / app_assign_undo (실제 PGlite). 권한은 SQL에서 관리자만 — 여기선 상태·활성조사자
// 동시수정(stale), 되돌리기가 그 뒤 사람이 바꾼 행은 건드리지 않는지, 두 번째 되돌리기가 아무 일도 안
// 하는지, app_dashboard의 assign_defaults만 본다. 배분 계산(미리보기) 자체는 화면 쪽(Task 6)에서 — 여기
// items는 이미 계산된 결과로 받는다.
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
const PARAMS = { people: [{ name: '조사자', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [5, 6] }] };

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
  const eOther = await pinEntry('3333', 'ef'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor, 다른조사자: eOther }) };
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
  const base: Record<string, unknown> = { assignee: null, ...cols };
  const keys = Object.keys(base);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, ${keys.join(', ')}) values ($1, $2, $3::jsonb, ${keys.map((_, i) => `$${i + 4}`).join(', ')})`,
    [cityId, bid, POLYGON, ...keys.map((k) => base[k])],
  );
}

async function assignee(pg: Pg, cityId: number, bid: string): Promise<string | null> {
  const [row] = (await pg.query('select assignee from boundaries where city_id = $1 and bid = $2', [cityId, bid])) as { assignee: string | null }[];
  return row.assignee;
}

test('apply_sets_assignees: 확정하면 배정이 바뀌고 run_id를 돌려준다', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');
  await insertBoundary(pg, cityId, 'B2', { assignee: '다른조사자' });

  const res = await call(handler, adminToken, {
    action: 'assign_apply',
    city_id: cityId,
    items: [
      { bid: 'B1', name: '조사자' },
      { bid: 'B2', name: '다른조사자' },
    ],
    params: PARAMS,
  });

  assert.equal(res.status, 200);
  const body = (await res.json()) as { run_id: number };
  assert.equal(typeof body.run_id, 'number');
  assert.equal(await assignee(pg, cityId, 'B1'), '조사자');
  assert.equal(await assignee(pg, cityId, 'B2'), '다른조사자');
});

test('apply_stale_if_status_changed: 상태가 진행예정이 아니면 409 stale, 아무것도 안 바뀜', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');
  await insertBoundary(pg, cityId, 'B2', { status_auto: '진행중' }); // 미리보기 이후 상태가 바뀐 상황을 흉내

  const res = await call(handler, adminToken, {
    action: 'assign_apply',
    city_id: cityId,
    items: [
      { bid: 'B1', name: '조사자' },
      { bid: 'B2', name: '조사자' },
    ],
    params: PARAMS,
  });

  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'stale' });
  assert.equal(await assignee(pg, cityId, 'B1'), null); // 한 트랜잭션 — B1도 안 바뀜
  assert.equal(await assignee(pg, cityId, 'B2'), null);
});

test('apply_rejects_inactive: 없거나 비활성인 이름이면 409 stale', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');

  const res = await call(handler, adminToken, {
    action: 'assign_apply',
    city_id: cityId,
    items: [{ bid: 'B1', name: '없는사람' }],
    params: PARAMS,
  });

  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'stale' });
  assert.equal(await assignee(pg, cityId, 'B1'), null);
});

test('undo_restores_only_untouched: 그 뒤 사람이 바꾼 행은 그대로, 안 건드린 행만 복원', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1', { assignee: '다른조사자' }); // 원래 배정(복원 대상)
  await insertBoundary(pg, cityId, 'B2');

  const apply = await call(handler, adminToken, {
    action: 'assign_apply',
    city_id: cityId,
    items: [
      { bid: 'B1', name: '조사자' },
      { bid: 'B2', name: '조사자' },
    ],
    params: PARAMS,
  });
  assert.equal(apply.status, 200);

  // 확정 뒤 사람이 B2를 다시 바꿨다 — undo가 B2는 건드리지 않아야 한다.
  await call(handler, adminToken, { action: 'set_assignee', city_id: cityId, bid: 'B2', name: '다른조사자' });

  const res = await call(handler, adminToken, { action: 'assign_undo', city_id: cityId });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { restored: 1, skipped: 1 });
  assert.equal(await assignee(pg, cityId, 'B1'), '다른조사자'); // 원래 값으로 복원
  assert.equal(await assignee(pg, cityId, 'B2'), '다른조사자'); // 사람이 바꾼 값 그대로(복원 아님)
});

test('undo_twice_noop: 두 번째 되돌리기는 restored 0 — 이미 취소된 run을 다시 안 쓴다', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');

  await call(handler, adminToken, {
    action: 'assign_apply',
    city_id: cityId,
    items: [{ bid: 'B1', name: '조사자' }],
    params: PARAMS,
  });
  const first = await call(handler, adminToken, { action: 'assign_undo', city_id: cityId });
  assert.deepEqual(await first.json(), { restored: 1, skipped: 0 });

  const second = await call(handler, adminToken, { action: 'assign_undo', city_id: cityId });

  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { restored: 0, skipped: 0 });
});

test('undo_no_run_noop: run이 아예 없으면 {"restored":0,"skipped":0}', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);

  const res = await call(handler, adminToken, { action: 'assign_undo', city_id: cityId });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { restored: 0, skipped: 0 });
});

test('defaults_returned: 확정 뒤 대시보드의 assign_defaults가 그 params', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');

  const before = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  assert.equal(((await before.json()) as { assign_defaults: unknown }).assign_defaults, null);

  const apply = await call(handler, adminToken, {
    action: 'assign_apply',
    city_id: cityId,
    items: [{ bid: 'B1', name: '조사자' }],
    params: PARAMS,
  });
  assert.equal(apply.status, 200);

  const after = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  assert.equal(after.status, 200);
  assert.deepEqual(((await after.json()) as { assign_defaults: unknown }).assign_defaults, PARAMS);
});

test('surveyor_cannot_assign: 조사자는 확정·되돌리기 둘 다 403', async (t) => {
  const { pg, handler, surveyorToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');

  const apply = await call(handler, surveyorToken, {
    action: 'assign_apply',
    city_id: cityId,
    items: [{ bid: 'B1', name: '조사자' }],
    params: PARAMS,
  });
  const undo = await call(handler, surveyorToken, { action: 'assign_undo', city_id: cityId });

  assert.equal(apply.status, 403);
  assert.deepEqual(await apply.json(), { error: 'forbidden' });
  assert.equal(undo.status, 403);
  assert.deepEqual(await undo.json(), { error: 'forbidden' });
});

test('unknown_city_404: 없는 도시는 404', async (t) => {
  const { handler, adminToken } = await fullSetup(t);

  const res = await call(handler, adminToken, {
    action: 'assign_apply',
    city_id: 999_999,
    items: [{ bid: 'B1', name: '조사자' }],
    params: PARAMS,
  });

  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not_found' });
});

test('bad_items_400: 잘못된 items는 500이 아니라 400', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);
  const bodies = [
    { action: 'assign_apply', city_id: cityId, items: [], params: PARAMS }, // 0개
    { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '' }], params: PARAMS }, // name 길이
    { action: 'assign_apply', city_id: cityId, items: [{ bid: '', name: '조사자' }], params: PARAMS }, // bid 길이
    {
      action: 'assign_apply',
      city_id: cityId,
      items: [
        { bid: 'B1', name: '조사자' },
        { bid: 'B1', name: '다른조사자' },
      ],
      params: PARAMS,
    }, // 중복 bid
  ];
  for (const body of bodies) {
    const res = await call(handler, adminToken, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: 'bad_request' });
  }
});

test('items_too_large_413: items 2001개는 413', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);
  const items = Array.from({ length: 2001 }, (_, i) => ({ bid: `B${i}`, name: '조사자' }));

  const res = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items, params: PARAMS });

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
});

test('bad_params_400: 잘못된 params는 400', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);
  const peopleBodies = [
    [{ name: '조사자', from: '2026-11-10', to: '2026-11-03', exclude_weekdays: [] }], // from > to
    [{ name: '조사자', from: '2026-02-30', to: '2026-11-03', exclude_weekdays: [] }], // 실재하지 않는 날짜
    [{ name: '조사자', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [0, 0] }], // 중복 요일
    [{ name: '조사자', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [7] }], // 범위 밖
    [{ name: '조사자', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [], main_days: ['2026-11-04', '2026-11-04'] }], // 19차: 중복 날
    [{ name: '조사자', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [], main_days: ['11/04'] }], // 19차: 날짜 형식
    [{ name: '조사자', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [], main_days: '2026-11-04' }], // 19차: 배열 아님
    [{ name: '조사자', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [], main_days: ['2026-11-11'] }], // 19차 M1: 기간 밖
  ];
  for (const people of peopleBodies) {
    const res = await call(handler, adminToken, {
      action: 'assign_apply',
      city_id: cityId,
      items: [{ bid: 'B1', name: '조사자' }],
      params: { people },
    });
    assert.equal(res.status, 400, JSON.stringify(people));
    assert.deepEqual(await res.json(), { error: 'bad_request' });
  }
});

test('apply_unsorted_items_ok: bid 순서가 뒤섞인 items도 그대로 적용된다(잠금은 bid 순서)', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  for (const bid of ['B1', 'B2', 'B3']) await insertBoundary(pg, cityId, bid);

  const res = await call(handler, adminToken, {
    action: 'assign_apply',
    city_id: cityId,
    items: [
      { bid: 'B3', name: '조사자' },
      { bid: 'B1', name: '다른조사자' },
      { bid: 'B2', name: '조사자' },
    ],
    params: PARAMS,
  });

  assert.equal(res.status, 200);
  assert.deepEqual([await assignee(pg, cityId, 'B1'), await assignee(pg, cityId, 'B2'), await assignee(pg, cityId, 'B3')], ['다른조사자', '조사자', '조사자']);
});

test('apply_locks_rows_in_bid_order: 함수 본문이 bid 순서로 잠근다(교착 방지)', async (t) => {
  const { pg } = await fullSetup(t);
  const [{ src }] = (await pg.query("select prosrc as src from pg_proc where proname = 'app_assign_apply'")) as { src: string }[];
  assert.match(src, /order by x\.bid/);
});

test('defaults_keep_weeks_mode: params.mode가 weeks면 assign_defaults에 남고, 모르는 값은 버린다', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');
  await insertBoundary(pg, cityId, 'B2');
  const dash = async () => ((await (await call(handler, adminToken, { action: 'dashboard', city_id: cityId })).json()) as { assign_defaults: unknown }).assign_defaults;

  let r = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params: { ...PARAMS, mode: 'weeks' } });
  assert.equal(r.status, 200);
  assert.deepEqual(await dash(), { mode: 'weeks', ...PARAMS });

  r = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B2', name: '조사자' }], params: { ...PARAMS, mode: 'x' } });
  assert.equal(r.status, 200);
  assert.deepEqual(await dash(), PARAMS);
});

test('params_keep_main_days: 19차 사람별 main_days(고른 메인도로 날)는 그대로 남고, 없으면 키도 없다', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');
  const people = [{ ...PARAMS.people[0], main_days: ['2026-11-04', '2026-11-06'] }, { name: '다른사람', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [] }];
  const r = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params: { mode: 'weeks', people } });
  assert.equal(r.status, 200);
  const dash = (await (await call(handler, adminToken, { action: 'dashboard', city_id: cityId })).json()) as { assign_defaults: unknown };
  assert.deepEqual(dash.assign_defaults, { mode: 'weeks', people });
});

test('params_main_days_too_large_413: 19차 M1 main_days가 366개를 넘으면 413', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);
  const start = Date.parse('2026-01-01T00:00:00Z');
  const main_days = Array.from({ length: 367 }, (_, i) => new Date(start + i * 86400000).toISOString().slice(0, 10));
  const people = [{ name: '조사자', from: '2026-01-01', to: '2027-12-31', exclude_weekdays: [], main_days }];
  const res = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params: { people } });
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
});

test('b48_params_keep_ranges_and_weeks: 48차 구간 여러 개·주차 계획은 그대로 남고, 옛 모양(from~to만)도 그대로', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');
  const people = [
    { name: '조사자', from: '2026-11-03', to: '2026-11-20', exclude_weekdays: [0, 1], ranges: [{ from: '2026-11-03', to: '2026-11-06' }, { from: '2026-11-17', to: '2026-11-20' }] },
    { name: '다른사람', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [] },
  ];
  const weeks = [{ week: 1, start: '2026-11-03', end: '2026-11-07', people: [{ name: '조사자', carry_m: 120, dates: ['2026-11-03', '2026-11-04'], bids: ['B1'] }] }];
  const r = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자', week: 1 }], params: { mode: 'weeks', people, weeks } });
  assert.equal(r.status, 200);
  // 리뷰 M1: 대시보드에는 weeks 대신 has_plan만(새로고침마다·조사자에게까지 가지 않게), 계획은 assign_plan(관리자)이 준다
  const res = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  const text = await res.text();
  assert.ok(!text.includes('"weeks":'), 'dashboard payload has no weeks');
  const dash = JSON.parse(text) as { assign_defaults: unknown; last_assign: { alley: unknown; main: unknown } };
  assert.deepEqual(dash.assign_defaults, { mode: 'weeks', people, has_plan: true });
  assert.deepEqual(dash.last_assign.alley, { mode: 'weeks', people, has_plan: true });
  const light = await (await call(handler, adminToken, { action: 'dashboard', city_id: cityId, polygons: false })).text();
  assert.ok(!light.includes('"weeks":'));
  const plan = await call(handler, adminToken, { action: 'assign_plan', city_id: cityId });
  assert.deepEqual(await plan.json(), { main: null, alley: weeks });
  assert.deepEqual(await (await call(handler, adminToken, { action: 'assign_plan', city_id: cityId, kind: 'alley' })).json(), { alley: weeks });
  assert.equal((await call(handler, adminToken, { action: 'assign_plan', city_id: cityId, kind: 'x' })).status, 400);
});

test('b48 리뷰 M1: assign_plan은 관리자만, M9: weeks의 날짜는 그 주 안·같은 주 같은 이름 금지', async (t) => {
  const { handler, adminToken, surveyorToken, cityId } = await fullSetup(t);
  assert.equal((await call(handler, surveyorToken, { action: 'assign_plan', city_id: cityId })).status, 403);
  const base = { name: '조사자', from: '2026-11-03', to: '2026-11-20', exclude_weekdays: [] };
  const p = (dates: string[]) => ({ name: '조사자', carry_m: 0, dates, bids: [] });
  for (const people of [[p(['2026-11-09'])], [p([]), p([])]]) {
    const res = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }],
      params: { people: [base], weeks: [{ week: 1, start: '2026-11-03', end: '2026-11-07', people }] } });
    assert.equal(res.status, 400);
  }
});

test('b48_bad_ranges_and_weeks_400: 구간이 거꾸로·사람 기간 밖·빈 배열, 주차 모양이 틀리면 400', async (t) => {
  const { handler, adminToken, cityId } = await fullSetup(t);
  const base = { name: '조사자', from: '2026-11-03', to: '2026-11-20', exclude_weekdays: [] };
  const okWeek = { week: 1, start: '2026-11-03', end: '2026-11-07', people: [{ name: '조사자', carry_m: 0, dates: [], bids: [] }] };
  const bad = [
    { people: [{ ...base, ranges: [] }] },
    { people: [{ ...base, ranges: [{ from: '2026-11-10', to: '2026-11-05' }] }] },
    { people: [{ ...base, ranges: [{ from: '2026-11-01', to: '2026-11-05' }] }] },
    { people: [{ ...base, ranges: [{ from: '2026-11-03' }] }] },
    { people: [base], weeks: {} },
    { people: [base], weeks: [{ ...okWeek, week: 0 }] },
    { people: [base], weeks: [{ ...okWeek, start: '2026-11-08' }] },
    { people: [base], weeks: [{ ...okWeek, people: [{ name: '조사자', carry_m: -1, dates: [], bids: [] }] }] },
    { people: [base], weeks: [{ ...okWeek, people: [{ name: '조사자', carry_m: 0, dates: ['x'], bids: [] }] }] },
    { people: [base], weeks: [{ ...okWeek, people: [{ name: '조사자', carry_m: 0, dates: [], bids: [''] }] }] },
  ];
  for (const params of bad) {
    const res = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params });
    assert.equal(res.status, 400, JSON.stringify(params));
  }
  const many = Array.from({ length: 2001 }, (_, i) => `X${i}`);
  const res = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }],
    params: { people: [base], weeks: [{ ...okWeek, people: [{ name: '조사자', carry_m: 0, dates: [], bids: many }] }] } });
  assert.equal(res.status, 413);
});

test('b64_params_keep_pins: 64차 사람별 pins(고정한 bid)는 그대로 남고, 없으면 키도 없다 · 틀린 모양은 400 · 너무 많으면 413', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');
  const people = [{ ...PARAMS.people[0], pins: ['B1', 'B2'] }, { name: '다른사람', from: '2026-11-03', to: '2026-11-10', exclude_weekdays: [] }];
  const r = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params: { mode: 'weeks', people } });
  assert.equal(r.status, 200);
  const dash = (await (await call(handler, adminToken, { action: 'dashboard', city_id: cityId })).json()) as { assign_defaults: unknown };
  assert.deepEqual(dash.assign_defaults, { mode: 'weeks', people });
  const base = PARAMS.people[0];
  for (const params of [
    { people: [{ ...base, pins: 'B1' }] },
    { people: [{ ...base, pins: [''] }] },
    { people: [{ ...base, pins: ['B1', 'B1'] }] },
    { people: [{ ...base, pins: ['B1'] }, { ...base, name: '다른사람', pins: ['B1'] }] }, // 한 bid를 두 사람에게
  ]) {
    const res = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params });
    assert.equal(res.status, 400, JSON.stringify(params));
  }
  const many = Array.from({ length: 2001 }, (_, i) => `X${i}`);
  const big = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params: { people: [{ ...base, pins: many }] } });
  assert.equal(big.status, 413);
});

test('b76_params_keep_schedule: 투입 계획표 기준 배분은 schedule·schedule_rev가 남고, 모양이 틀리면 400', async (t) => {
  const { pg, handler, adminToken, cityId } = await fullSetup(t);
  await insertBoundary(pg, cityId, 'B1');
  const params = { mode: 'weeks', ...PARAMS, schedule: true, schedule_rev: '0a1b2c3d' };
  const r = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params });
  assert.equal(r.status, 200);
  const dash = (await (await call(handler, adminToken, { action: 'dashboard', city_id: cityId })).json()) as { assign_defaults: unknown };
  assert.deepEqual(dash.assign_defaults, params);
  for (const bad of [{ schedule: true }, { schedule: 'y', schedule_rev: '0a1b2c3d' }, { schedule: true, schedule_rev: 'XYZ' }]) {
    const res = await call(handler, adminToken, { action: 'assign_apply', city_id: cityId, items: [{ bid: 'B1', name: '조사자' }], params: { ...PARAMS, ...bad } });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
});
