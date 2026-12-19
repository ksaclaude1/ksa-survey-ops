// 12-19 비서 전체 권한 확인 흐름: 미리보기 → [실행]/[취소] 버튼, 권한 문(full_control + 1:1), 못 하는 일 안내 글.
// 텔레그램·Claude는 가짜, DB는 진짜(PGlite). 종류 'db' 가짜 ops(execute 호출 수를 센다)를 registry에 db_change로 등록.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg, type Pg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import { makeDb } from '../../upload-session/db.ts';
import { HttpError } from '../../upload-session/errors.ts';
import { EXECUTOR, makeBrain, type BrainFull } from '../brain.ts';
import { makeBotHandler, type BotUser } from '../handler.ts';
import { makeFull, PartialFailure, renderPreview, type FullTool, type Preview } from '../full/confirm.ts';

const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, TG_TOKEN: 'tok', TG_SECRET: 's', TG_BOT_USERNAME: 'KsaBot' };
const ADMIN = 1001, SURV = 1002;
const admin: BotUser = { name: '배준호', is_admin: true, can_command: true, full_control: true };
const PREVIEW: Preview = { kind: 'db', summary: 'users 1행 수정', detail: { x: 1 }, preview: { n: 1 }, text: '- 배준호 → 이름 변경', undoable: true };

