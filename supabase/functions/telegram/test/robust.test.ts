// 12-17 점검: AI가 죽어도 사람에게 할 일을 알리고 관리자 기록, pg_cron 깨움(ksa_tick)으로 쌓인 알림 보내기,
// 열린 버튼 글은 다른 질문을 해도 남음, 텔레그램이 잠깐 막혀도(429) 한 번 더 보냄.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import { makeBotHandler, type Brain } from '../handler.ts';

const SECRET = 'hook-secret';
const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, TG_TOKEN: 'tok', TG_SECRET: SECRET, TG_BOT_USERNAME: 'KsaBot' };
const ADMIN = 3001;

test('12-17 텔레그램 점검: AI 실패 안내·알림 깨움·버튼 글 유지·429 다시', async (t) => {
  const sent: { method: string; chat?: number; text: string }[] = [];
  let busy = 1; // 첫 sendMessage 한 번은 429
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    const b = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (method === 'sendMessage' && busy-- > 0) return Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 });
    sent.push({ method, chat: b.chat_id, text: b.text ?? '' });
    return Response.json({ ok: true, result: { message_id: 900 + sent.length } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('관리', 'x', true)`);
  await pg.query(`insert into bot_users (name, tg_id, can_command) values ('관리', $1, true)`, [String(ADMIN)]);
  let brainFails = true;
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, {
    brain: (async () => { if (brainFails) throw new Error('overloaded'); return { text: '답' }; }) as Brain,
    runCommand: async () => 'ok',
    cands: async () => ({ names: ['가'], videos: [], field: [] }),
    now: () => new Date('2026-12-16T09:00:00Z'), defer: (p) => void jobs.push(p), log: () => {},
  });
  let n = 0;
  const post = async (body: unknown) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: JSON.stringify(body) }));
    await Promise.all(jobs.splice(0));
  };
  const say = (text: string) => post({ message: { message_id: ++n, from: { id: ADMIN }, chat: { id: ADMIN, type: 'private' }, text } });

  // AI가 죽음 → AI 없는 명령 안내 + 관리자 문제 기록(429였던 첫 보내기는 한 번 더 해서 감)
  await say('오늘 현황 어때?');
  assert.ok(sent.some((s) => s.method === 'sendChatAction'));
  assert.match(sent.at(-1)!.text, /AI가 지금 답하지 못합니다[\s\S]*AI 없이 바로 됩니다/);
  assert.match(((await pg.query(`select place, detail from app_errors`))[0] as { detail: string }).detail, /overloaded/);

  // 버튼 글을 연 뒤 다른 질문을 해도 버튼은 살아 있다 → "취소"로 닫힘
  brainFails = false;
  await say('/iwizard');
  assert.match(sent.at(-1)!.text, /^iWizard 업로드 요청/);
  await say('어제 계산 됐어?');
  assert.ok(await pg.query(`select 1 from bot_pending where chat = $1`, [`${ADMIN}:${ADMIN}`]).then((r) => r.length === 1));
  await say('취소');
  assert.equal(sent.at(-2)!.method, 'editMessageText');
  assert.equal(sent.at(-1)!.text, '취소했습니다.');

  // pg_cron 깨움: 쌓인 알림을 보내고 보낸 것만 지운다(비밀값 틀리면 401)
  const before = sent.length;
  await pg.query(`delete from bot_outbox`);
  await pg.query(`insert into bot_outbox (chat, text) values ($1, '밤 알림')`, [ADMIN]);
  const bad = await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'nope' }, body: '{"ksa_tick":true}' }));
  assert.equal(bad.status, 401);
  await post({ ksa_tick: true });
  assert.deepEqual(sent.slice(before).filter((s) => s.method !== 'setMyCommands').map((s) => s.text), ['밤 알림']);
  assert.equal(sent.slice(before).filter((s) => s.method === 'setMyCommands').length, 1); // 12-17 / 메뉴는 켜진 뒤 한 번
  await post({ ksa_tick: true });
  assert.equal(sent.slice(before).filter((s) => s.method === 'setMyCommands').length, 1);
  assert.equal(((await pg.query(`select count(*)::int as n from bot_outbox`))[0] as { n: number }).n, 0);
});
