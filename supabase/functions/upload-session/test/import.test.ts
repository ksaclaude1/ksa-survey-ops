// app_city_create / app_boundaries_upsert / app_boundaries_delete / app_city_set_total (실제 PGlite + FakeDrive).
// 권한은 SQL에서 관리자만 — 여기선 Drive 폴더 생성, 재가져오기 보존 규칙(설계서 §6), 행 상한·중복, 도시 총 연장만 본다.
// asset_sessions 자체(바운더리·링크 SHP 업로드 주소)의 세부 동작은 assets.test.ts에.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDriveStorage } from '../drive.ts';
import { boundaryDir, networkDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-03T00:00:00Z');

function polygon(n = 1): unknown {
  return [[[0, 0], [n, 0], [n, n], [0, 0]]];
}

async function fullSetup(t: TestContext): Promise<{
  pg: Pg;
  handler: (req: Request) => Promise<Response>;
  env: Env;
  adminToken: string;
  surveyorToken: string;
  drive: FakeDrive;
}> {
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
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${adminToken}` })); // users 표 채우기
  return { pg, handler, env: e, adminToken, surveyorToken, drive };
}

function request(body: unknown, headers: Record<string, string> = {}, method = 'POST'): Request {
  return new Request('https://x.test/', { method, headers, body: method === 'OPTIONS' ? undefined : JSON.stringify(body) });
}

function call(handler: (req: Request) => Promise<Response>, token: string, body: unknown): Promise<Response> {
  return handler(request(body, { Authorization: `Bearer ${token}` }));
}

async function createCity(handler: (req: Request) => Promise<Response>, token: string, name: string): Promise<number> {
  const res = await call(handler, token, { action: 'city_create', name });
  return ((await res.json()) as { id: number }).id;
}

test('city_create_makes_drive_folders: 바운더리·txt·네트워크 세 폴더가 생긴다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);

  const res = await call(handler, adminToken, { action: 'city_create', name: '테스트시' });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: 1, existed: false });
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  assert.ok(await storage.findPath(boundaryDir('테스트시')), 'boundaryDir');
  assert.ok(await storage.findPath([...boundaryDir('테스트시'), 'txt']), 'boundaryDir/txt');
  assert.ok(await storage.findPath(networkDir('테스트시')), 'networkDir');
});

test('city_create_same_name_returns_existed: 같은 이름이면 새로 안 만들고 existed:true', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const first = await call(handler, adminToken, { action: 'city_create', name: '테스트시' });
  const { id } = (await first.json()) as { id: number };

  const second = await call(handler, adminToken, { action: 'city_create', name: '테스트시' });

  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { id, existed: true });
});

test('reimport_keeps_assignment_and_dates: 재가져오기는 polygon·link_count·length_m만 바꾸고 배정·상태·날짜·비고는 그대로', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, assignee, status_auto, manual_done, start_manual, note)
     values ($1, 'B1', $2::jsonb, '조사자', '진행중', true, '2026-10-01', '손으로 쓴 메모')`,
    [cityId, JSON.stringify(polygon(1))],
  );

  const res = await call(handler, adminToken, {
    action: 'boundaries_upsert',
    city_id: cityId,
    rows: [{ bid: 'B1', polygon: polygon(2), link_count: 9, length_m: 123.4 }],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { inserted: 0, updated: 1 });
  const [row] = (await pg.query('select * from boundaries where city_id = $1 and bid = $2', [cityId, 'B1'])) as Record<string, unknown>[];
  assert.equal(row.assignee, '조사자');
  assert.equal(row.status_auto, '진행중');
  assert.equal(row.manual_done, true);
  assert.equal(row.note, '손으로 쓴 메모');
  assert.equal(row.link_count, 9);
  assert.equal(row.length_m, 123.4);
  assert.deepEqual(row.polygon, polygon(2));
});

test('upsert_chunk_limit: 201행은 413', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  const rows = Array.from({ length: 201 }, (_, i) => ({ bid: `B${i}`, polygon: polygon(), link_count: 0, length_m: 0 }));

  const res = await call(handler, adminToken, { action: 'boundaries_upsert', city_id: cityId, rows });

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
});

