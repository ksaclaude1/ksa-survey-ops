// app_dashboard(실제 PGlite, v_boundaries 포함) + CORS. 실데이터 경로는 쓰지 않는다(FakeDrive만).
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

// 배준호(관리자) 하나만 명단에 있는 상태로 세팅한다. 첫 요청에서 users 표가 채워진다(Task 1의 SURVEYOR_PINS 이전).
async function adminSetup(
  t: TestContext,
  now: Date,
): Promise<{ pg: Pg; handler: (req: Request) => Promise<Response>; env: Env; token: string }> {
  const e1 = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: e1 }) };
  const { pg, handler } = await setup(t, e, now);
  return { pg, handler, env: e, token: await tokenFor(e, '배준호', e1) };
}

function request(body: unknown, headers: Record<string, string> = {}, method = 'POST'): Request {
  return new Request('https://x.test/', { method, headers, body: method === 'OPTIONS' ? undefined : JSON.stringify(body) });
}

test('dashboard_empty: 도시가 없으면 city_id는 null, 나머지는 빈 배열', async (t) => {
  const NOW = new Date('2026-11-02T21:30:00Z');
  const { handler, token } = await adminSetup(t, NOW);

  const res = await handler(request({ action: 'dashboard' }, { Authorization: `Bearer ${token}` }));

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    me: { name: '배준호', is_admin: true, is_surveyor: true, owner: true, is_field: false, is_viewer: false },
    cities: [],
    city_id: null,
    today: riyadhToday(NOW),
    deadline: '17:00',
    last_processed_day: null,
    total_m: null, // Task 5: app_dashboard가 도시 총 연장을 더 돌려준다
    total_src: null,
    assign_defaults: null, // Task 7: 마지막 자동 배분 run의 params(없으면 null)
    sheet_imported_at: null, // Task 19: 이 도시에 시트 가져오기를 한 적 있으면 그 시각(R9 재가져오기 경고용)
    period_from: null, // Task 20b: 도시별 총 조사기간(둘 다 null = 미설정)
    period_to: null,
    main_period_from: null,
    main_period_to: null,
    last_assign: { main: null, alley: null },
    locals: [],
    main_road_k: null, // 메인도로 1단계: 도시가 없으면 null
    main_calc: null, // Plan 4 T2
    last_run: null,
    surveyors: [],
    submissions: [],
    boundaries: [],
    daily: [],
    daily_done: [],
    holidays: { weekly: [0, 1], dates: [] }, // 43차: 도시가 없어도
    sheet_id: '11Kv_1MlfTgpPpQ2vJRq_TsHYbaz4ZWA7Aw8Cch2p7kg', // 6차 A: 관리자에게만, 도시가 없어도(리뷰 M3)
    poly_rev: 't0', // 12차(17차: DB 판 번호 — 도시가 없으면 t0)
    notice_latest: null, // 149차: 최신 공지 한 줄(Edge가 붙임)
    video_done: [], // 155차: 그날 영상조사DB 올린 이름(Edge가 붙임)
  });
});

