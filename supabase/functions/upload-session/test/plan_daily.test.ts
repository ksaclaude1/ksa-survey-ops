// 71차: plan_set(관리자, 도시 계획 통째로 바꾸기) · plan_get(누구나, 도시 하나 / all:true 날마다 합).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

async function setup(t: TestContext) {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-11-10T09:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  const call = async (token: string, body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  await call(admin, { action: 'me' });
  await call(surveyor, { action: 'me' });
  const a = (await call(admin, { action: 'city_create', name: '가시' })).json.id as number;
  const b = (await call(admin, { action: 'city_create', name: '나시' })).json.id as number;
  return { pg, call, admin, surveyor, a, b };
}

test('plan_set: 관리자만 · 통째로 바꾼다 · plan_get 도시 하나 / 전체 합', async (t) => {
  const { call, admin, surveyor, a, b } = await setup(t);
  const set = (token: string, city: number, rows: unknown) => call(token, { action: 'plan_set', city_id: city, rows });
  assert.equal((await set(surveyor, a, [{ day: '2026-11-10', plan_m: 1000 }])).status, 403);
  assert.deepEqual((await set(admin, a, [{ day: '2026-11-10', plan_m: 1000 }, { day: '2026-11-11', plan_m: 2500 }])).json, { count: 2 });
  assert.deepEqual((await set(admin, a, [{ day: '2026-11-11', plan_m: 3000 }, { day: '2026-11-12', plan_m: 500 }])).json, { count: 2 }); // 바꾸기 — 11/10은 사라진다
  await set(admin, b, [{ day: '2026-11-12', plan_m: 250 }]);
  assert.deepEqual((await call(surveyor, { action: 'plan_get', city_id: a })).json, [{ day: '2026-11-11', plan_m: 3000 }, { day: '2026-11-12', plan_m: 500 }]);
  assert.deepEqual((await call(surveyor, { action: 'plan_get', all: true })).json, [{ day: '2026-11-11', plan_m: 3000 }, { day: '2026-11-12', plan_m: 750 }]);
  assert.deepEqual((await set(admin, b, [])).json, { count: 0 }); // 지우기
  assert.deepEqual((await call(surveyor, { action: 'plan_get', city_id: b })).json, []);
});

test('plan_set·plan_get: 모양 검사', async (t) => {
  const { call, admin, a } = await setup(t);
  const bad = [
    { city_id: a, rows: 'x' },
    { city_id: a, rows: [{ day: '2026-02-30', plan_m: 1 }] },
    { city_id: a, rows: [{ day: '2026-11-10', plan_m: -1 }] },
    { city_id: a, rows: [{ day: '2026-11-10', plan_m: '1' }] },
    { city_id: a, rows: [{ day: '2026-11-10', plan_m: 1 }, { day: '2026-11-10', plan_m: 2 }] }, // 날짜 겹침
    { city_id: a, rows: Array.from({ length: 1001 }, () => ({ day: '2026-11-10', plan_m: 1 })) },
    { rows: [] },
  ];
  for (const body of bad) assert.equal((await call(admin, { action: 'plan_set', ...body })).status, 400, JSON.stringify(body).slice(0, 80));
  assert.equal((await call(admin, { action: 'plan_set', city_id: 99999, rows: [] })).status, 404);
  assert.equal((await call(admin, { action: 'plan_get' })).status, 400);
  assert.equal((await call(admin, { action: 'plan_get', city_id: a, all: true })).status, 400);
  assert.equal((await call(admin, { action: 'plan_get', city_id: 99999 })).status, 404);
});

test('80차 plan_set: 메인도로·골목길 몫 — 있을 때만 돌려주고, [전체]는 나눈 도시 몫만 더한다', async (t) => {
  const { call, admin, surveyor, a, b } = await setup(t);
  const set = (city: number, rows: unknown) => call(admin, { action: 'plan_set', city_id: city, rows });
  assert.deepEqual((await set(a, [{ day: '2026-11-17', plan_m: 850000, main_m: 0, alley_m: 850000 }, { day: '2026-11-20', plan_m: 925000, main_m: 500000, alley_m: 425000 }])).json, { count: 2 });
  await set(b, [{ day: '2026-11-20', plan_m: 1000 }]); // 71차처럼 나누지 않은 계획
  assert.deepEqual((await call(surveyor, { action: 'plan_get', city_id: a })).json, [
    { day: '2026-11-17', plan_m: 850000, main_m: 0, alley_m: 850000 },
    { day: '2026-11-20', plan_m: 925000, main_m: 500000, alley_m: 425000 },
  ]);
  assert.deepEqual((await call(surveyor, { action: 'plan_get', city_id: b })).json, [{ day: '2026-11-20', plan_m: 1000 }]);
  assert.deepEqual((await call(surveyor, { action: 'plan_get', all: true })).json, [
    { day: '2026-11-17', plan_m: 850000, main_m: 0, alley_m: 850000 },
    { day: '2026-11-20', plan_m: 926000, main_m: 500000, alley_m: 425000 },
  ]);
  for (const r of [{ main_m: 1 }, { alley_m: 1 }, { main_m: -1, alley_m: 1 }, { main_m: '1', alley_m: 1 }]) {
    assert.equal((await set(a, [{ day: '2026-11-10', plan_m: 1, ...r }])).status, 400, JSON.stringify(r));
  }
});
