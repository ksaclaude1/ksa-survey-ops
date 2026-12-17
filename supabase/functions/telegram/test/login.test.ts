// 12-17(사용자 「claude·gpt처럼 봇 채팅방에 접속해서 대화하듯이, 비밀번호는 걸려 있어야 · 연결을 더 쉽고 간편하게」):
// 1:1에서 이름·PIN으로 스스로 로그인 → 그냥 대화, PIN 글은 지움, 틀리면 거절·5번이면 잠김, /logout, PIN이 바뀌면 다시 로그인, 단톡방에선 PIN 안 받음
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY, pinEntry } from '../../upload-session/test/helpers.ts';
import { makeBotHandler, type Brain } from '../handler.ts';

const SECRET = 's';
const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, TG_TOKEN: 'tok', TG_SECRET: SECRET, TG_BOT_USERNAME: 'KsaBot' };
const ME = 3001, OTHER = 3002;

test('12-17 텔레그램 1:1 로그인(이름·PIN) → 대화', async (t) => {
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ method: String(url).split('/').pop()!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('조사자', $1, false), ('관리', $2, true)`, [await pinEntry('1234'), await pinEntry('5555')]);
  const asked: Parameters<Brain>[0][] = [];
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, { brain: async (c) => (asked.push(c), { text: '답' }), runCommand: async () => '', defer: (p) => void jobs.push(p), log: () => {} });
  let n = 0;
  const say = async (from: number, text: string, chat: { id: number; type: string } = { id: from, type: 'private' }) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: JSON.stringify({ update_id: 1, message: { message_id: ++n, from: { id: from }, chat, text } }) }));
    await Promise.all(jobs.splice(0));
  };
  const last = () => String(sent.filter((s) => s.method === 'sendMessage').at(-1)!.body.text);
  const users = async () => pg.query(`select name, tg_id, can_command from bot_users order by name`);

  await say(ME, '안녕');
  assert.match(last(), /처음 한 번만 연결해 주세요[\s\S]*\[텔레그램 연결\]/);
  await say(ME, '조사자 9999');
  assert.match(last(), /이름 또는 PIN이 맞지 않습니다/);
  assert.deepEqual(sent.filter((s) => s.method === 'deleteMessage').map((s) => s.body.message_id), [2]); // PIN 글은 틀려도 지움
  await say(ME, '없는사람 1234');
  assert.match(last(), /이름 또는 PIN이 맞지 않습니다/); // 모르는 이름도 같은 답
  await say(ME, '조사자 1234');
  assert.match(last(), /✅ 조사자님, 연결됐습니다[\s\S]*명령은 관리자만/);
  assert.deepEqual(await users(), [{ name: '조사자', tg_id: String(ME), can_command: false }]);
  assert.equal(asked.length, 0);
  await say(ME, '오늘 현황 알려줘'); // 이제 그냥 대화
  assert.equal(asked.length, 1);
  assert.equal(asked[0].user.name, '조사자');
  assert.equal(((await pg.query(`select count(*)::int as n from bot_messages where text like '%1234%'`))[0] as { n: number }).n, 0); // PIN은 기록 안 됨

  // 관리자는 명령 가능으로 시작
  await say(OTHER, '/login 관리 5555');
  assert.match(last(), /✅ 관리님, 연결됐습니다/);
  assert.ok(!/관리자만/.test(last()));

  // PIN이 바뀌어도 그대로(다시 로그인 안 함)
  await pg.query(`update users set pin_entry = $1 where name = '조사자'`, [await pinEntry('4321')]);
  await say(ME, '현황');
  assert.equal(asked.length, 2);

  // /logout
  await say(ME, '/logout');
  assert.match(last(), /로그아웃했습니다/);
  assert.deepEqual((await users() as { name: string }[]).map((u) => u.name), ['관리']);

  // 웹 [텔레그램 연결] 링크 = /start 토큰 → 입력 없이 연결, 한 번만, 10분
  const TOK = 'a'.repeat(32);
  await pg.query(`select app_bot_link('조사자', $1)`, [TOK]);
  await say(ME, `/start ${TOK}`);
  assert.match(last(), /✅ 조사자님, 연결됐습니다/);
  await say(ME, '/logout');
  await say(ME, `/start ${TOK}`);
  assert.match(last(), /지났거나 이미 쓰였습니다/);
  await pg.query(`select app_bot_link('조사자', $1)`, [TOK]);
  await pg.query(`update bot_link_tokens set created_at = now() - interval '11 minutes'`);
  await say(ME, `/start ${TOK}`);
  assert.match(last(), /지났거나 이미 쓰였습니다/);
  assert.deepEqual((await users() as { name: string }[]).map((u) => u.name), ['관리']);

  // 5번 틀리면 잠김(웹 로그인과 같은 잠금)
  for (let i = 0; i < 5; i++) await say(ME, '조사자 0000');
  await say(ME, '조사자 4321');
  assert.match(last(), /잠시 잠겼습니다/);

  // 단톡방에서는 PIN을 받지 않는다
  await say(ME, '@KsaBot 조사자 4321', { id: -9, type: 'group' });
  assert.match(last(), /1:1 대화방에서 이름과 PIN/);
  assert.deepEqual((await users() as { name: string }[]).map((u) => u.name), ['관리']);
});