test('dashboard_poly_rev: polygons:false는 폴리곤만 빼고 같은 poly_rev, 폴리곤·bid가 바뀌면 rev도 바뀐다', async (t) => {
  const { pg, handler, token } = await adminSetup(t, new Date('2026-11-03T00:00:00Z'));
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon) values ($1, 'B1', $2::jsonb), ($1, 'B2', $2::jsonb)`, [cityId, POLYGON]);
  const get = async (body: Record<string, unknown>) => {
    const res = await handler(request({ action: 'dashboard', city_id: cityId, ...body }, { Authorization: `Bearer ${token}` }));
    return { status: res.status, body: (await res.json()) as { poly_rev: string; boundaries: Record<string, unknown>[] } };
  };

  const full = (await get({})).body;
  const light = (await get({ polygons: false })).body;
  assert.match(full.poly_rev, /^t\d+\.\d+$/); // 17차: DB 판 번호(옛 TS 해시 16자리 hex와 모양이 달라 옛 보관본은 한 번 다시 받는다)
  assert.equal(light.poly_rev, full.poly_rev);
  assert.deepEqual(light, { ...full, boundaries: full.boundaries.map(({ polygon: _p, ...rest }) => rest) });
  assert.equal(JSON.stringify(light).includes('"polygon"'), false);
  assert.equal((await get({ polygons: 'no' })).status, 400);

  // 폴리곤 아닌 값(상태)만 바뀌면 그대로
  await pg.query("update boundaries set manual_done = true where bid = 'B1'");
  assert.equal((await get({ polygons: false })).body.poly_rev, full.poly_rev);
  // 폴리곤 하나 바뀜 / bid 더함 / bid 뺌 → 매번 다른 rev
  const seen = new Set([full.poly_rev]);
  await pg.query(`update boundaries set polygon = '[[[0,0],[2,0],[2,2],[0,0]]]' where bid = 'B2'`);
  const changed = (await get({ polygons: false })).body.poly_rev;
  assert.equal(changed, (await get({})).body.poly_rev);
  seen.add(changed);
  await pg.query(`insert into boundaries (city_id, bid, polygon) values ($1, 'B3', $2::jsonb)`, [cityId, POLYGON]);
  seen.add((await get({ polygons: false })).body.poly_rev);
  await pg.query("delete from boundaries where bid = 'B1'");
  seen.add((await get({ polygons: false })).body.poly_rev);
  assert.equal(seen.size, 4);

  // 17차: 실제 쓰는 길(재가져오기 upsert·16차 이름 바꾸기·도시 삭제)도 판을 올리고, 폴리곤이 그대로인 재가져오기·다른 도시 변경은 안 올린다
  const rev = async () => (await get({ polygons: false })).body.poly_rev;
  const upsert = (rows: unknown) => pg.query("select app_boundaries_upsert('배준호', $1, $2::jsonb)", [cityId, JSON.stringify(rows)]);
  const cur = (await get({})).body.boundaries.map((b) => ({ bid: b.bid, polygon: b.polygon, link_count: b.link_count, length_m: b.length_m }));
  let r0 = await rev();
  await upsert(cur); // 같은 폴리곤 재가져오기
  assert.equal(await rev(), r0);
  await pg.query("update boundaries set assignee = '배준호', note = 'x', done_m = 5 where city_id = $1", [cityId]); // 배정·비고·계산
  assert.equal(await rev(), r0);
  const [{ id: other }] = (await pg.query("insert into cities (name) values ('다른시') returning id")) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon) values ($1, 'B1', $2::jsonb)`, [other, POLYGON]);
  await pg.query('delete from cities where id = $1', [other]); // 다른 도시 생기고 지워짐(cascade)
  assert.equal(await rev(), r0);
  await upsert([{ ...cur[0], polygon: [[[0, 0], [3, 0], [3, 3], [0, 0]]] }]); // 재가져오기로 모양 바뀜
  assert.notEqual(await rev(), r0);
  r0 = await rev();
  await pg.query("select app_boundary_rename('배준호', $1, 'B3', 'B9')", [cityId]); // 16차 이름 바꾸기
  assert.notEqual(await rev(), r0);
  r0 = await rev();
  await pg.query("select app_boundary_delete('배준호', $1, '[\"B9\"]'::jsonb)", [cityId]); // 16차 지우기
  assert.notEqual(await rev(), r0);
  // 되돌린 트랜잭션은 판을 안 남긴다
  r0 = await rev();
  await pg.query('begin');
  await pg.query("update boundaries set polygon = '[]' where city_id = $1", [cityId]);
  await pg.query('rollback');
  assert.equal(await rev(), r0);
});

