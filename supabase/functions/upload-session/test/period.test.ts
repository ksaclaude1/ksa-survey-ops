// app_city_set_period(Task 20b, 도시별 총 조사기간). 권한은 SQL에서 관리자만 — 여기선 설정·해제·역전 400·
// 대시보드 반영만 본다. city_set_total(import.test.ts)과 같은 fullSetup 패턴(FakeDrive는 안 씀 — city_create만
// 걸려 있어 그대로 둔다).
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

async function fullSetup(t: TestContext): Promise<{
  pg: Pg;
  handler: (req: Request) => Promise<Response>;
  adminToken: string;
  surveyorToken: string;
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
  return { pg, handler, adminToken, surveyorToken };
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

test('period_set_and_clear: 설정→대시보드 반영, from/to=null로 해제', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const set = await call(handler, adminToken, { action: 'city_set_period', city_id: cityId, from: '2026-11-10', to: '2026-12-20' });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { period_from: '2026-11-10', period_to: '2026-12-20' });

  const dash1 = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  const body1 = (await dash1.json()) as { period_from: string; period_to: string };
  assert.equal(body1.period_from, '2026-11-10');
  assert.equal(body1.period_to, '2026-12-20');

  const clear = await call(handler, adminToken, { action: 'city_set_period', city_id: cityId, from: null, to: null });
  assert.equal(clear.status, 200);
  assert.deepEqual(await clear.json(), { period_from: null, period_to: null });

  const dash2 = await call(handler, adminToken, { action: 'dashboard', city_id: cityId });
  const body2 = (await dash2.json()) as { period_from: unknown; period_to: unknown };
  assert.equal(body2.period_from, null);
  assert.equal(body2.period_to, null);
});

test('period_from_after_to_400: 시작일이 종료일보다 늦으면 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const res = await call(handler, adminToken, { action: 'city_set_period', city_id: cityId, from: '2026-12-20', to: '2026-11-10' });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('period_one_sided_400: 하나만 null이면 400(둘 다 null 또는 둘 다 있음만 허용)', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const res = await call(handler, adminToken, { action: 'city_set_period', city_id: cityId, from: '2026-11-10', to: null });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('period_bad_calendar_date_400: 2026-02-30 같은 실재하지 않는 날짜는 400(TS dateOrNullArg)', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const res = await call(handler, adminToken, { action: 'city_set_period', city_id: cityId, from: '2026-02-30', to: '2026-03-01' });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('surveyor_cannot_set_period: 조사자는 403', async (t) => {
  const { handler, adminToken, surveyorToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const res = await call(handler, surveyorToken, { action: 'city_set_period', city_id: cityId, from: '2026-11-10', to: '2026-12-20' });

  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'forbidden' });
});

test('period_unknown_city_404', async (t) => {
  const { handler, adminToken } = await fullSetup(t);

  const res = await call(handler, adminToken, { action: 'city_set_period', city_id: 999, from: '2026-11-10', to: '2026-12-20' });

  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not_found' });
});
