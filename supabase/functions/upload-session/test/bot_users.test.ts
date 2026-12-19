// 12-16 텔레그램 비서 쓸 사람(사용자 「사용할 수 있는 사람 체크해서 정하게 해줘」) — 관리자만, [명령 가능]은 관리자에게만
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

test('12-16 bot_users: 관리자만 · 번호 정리 · 명령은 관리자만 · 중복 거절 · bot_user_by_tg', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-12-16T09:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  const call = async (token: string, body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  for (const tk of [admin, surveyor]) await call(tk, { action: 'me' });
  const byTg = async (p: string) => (await pg.query('select public.bot_user_by_tg($1) as v', [p]))[0] as { v: any };

  assert.equal((await call(surveyor, { action: 'bot_users_get' })).status, 403);
  const g0 = (await call(admin, { action: 'bot_users_get' })).json;
  assert.deepEqual(g0.rows, []);
  assert.deepEqual(g0.users.map((u: any) => u.name).sort(), ['배준호', '조사자']);

  const s = { name: '조사자', tg_id: ' 501234567 ', enabled: true, can_command: true };
  assert.equal((await call(admin, { action: 'bot_users_set', rows: [s] })).status, 400); // 조사자는 명령 불가
  const ok = await call(admin, { action: 'bot_users_set', rows: [{ ...s, can_command: false }, { name: '배준호', tg_id: '821012345', can_command: true }] });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.rows.find((r: any) => r.name === '조사자'), { name: '조사자', tg_id: '501234567', enabled: true, can_command: false });
  assert.equal((await call(admin, { action: 'bot_users_set', rows: [{ ...s, can_command: false }, { name: '배준호', tg_id: '501234567' }] })).status, 400); // 같은 ID
  assert.equal((await call(admin, { action: 'bot_users_set', rows: [{ name: '배준호', tg_id: '12' }] })).status, 400);
  assert.equal((await call(admin, { action: 'bot_users_set', rows: [{ name: '없는사람', tg_id: '501234500' }] })).status, 400);

  assert.deepEqual((await byTg('501234567')).v, { name: '조사자', is_admin: false, can_command: false, full_control: false });
  assert.deepEqual((await byTg('821012345')).v, { name: '배준호', is_admin: true, can_command: true, full_control: false });
  assert.equal((await byTg('000000000')).v, null);
  await call(admin, { action: 'bot_users_set', rows: [{ ...s, can_command: false, enabled: false }] });
  assert.equal((await byTg('501234567')).v, null); // 꺼 두면 답하지 않는다
  assert.equal((await byTg('821012345')).v, null); // 목록에서 빠짐
  await call(admin, { action: 'bot_users_set', rows: [{ ...s, can_command: false }] });
  await pg.query(`update users set active = false where name = '조사자'`);
  assert.equal((await byTg('501234567')).v, null); // 비활성 사람은 답 안 함
  assert.equal((await call(admin, { action: 'bot_users_set', rows: [{ ...s, can_command: false }] })).status, 200); // 줄은 남길 수 있다
});

test('12-17 bot_link: 웹에 로그인한 누구나 한 번 쓰는 텔레그램 연결 링크', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const base: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 조사자: eS }) };
  const call = async (e: Env, action = 'bot_link') => {
    const h = makeHandler(e, pg.fetch, () => new Date('2026-12-17T09:00:00Z'), () => {});
    const res = await h(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${await tokenFor(e, '조사자', eS)}` }, body: JSON.stringify({ action }) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  await call(base, 'me');
  assert.equal((await call(base)).status, 503); // 봇 이름 비밀값 없음
  const e = { ...base, TG_BOT_USERNAME: '@KsaBot' } as Env;
  const a = await call(e);
  assert.equal(a.status, 200);
  assert.match(a.json.url, /^https:\/\/t\.me\/KsaBot\?start=[A-Za-z0-9_-]{32}$/);
  const b = await call(e);
  assert.notEqual(a.json.url, b.json.url);
  const rows = await pg.query(`select name, token from bot_link_tokens`) as { name: string; token: string }[];
  assert.deepEqual(rows, [{ name: '조사자', token: b.json.url.split('=')[1] }]); // 새로 누르면 앞 링크는 끝
});
