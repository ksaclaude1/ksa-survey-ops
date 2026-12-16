// 65차: daily_totals — 일일 조사 연장 그래프(날마다 조사자 합). 활성 사용자 누구나 · 도시 하나 또는 all:true · 범위 ≤ 366일.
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
  await call(admin, { action: 'me' }); // users 표 채우기
  const a = (await call(admin, { action: 'city_create', name: '가시' })).json.id as number;
  const b = (await call(admin, { action: 'city_create', name: '나시' })).json.id as number;
  const add = (city: number, day: string, name: string, done: number, main: number | null = null, rk4: number | null = null, alley: number | null = null) =>
    pg.query('insert into daily_done (city_id, day, name, done_m, done_boundaries, main_m, rk4_m, alley_m) values ($1, $2, $3, $4, 0, $5, $6, $7)',
      [city, day, name, done, main, rk4, alley]);
  return { pg, call, admin, surveyor, a, b, add };
}

test('daily_totals: 날마다 조사자 합(나눈 줄은 3구분 합, 옛 줄은 done_m) · 도시 하나 / 전체 · 범위 밖은 빠진다', async (t) => {
  const { call, surveyor, a, b, add } = await setup(t);
  await add(a, '2026-11-09', '배준호', 9999, 380, 1770, 500);
  await add(a, '2026-11-09', '조사자', 1690, 0, 0, 1690);
  await add(a, '2026-11-08', '조사자', 1234); // 37차 전 줄 — 구분 없음
  await add(a, '2026-10-01', '조사자', 500, 500, null, null); // 범위 밖
  await add(b, '2026-11-09', '조사자', 1000, 1000, 0, 0);
  const one = await call(surveyor, { action: 'daily_totals', city_id: a, from: '2026-11-01', to: '2026-11-10' });
  assert.equal(one.status, 200);
  assert.deepEqual(one.json.end_cities, []);
  assert.deepEqual(one.json.days, [
    { day: '2026-11-08', main_m: 0, rk4_m: 0, alley_m: 0, done_m: 1234 },
    { day: '2026-11-09', main_m: 380, rk4_m: 1770, alley_m: 2190, done_m: 4340 },
  ]);
  const all = await call(surveyor, { action: 'daily_totals', all: true, from: '2026-11-09', to: '2026-11-09' });
  assert.deepEqual(all.json.days, [{ day: '2026-11-09', main_m: 1380, rk4_m: 1770, alley_m: 2190, done_m: 5340 }]);
  assert.deepEqual((await call(surveyor, { action: 'daily_totals', city_id: b, from: '2026-01-01', to: '2026-01-31' })).json, { days: [], end_cities: [] });
  // 366일(양 끝 포함)까지
  assert.equal((await call(surveyor, { action: 'daily_totals', city_id: a, from: '2025-11-10', to: '2026-11-10' })).status, 200);
});