test('duplicate_bid_in_request_400: 같은 요청 안 중복 bid는 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const res = await call(handler, adminToken, {
    action: 'boundaries_upsert',
    city_id: cityId,
    rows: [
      { bid: 'B1', polygon: polygon(1), link_count: 0, length_m: 0 },
      { bid: 'B1', polygon: polygon(2), link_count: 1, length_m: 1 },
    ],
  });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('delete_counts_only_existing: 없는 bid는 무시하고 센 수만', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  await call(handler, adminToken, {
    action: 'boundaries_upsert',
    city_id: cityId,
    rows: [
      { bid: 'B1', polygon: polygon(), link_count: 0, length_m: 0 },
      { bid: 'B2', polygon: polygon(), link_count: 0, length_m: 0 },
    ],
  });

  const res = await call(handler, adminToken, { action: 'boundaries_delete', city_id: cityId, bids: ['B1', 'B없음'] });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: 1 });
  const remaining = (await pg.query('select bid from boundaries where city_id = $1', [cityId])) as { bid: string }[];
  assert.deepEqual(remaining.map((r) => r.bid), ['B2']);
});

test('surveyor_cannot_import: 조사자는 도시·바운더리·업로드 주소 액션을 쓸 수 없다 (403)', async (t) => {
  const { handler, adminToken, surveyorToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const bodies = [
    { action: 'city_create', name: '다른시' },
    { action: 'boundaries_upsert', city_id: cityId, rows: [] },
    { action: 'boundaries_delete', city_id: cityId, bids: [] },
    { action: 'city_set_total', city_id: cityId, total_m: 1000, src: '메시' },
    { action: 'asset_sessions', city_id: cityId, files: [{ kind: 'boundary', name: 'b.shp', size: 10, md5: 'a'.repeat(32) }] },
  ];
  for (const body of bodies) {
    const res = await call(handler, surveyorToken, body);
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: 'forbidden' });
  }
});

test('city_total_set_and_cleared: 설정→대시보드 반영, total_m=null로 해제', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const set = await call(handler, adminToken, { action: 'city_set_total', city_id: cityId, total_m: 12345.6, src: '메시' });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { total_m: 12345.6, total_src: '메시' });

  const dash1 = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  const body1 = (await dash1.json()) as { total_m: number; total_src: string };
  assert.equal(body1.total_m, 12345.6);
  assert.equal(body1.total_src, '메시');

  const clear = await call(handler, adminToken, { action: 'city_set_total', city_id: cityId, total_m: null, src: '메시' });
  assert.equal(clear.status, 200);
  assert.deepEqual(await clear.json(), { total_m: null, total_src: null });

  const dash2 = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  const body2 = (await dash2.json()) as { total_m: unknown; total_src: unknown };
  assert.equal(body2.total_m, null);
  assert.equal(body2.total_src, null);
});

test('city_total_negative_400: 음수는 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const res = await call(handler, adminToken, { action: 'city_set_total', city_id: cityId, total_m: -1, src: '메시' });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('city_create_nfc: 자모로 풀린(NFD) 이름도 NFC로 저장돼 같은 도시가 된다', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const nfc = '제다';
  const first = await call(handler, adminToken, { action: 'city_create', name: nfc.normalize('NFD') });
  const { id } = (await first.json()) as { id: number };

  const second = await call(handler, adminToken, { action: 'city_create', name: nfc });

  assert.deepEqual(await second.json(), { id, existed: true });
  assert.deepEqual(await pg.query('select name from cities where id = $1', [id]), [{ name: nfc }]);
});

test('city_total_with_locals: 지역 이름들이 저장돼 대시보드에 나오고, locals 없이 부르면 그대로 남는다', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  const dash = async () => ((await (await call(handler, adminToken, { action: 'dashboard', city_id: cityId })).json()) as { locals: string[]; total_m: unknown; total_src: unknown });
  assert.deepEqual((await dash()).locals, []);

  const set = await call(handler, adminToken, { action: 'city_set_total', city_id: cityId, total_m: 8181, src: '메시', locals: ['Jeddah', 'Makkah 새'] });
  assert.equal(set.status, 200);
  assert.deepEqual(await dash(), { ...(await dash()), locals: ['Jeddah', 'Makkah 새'], total_m: 8181, total_src: '메시' });

  // 새 지역만(메시 칸 0개): total_m null → 바운더리 합으로, 출처 없음, 지역 이름은 저장
  await call(handler, adminToken, { action: 'city_set_total', city_id: cityId, total_m: null, src: '메시', locals: ['Makkah'] });
  const d2 = await dash();
  assert.deepEqual([d2.locals, d2.total_m, d2.total_src], [['Makkah'], null, null]);

  // [해제](locals 없음)는 지역을 건드리지 않는다
  await call(handler, adminToken, { action: 'city_set_total', city_id: cityId, total_m: null });
  assert.deepEqual((await dash()).locals, ['Makkah']);
});

