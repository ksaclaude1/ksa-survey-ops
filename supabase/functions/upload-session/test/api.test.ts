// 10차 외부 API: 키 관리(관리자), GET /api/v1/*(모양·필터·401/404/400/429), 웹훅 서명·재시도·boundary.changed(응답을 안 막음).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { makeHandler } from '../handler.ts';
import { sha256Hex, tokenFor } from '../auth.ts';
import { makeDb } from '../db.ts';
import { resetTokenCache, type FetchFn } from '../google_token.ts';
import { afterAction, deliver, signature } from '../webhook.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-05T06:00:00Z');
const BASE = 'https://proj.supabase.test/functions/v1/upload-session';
const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

type Hit = { url: string; headers: Headers; body: string };

type Setup = {
  pg: Pg;
  hits: Hit[];
  handler: (req: Request) => Promise<Response>;
  tokens: Record<string, string>;
  deferred: Promise<unknown>[];
  slept: number[];
  cityId: number;
  receiver: { status: number[]; gate?: Promise<void> };
};

async function setup(t: TestContext): Promise<Setup> {
  resetTokenCache();
  const hits: Hit[] = [];
  const receiver: Setup['receiver'] = { status: [] };
  let pg!: Pg;
  const fetchFn: FetchFn = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://hooks.test/')) {
      hits.push({ url: u, headers: new Headers(init?.headers), body: String(init?.body) });
      if (receiver.gate) await receiver.gate;
      return new Response('ok', { status: receiver.status.shift() ?? 200 });
    }
    return pg.fetch(url, init);
  };
  pg = await makePg();
  t.after(() => pg.close());
  const e = env();
  const tokens: Record<string, string> = {};
  for (const [i, [name, admin, surveyor]] of ([['관리자', true, false], ['가', false, true]] as const).entries()) {
    const entry = await pinEntry(String(1000 + i), String(i).repeat(32));
    await pg.query('insert into users (name, pin_entry, is_admin, is_surveyor) values ($1, $2, $3, $4)', [name, entry, admin, surveyor]);
    tokens[name] = await tokenFor(e, name, entry);
  }
  const [{ id }] = (await pg.query("insert into cities (name, total_m, total_src) values ('테스트시', 1000, '메시') returning id::int as id")) as { id: number }[];
  await pg.query("insert into cities (name) values ('다른시')");
  for (const [bid, kind, who, status, len] of [['B1', 'alley', '가', '진행중', 300], ['B2', 'alley', null, '진행예정', 200], ['M-1', 'main', '가', '완료', 100]] as const) {
    await pg.query('insert into boundaries (city_id, bid, kind, polygon, assignee, status_auto, length_m, done_m) values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)',
      [id, bid, kind, POLYGON, who, status, len, bid === 'B1' ? 120 : 0]);
  }
  await pg.query("insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, '2026-11-04', '가', 120, 1)", [id]);
  await pg.query("insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-04', '가', 3.5, '자동'), ($1, '2026-11-03', '가', 2, '시트')", [id]);
  await pg.query("insert into submissions (day, name, state) values ('2026-11-04', '가', '완료')");
  const deferred: Promise<unknown>[] = [];
  const slept: number[] = [];
  const handler = makeHandler(e, fetchFn, () => NOW, () => {}, {
    defer: (p) => deferred.push(p),
    sleep: async (ms) => void slept.push(ms),
  });
  return { pg, hits, handler, tokens, deferred, slept, cityId: id, receiver };
}