function setup() {
  const calls = { exec: 0, undo: 0, preview: 0 };
  let previewFail = 0;
  const registry: Record<string, FullTool> = {
    db_change: {
      def: { name: 'db_change', description: 'DB 바꾸기(시험)', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
      change: {
        async preview() {
          calls.preview++;
          if (previewFail-- > 0) throw new HttpError(400, 'bad_ops', 'where가 없습니다');
          return PREVIEW;
        },
        async execute(_u, c) { calls.exec++; return `바꿨습니다(#${c.id})`; },
        async undo(_u, c) { calls.undo++; return { ...PREVIEW, kind: 'undo', summary: '되돌리기', detail: { target: c.id } }; },
      },
    },
  };
  return { calls, registry, failNext: (n: number) => { previewFail = n; } };
}

async function seed(pg: Pg) {
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', '${ADMIN}', true, true), ('조사자', '${SURV}', true, true)`);
  await pg.query(`insert into bot_full_control (tg_id, name) values ('${ADMIN}', '배준호') on conflict do nothing`);
}

type Sent = { method: string; body: any };
async function rig(t: { after(fn: () => unknown): void }) {
  const sent: Sent[] = [];
  let mid = 100;
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    const body = JSON.parse(String(init?.body));
    sent.push({ method, body });
    return Response.json({ ok: true, result: { message_id: method === 'sendMessage' ? ++mid : 0 } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await seed(pg);
  const db = makeDb(env as never, pg.fetch, () => {});
  const s = setup();
  const full = makeFull(db, s.registry, () => {});
  const jobs: Promise<unknown>[] = [];
  let brainOut = async (c: { user: BotUser; chat: number; tg: string }) => ({ text: '', change: await full.preview(c.user, 'db_change', {}, c.chat, c.tg) });
  const h = makeBotHandler(env, pg.fetch, { brain: (c) => brainOut(c), full, runCommand: async () => '구 명령', defer: (p) => void jobs.push(p), log: () => {} });
  let n = 0;
  const hit = async (update: Record<string, unknown>) => {
    await h(new Request('https://x.test/t', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 's' }, body: JSON.stringify({ update_id: 1, ...update }) }));
    await Promise.all(jobs.splice(0));
  };
  const dm = (from: number, text: string) => hit({ message: { message_id: ++n, from: { id: from }, chat: { id: from, type: 'private' }, text } });
  const click = (from: number, data: string, msg: number, chat = ADMIN) =>
    hit({ callback_query: { id: `cb${++n}`, from: { id: from }, message: { message_id: msg, chat: { id: chat, type: 'private' }, text: 'x' }, data } });
  const buttons = () => sent.filter((x) => x.method === 'sendMessage' && x.body.reply_markup?.inline_keyboard?.length).at(-1)!;
  const changes = async () => (await pg.query(`select id::int, status, result from bot_changes order by id`)) as { id: number; status: string; result: string | null }[];
  const answers = () => sent.filter((x) => x.method === 'answerCallbackQuery').map((x) => x.body.text);
  return { pg, s, full, sent, dm, click, buttons, changes, answers, setBrain: (f: typeof brainOut) => { brainOut = f; }, env };
}

test('미리보기 성공 → 버튼 글(실행·취소), 아직 execute 0번', async (t) => {
  const r = await rig(t);
  await r.dm(ADMIN, '이름 바꿔줘');
  const b = r.buttons();
  assert.deepEqual(b.body.reply_markup.inline_keyboard[0].map((k: any) => k.text), ['실행', '취소']);
  const rows = await r.changes();
  assert.equal(rows.length, 1);
  assert.deepEqual(b.body.reply_markup.inline_keyboard[0].map((k: any) => k.callback_data), [`c:go:${rows[0].id}`, `c:no:${rows[0].id}`]);
  assert.match(b.body.text, /users 1행 수정[\s\S]*되돌리기: 됨$/);
  assert.equal(rows[0].status, 'previewed');
  assert.equal(r.s.calls.exec, 0);
  const msg = ((await r.pg.query(`select msg from bot_changes`)) as { msg: number }[])[0].msg;
  assert.equal(msg, 101); // 버튼 글 번호를 기억(set_msg)
});

test('12-20 미리보기가 있으면 비서 글은 안 나가고 버튼 글만 나간다(「했다」 거짓말 막기)', async (t) => {
  const r = await rig(t);
  r.setBrain(async (c) => ({ text: 'Drive 휴지통 보내기 1개 했습니다', change: await r.full.preview(c.user, 'db_change', {}, c.chat, c.tg) }));
  await r.dm(ADMIN, '지워 줘');
  const texts = r.sent.filter((x) => x.method === 'sendMessage').map((x) => String(x.body.text));
  assert.equal(texts.length, 1, '보낸 글은 버튼 글 하나');
  assert.ok(!texts.some((x) => /했습니다/.test(x)), texts.join('|'));
  assert.match(texts[0], /users 1행 수정/);
  // 대화 기록에는 코드가 만든 미리보기(아직 실행 안 됨 표시)가 있고 모델 글은 없다
  const saved = ((await r.pg.query(`select text from bot_messages order by id`)) as { text: string }[]).map((x) => x.text);
  assert.ok(saved.some((x) => x.startsWith('[미리보기 — 아직 실행 안 됨, [실행]을 눌러야 바뀜]') && /users 1행 수정/.test(x)), saved.join('|'));
  assert.ok(!saved.some((x) => /했습니다/.test(x)), saved.join('|'));
  assert.ok(r.buttons().body.reply_markup.inline_keyboard[0].length === 2);
  assert.equal(r.s.calls.exec, 0);
});

test('[실행] → execute 1번, 버튼 글이 결과로 바뀜, status executed', async (t) => {
  const r = await rig(t);
  await r.dm(ADMIN, '바꿔');
  const id = (await r.changes())[0].id;
  await r.click(ADMIN, `c:go:${id}`, 101);
  assert.equal(r.s.calls.exec, 1);
  const edit = r.sent.filter((x) => x.method === 'editMessageText').at(-1)!;
  assert.equal(edit.body.text, `바꿨습니다(#${id}) (기록 #${id})`); // 기록 번호가 글에 있어야 모델이 change_undo에 쓴다
  const saved = (await r.pg.query(`select text from bot_messages order by id desc limit 1`)) as { text: string }[];
  assert.match(saved[0].text, new RegExp(`기록 #${id}`)); // 대화 기록에도 남는다
  assert.deepEqual(edit.body.reply_markup.inline_keyboard, []);
  assert.equal((await r.changes())[0].status, 'executed');
});

test('[실행] 두 번 → execute 1번, 두 번째 답 「이미 처리했습니다」', async (t) => {
  const r = await rig(t);
  await r.dm(ADMIN, '바꿔');
  const id = (await r.changes())[0].id;
  await r.click(ADMIN, `c:go:${id}`, 101);
  await r.click(ADMIN, `c:go:${id}`, 101);
  assert.equal(r.s.calls.exec, 1);
  assert.equal(r.answers().at(-1), '이미 처리했습니다');
  // 동시에 눌러도 한 번
  await r.dm(ADMIN, '또 바꿔');
  const id2 = (await r.changes())[1].id;
  const u = { ...admin };
  await Promise.all([r.full.execute(u, id2, String(ADMIN)), r.full.execute(u, id2, String(ADMIN))]);
  assert.equal(r.s.calls.exec, 2);
});

test('다른 사람이 [실행] → 「권한이 없습니다」, execute 0번', async (t) => {
  const r = await rig(t);
  await r.dm(ADMIN, '바꿔');
  const id = (await r.changes())[0].id;
  await r.click(SURV, `c:go:${id}`, 101, SURV);
  assert.equal(r.answers().at(-1), '권한이 없습니다');
  assert.equal(r.s.calls.exec, 0);
  assert.equal((await r.changes())[0].status, 'previewed'); // 막힌 시도는 상태를 안 바꿈
});

test('글자 「예」로는 실행 안 됨', async (t) => {
  const r = await rig(t);
  await r.dm(ADMIN, '바꿔');
  await r.dm(ADMIN, '예');
  assert.equal(r.s.calls.exec, 0);
  assert.equal((await r.changes())[0].status, 'previewed');
});

test('[취소] → status cancelled, 버튼 글 「취소했습니다」', async (t) => {
  const r = await rig(t);
  await r.dm(ADMIN, '바꿔');
  const id = (await r.changes())[0].id;
  await r.click(ADMIN, `c:no:${id}`, 101);
  assert.equal((await r.changes())[0].status, 'cancelled');
  assert.equal(r.sent.filter((x) => x.method === 'editMessageText').at(-1)!.body.text, '취소했습니다.');
  await r.click(ADMIN, `c:go:${id}`, 101); // 취소한 것은 실행 안 됨
  assert.equal(r.s.calls.exec, 0);
});

test('10분 지난 [실행] = 안내만, 실행 안 됨', async (t) => {
  const r = await rig(t);
  await r.dm(ADMIN, '바꿔');
  await r.pg.query(`update bot_changes set created_at = now() - interval '11 minutes'`);
  await r.click(ADMIN, `c:go:${(await r.changes())[0].id}`, 101);
  assert.equal(r.s.calls.exec, 0);
  assert.match(r.sent.filter((x) => x.method === 'editMessageText').at(-1)!.body.text, /10분이 지나 취소/);
});

test('실행 중 던지면 failed + 「실패: … · 바뀐 것 없음」', async (t) => {
  const r = await rig(t);
  r.s.registry.db_change.change!.execute = async () => { throw new HttpError(500, 'bad_ops', '제약 위반'); };
  await r.dm(ADMIN, '바꿔');
  await r.click(ADMIN, `c:go:${(await r.changes())[0].id}`, 101);
  const c = (await r.changes())[0];
  assert.equal(c.status, 'failed');
  assert.match(r.sent.filter((x) => x.method === 'editMessageText').at(-1)!.body.text, /^실패: .*제약 위반 · 바뀐 것 없음$/);
});

test('PartialFailure = 「실패: 이유 · 그 글」, 기록 저장이 실패해도 실행됨은 실패로 알리지 않는다', async (t) => {
  const r = await rig(t);
  r.s.registry.db_change.change!.execute = async () => { throw new PartialFailure('일부 되돌림: 2개 되돌림, 1개 못 되돌림'); };
  await r.dm(ADMIN, '바꿔');
  await r.click(ADMIN, `c:go:${(await r.changes())[0].id}`, 101);
  const text = r.sent.filter((x) => x.method === 'editMessageText').at(-1)!.body.text as string;
  assert.match(text, /^실패: .* · 일부 되돌림: 2개 되돌림, 1개 못 되돌림$/);
  assert.ok(!text.includes('바뀐 것 없음'));
  assert.equal((await r.changes())[0].status, 'failed');

  // 성공 뒤 finish가 안 되는 경우: 바뀐 것은 그대로 → 「실행됨, 기록 저장 실패」
  const s = setup();
  const rpc = async (fn: string) => {
    if (fn === 'bot_change_take') return { status: 'ok', change: { id: 5, kind: 'db', who: '배준호', tg_id: '1', chat: 1, detail: { _tool: 'db_change' }, preview: {} } };
    throw new Error('db down');
  };
  const f = makeFull({ rpc } as never, s.registry, () => {});
  const out = await f.execute(admin, 5, '1');
  assert.match(out, /실행됨, 기록 저장 실패 #5/);
  assert.ok(!out.startsWith('실패'));
  assert.equal(s.calls.exec, 1);
});

test('긴 미리보기는 3900자 안', () => {
  const one = renderPreview({ ...PREVIEW, text: '가'.repeat(10000) });
  assert.ok(one.length <= 3900 && one.includes('…'), String(one.length));
  assert.match(one, /되돌리기: 됨$/);
  const many = renderPreview({ ...PREVIEW, undoable: false, text: Array.from({ length: 500 }, (_, i) => `- 행 ${i} ${'값'.repeat(20)}`).join('\n') });
  assert.ok(many.length <= 3900);
  const m = /…외 (\d+)개/.exec(many);
  assert.ok(m, many.slice(-80));
  const shown = many.split('\n').filter((l) => l.startsWith('- 행')).length;
  assert.equal(shown + Number(m![1]), 500); // 개수는 그대로
  assert.match(many, /되돌리기: 안 됨$/);
  // 12-19 최종 리뷰 M4: 요약(모델이 준 이유가 들어감)이 아주 길어도 끝줄 「되돌리기」는 남는다
  const longHead = renderPreview({ ...PREVIEW, summary: '이유'.repeat(5000), text: '가'.repeat(10000) });
  assert.ok(longHead.length <= 3900, String(longHead.length));
  assert.match(longHead, /되돌리기: 됨$/);
});

test('change_undo는 대상 kind의 undo 미리보기를 만든다', async (t) => {
  const r = await rig(t);
  await r.dm(ADMIN, '바꿔');
  const id = (await r.changes())[0].id;
  await assert.rejects(r.full.preview(admin, 'change_undo', { change_id: id }, ADMIN, String(ADMIN)), /bad_ops/); // 아직 실행 전
  await r.click(ADMIN, `c:go:${id}`, 101);
  const u = await r.full.preview(admin, 'change_undo', { change_id: id }, ADMIN, String(ADMIN));
  assert.equal(r.s.calls.undo, 1);
  assert.match(u.text, /^되돌리기/);
  const rows = (await r.pg.query(`select kind, undo_of::int from bot_changes where id = ${u.id}`)) as { kind: string; undo_of: number }[];
  assert.deepEqual(rows[0], { kind: 'undo', undo_of: id });
  assert.equal(await r.full.execute(admin, u.id, String(ADMIN)), `바꿨습니다(#${u.id}) (기록 #${u.id})`);
  assert.equal((await r.changes()).find((c) => c.id === id)!.status, 'undone'); // 원래 기록이 되돌림 처리
  await assert.rejects(r.full.preview(admin, 'change_undo', { change_id: 99999 }, ADMIN, String(ADMIN)), /not_found/);
});

// ---- 두뇌(brain) ----
function anthropic(replies: unknown[]) {
  const bodies: any[] = [];
  const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const rep = replies.shift();
    assert.ok(rep, '응답이 더 필요함');
    return Response.json({ id: 'm', type: 'message', role: 'assistant', model: EXECUTOR, usage: { input_tokens: 1, output_tokens: 1 }, stop_sequence: null, ...rep as object });
  };
  return { fetchFn, bodies };
}
const say = (t: string) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
const use = (name: string, input: object, id = 'tu1') => ({ content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' });
const noRead = async () => ({});

test('전체 권한 도구는 full_control + 1:1에서만', async () => {
  const s = setup();
  const f = makeFull({ rpc: async () => { throw new Error('안 씀'); } } as never, s.registry, () => {});
  const bf: BrainFull = { tools: f.tools(), isChange: f.isChange, read: f.read, preview: f.preview };
  const names = async (user: BotUser, priv: boolean) => {
    const a = anthropic([say('네')]);
    await makeBrain('k', a.fetchFn as never, noRead, () => {}, undefined, bf)({ user, history: [], text: '안녕', private: priv, chat: 1, tg: '1' });
    return { tools: a.bodies[0].tools.map((x: any) => x.name) as string[], system: a.bodies[0].system as string };
  };
  const on = await names(admin, true);
  assert.ok(on.tools.includes('db_change') && on.tools.includes('change_undo'));
  assert.match(on.system, /submission_delete/);
  assert.match(on.system, /video_delete/); // 12-20 영상조사DB 삭제
  assert.match(on.system, /\[실행\]을 눌러야 바뀐다/); // 12-20 「했다」 거짓말 막기
  assert.match(on.system, /기록 #번호/);
  assert.ok(!(await names(admin, false)).tools.includes('db_change')); // 단톡방
  const off = await names({ ...admin, full_control: false }, true); // 전체 권한 아님
  assert.ok(!off.tools.includes('db_change') && !off.tools.includes('change_undo'));
  // system 글: 없는 기능(웹·업로더 안내) 대신 관리자에게 부탁
  assert.ok(!off.system.includes('웹이나 업로더에서 하라'));
  assert.match(off.system, /관리자\(배준호\)에게 부탁/);
});

test('미리보기 실패는 모델에게 오류로 돌아가고 다시 부를 수 있다', async () => {
  const s = setup();
  s.failNext(1);
  const f = makeFull({ rpc: async (fn: string) => (fn === 'bot_change_create' ? 7 : null) } as never, s.registry, () => {});
  const bf: BrainFull = { tools: f.tools(), isChange: f.isChange, read: f.read, preview: f.preview };
  const a = anthropic([use('db_change', {}), use('db_change', {}, 'tu2')]);
  const out = await makeBrain('k', a.fetchFn as never, noRead, () => {}, undefined, bf)({ user: admin, history: [], text: '바꿔', private: true, chat: 1, tg: '1' });
  assert.equal(a.bodies.length, 2); // 오류를 보고 한 번 더 불렀다
  const tr = a.bodies[1].messages.at(-1).content[0];
  assert.equal(tr.is_error, true);
  assert.match(tr.content, /where가 없습니다/); // HttpError 이유가 모델에게 간다
  assert.equal(out.change?.id, 7);
  assert.match(out.change!.text, /users 1행 수정/);
  assert.equal(s.calls.preview, 2);
});