test('dashboard_etag (176차): 같은 내용이면 unchanged만, 상태·날짜가 바뀌면 전체, etag 안 보내면 예전 그대로', async (t) => {
  let now = new Date('2026-11-03T08:00:00Z');
  const e1 = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: e1 }) };
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const handler = makeHandler(e, pg.fetch, () => now, quiet);
  const token = await tokenFor(e, '배준호', e1);
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon) values ($1, 'B1', $2::jsonb)`, [cityId, POLYGON]);
  const get = async (body: Record<string, unknown>) =>
    (await (await handler(request({ action: 'dashboard', city_id: cityId, polygons: false, ...body }, { Authorization: `Bearer ${token}` }))).json()) as Record<string, unknown>;

  const plain = await get({});
  assert.equal('etag' in plain, false); // 옛 화면
  const first = await get({ etag: '' });
  assert.match(String(first.etag), /^[0-9a-f]{64}$/);
  assert.deepEqual({ ...first, etag: undefined }, { ...plain, etag: undefined }); // 내용은 같고 etag만 더
  assert.deepEqual(await get({ etag: first.etag }), { unchanged: true, etag: first.etag });

  await pg.query("update boundaries set manual_done = true where bid = 'B1'"); // 바운더리 상태
  const second = await get({ etag: first.etag });
  assert.equal(second.unchanged, undefined);
  assert.notEqual(second.etag, first.etag);
  now = new Date('2026-11-04T08:00:00Z'); // 날짜만 바뀜(today)
  const third = await get({ etag: second.etag });
  assert.equal(third.unchanged, undefined);
  assert.equal(third.today, riyadhToday(now));
});

// 17차: 가벼운 호출은 DB에서 폴리곤 없는 복사본(app_dashboard_light)을 부른다 — Edge가 받는 본문에도 폴리곤이 없다.
// 복사본이 app_dashboard와 어긋나면(app_dashboard를 재정의하고 복사본을 안 고치면) 여기서 깨진다 — 관리자·조사자, 값이 찬 도시로.
test('dashboard_light_equals_full: 가벼운 응답 = 전체 응답 - 폴리곤, DB→Edge 본문에도 폴리곤 없음', async (t) => {
  const NOW = new Date('2026-11-03T06:00:00Z');
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }) };
  const rpcs: { fn: string; args: string; body: string }[] = [];
  const spy: typeof pg.fetch = async (url, init) => {
    const res = await pg.fetch(url, init);
    const body = await res.clone().text();
    rpcs.push({ fn: new URL(String(url)).pathname.split('/').pop()!, args: String(init?.body ?? ''), body });
    return res;
  };
  const handler = makeHandler(e, spy, () => NOW, quiet);
  const tokens = { admin: await tokenFor(e, '배준호', eA), surveyor: await tokenFor(e, '조사자', eS) };
  const call = async (who: keyof typeof tokens, body: unknown) => (await handler(request(body, { Authorization: `Bearer ${tokens[who]}` }))).json();
  await call('admin', { action: 'me' });
  await call('surveyor', { action: 'me' });
  const [{ id: cityId }] = (await pg.query(
    `insert into cities (name, total_m, total_src, period_from, period_to, locals, main_period_from, main_period_to, main_road_k, main_calc, sheet_imported_at, last_processed_day)
     values ('테스트시', 900, '메시', '2026-11-01', '2026-11-30', '{가,나}', '2026-11-02', '2026-11-20', '{1,2}', 'gps', '2026-11-01T03:00:00Z', '2026-11-02') returning id`,
  )) as { id: number }[];
  await pg.query("insert into cities (name) values ('둘째시')");
  await pg.query("insert into notices (title, author) values ('공지', '배준호')"); // 149차: notice_latest도 비어 있지 않게
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, kind, week, link_count, length_m, assignee, status_auto, done_m, manual_done, start_auto, start_flag, end_manual, note)
     values ($1, 'B1', $2::jsonb, 'alley', null, 3, 100, '조사자', '진행중', 40, false, '2026-11-02', '자동', null, '메모'),
            ($1, 'B2', $2::jsonb, 'alley', null, 1, 50, null, '진행예정', 0, true, null, null, '2026-11-03', ''),
            ($1, 'M-1-2-3', $2::jsonb, 'main', 2, 5, 300, '배준호', '완료', 300, false, null, null, null, '')`,
    [cityId, POLYGON],
  );
  await pg.query("insert into submissions (day, name, state, rst_files) values ('2026-11-03', '조사자', '완료', 2)");
  await pg.query("insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-02', '조사자', 1.5, '자동')", [cityId]);
  await pg.query("insert into compute_runs (day, status, reason, warnings, error) values ('2026-11-02', 'failed', 'manual', '[\"w\"]'::jsonb, 'e')");
  // 리뷰 I2: 대시보드 맨 위 값이 모두 차게 — 배분 기록(메인·골목, params), daily_done, 마감
  await pg.query(
    `insert into assign_runs (city_id, actor, params, prev, items) values
       ($1, '배준호', '{"people":[{"name":"조사자"}],"mode":"weeks"}', '{}', '[{"bid":"M-1-2-3","name":"배준호"}]'),
       ($1, '배준호', '{"people":[{"name":"조사자","km":3}]}', '{}', '[{"bid":"B1","name":"조사자"}]')`,
    [cityId],
  );
  await pg.query("insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, '2026-11-02', '조사자', 40, 1)", [cityId]);
  await pg.query("update settings set value = '\"17:30\"' where key = 'deadline'");
  await pg.query("insert into video_uploads (day, name, city_id) values ('2026-11-03', '조사자', $1)", [cityId]); // 155차 video_done·12-20 last_upload도 비어 있지 않게
  await pg.query(`update cities set holidays = '{"weekly": [5], "dates": []}' where id = $1`, [cityId]); // 12-13 holidays_city도
  await pg.query("insert into city_members (city_id, name, kind) values ($1, '조사자', 'field')", [cityId]); // 12-17 members도

  for (const who of ['admin', 'surveyor'] as const) {
    for (const city_id of [cityId, undefined]) {
      const full = await call(who, { action: 'dashboard', city_id });
      rpcs.length = 0;
      const light = await call(who, { action: 'dashboard', city_id, polygons: false });
      assert.equal(full.city_id, cityId); // 미지정이면 첫 도시(id순) = 테스트시
      // 비교하는 맨 위 값이 하나도 비어 있지 않아야 복사본이 빠뜨린 값이 드러난다(새 필드가 null이면 deepEqual이 그냥 같다)
      const empty = (v: unknown) => v == null || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && Object.keys(v as object).length === 0);
      for (const [k, v] of Object.entries(full)) assert.equal(empty(v), false, `${who}: ${k} 비어 있음`);
      for (const [k, v] of Object.entries(full.last_assign)) assert.equal(empty(v), false, `last_assign.${k}`);
      if (who === 'admin') assert.ok(full.sheet_id && full.last_run.warnings.length);
      assert.deepEqual(light, { ...full, boundaries: full.boundaries.map(({ polygon: _p, ...rest }: Record<string, unknown>) => rest) }, who);
      const dashCalls = rpcs.filter((r) => r.fn.startsWith('app_dashboard'));
      assert.deepEqual(dashCalls.map((r) => [r.fn, JSON.parse(r.args).p_polygons]), [['app_dashboard_rev', false]]);
      assert.equal(dashCalls[0].body.includes('polygon'), false);
    }
  }
});