function post(s: Setup, who: string, body: unknown): Promise<Response> {
  return s.handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${s.tokens[who]}` }, body: JSON.stringify(body) }));
}

function get(s: Setup, path: string, key?: string, method = 'GET'): Promise<Response> {
  return s.handler(new Request(`${BASE}/api/v1/${path}`, { method, headers: key ? { Authorization: `Bearer ${key}` } : {} }));
}

async function newKey(s: Setup, label = '관리사이트'): Promise<string> {
  const res = await post(s, '관리자', { action: 'api_key_create', label });
  assert.equal(res.status, 200);
  return ((await res.json()) as { key: string }).key;
}

test('signature matches the shared vector (ci/webhook.py test uses the same)', async () => {
  assert.equal(await signature('whsec_test_vector_secret', 1700000000, '{"event":"ping","name":"가나다"}'),
    'sha256=520ad68bc955505834cb4cb9f2a6850f914bb224088b04df43415e310669766e');
});

test('api key: shown once, stored as sha256, admin only, revocable', async (t) => {
  const s = await setup(t);
  const res = await post(s, '관리자', { action: 'api_key_create', label: ' 관리사이트 ' });
  const made = (await res.json()) as { id: number; key: string; tail: string; label: string };
  assert.match(made.key, /^ksa_[a-z2-7]{40}$/);
  assert.equal(made.tail, made.key.slice(-4));
  assert.equal(made.label, '관리사이트');
  const [row] = (await s.pg.query('select key_hash from api_keys')) as { key_hash: string }[];
  assert.equal(row.key_hash, await sha256Hex(made.key));

  const list = (await (await post(s, '관리자', { action: 'api_list' })).json()) as { keys: Record<string, unknown>[] };
  assert.equal(list.keys.length, 1);
  assert.equal(JSON.stringify(list).includes(made.key), false); // 목록엔 원문이 다시 안 나간다
  assert.equal((await post(s, '가', { action: 'api_list' })).status, 403);
  assert.equal((await post(s, '가', { action: 'api_key_create', label: 'x' })).status, 403);
  assert.equal((await post(s, '관리자', { action: 'api_key_create', label: '' })).status, 400);

  assert.equal((await get(s, 'cities', made.key)).status, 200);
  const [used] = (await s.pg.query('select last_used_at from api_keys')) as { last_used_at: Date | null }[];
  assert.ok(used.last_used_at);
  assert.equal((await post(s, '관리자', { action: 'api_key_revoke', id: made.id })).status, 200);
  const res401 = await get(s, 'cities', made.key);
  assert.equal(res401.status, 401);
  assert.equal(((await res401.json()) as { error: string }).error, 'unauthorized');
});

test('GET auth: missing, malformed, unknown key → 401; POST to api path → 405; unknown endpoint → 404', async (t) => {
  const s = await setup(t);
  const key = await newKey(s);
  assert.equal((await get(s, 'cities')).status, 401);
  assert.equal((await get(s, 'cities', 'nope')).status, 401);
  assert.equal((await get(s, 'cities', `ksa_${'a'.repeat(40)}`)).status, 401);
  assert.equal((await get(s, 'cities', s.tokens['관리자'])).status, 401); // 홈페이지 로그인 토큰으로는 안 된다
  assert.equal((await get(s, 'cities', key, 'POST')).status, 405);
  const nf = await get(s, 'nothing', key);
  assert.equal(nf.status, 404);
  assert.deepEqual(Object.keys((await nf.json()) as object), ['error', 'message']);
});

test('GET cities', async (t) => {
  const s = await setup(t);
  const key = await newKey(s);
  const cities = (await (await get(s, 'cities', key)).json()) as Record<string, unknown>[];
  assert.deepEqual(cities.map((c) => c.name), ['테스트시', '다른시']);
  assert.deepEqual(Object.keys(cities[0]).sort(), ['id', 'main_period_from', 'main_period_to', 'name', 'period_from', 'period_to', 'sheet_only']);
  // 13차: main_period_* = period_*(메인도로 기간을 따로 저장해 둔 도시도)
  await s.pg.query("update cities set period_from = '2026-11-01', period_to = '2026-12-31', main_period_from = '2026-11-10', main_period_to = '2026-11-20'");
  for (const c of (await (await get(s, 'cities', key)).json()) as Record<string, unknown>[]) {
    assert.deepEqual([c.main_period_from, c.main_period_to], [c.period_from, c.period_to]);
    assert.deepEqual([c.period_from, c.period_to], ['2026-11-01', '2026-12-31']);
  }
  assert.equal((await get(s, 'cities?x=1', key)).status, 400);
  await s.pg.query('drop function api_cities()');
  const broken = await get(s, 'cities', key);
  assert.equal(broken.status, 500);
  assert.deepEqual(Object.keys((await broken.json()) as object), ['error', 'message']); // 500도 message(리뷰 M8)
});

test('GET boundaries: shape, filters, city by id or name, 404/400', async (t) => {
  const s = await setup(t);
  const key = await newKey(s);
  const all = (await (await get(s, `boundaries?city=${encodeURIComponent('테스트시')}`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(all.map((b) => b.bid), ['B1', 'B2', 'M-1']);
  assert.deepEqual(Object.keys(all[0]).sort(), ['assignee', 'bid', 'city', 'city_id', 'done_m', 'done_rk4_m', 'end_date', 'end_kind', 'kind',
    'length_m', 'note', 'start_date', 'start_kind', 'status', 'status_by_hand', 'updated_at', 'week', 'length_km', 'done_km'].sort());
  assert.equal(all[0].length_km, 0.3); // 95차 km 필드
  assert.equal(all[0].done_km, 0.12);
  assert.equal(all[0].city, '테스트시');
  assert.equal(all[0].done_m, 120);
  assert.equal(all[0].status, '진행중');

  const byId = (await (await get(s, `boundaries?city=${s.cityId}&kind=main`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(byId.map((b) => b.bid), ['M-1']);
  const done = (await (await get(s, `boundaries?city=${s.cityId}&status=${encodeURIComponent('완료')}`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(done.map((b) => b.bid), ['M-1']);

  // updated_since: 조사자만 바꿔도(시각 열 없는 값) 다시 나온다. 시계 경합 없게 기존 행은 옛 시각으로 둔다.
  const OLD = '2000-01-01T00:00:00Z';
  const SINCE = encodeURIComponent('2020-01-01T00:00:00Z');
  await s.pg.query('update boundaries set api_at = $1', [OLD]);
  await s.pg.query("update boundaries set assignee = null where bid = 'B1'");
  const since = (await (await get(s, `boundaries?city=${s.cityId}&updated_since=${SINCE}`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(since.map((b) => b.bid), ['B1']);

  // NFD(macOS 복사본)·앞뒤 공백도 같은 도시(리뷰 I3)
  const nfd = (await (await get(s, `boundaries?city=${encodeURIComponent(` ${'테스트시'.normalize('NFD')} `)}&kind=main`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(nfd.map((b) => b.bid), ['M-1']);

  // 도시 이름을 바꾸면 그 도시 행이 updated_since에 다시 나온다(리뷰 M7)
  await s.pg.query('update boundaries set api_at = $1', [OLD]);
  await s.pg.query("update cities set name = '새이름시' where id = $1", [s.cityId]);
  const renamed = (await (await get(s, `boundaries?city=${s.cityId}&updated_since=${SINCE}`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(renamed.map((b) => [b.bid, b.city]), [['B1', '새이름시'], ['B2', '새이름시'], ['M-1', '새이름시']]);
  await s.pg.query("update cities set name = '테스트시' where id = $1", [s.cityId]);

  assert.equal((await get(s, 'boundaries?city=없는시', key)).status, 404);
  assert.equal((await get(s, 'boundaries?city=999', key)).status, 404);
  assert.equal((await get(s, 'boundaries', key)).status, 400);
  assert.equal((await get(s, `boundaries?city=${s.cityId}&kind=x`, key)).status, 400);
  assert.equal((await get(s, `boundaries?city=${s.cityId}&status=done`, key)).status, 400);
  assert.equal((await get(s, `boundaries?city=${s.cityId}&updated_since=yesterday`, key)).status, 400);
  assert.equal((await get(s, `boundaries?city=${s.cityId}&stauts=x`, key)).status, 400);
});

test('GET daily: done + km + submitted merged per (day, name); range rules', async (t) => {
  const s = await setup(t);
  const key = await newKey(s);
  const rows = (await (await get(s, `daily?city=${s.cityId}&from=2026-11-01&to=2026-11-05`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(rows, [
    { city: '테스트시', city_id: s.cityId, day: '2026-11-03', name: '가', done_m: null, done_boundaries: null, km: 2, km_source: '시트', submitted: null },
    { city: '테스트시', city_id: s.cityId, day: '2026-11-04', name: '가', done_m: 120, done_boundaries: 1, km: 3.5, km_source: '자동', submitted: '완료' },
  ]);
  assert.equal((await get(s, `daily?city=${s.cityId}&from=2026-11-05&to=2026-11-01`, key)).status, 400);
  assert.equal((await get(s, `daily?city=${s.cityId}&from=2026-01-01&to=2026-11-01`, key)).status, 400); // 92일 넘음
  assert.equal((await get(s, `daily?city=${s.cityId}&from=2026-02-30&to=2026-03-01`, key)).status, 400);
  assert.equal((await get(s, `daily?city=${s.cityId}&from=2026-08-02&to=2026-11-01`, key)).status, 200); // 정확히 92일
});

test('GET summary = screen KPI', async (t) => {
  const s = await setup(t);
  const key = await newKey(s);
  await s.pg.query("insert into compute_runs (day, reason, status, finished_at) values ('2026-11-04', 'manual', 'ok', now())");
  const sum = (await (await get(s, `summary?city=${s.cityId}`, key)).json()) as Record<string, unknown>;
  // 전체 = 도시 total 1000 + 메인 100, 완료 = B1 0(119차: 골목 진행중은 안 셈) + M-1 100
  assert.equal(sum.total_m, 1100);
  assert.equal(sum.done_m, 100);
  assert.equal(sum.progress_pct, 9.1);
  assert.deepEqual(sum.counts, { 진행예정: 1, 진행중: 1, 완료: 1 });
  assert.equal((sum.last_run as { status: string }).status, 'ok');
});

// 95차: 날마다 계획·실적(메인/골목) km + 누적 + 진척률 — 홈 '계획 대비 누적' 그래프 규칙(골목 누적 = 완료 바운더리 연장,
// 메인 누적 = max(조사DB 실적 누적, 완료 메인 바운더리), 100% = 계획표 끝까지 누적 계획).
test('GET daily_totals: plan + done by kind, cumulative and progress like the home chart', async (t) => {
  const s = await setup(t);
  const key = await newKey(s);
  await s.pg.query("update cities set period_from = '2026-11-01', period_to = '2026-11-06' where id = $1", [s.cityId]);
  await s.pg.query(`insert into plan_daily (city_id, day, plan_m, main_m, alley_m) values
    ($1, '2026-11-01', 150, 50, 100), ($1, '2026-11-04', 250, 50, 200), ($1, '2026-11-06', 100, 0, 100)`, [s.cityId]);
  await s.pg.query("update daily_done set main_m = 40, rk4_m = 30, alley_m = 50 where day = '2026-11-04'");
  await s.pg.query("insert into daily_done (city_id, day, name, done_m, done_boundaries, main_m, rk4_m, alley_m) values ($1, '2026-11-02', '가', 30, 0, 30, 0, 0)", [s.cityId]);
  await s.pg.query("update boundaries set end_auto = '2026-11-03', end_auto_at = '2026-11-03T15:00:00Z' where bid = 'M-1'");
  await s.pg.query("update boundaries set status_manual = '완료', status_manual_at = '2026-11-05T15:00:00Z', end_manual = '2026-11-05', end_manual_at = '2026-11-05T15:00:00Z' where bid = 'B2'");

  const rows = (await (await get(s, `daily_totals?city=${s.cityId}&from=2026-11-03&to=2026-11-06`, key)).json()) as Record<string, unknown>[];
  const pick = (r: Record<string, unknown>) => [r.day, r.plan_km, r.main_plan_km, r.alley_plan_km, r.done_km, r.main_done_km, r.alley_done_km, r.alley_rk4_done_km,
    r.cum_plan_km, r.cum_done_km, r.cum_main_done_km, r.cum_alley_done_km, r.progress_pct, r.main_progress_pct, r.alley_progress_pct];
  assert.deepEqual(rows.map(pick), [
    ['2026-11-03', 0, 0, 0, 0, 0, 0, 0, 0.15, 0.1, 0.1, 0, 20, 100, 0],
    ['2026-11-04', 0.25, 0.05, 0.2, 0.12, 0.04, 0.08, 0.03, 0.4, 0.1, 0.1, 0, 20, 100, 0],
    ['2026-11-05', 0, 0, 0, 0, 0, 0, 0, 0.4, 0.3, 0.1, 0.2, 60, 100, 50],
    ['2026-11-06', 0.1, 0, 0.1, 0, 0, 0, 0, 0.5, 0.3, 0.1, 0.2, 60, 100, 50],
  ]);
  assert.equal(rows[0].city, '테스트시');
  assert.equal(rows[0].plan_total_km, 0.5);
  assert.deepEqual(rows.map((r) => r.rk1234_done_km), [0, 0.07, 0, 0]); // 12-10: RK1·2·3(0.04) + RK4(0.03)

  // 같은 날은 조회 범위와 상관없이 같은 값(Codex 리뷰: 범위가 누적 시작·실적 출처를 바꾸면 안 된다) — 계산 범위는 홈처럼 조사기간
  const one = (await (await get(s, `daily_totals?city=${s.cityId}&from=2026-11-03&to=2026-11-03`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(one[0], rows[0]);
  const wide = (await (await get(s, `daily_totals?city=${s.cityId}&from=2026-10-31&to=2026-11-04`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual(wide.slice(3), rows.slice(0, 2));
  // 조사기간 밖 날 = 계획만, 실적·누적·진척률 null
  assert.deepEqual([wide[0].day, wide[0].plan_km, wide[0].done_km, wide[0].cum_plan_km, wide[0].cum_done_km, wide[0].progress_pct], ['2026-10-31', 0, null, null, null, null]);

  // 나누지 않은 계획(71차 CSV)이면 메인/골목 계획·진척률은 null, 전체만
  await s.pg.query('update plan_daily set main_m = null, alley_m = null');
  const plain = (await (await get(s, `daily_totals?city=${s.cityId}&from=2026-11-05&to=2026-11-05`, key)).json()) as Record<string, unknown>[];
  assert.deepEqual([plain[0].main_plan_km, plain[0].alley_progress_pct, plain[0].cum_plan_km, plain[0].progress_pct], [null, null, 0.4, 60]);

  assert.equal((await get(s, `daily_totals?city=${s.cityId}&from=2026-11-06&to=2026-11-01`, key)).status, 400);
  assert.equal((await get(s, `daily_totals?city=${s.cityId}&from=2026-01-01&to=2026-11-01`, key)).status, 400);
  assert.equal((await get(s, 'daily_totals?city=없는시&from=2026-11-01&to=2026-11-02', key)).status, 404);
});

test('rate limit: 61st call in a minute → 429 with Retry-After', async (t) => {
  const s = await setup(t);
  const key = await newKey(s);
  for (let i = 0; i < 60; i++) assert.equal((await get(s, 'cities', key)).status, 200);
  const res = await get(s, 'cities', key);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('Retry-After')) > 0);
  assert.equal(((await res.json()) as { error: string }).error, 'rate_limited');
});

test('webhook create: https only, events subset, secret shown once; admin only', async (t) => {
  const s = await setup(t);
  assert.equal((await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'http://hooks.test/x', events: ['boundary.changed'] })).status, 400);
  assert.equal((await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: ['nope'] })).status, 400);
  assert.equal((await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: [] })).status, 400);
  assert.equal((await post(s, '가', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: ['boundary.changed'] })).status, 403);
  const made = (await (await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: ['boundary.changed'] })).json()) as { secret: string };
  assert.match(made.secret, /^whsec_[0-9a-f]{48}$/);
  const list = await (await post(s, '관리자', { action: 'api_list' })).text();
  assert.equal(list.includes(made.secret), false);
});

test('boundary.changed: fires after set_status without blocking the user response; signed', async (t) => {
  const s = await setup(t);
  const made = (await (await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: ['boundary.changed'] })).json()) as { secret: string };
  let release!: () => void;
  s.receiver.gate = new Promise((r) => (release = r));

  const res = await post(s, '가', { action: 'set_status', city_id: s.cityId, bid: 'B1', status: '완료' });
  assert.equal(res.status, 200); // 받는 쪽이 아직 응답 안 했는데 사용자 응답은 왔다
  assert.equal(s.deferred.length, 1);
  release();
  await Promise.all(s.deferred);

  assert.equal(s.hits.length, 1);
  const h = s.hits[0];
  const ts = h.headers.get('X-KSA-Timestamp')!;
  assert.equal(ts, String(NOW.getTime() / 1000));
  assert.equal(h.headers.get('X-KSA-Signature'), `sha256=${createHmac('sha256', made.secret).update(`${ts}.${h.body}`).digest('hex')}`);
  const payload = JSON.parse(h.body) as { event: string; delivery_id: string; boundary: Record<string, unknown> };
  assert.equal(payload.event, 'boundary.changed');
  assert.equal(h.headers.get('X-KSA-Delivery'), payload.delivery_id);
  assert.equal(payload.boundary.bid, 'B1');
  assert.equal(payload.boundary.status, '완료');
  const [w] = (await s.pg.query('select last_status, last_event, last_error from api_webhooks')) as Record<string, unknown>[];
  assert.deepEqual(w, { last_status: 200, last_event: 'boundary.changed', last_error: null });

  // 꺼진 웹훅·다른 이벤트만 받는 웹훅은 안 받는다
  await s.pg.query('update api_webhooks set active = false');
  s.hits.length = 0;
  await post(s, '가', { action: 'set_status', city_id: s.cityId, bid: 'B1', status: '진행중' });
  await Promise.all(s.deferred);
  assert.equal(s.hits.length, 0);
});

test('webhook failures never fail the user action (receiver down)', async (t) => {
  const s = await setup(t);
  await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: ['boundary.changed'] });
  s.receiver.status = [500, 500, 500, 500];
  const res = await post(s, '관리자', { action: 'set_assignee', city_id: s.cityId, bid: 'B2', name: '가' });
  assert.equal(res.status, 200);
  await Promise.all(s.deferred);
  assert.equal(s.hits.length, 3);
  assert.deepEqual(s.slept, [5_000, 30_000]);
  const [w] = (await s.pg.query('select last_status, last_error from api_webhooks')) as Record<string, unknown>[];
  assert.deepEqual(w, { last_status: 500, last_error: 'HTTP 500' });
});

test('failed attempt is recorded right away (task cut mid-retry still shows the failure)', async (t) => {
  const s = await setup(t);
  await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: ['boundary.changed'] });
  await s.pg.query("update api_webhooks set last_status = 200, last_event = 'ping', last_sent_at = now()");
  s.receiver.status = [503];
  let cut!: () => void;
  const db = makeDb(env(), (u, i) => s.pg.fetch(u, i));
  const deferred: Promise<unknown>[] = [];
  afterAction(db, async () => new Response(null, { status: 503 }), () => {}, (p) => deferred.push(p),
    { now: () => NOW, sleep: () => new Promise<void>((r) => (cut = r)) }, 'set_status', { city_id: s.cityId, bid: 'B1' });
  while (!cut) await new Promise((r) => setTimeout(r, 5)); // 첫 실패 뒤 재시도 대기 중 = 작업이 잘린 시점
  const [w] = (await s.pg.query('select last_status, last_error, last_event from api_webhooks')) as Record<string, unknown>[];
  assert.deepEqual(w, { last_status: 503, last_error: 'HTTP 503', last_event: 'boundary.changed' });
  cut();
});

test('bulk actions fire one boundaries.changed with the changed rows', async (t) => {
  const s = await setup(t);
  await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/b', events: ['boundaries.changed'] });
  // 테스트 시계(NOW)가 실제 시각보다 앞일 수 있다 — 바뀐 행 하나만 최근 시각으로, 나머지는 옛 시각으로 맞춘다
  await s.pg.query("update boundaries set api_at = '2000-01-01', start_auto = null, start_manual = null");
  await s.pg.query("update boundaries set assignee = '가' where bid = 'B2'"); // 트리거가 api_at = now()
  const db = makeDb(env(), (u, i) => s.pg.fetch(u, i));
  const deferred: Promise<unknown>[] = [];
  afterAction(db, async (u, i) => (s.hits.push({ url: String(u), headers: new Headers(i?.headers), body: String(i?.body) }), new Response(null, { status: 200 })),
    () => {}, (p) => deferred.push(p), { now: () => new Date(), sleep: async () => {} }, 'assign_apply', { city_id: s.cityId, items: [] });
  await Promise.all(deferred);
  assert.equal(s.hits.length, 1);
  const p = JSON.parse(s.hits[0].body) as { event: string; action: string; boundaries: { bid: string }[] };
  assert.equal(p.event, 'boundaries.changed');
  assert.equal(p.action, 'assign_apply');
  assert.deepEqual(p.boundaries.map((b) => b.bid), ['B2']);
});

test('deliver: retries 5xx/network then succeeds with a fresh signature; 4xx is not retried', async () => {
  const seen: string[] = [];
  let n = 0;
  let t = 1_700_000_000_000;
  const fetchFn: FetchFn = async (_u, init) => {
    seen.push(new Headers(init?.headers).get('X-KSA-Timestamp')!);
    n++;
    if (n === 1) throw new TypeError('network');
    return new Response(null, { status: n === 2 ? 503 : 204 });
  };
  const slept: number[] = [];
  const opts = { now: () => new Date((t += 61_000)), sleep: async (ms: number) => void slept.push(ms) };
  const hook = { id: 1, url: 'https://hooks.test/x', secret: 's' };
  assert.deepEqual(await deliver(fetchFn, hook, 'ping', 'd', '{}', opts), { status: 204, error: null });
  assert.equal(new Set(seen).size, 3);
  assert.deepEqual(slept, [5_000, 30_000]);

  let calls = 0;
  const reject: FetchFn = async () => (calls++, new Response(null, { status: 401 }));
  assert.deepEqual(await deliver(reject, hook, 'ping', 'd', '{}', opts), { status: 401, error: 'HTTP 401' });
  assert.equal(calls, 1);
});

test('daily.updated after sheet import days; ping test; compute.finished payload', async (t) => {
  const s = await setup(t);
  const made = (await (await post(s, '관리자', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/d', events: ['daily.updated', 'compute.finished'] })).json()) as { id: number };
  const db = makeDb(env(), (u, i) => s.pg.fetch(u, i));
  const deferred: Promise<unknown>[] = [];
  afterAction(db, async (u, i) => (s.hits.push({ url: String(u), headers: new Headers(i?.headers), body: String(i?.body) }), new Response(null, { status: 200 })),
    () => {}, (p) => deferred.push(p), { now: () => NOW, sleep: async () => {} }, 'sheet_import',
    { city_id: s.cityId, daily: [{ day: '2026-11-04', name: '가', km: 3.5 }] });
  await Promise.all(deferred);
  const p = JSON.parse(s.hits[0].body) as { event: string; days: string[]; daily: { day: string }[] };
  assert.equal(p.event, 'daily.updated');
  assert.deepEqual(p.days, ['2026-11-04']);
  assert.deepEqual(p.daily.map((d) => d.day), ['2026-11-04']);

  s.hits.length = 0;
  const ping = (await (await post(s, '관리자', { action: 'api_webhook_test', id: made.id })).json()) as { status: number };
  assert.equal(ping.status, 200);
  assert.equal(JSON.parse(s.hits[0].body).event, 'ping');
  assert.equal((await post(s, '가', { action: 'api_webhook_test', id: made.id })).status, 403);

  const [{ id: run }] = (await s.pg.query("insert into compute_runs (day, reason, status, finished_at) values ('2026-11-04', 'manual', 'ok', now()) returning id::int as id")) as { id: number }[];
  const out = await db.rpc<{ run: Record<string, unknown>; cities: { city: string; day: string; boundaries: unknown[]; daily: unknown[] }[] }>(
    'api_compute_finished', { p_run: run, p_cities: ['테스트시'], p_since: '2000-01-01T00:00:00Z' });
  assert.equal(out.run.status, 'ok');
  assert.equal(out.cities.length, 1);
  assert.equal(out.cities[0].day, '2026-11-04');
  assert.equal(out.cities[0].boundaries.length, 3);
  assert.equal(out.cities[0].daily.length, 1);
  assert.equal((out.cities[0] as unknown as { daily_totals: { day: string } }).daily_totals.day, '2026-11-04'); // 95차

  assert.equal((await post(s, '관리자', { action: 'api_webhook_delete', id: made.id })).status, 200);
  assert.equal((await post(s, '관리자', { action: 'api_webhook_delete', id: made.id })).status, 404);
});

test('b103_api_logs: 조회 API 요청·웹훅 시도가 쌓이고 관리자만 [api_logs]로 본다(키 원문 없음)', async (t) => {
  const s = await setup(t);
  const key = await newKey(s, '관리사이트');
  assert.equal((await get(s, 'summary?city=테스트시', key)).status, 200);
  assert.equal((await get(s, 'nope', key)).status, 404);
  assert.equal((await get(s, 'summary?city=테스트시', 'ksa_bad')).status, 401);
  const made = (await (await post(s, '관리자', { action: 'api_webhook_create', label: '훅', url: 'https://hooks.test/l', events: ['boundary.changed'] })).json()) as { id: number };
  s.receiver.status.push(500);
  assert.equal((await post(s, '관리자', { action: 'api_webhook_test', id: made.id })).status, 200);
  await Promise.all(s.deferred);
  assert.equal((await post(s, '가', { action: 'api_logs' })).status, 403);
  const res = await post(s, '관리자', { action: 'api_logs' });
  assert.equal(res.status, 200);
  const logs = (await res.json()) as { requests: any[]; webhooks: any[] };
  assert.deepEqual(logs.requests.map((r) => [r.endpoint, r.status, r.key]).sort(),
    [['nope', 404, '관리사이트'], ['summary', 200, '관리사이트'], ['summary', 401, null]].sort());
  assert.equal(logs.requests.find((r) => r.status === 200).query, `city=${encodeURIComponent('테스트시')}`);
  assert.ok(!JSON.stringify(logs).includes(key), '키 원문 없음');
  assert.deepEqual(logs.webhooks.map((w) => [w.hook, w.event, w.status, w.error]), [['훅', 'ping', 500, 'HTTP 500']]);
});

test('b103_codex_logs: 쿼리 비밀값 가림·모르는 파라미터 버림 · 키 없는 요청 기록 분당 10번 · 웹훅 시도 수 = 기록 줄 수', async (t) => {
  const s = await setup(t);
  const key = await newKey(s);
  assert.equal((await get(s, `boundaries?city=${encodeURIComponent('테스트시')}&api_key=ksa_${'a'.repeat(40)}&x=1`, key)).status, 400);
  assert.equal((await get(s, 'summary?city=whsec_abc', key)).status, 404);
  for (let i = 0; i < 12; i++) await get(s, 'summary?city=x', 'nope');
  const made = (await (await post(s, '관리자', { action: 'api_webhook_create', label: '훅', url: 'https://hooks.test/c', events: ['boundary.changed'] })).json()) as { id: number };
  s.receiver.status.push(400); // 다시 안 보냄 → 1번
  assert.equal((await post(s, '관리자', { action: 'set_status', city_id: s.cityId, bid: 'B1', status: '완료' })).status, 200);
  await Promise.all(s.deferred);
  s.receiver.status.push(500, 500, 500); // 3번 다 실패 → 3번
  assert.equal((await post(s, '관리자', { action: 'set_status', city_id: s.cityId, bid: 'B1', status: '진행중' })).status, 200);
  await Promise.all(s.deferred);
  const logs = (await (await post(s, '관리자', { action: 'api_logs' })).json()) as { requests: any[]; webhooks: any[] };
  const queries = logs.requests.filter((r) => r.key).map((r) => r.query);
  assert.ok(queries.includes(`city=${encodeURIComponent('테스트시')}`), JSON.stringify(queries)); // api_key·x 버림
  assert.ok(queries.includes(`city=${encodeURIComponent('[가림]')}`), JSON.stringify(queries));
  assert.ok(!JSON.stringify(logs).includes('ksa_aaaa') && !JSON.stringify(logs).includes('whsec_abc'));
  assert.equal(logs.requests.filter((r) => !r.key).length, 10);
  assert.equal(s.hits.length, 4);
  assert.deepEqual(logs.webhooks.map((w) => w.status).sort(), [400, 500, 500, 500]);
});
