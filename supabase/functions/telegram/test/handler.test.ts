// 12-16 텔레그램 웹훅: secret·/start·모르는 사람·중복·단톡방 부르기(@·/·답장)·확인(예/아니오)·10분 — 텔레그램·Claude는 가짜, DB는 진짜(PGlite)
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import { isNo, isYes, makeBotHandler, type Brain, type BrainOut } from '../handler.ts';

const SECRET = 'hook-secret';
const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, TG_TOKEN: 'tok', TG_SECRET: SECRET,
  TG_BOT_USERNAME: 'KsaBot' };
const ADMIN = 1001, SURV = 1002, STRANGER = 1999, GROUP = -500;

test('12-16 isYes·isNo', () => {
  for (const y of ['예', '네.', 'ㅇㅇ', 'Yes', ' ok ', '확인!']) assert.ok(isYes(y), y);
  for (const n of ['예 그런데 내일로', '네 근데', '아마도', '']) assert.ok(!isYes(n), n);
  for (const n of ['아니오', '아니요', '취소', 'no']) assert.ok(isNo(n), n);
});

test('12-16 telegram handler', async (t) => {
  const sent: { chat: number; text: string; reply?: number }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    assert.ok(u.startsWith('https://api.telegram.org/bottok/'));
    const b = JSON.parse(String(init?.body));
    sent.push({ chat: b.chat_id, text: b.text ?? '', reply: b.reply_parameters?.message_id });
    return Response.json({ ok: true });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', '${ADMIN}', true, true), ('조사자', '${SURV}', true, false)`);

  const brainCalls: Parameters<Brain>[0][] = [];
  let next: BrainOut = { text: '안녕하세요' };
  const ran: [string, string, Record<string, unknown>][] = [];
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, {
    brain: async (c) => (brainCalls.push(c), next),
    runCommand: async (u, tool, args) => (ran.push([u.name, tool, args]), `${tool} 실행함`),
    defer: (p) => void jobs.push(p),
    log: () => {},
  });
  let n = 0;
  const post = async (message: Record<string, unknown>, secret = SECRET) => {
    const res = await h(new Request('https://x.test/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
      body: JSON.stringify({ update_id: 1, message }) }));
    await Promise.all(jobs.splice(0));
    return res.status;
  };
  const dm = (from: number, text: string, id = ++n) => post({ message_id: id, from: { id: from }, chat: { id: from, type: 'private' }, text });
  const grp = (from: number, text: string, extra: Record<string, unknown> = {}) =>
    post({ message_id: ++n, from: { id: from }, chat: { id: GROUP, type: 'supergroup' }, text, ...extra });

  // secret 틀림
  assert.equal(await post({ message_id: 1, from: { id: ADMIN }, chat: { id: ADMIN, type: 'private' }, text: 'x' }, 'nope'), 401);
  assert.equal(sent.length, 0);

  // 12-17: 모르는 사람 1:1 = 로그인 안내만(/start도) — 로그인 자체는 login.test.ts
  await dm(STRANGER, '/start');
  assert.match(sent.at(-1)!.text, /처음 한 번만 연결해 주세요[\s\S]*홍길동 1234/);
  await dm(STRANGER, '안녕');
  assert.match(sent.at(-1)!.text, /처음 한 번만 연결해 주세요/);
  assert.equal(brainCalls.length, 0);

  // 1:1 대화 + 같은 메시지 재전송은 한 번만
  await dm(SURV, '오늘 현황?', 777);
  await dm(SURV, '오늘 현황?', 777);
  assert.equal(brainCalls.length, 1);
  assert.deepEqual(brainCalls[0].user, { name: '조사자', is_admin: false, can_command: false, full_control: false }); // 12-19 full_control 키 추가
  assert.equal(sent.at(-1)!.text, '안녕하세요');
  await dm(SURV, '고마워');
  assert.deepEqual(brainCalls[1].history.map((x) => x.role), ['user', 'assistant']); // 앞 대화 기억

  // 단톡방: 안 부른 글은 무시(기록도 안 함), @·/·봇 글 답장은 답(답장으로)
  const before = sent.length;
  await grp(SURV, '점심 뭐 먹지');
  assert.equal(sent.length, before);
  await grp(SURV, '@KsaBot 오늘 현황');
  assert.equal(brainCalls.at(-1)!.text, '오늘 현황');
  assert.equal(sent.at(-1)!.chat, GROUP);
  assert.equal(sent.at(-1)!.reply, n);
  await grp(SURV, '/어제 계산 됐어?');
  assert.equal(brainCalls.at(-1)!.text, '어제 계산 됐어?');
  await grp(SURV, '그럼 내일은?', { reply_to_message: { from: { id: 9, is_bot: true, username: 'ksabot' } } });
  assert.equal(brainCalls.at(-1)!.text, '그럼 내일은?');
  assert.deepEqual(brainCalls.at(-1)!.history.map((x) => x.text), ['@KsaBot 오늘 현황', '안녕하세요', '/어제 계산 됐어?', '안녕하세요']); // 방·사람마다 기억

  // 명령: pending → "네" → 실행 한 번 → 또 "네"는 실행 안 함
  next = { text: '', pending: { tool: 'compute_request', args: { day: '2026-12-15' }, summary: '12-15 매일 계산 다시' } };
  await dm(ADMIN, '어제 계산 다시 돌려');
  assert.match(sent.at(-1)!.text, /12-15 매일 계산 다시\n실행할까요/);
  await dm(ADMIN, '네');
  assert.deepEqual(ran, [['배준호', 'compute_request', { day: '2026-12-15' }]]);
  assert.equal(sent.at(-1)!.text, 'compute_request 실행함');
  await dm(ADMIN, '네');
  assert.equal(ran.length, 1);
  assert.match(sent.at(-1)!.text, /확인할 명령이 없습니다/);

  // 단톡방 확인: 부르지 않은 "예"도 그 사람 것이면 실행, 다른 사람 "예"는 안 됨, 기다리는 것 없으면 조용히
  await grp(ADMIN, '@KsaBot 어제 계산 다시');
  await grp(SURV, '예');
  assert.equal(ran.length, 1);
  await grp(ADMIN, '예');
  assert.equal(ran.length, 2);
  const quiet = sent.length;
  await grp(ADMIN, '네');
  assert.equal(sent.length, quiet);

  // "아니오" = 취소, 긴 답 = 실행 안 하고 대화로
  await dm(ADMIN, '어제 계산 다시 돌려');
  await dm(ADMIN, '아니요');
  assert.equal(sent.at(-1)!.text, '취소했습니다.');
  await dm(ADMIN, '어제 계산 다시 돌려');
  const calls = brainCalls.length;
  next = { text: '알겠습니다' };
  await dm(ADMIN, '예 그런데 내일로');
  assert.equal(ran.length, 2);
  assert.equal(brainCalls.length, calls + 1);

  // 10분 지난 확인 = 실행 안 함
  next = { text: '', pending: { tool: 'n1_request', args: { day: '2026-12-15' }, summary: 'N1' } };
  await dm(ADMIN, 'N1 올려');
  await pg.query(`update bot_pending set created_at = now() - interval '11 minutes'`);
  await dm(ADMIN, '예');
  assert.equal(ran.length, 2);

  // 글이 아닌 것(1:1 사진)
  await post({ message_id: ++n, from: { id: SURV }, chat: { id: SURV, type: 'private' }, photo: [{}] });
  assert.match(sent.at(-1)!.text, /글로 보내 주세요/);
});