test('dashboard_effective_values: v_boundaries 규칙대로 status·start_kind·end_kind를 계산한다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, handler, token } = await adminSetup(t, NOW);
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, status_auto, manual_done, start_auto, start_flag, end_auto, end_flag, end_manual)
     values
       ($1, 'B1', $2::jsonb, '진행중',   false, null,          null,   null, null, null),
       ($1, 'B2', $2::jsonb, '진행예정', true,  null,          null,   null, null, '2026-11-05'),
       ($1, 'B3', $2::jsonb, '진행예정', false, '2026-11-01', '추정', null, null, null)`,
    [cityId, POLYGON],
  );

  const res = await handler(request({ action: 'dashboard' }, { Authorization: `Bearer ${token}` }));
  const body = (await res.json()) as { boundaries: Record<string, unknown>[] };

  assert.equal(res.status, 200);
  assert.deepEqual(
    body.boundaries.map((b) => ({
      bid: b.bid,
      status: b.status,
      start_date: b.start_date,
      start_kind: b.start_kind,
      end_date: b.end_date,
      end_kind: b.end_kind,
    })),
    [
      { bid: 'B1', status: '진행중', start_date: null, start_kind: null, end_date: null, end_kind: null },
      { bid: 'B2', status: '완료', start_date: null, start_kind: null, end_date: '2026-11-05', end_kind: '수정됨' },
      { bid: 'B3', status: '진행중', start_date: '2026-11-01', start_kind: '추정', end_date: null, end_kind: null },
    ],
  );
});

test('dashboard_today_riyadh: now=2026-11-02T21:30:00Z → today="2026-11-03", 그날 submissions만', async (t) => {
  const NOW = new Date('2026-11-02T21:30:00Z');
  const { pg, handler, token } = await adminSetup(t, NOW);
  // 첫 인증 요청에서 users 표가 채워진다(Task 1) — submissions.name의 FK가 그걸 가리키니 먼저 한 번 부른다.
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${token}` }));
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  await pg.query(
    `insert into submissions (day, name, state, rst_files) values ('2026-11-03', '배준호', '완료', 5), ('2026-11-02', '배준호', '완료', 3)`,
  );

  const res = await handler(request({ action: 'dashboard', city_id: cityId }, { Authorization: `Bearer ${token}` }));
  const body = (await res.json()) as { today: string; submissions: unknown[] };

  assert.equal(res.status, 200);
  assert.equal(body.today, '2026-11-03');
  assert.deepEqual(body.submissions, [{ name: '배준호', state: '완료', rst_files: 5 }]);
});

