// 12-17 사용자 「이런 알림 한 번만 보내주고 확인 누르면 2번 이상 같은 알림 보내지마」(20261217001300)
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import { makeBotHandler } from '../handler.ts';

const SECRET = 's';
const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, TG_TOKEN: 'tok', TG_SECRET: SECRET, TG_BOT_USERNAME: 'KsaBot' };

test('12-17 같은 문제 알림은 한 번만 + [확인] 버튼', async (t) => {
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ method: String(url).split('/').pop()!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('관리', 'x', true), ('조사', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, can_command) values ('관리', '4001', true), ('조사', '4002', false)`);
  const rep = (who: string) => pg.query(`select app_error_report('러너', $1, '매일 계산', '2026-12-17 계산은 됐지만 확인할 것', '제다: 빈 열 없음')`, [who]);
  await rep('매일 계산 #1');
  await rep('매일 계산 #2'); // 다른 러너 번호여도 같은 문제
  const box = await pg.query(`select chat::text as chat, text, keyboard from bot_outbox`) as { chat: string; text: string; keyboard: unknown }[];
  assert.equal(box.length, 1);
  assert.equal(box[0].chat, '4001');
  const id = ((await pg.query(`select id, count from app_errors`))[0] as { id: string; count: number });
  assert.equal(id.count, 2);
  assert.deepEqual(box[0].keyboard, [[{ text: '확인', callback_data: `e:${id.id}` }]]);

  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, { brain: async () => ({ text: '' }), runCommand: async () => '', defer: (p) => void jobs.push(p), log: () => {} });
  const press = async (from: number) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: JSON.stringify({ update_id: 2, callback_query: { id: 'c', from: { id: from }, data: `e:${id.id}`, message: { message_id: 9, chat: { id: from, type: 'private' }, text: box[0].text } } }) }));
    await Promise.all(jobs.splice(0));
  };
  await press(4002); // 조사자는 못 함
  assert.match(String(sent.at(-1)!.body.text), /관리자만/);
  await press(4001);
  const edit = sent.find((s) => s.method === 'editMessageText')!;
  assert.match(String(edit.body.text), /✅ 관리님이 확인함$/);
  assert.equal(((await pg.query(`select resolved from app_errors`))[0] as { resolved: boolean }).resolved, true);

  await pg.query('delete from bot_outbox');
  await rep('매일 계산 #3'); // 확인한 뒤에도 같은 알림은 다시 안 감
  assert.equal(((await pg.query(`select count(*)::int as n from bot_outbox`))[0] as { n: number }).n, 0);
  await pg.query(`select app_error_report('러너', '', '매일 계산', '2026-12-18 계산은 됐지만 확인할 것', '제다: 빈 열 없음')`); // 다른 날 = 새 문제
  assert.equal(((await pg.query(`select count(*)::int as n from bot_outbox`))[0] as { n: number }).n, 1);
});
