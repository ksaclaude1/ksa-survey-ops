// 12-16 허가한 단톡방(사용자 「단톡방에 있으면 텔래그램 id 없어도 돼?」 → 「응 그렇게 바꾸고」): 봇이 불린 방을 기억, 관리자가 켠 방에서만
// 등록 안 한 사람 = 손님(질문·/weekly), 명령·/받기·/올리기·/저장은 안 됨. 1:1·안 켠 방은 예전처럼 "등록되지 않은 사용자".
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import { makeBotHandler, type Brain } from '../handler.ts';

const SECRET = 'hook-secret';
const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, TG_TOKEN: 'tok', TG_SECRET: SECRET, TG_BOT_USERNAME: 'KsaBot' };
const STRANGER = 2001, GROUP = -1001234567890;

test('12-16 허가한 단톡방: 손님은 보기만', async (t) => {
  const sent: { chat: number; text: string }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body));
    sent.push({ chat: b.chat_id, text: b.text ?? '' });
    return Response.json({ ok: true, result: { message_id: 950 } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true)`);
  const asked: Parameters<Brain>[0][] = [];
  const ran: string[] = [];
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, {
    brain: async (c) => (asked.push(c), { text: '답' }),
    runCommand: async (_u, tool) => (ran.push(tool), 'ok'),
    cities: async () => [{ id: 3, name: '리야드' }], cands: async () => ({ names: [], videos: [], field: [] }),
    now: () => new Date('2026-12-16T09:00:00Z'), defer: (p) => void jobs.push(p), log: () => {},
  });
  let n = 0;
  const say = async (chat: { id: number; type: string; title?: string }, text: string) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: JSON.stringify({ message: { message_id: ++n, from: { id: STRANGER, first_name: '홍길동' }, chat, text } }) }));
    await Promise.all(jobs.splice(0));
  };
  const group = { id: GROUP, type: 'supergroup', title: '현장팀' };

  await say(group, '/start'); // 방을 기억(아직 안 켬) + 이 방 안내
  assert.match(sent.at(-1)!.text, /텔레그램 ID: 2001[\s\S]*이 단톡방\(현장팀\)은 \[설정\] 「허가한 단톡방」/);
  assert.deepEqual(await pg.query(`select chat_id::text as id, title, enabled from bot_groups`), [{ id: String(GROUP), title: '현장팀', enabled: false }]);
  await say(group, '@KsaBot 오늘 현황');
  assert.match(sent.at(-1)!.text, /아직 연결되지 않았습니다/);
  assert.equal(asked.length, 0);

  // 관리자가 켬(app_bot_groups_set — 관리자만)
  await assert.rejects(pg.query(`select app_bot_groups_set('없는사람', array[$1]::bigint[])`, [GROUP]), /forbidden/);
  const got = (await pg.query(`select app_bot_groups_set('배준호', array[$1]::bigint[]) as v`, [GROUP]))[0] as { v: { enabled: boolean }[] };
  assert.equal(got.v[0].enabled, true);

  await say(group, '@KsaBot 오늘 현황');
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].user, { name: '단톡방 손님 홍길동', is_admin: false, can_command: false, guest: true });
  await say(group, '/받기');
  assert.match(sent.at(-1)!.text, /명령 권한이 없습니다/);
  await say(group, '/iwizard');
  assert.match(sent.at(-1)!.text, /명령 권한이 없습니다/);
  await say(group, '/저장 어제 어제 현황');
  assert.match(sent.at(-1)!.text, /연결한 사람만.*텔레그램 연결/);
  await say(group, '/weekly'); // 위클리는 됨(버튼 글)
  assert.match(sent.at(-1)!.text, /^위클리 캡처/);

  await say({ id: STRANGER, type: 'private' }, '오늘 현황'); // 1:1은 로그인 필요(12-17)
  assert.match(sent.at(-1)!.text, /처음 한 번만 연결해 주세요/);
  await say({ id: -55, type: 'group', title: '다른방' }, '@KsaBot 현황'); // 안 켠 방
  assert.match(sent.at(-1)!.text, /아직 연결되지 않았습니다/);
  assert.equal(asked.length, 1);
});
