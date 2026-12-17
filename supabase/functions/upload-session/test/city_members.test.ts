// 12-17 도시별 투입 조사자(현장·영상) — [도시 설정] 「조사자 현황」 추가·수정·삭제, 대시보드 조사자 목록이 명단을 따른다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const E1 = await pinEntry('1111');
const E2 = await pinEntry('2222', 'cd'.repeat(16));
const SEED_ENV: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: E1, 김봉근: E2 }) };

test('12-17 city_members: 관리자만, 현장은 조사자 계정만, 같은 이름 409, 대시보드 surveyors = 현장 명단', async (t) => {
  resetTokenCache();
  const pg = await makePg();
  t.after(() => pg.close());
  const handler = makeHandler(SEED_ENV, pg.fetch, () => new Date('2026-11-05T09:00:00Z'), () => {});
  const raw = async (body: Record<string, unknown>, token?: string) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  await raw({ action: 'names' });
  await pg.query(`insert into users (name, pin_entry) values ('말릭1', $1)`, [E2]);
  const [{ id: city }] = (await pg.query("insert into cities (name) values ('시') returning id")) as { id: number }[];
  const entry: Record<string, string> = { 배준호: E1, 김봉근: E2 };
  const call = async (body: Record<string, unknown>, who = '배준호') => raw(body, await tokenFor(SEED_ENV, who, entry[who]));
  const dash = async () => (await call({ action: 'dashboard', city_id: city, polygons: false })).body;

  // 명단이 없으면 예전 그대로(전원)
  const d0 = await dash();
  assert.deepEqual(d0.members, []);
  assert.deepEqual(d0.surveyors, d0.surveyors_all);
  assert.ok(d0.surveyors.includes('김봉근') && d0.surveyors.includes('말릭1'));

  assert.equal((await call({ action: 'city_member_save', city_id: city, name: '김봉근', kind: 'field' }, '김봉근')).status, 403);
  assert.equal((await call({ action: 'city_member_save', city_id: city, name: '없는사람', kind: 'field' })).status, 400); // 현장 = 계정만
  assert.equal((await call({ action: 'city_member_save', city_id: city, name: '김봉근', kind: 'x' })).status, 400);
  const a = await call({ action: 'city_member_save', city_id: city, name: ' 김봉근 ', kind: 'field' });
  assert.equal(a.status, 200);
  const v = await call({ action: 'city_member_save', city_id: city, name: '영상팀A', kind: 'video' }); // 영상 = 아무 이름
  assert.deepEqual(v.body.map((m: any) => [m.name, m.kind]), [['김봉근', 'field'], ['영상팀A', 'video']]);
  assert.equal((await call({ action: 'city_member_save', city_id: city, name: '김봉근', kind: 'video' })).status, 409);

  const d1 = await dash();
  assert.deepEqual(d1.surveyors, ['김봉근']);
  assert.ok(d1.surveyors_all.includes('말릭1'));

  // 수정(구분 바꾸기) · 삭제
  const kim = v.body.find((m: any) => m.name === '김봉근');
  const e = await call({ action: 'city_member_save', city_id: city, id: kim.id, name: '김봉근', kind: 'video' });
  assert.deepEqual(e.body.map((m: any) => [m.name, m.kind]), [['김봉근', 'video'], ['영상팀A', 'video']]);
  assert.deepEqual((await dash()).surveyors, d0.surveyors); // 현장 명단 비었음(영상만) = 현장은 예전처럼 전원
  const del = await call({ action: 'city_member_delete', city_id: city, id: kim.id });
  assert.deepEqual(del.body.map((m: any) => m.name), ['영상팀A']);
  await call({ action: 'city_member_delete', city_id: city, id: del.body[0].id });
  assert.deepEqual((await dash()).surveyors, d0.surveyors); // 다 지우면 다시 전원
});