test('cors_allowed_origin: 허용 목록의 Origin이면 Allow-Origin·Vary가 붙는다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, env: e, token } = await adminSetup(t, NOW);
  const handler = makeHandler({ ...e, APP_ORIGINS: 'https://a.test,https://b.test' }, pg.fetch, () => NOW, quiet);

  const res = await handler(request({ action: 'me' }, { Authorization: `Bearer ${token}`, Origin: 'https://a.test' }));

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://a.test');
  assert.equal(res.headers.get('Vary'), 'Origin');
});

test('cors_other_origin_no_header: 목록 밖 Origin이면 CORS 헤더가 없다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, env: e, token } = await adminSetup(t, NOW);
  const handler = makeHandler({ ...e, APP_ORIGINS: 'https://a.test,https://b.test' }, pg.fetch, () => NOW, quiet);

  const res = await handler(request({ action: 'me' }, { Authorization: `Bearer ${token}`, Origin: 'https://evil.test' }));

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(res.headers.get('Vary'), null);
});

test('options_preflight_204: OPTIONS는 204와 CORS 헤더 세 개를 돌려준다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, env: e } = await adminSetup(t, NOW);
  const handler = makeHandler({ ...e, APP_ORIGINS: 'https://a.test,https://b.test' }, pg.fetch, () => NOW, quiet);

  const res = await handler(request({}, { Origin: 'https://a.test' }, 'OPTIONS'));

  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://a.test');
  assert.equal(res.headers.get('Vary'), 'Origin');
  assert.equal(res.headers.get('Access-Control-Allow-Methods'), 'POST');
  assert.equal(res.headers.get('Access-Control-Allow-Headers'), 'Authorization, Content-Type, X-Action, X-Upload-Url, X-Chunk-Start, X-Total-Size');
  assert.equal(res.headers.get('Access-Control-Max-Age'), '600');
});

test('options_preflight_204 목록 밖 Origin: 204지만 CORS 헤더가 없다', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const { pg, env: e } = await adminSetup(t, NOW);
  const handler = makeHandler({ ...e, APP_ORIGINS: 'https://a.test' }, pg.fetch, () => NOW, quiet);

  const res = await handler(request({}, { Origin: 'https://evil.test' }, 'OPTIONS'));

  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(res.headers.get('Access-Control-Allow-Methods'), null);
});

test('surveyor_sees_everything: 조사자 토큰으로도 같은 boundaries 전체를 본다 (PRD §3 공유)', async (t) => {
  const NOW = new Date('2026-11-03T00:00:00Z');
  const e1 = await pinEntry('1111');
  const e2 = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: e1, 조사자: e2 }) };
  const { pg, handler } = await setup(t, e, NOW);
  const adminToken = await tokenFor(e, '배준호', e1);
  const surveyorToken = await tokenFor(e, '조사자', e2);

  // 첫 인증 요청에서 users 표가 채워진다 — 그 뒤에 바운더리를 넣는다.
  await handler(request({ action: 'dashboard' }, { Authorization: `Bearer ${adminToken}` }));
  const [{ id: cityId }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  await pg.query('insert into boundaries (city_id, bid, polygon) values ($1, $2, $3::jsonb)', [cityId, 'B1', POLYGON]);

  const adminRes = await handler(request({ action: 'dashboard' }, { Authorization: `Bearer ${adminToken}` }));
  const surveyorRes = await handler(request({ action: 'dashboard' }, { Authorization: `Bearer ${surveyorToken}` }));

  assert.equal(surveyorRes.status, 200);
  const adminBody = (await adminRes.json()) as { boundaries: unknown[] };
  const surveyorBody = (await surveyorRes.json()) as { boundaries: unknown[]; me: unknown };
  assert.equal(adminBody.boundaries.length, 1);
  assert.deepEqual(surveyorBody.boundaries, adminBody.boundaries);
  assert.deepEqual(surveyorBody.me, { name: '조사자', is_admin: false, is_surveyor: true, owner: false, is_field: false, is_viewer: false });
});