// 70차: 그래프 범위 안 daily_done 합이 0인 도시 = 완료일 기준(완료 바운더리 연장을 보이는 완료일에). 한 도시에 섞지 않는다.
test('daily_totals: daily_done 없는 도시는 완료일 기준 · 시트 총 연장이면 메인 칸 빼고 · [전체]는 도시마다 자기 방식', async (t) => {
  const { pg, call, surveyor, a, b, add } = await setup(t);
  const bnd = (city: number, bid: string, len: number, end: string | null, done = true, kind = 'alley', rk4: number | null = null) =>
    pg.query("insert into boundaries (city_id, bid, polygon, length_m, status_auto, end_auto, kind, rk4_length_m) values ($1, $2, '[]', $3, $4, $5, $6, $7)",
      [city, bid, len, done ? '완료' : '진행예정', end, kind, rk4]);
  await bnd(b, 'B1', 1000, '2026-11-09', true, 'alley', 300); // RK4 300 + 골목 700
  await bnd(b, 'B2', 500, '2026-11-09'); // RK4 모름 → 구분 없음
  await bnd(b, 'B3', 200, '2026-11-08', true, 'main');
  await bnd(b, 'B4', 900, null, false); // 완료 아님
  await bnd(b, 'B5', 800, '2026-10-01'); // 범위 밖
  await bnd(b, 'B6', 700, null); // 완료일 없음
  await add(b, '2026-11-07', '조사자', 0, 0, 0, 0); // 0 줄은 daily_done이 있다고 보지 않는다
  await bnd(a, 'A1', 5000, '2026-11-09'); // a는 daily_done이 있으니 완료일은 안 본다(안 섞음)
  await add(a, '2026-11-09', '조사자', 100, 100, 0, 0);
  const one = await call(surveyor, { action: 'daily_totals', city_id: b, from: '2026-11-01', to: '2026-11-10' });
  assert.equal(one.status, 200);
  assert.deepEqual(one.json, {
    days: [
      { day: '2026-11-07', main_m: 0, rk4_m: 0, alley_m: 0, done_m: 0 },
      { day: '2026-11-08', main_m: 200, rk4_m: 0, alley_m: 0, done_m: 200 },
      { day: '2026-11-09', main_m: 0, rk4_m: 300, alley_m: 700, done_m: 1500 },
    ].filter((d) => d.day !== '2026-11-07'),
    end_cities: ['나시'],
  });
  const all = await call(surveyor, { action: 'daily_totals', all: true, from: '2026-11-08', to: '2026-11-09' });
  assert.deepEqual(all.json, {
    days: [
      { day: '2026-11-08', main_m: 200, rk4_m: 0, alley_m: 0, done_m: 200 },
      { day: '2026-11-09', main_m: 100, rk4_m: 300, alley_m: 700, done_m: 1600 },
    ],
    end_cities: ['나시'],
  });
  // 시트 총 연장 도시는 메인 칸을 총 연장에 안 넣으니 그래프에도 안 넣는다
  await pg.query("update cities set total_src = '시트' where id = $1", [b]);
  const sheet = await call(surveyor, { action: 'daily_totals', city_id: b, from: '2026-11-08', to: '2026-11-09' });
  assert.deepEqual(sheet.json.days.map((d: any) => [d.day, d.done_m]), [['2026-11-09', 1500]]);
});

test('daily_totals: 모양·범위·도시 검사, 비활성 사용자·토큰 없음은 못 본다', async (t) => {
  const { pg, call, surveyor, a } = await setup(t);
  const bad = [
    { city_id: a, from: '2026-11-10', to: '2026-11-01' }, // 역전
    { city_id: a, from: '2025-11-09', to: '2026-11-10' }, // 367일
    { city_id: a, from: '2026-02-30', to: '2026-03-01' }, // 없는 날짜
    { city_id: a, from: '2026-11-01' }, // to 없음
    { from: '2026-11-01', to: '2026-11-02' }, // 도시도 all도 없음
    { city_id: a, all: true, from: '2026-11-01', to: '2026-11-02' }, // 둘 다
    { all: 'yes', from: '2026-11-01', to: '2026-11-02' },
    { city_id: 'x', from: '2026-11-01', to: '2026-11-02' },
  ];
  for (const body of bad) assert.equal((await call(surveyor, { action: 'daily_totals', ...body })).status, 400, JSON.stringify(body));
  assert.equal((await call(surveyor, { action: 'daily_totals', city_id: 99999, from: '2026-11-01', to: '2026-11-02' })).status, 404);
  assert.equal((await call('bad', { action: 'daily_totals', city_id: a, from: '2026-11-01', to: '2026-11-02' })).status, 401);
  await pg.query("update users set active = false where name = '조사자'");
  assert.notEqual((await call(surveyor, { action: 'daily_totals', city_id: a, from: '2026-11-01', to: '2026-11-02' })).status, 200);
});