test('city_total_bad_locals_400: 지역 이름 모양이 틀리면 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  for (const locals of ['Jeddah', [''], [' Jeddah'], ['a'.repeat(61)], ['A', 'A'], [1], Array(51).fill(0).map((_, i) => `L${i}`), ['제다'.normalize('NFD')]]) {
    const res = await call(handler, adminToken, { action: 'city_set_total', city_id: cityId, total_m: 1, src: '메시', locals });
    assert.equal(res.status, 400, JSON.stringify(locals));
  }
});

test('add_only_keeps_existing_byte_identical: add_only는 이미 있는 bid(대소문자 무시)를 한 글자도 안 바꾸고 새 bid만 넣는다', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, link_count, length_m, assignee, status_auto, manual_done, done_m, start_manual, end_manual, note)
     values ($1, 'B-2', $2::jsonb, 3, 50, '조사자', '완료', true, 50, '2026-10-01', '2026-10-02', '메모'),
            ($1, 'B-3', $2::jsonb, 1, 10, null, '진행예정', false, 0, null, null, '')`,
    [cityId, JSON.stringify(polygon(1))],
  );
  const snapshot = () => pg.query('select * from boundaries where city_id = $1 and bid in ($2, $3) order by bid', [cityId, 'B-2', 'B-3']);
  const before = await snapshot();
  const rev = () => pg.query('select rev from poly_revs where city_id = $1', [cityId]);
  const rev0 = await rev();

  const none = await call(handler, adminToken, {
    action: 'boundaries_add_only', city_id: cityId,
    rows: [{ bid: 'B-2', polygon: polygon(9), link_count: 9, length_m: 999 }, { bid: 'b-3', polygon: polygon(9), link_count: 9, length_m: 999 }],
  });
  assert.equal(none.status, 200);
  assert.deepEqual(await none.json(), { inserted: 0, skipped: 2 });
  assert.deepEqual(await rev(), rev0, '넣은 게 없으면 판 번호 그대로');

  const res = await call(handler, adminToken, {
    action: 'boundaries_add_only', city_id: cityId,
    rows: [
      { bid: 'B-2', polygon: polygon(9), link_count: 9, length_m: 999 },
      { bid: 'B-4', polygon: polygon(2), link_count: 2, length_m: 20 },
      { bid: 'M-1', polygon: polygon(3), link_count: 1, length_m: 5, kind: 'main' },
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { inserted: 2, skipped: 1 });
  assert.deepEqual(await snapshot(), before);
  assert.notEqual(JSON.stringify(await rev()), JSON.stringify(rev0), '넣었으면 판 번호가 오른다');
  const added = (await pg.query('select bid, kind, link_count, length_m, polygon, assignee, status_auto from boundaries where city_id = $1 and bid in ($2, $3) order by bid',
    [cityId, 'B-4', 'M-1'])) as Record<string, unknown>[];
  assert.deepEqual(added, [
    { bid: 'B-4', kind: 'alley', link_count: 2, length_m: 20, polygon: polygon(2), assignee: null, status_auto: '진행예정' },
    { bid: 'M-1', kind: 'main', link_count: 1, length_m: 5, polygon: polygon(3), assignee: null, status_auto: '진행예정' },
  ]);
});

test('boundaries_add_only 검사: 빈 rows는 확인용 {0,0}, M- 접두어·kind 어긋나면 400, 조사자 403', async (t) => {
  const { pg, handler, adminToken, surveyorToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  const probe = await call(handler, adminToken, { action: 'boundaries_add_only', city_id: cityId, rows: [] });
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { inserted: 0, skipped: 0 });
  const kind = await call(handler, adminToken, {
    action: 'boundaries_add_only', city_id: cityId, rows: [{ bid: 'M-1', polygon: polygon(), link_count: 0, length_m: 0 }],
  });
  assert.equal(kind.status, 400);
  const surveyor = await call(handler, surveyorToken, { action: 'boundaries_add_only', city_id: cityId, rows: [] });
  assert.equal(surveyor.status, 403);
  const none = await call(handler, adminToken, { action: 'boundaries_add_only', city_id: 999, rows: [] });
  assert.equal(none.status, 404);
  assert.equal(((await pg.query('select count(*)::int as n from boundaries')) as { n: number }[])[0].n, 0);
});

// 51차: rk4_length_m(연장과 같은 출처의 RK4) — upsert·add_only가 저장, 없으면 null(옛 화면), 음수·문자는 400.
// 대시보드 둘·[전체]·app_boundary_row가 그대로 싣는다(49차 교훈 — 고친 행 응답도 같은 모양).
test('rk4_length_m_stored_and_shown: upsert·add_only 저장, 없으면 null, 나쁜 값 400, 대시보드·[전체]·고친 행에 실림', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  const up = (rows: unknown[]) => call(handler, adminToken, { action: 'boundaries_upsert', city_id: cityId, rows });
  assert.equal((await up([{ bid: 'B1', polygon: polygon(), link_count: 2, length_m: 500, rk4_length_m: 120.5 },
    { bid: 'B2', polygon: polygon(), link_count: 0, length_m: 300 },
    { bid: 'M-1', polygon: polygon(), link_count: 1, length_m: 50, kind: 'main', rk4_length_m: 0 }])).status, 200);
  const rk4 = async () => ((await pg.query('select bid, rk4_length_m from boundaries where city_id = $1 order by bid', [cityId])) as any[])
    .map((r) => [r.bid, r.rk4_length_m]);
  assert.deepEqual(await rk4(), [['B1', 120.5], ['B2', null], ['M-1', 0]]);
  for (const bad of [-1, '3', true]) assert.equal((await up([{ bid: 'B1', polygon: polygon(), link_count: 2, length_m: 500, rk4_length_m: bad }])).status, 400);
  assert.equal((await up([{ bid: 'B1', polygon: polygon(), link_count: 2, length_m: 500 }])).status, 200); // 다시 가져오기에 없으면 null
  assert.deepEqual((await rk4())[0], ['B1', null]);
  await up([{ bid: 'B1', polygon: polygon(), link_count: 2, length_m: 500, rk4_length_m: 80 }]);
  const add = await call(handler, adminToken, { action: 'boundaries_add_only', city_id: cityId, rows: [
    { bid: 'B3', polygon: polygon(), link_count: 1, length_m: 90, rk4_length_m: 9 }, { bid: 'b1', polygon: polygon(), link_count: 1, length_m: 1, rk4_length_m: 1 }] });
  assert.deepEqual(await add.json(), { inserted: 1, skipped: 1 });
  assert.deepEqual(await rk4(), [['B1', 80], ['B2', null], ['B3', 9], ['M-1', 0]]);
  const day = '2026-11-03';
  for (const fn of ['app_dashboard', 'app_dashboard_light']) {
    const [{ v }] = (await pg.query(`select ${fn}('배준호', $1, $2) as v`, [cityId, day])) as { v: any }[];
    assert.deepEqual(v.boundaries.map((b: any) => [b.bid, b.rk4_length_m]), [['B1', 80], ['B2', null], ['B3', 9], ['M-1', 0]], fn);
  }
  const [{ ov }] = (await pg.query("select app_overview('배준호', false) as ov")) as { ov: any }[];
  assert.deepEqual(ov.rows[0].boundaries.map((b: any) => b.rk4_length_m), [80, null, 9, 0]);
  const [{ r }] = (await pg.query("select app_boundary_row($1, 'B1') as r", [cityId])) as { r: any }[];
  assert.equal(r.rk4_length_m, 80);
});

// 56차: alley_length_m(SHP 속성 골목길)·length_src(연장 출처) — upsert·add_only가 저장, 없으면 null(옛 화면), 나쁜 값 400,
// 대시보드 둘·[전체]·고친 행에 실림.
test('attr_length_and_src_stored_and_shown', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  const up = (rows: unknown[]) => call(handler, adminToken, { action: 'boundaries_upsert', city_id: cityId, rows });
  assert.equal((await up([{ bid: 'B1', polygon: polygon(), link_count: 2, length_m: 500, rk4_length_m: 120, alley_length_m: 380, length_src: 'attr' },
    { bid: 'B2', polygon: polygon(), link_count: 3, length_m: 300, length_src: 'geom' },
    { bid: 'M-1', polygon: polygon(), link_count: 1, length_m: 50, kind: 'main', length_src: 'attr' }])).status, 200);
  const cols = async () => ((await pg.query('select bid, alley_length_m, length_src from boundaries where city_id = $1 order by bid', [cityId])) as any[])
    .map((r) => [r.bid, r.alley_length_m, r.length_src]);
  assert.deepEqual(await cols(), [['B1', 380, 'attr'], ['B2', null, 'geom'], ['M-1', null, 'attr']]);
  for (const bad of [{ alley_length_m: -1 }, { alley_length_m: '3' }, { length_src: 'shp' }, { length_src: 1 }, { length_src: 'ATTR' }]) {
    assert.equal((await up([{ bid: 'B1', polygon: polygon(), link_count: 2, length_m: 500, ...bad }])).status, 400, JSON.stringify(bad));
  }
  // SQL도 막는다(TS를 건너뛴 호출 — 이중 방어)
  await assert.rejects(pg.query(`select app_boundaries_upsert('배준호', $1, '[{"bid":"B1","polygon":[],"link_count":0,"length_m":1,"length_src":"x"}]'::jsonb)`, [cityId]));
  assert.equal((await up([{ bid: 'B1', polygon: polygon(), link_count: 2, length_m: 500 }])).status, 200); // 옛 화면 — 둘 다 null
  assert.deepEqual((await cols())[0], ['B1', null, null]);
  await up([{ bid: 'B1', polygon: polygon(), link_count: 2, length_m: 500, rk4_length_m: 120, alley_length_m: 380, length_src: 'attr' }]);
  const add = await call(handler, adminToken, { action: 'boundaries_add_only', city_id: cityId, rows: [
    { bid: 'B3', polygon: polygon(), link_count: 0, length_m: 90, alley_length_m: 60, length_src: 'attr' }, { bid: 'b1', polygon: polygon(), link_count: 1, length_m: 1, length_src: 'txt' }] });
  assert.deepEqual(await add.json(), { inserted: 1, skipped: 1 });
  assert.equal((await call(handler, adminToken, { action: 'boundaries_add_only', city_id: cityId, rows: [{ bid: 'B9', polygon: polygon(), link_count: 0, length_m: 1, length_src: 'bad' }] })).status, 400);
  const want = [['B1', 380, 'attr'], ['B2', null, 'geom'], ['B3', 60, 'attr'], ['M-1', null, 'attr']];
  assert.deepEqual(await cols(), want);
  for (const fn of ['app_dashboard', 'app_dashboard_light']) {
    const [{ v }] = (await pg.query(`select ${fn}('배준호', $1, '2026-11-03') as v`, [cityId])) as { v: any }[];
    assert.deepEqual(v.boundaries.map((b: any) => [b.bid, b.alley_length_m, b.length_src]), want, fn);
  }
  const [{ ov }] = (await pg.query("select app_overview('배준호', false) as ov")) as { ov: any }[];
  assert.deepEqual(ov.rows[0].boundaries.map((b: any) => [b.bid, b.alley_length_m, b.length_src]), want);
  const [{ r }] = (await pg.query("select app_boundary_row($1, 'B1') as r", [cityId])) as { r: any }[];
  assert.deepEqual([r.alley_length_m, r.length_src, r.rk4_length_m], [380, 'attr', 120]);
});

// 56차 수정 1(I2): [추가]도 같은 ID 기존 바운더리 연장을 SHP 속성으로 — 연장 넷만, 진행(조사자·상태·done_m·폴리곤)은 그대로.
test('boundaries_attr_length: 연장만 바꾸고 진행 그대로, 없는 bid 건너뜀, 검사·권한', async (t) => {
  const { pg, handler, adminToken, surveyorToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  await call(handler, adminToken, { action: 'boundaries_upsert', city_id: cityId, rows: [
    { bid: 'B1', polygon: polygon(), link_count: 4, length_m: 500, rk4_length_m: 50, length_src: 'geom' },
    { bid: 'B2', polygon: polygon(2), link_count: 2, length_m: 300, length_src: 'txt' }] });
  await pg.query("update boundaries set assignee = '배준호', done_m = 120, status_auto = '진행중' where city_id = $1 and bid = 'B1'", [cityId]);
  const before = (await pg.query("select polygon, link_count, assignee, done_m, status_auto from boundaries where city_id = $1 and bid = 'B1'", [cityId])) as any[];
  const up = (rows: unknown[], token = adminToken) => call(handler, token, { action: 'boundaries_attr_length', city_id: cityId, rows });
  const res = await up([{ bid: 'B1', length_m: 1500, rk4_length_m: 500, alley_length_m: 1000 }, { bid: 'NOPE', length_m: 9 }]);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { updated: 1, before_m: 500, after_m: 1500 });
  const cols = (await pg.query("select bid, length_m, rk4_length_m, alley_length_m, length_src from boundaries where city_id = $1 order by bid", [cityId])) as any[];
  assert.deepEqual(cols.map((r) => [r.bid, r.length_m, r.rk4_length_m, r.alley_length_m, r.length_src]), [['B1', 1500, 500, 1000, 'attr'], ['B2', 300, null, null, 'txt']]);
  assert.deepEqual((await pg.query("select polygon, link_count, assignee, done_m, status_auto from boundaries where city_id = $1 and bid = 'B1'", [cityId])) as any[], before);
  assert.deepEqual(await (await up([])).json(), { updated: 0, before_m: 0, after_m: 0 }); // 서버 판 확인용
  for (const bad of [[{ bid: 'B1', length_m: 0 }], [{ bid: 'B1', length_m: 5, rk4_length_m: -1 }], [{ bid: 'B1', length_m: '5' }], [{ bid: 'B1', length_m: 1 }, { bid: 'B1', length_m: 2 }]]) {
    assert.equal((await up(bad)).status, 400, JSON.stringify(bad));
  }
  await assert.rejects(pg.query(`select app_boundaries_attr_length('배준호', $1, '[{"bid":"B1","length_m":-1}]'::jsonb)`, [cityId]));
  assert.equal((await up([], surveyorToken)).status, 403);
  assert.equal((await call(handler, adminToken, { action: 'boundaries_attr_length', city_id: 99999, rows: [] })).status, 404);
});

// 56차 리뷰 M3: 시트 도시에 시트 연장을 다시 넣으면 SHP에서 나눈 RK4·골목·출처는 지운다.
test('sheet_city_boundaries_clears_attr_columns', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '시트시');
  await call(handler, adminToken, { action: 'sheet_city_boundaries', city_id: cityId, rows: [{ bid: 'S1', length_m: 100 }] });
  await pg.query("update boundaries set rk4_length_m = 10, alley_length_m = 90, length_src = 'attr' where city_id = $1", [cityId]);
  assert.equal((await call(handler, adminToken, { action: 'sheet_city_boundaries', city_id: cityId, rows: [{ bid: 'S1', length_m: 200 }] })).status, 200);
  const [r] = (await pg.query('select length_m, rk4_length_m, alley_length_m, length_src from boundaries where city_id = $1', [cityId])) as any[];
  assert.deepEqual(r, { length_m: 200, rk4_length_m: null, alley_length_m: null, length_src: null });
});

// 63차: 메인 링크 묶음 — 폴리곤 없이 link_idx(엔진 레코드 번호)·link_box. 저장 셋·대시보드 둘·고친 행·compute_targets가 싣고,
// [추가]의 같은 ID 바꾸기(boundaries_attr_length)는 링크·연장만(진행 그대로). 나쁜 값 400, SQL도 막는다.
test('main_link_groups_stored_and_shown', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  const up = (rows: unknown[]) => call(handler, adminToken, { action: 'boundaries_upsert', city_id: cityId, rows });
  const lrow = (bid: string, links: unknown, extra: Record<string, unknown> = {}) => ({ bid, kind: 'main', polygon: [], link_idx: links, link_box: [46.5, 24.5, 46.6, 24.7], link_count: 2, length_m: 200, rk4_length_m: 0, alley_length_m: null, length_src: 'links', ...extra });
  assert.equal((await up([lrow('M-R1', [5, 3, 3]), { bid: 'M-P', kind: 'main', polygon: polygon(), link_count: 1, length_m: 9 }])).status, 200);
  const cols = async () => ((await pg.query('select bid, polygon, link_idx, link_box, length_src from boundaries where city_id = $1 order by bid', [cityId])) as any[]);
  assert.deepEqual(await cols(), [
    { bid: 'M-P', polygon: polygon(), link_idx: null, link_box: null, length_src: null },
    { bid: 'M-R1', polygon: [], link_idx: [3, 5], link_box: [46.5, 24.5, 46.6, 24.7], length_src: 'links' }]);
  for (const fn of ['app_dashboard', 'app_dashboard_light']) {
    const [{ v }] = (await pg.query(`select ${fn}('배준호', $1, '2026-11-03') as v`, [cityId])) as { v: any }[];
    assert.deepEqual(v.boundaries.map((b: any) => [b.bid, b.link_idx, b.link_box]), [['M-P', null, null], ['M-R1', [3, 5], [46.5, 24.5, 46.6, 24.7]]], fn);
  }
  const [{ r }] = (await pg.query("select app_boundary_row($1, 'M-R1') as r", [cityId])) as { r: any }[];
  assert.deepEqual([r.link_idx, r.length_src], [[3, 5], 'links']);
  const [{ v: ct }] = (await pg.query("select compute_targets('2026-11-03') as v")) as { v: any }[];
  assert.deepEqual(ct.cities.find((c: any) => c.id === cityId).boundaries.map((b: any) => [b.bid, b.link_idx]), [['M-P', null], ['M-R1', [3, 5]]]);
  for (const bad of [lrow('M-R1', [-1]), lrow('M-R1', [1.5]), lrow('M-R1', ['1']), lrow('M-R1', 3), lrow('M-R1', [1], { polygon: polygon() }),
    lrow('M-R1', [1], { kind: 'alley' }), lrow('M-R1', [1], { link_box: [1, 2, 3] }), lrow('M-R1', [1], { link_box: [3, 2, 1, 4] }), lrow('M-R1', [1], { length_src: 'link' })]) {
    assert.equal((await up([bad])).status, 400, JSON.stringify(bad));
  }
  await assert.rejects(pg.query(`select app_boundaries_upsert('배준호', $1, '[{"bid":"M-X","kind":"main","polygon":[],"link_count":0,"length_m":1,"link_idx":["a"]}]'::jsonb)`, [cityId]));
  await assert.rejects(pg.query(`select app_boundaries_upsert('배준호', $1, '[{"bid":"M-X","kind":"main","polygon":[],"link_count":0,"length_m":1,"link_box":[1]}]'::jsonb)`, [cityId]));
  // [추가]: 새 묶음은 add_only, 같은 ID는 attr_length로 링크·연장만(진행 그대로)
  assert.deepEqual(await (await call(handler, adminToken, { action: 'boundaries_add_only', city_id: cityId, rows: [lrow('M-R2', [7]), lrow('M-R1', [1])] })).json(), { inserted: 1, skipped: 1 });
  await pg.query("update boundaries set assignee = '배준호', done_m = 100, status_auto = '진행중' where city_id = $1 and bid = 'M-R1'", [cityId]);
  const res = await call(handler, adminToken, { action: 'boundaries_attr_length', city_id: cityId, rows: [{ bid: 'M-R1', length_m: 300, rk4_length_m: 0, link_idx: [3, 5, 8], link_box: [46, 24, 47, 25], link_count: 3 }] });
  assert.deepEqual(await res.json(), { updated: 1, before_m: 200, after_m: 300 });
  const [m] = (await pg.query("select length_m, link_idx, link_box, link_count, length_src, assignee, done_m, status_auto from boundaries where city_id = $1 and bid = 'M-R1'", [cityId])) as any[];
  assert.deepEqual(m, { length_m: 300, link_idx: [3, 5, 8], link_box: [46, 24, 47, 25], link_count: 3, length_src: 'links', assignee: '배준호', done_m: 100, status_auto: '진행중' });
  assert.equal((await call(handler, adminToken, { action: 'boundaries_attr_length', city_id: cityId, rows: [{ bid: 'M-R1', length_m: 3, link_idx: [-2] }] })).status, 400);
  // 폴리곤 메인으로 다시 맞추면(upsert) 목록은 지운다
  await up([{ bid: 'M-R1', kind: 'main', polygon: polygon(), link_count: 1, length_m: 9 }]);
  assert.deepEqual((await cols()).find((b: any) => b.bid === 'M-R1').link_idx, null);
});
