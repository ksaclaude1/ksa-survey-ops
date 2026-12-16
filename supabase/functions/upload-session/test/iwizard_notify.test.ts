// 12-08 iWizard 완료 알림: 관리자가 받을 사람 지정 · 지정된 사람만 최근 24시간 완료 한 건을 받는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

test('iwizard_notify: 관리자만 지정 · 지정된 사람만 최근 완료 한 건', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const eO = await pinEntry('3333', 'ef'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS, 다른이: eO }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-12-08T09:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  const other = await tokenFor(e, '다른이', eO);
  const call = async (token: string, body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  for (const tk of [admin, surveyor, other]) await call(tk, { action: 'me' });

  assert.equal((await call(surveyor, { action: 'iwizard_notify_get' })).status, 403);
  assert.equal((await call(surveyor, { action: 'iwizard_notify_set', names: ['조사자'] })).status, 403);
  assert.equal((await call(admin, { action: 'iwizard_notify_set', names: ['없는사람'] })).status, 400);
  assert.equal((await call(admin, { action: 'iwizard_notify_set', names: 'x' })).status, 400);
  const g0 = (await call(admin, { action: 'iwizard_notify_get' })).json;
  assert.deepEqual(g0.names, []);
  assert.ok(g0.users.includes('조사자') && g0.users.includes('다른이'));
  assert.deepEqual((await call(admin, { action: 'iwizard_notify_set', names: ['조사자', '조사자'] })).json.names, ['조사자']);
  assert.deepEqual((await call(admin, { action: 'iwizard_notify_get' })).json.names, ['조사자']);

  assert.equal((await call(surveyor, { action: 'iwizard_done_latest' })).json, null); // 완료 없음
  await pg.query(`insert into iwizard_requests (actor, day, names, videos, status, stage, updated_at) values
    ('배준호', '2026-12-06', '{가}', '{}', 'done', 'done', now() - interval '2 days'),
    ('배준호', '2026-12-08', '{나,다}', '{다,라}', 'done', 'done', now() - interval '1 hour'),
    ('배준호', '2026-12-08', '{마}', '{}', 'failed', 'failed', now())`);
  const got = (await call(surveyor, { action: 'iwizard_done_latest' })).json;
  assert.deepEqual([got.day, got.names], ['2026-12-08', ['나', '다', '라']]);
  assert.equal((await call(other, { action: 'iwizard_done_latest' })).json, null); // 지정 안 된 사람
  assert.equal((await call(admin, { action: 'iwizard_done_latest' })).json, null); // 관리자도 지정 안 되면 없음
});
