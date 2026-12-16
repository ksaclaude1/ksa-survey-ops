// 171차 열람자: 관리자가 user_save viewer로 켠다 → me.is_viewer. 받기(download_list·shp_list·survey_db_list)·iWizard 요청·진행 보기는 되고,
// 고치기(user_save·iwizard_claim·failure_log·settings_set)는 403. 관리자로 바꾸면 열람자는 꺼진다.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-29T09:00:00Z');
const DAY = '2026-11-28';

async function setup(t: TestContext) {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eV = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 열람: eV }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const admin = await tokenFor(e, '배준호', eA);
  const viewer = await tokenFor(e, '열람', eV);
  const call = async (token: string, body: unknown) => {
    const r = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: r.status, body: await r.json() };
  };
  await call(admin, { action: 'me' });
  return { call, admin, viewer, pg };
}

test('viewer: 관리자가 켜면 me.is_viewer, 조사자 아님도 가능', async (t) => {
  const { call, admin, viewer } = await setup(t);
  const saved = await call(admin, { action: 'user_save', name: '열람', admin: false, is_surveyor: false, active: true, viewer: true });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.is_viewer, true);
  const me = (await call(viewer, { action: 'me' })).body;
  assert.equal(me.is_viewer, true);
  assert.equal(me.is_admin, false);
});

test('viewer: 받기·iWizard 요청·진행 보기는 되고 고치기는 403', async (t) => {
  const { call, admin, viewer, pg } = await setup(t);
  await call(admin, { action: 'user_save', name: '열람', admin: false, is_surveyor: false, active: true, viewer: true });
  await pg.query(`insert into submissions(day, name, state) values ('${DAY}', '배준호', '완료')`);
  assert.equal((await call(viewer, { action: 'download_list', day: '20261128' })).status, 200);
  assert.equal((await call(viewer, { action: 'shp_list', day: '20261128' })).status, 200);
  assert.equal((await call(viewer, { action: 'iwizard_request', day: DAY, names: ['배준호'] })).status, 200);
  assert.equal((await call(viewer, { action: 'iwizard_jobs', day: DAY })).body.length, 1);
  assert.equal((await call(viewer, { action: 'iwizard_claim', worker_id: 'w' })).status, 403);
  // 172차: 보기만 하는 것은 열람자도 — 실패 로그·계획 보기·ETC 실패 이유
  assert.equal((await call(viewer, { action: 'failure_log' })).status, 200);
  assert.equal((await call(viewer, { action: 'assign_plan', city_id: 1 })).status === 403, false);
  await pg.query(`insert into etc_merges(day, status, error) values ('${DAY}', '실패', 'Drive 오류')`);
  assert.equal((await call(viewer, { action: 'etc_merge_status', day: DAY })).body.error, 'Drive 오류');
  assert.equal((await call(viewer, { action: 'settings_set', key: 'deadline', value: '17:00' })).status, 403);
  assert.equal((await call(viewer, { action: 'compute_request', day: DAY })).status === 200, false);
  assert.equal((await call(viewer, { action: 'user_save', name: '열람', admin: false, is_surveyor: true, active: true })).status, 403);
});

test('viewer: 끄면 다시 403, viewer 안 보내면 그대로', async (t) => {
  const { call, admin, viewer } = await setup(t);
  await call(admin, { action: 'user_save', name: '열람', admin: false, is_surveyor: true, active: true, viewer: true });
  assert.equal((await call(admin, { action: 'user_save', name: '열람', admin: false, is_surveyor: true, active: true })).body.is_viewer, true);
  await call(admin, { action: 'user_save', name: '열람', admin: false, is_surveyor: true, active: true, viewer: false });
  assert.equal((await call(viewer, { action: 'shp_list', day: '20261128' })).status, 403);
});
