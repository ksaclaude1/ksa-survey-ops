// 12-16 텔레그램 버튼으로 날짜·조사자 고르기(iWizard·ETC 병합) — 요청한 사람만, [요청]은 한 번만. 텔레그램·Claude는 가짜, DB는 진짜(PGlite)
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import { makeBotHandler, type BrainOut } from '../handler.ts';

const SECRET = 'hook-secret';
const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, TG_TOKEN: 'tok', TG_SECRET: SECRET,
  TG_BOT_USERNAME: 'KsaBot' };
const ADMIN = 1001, SURV = 1002, GROUP = -500;

test('12-16 버튼으로 날짜·조사자 고르기: iWizard·ETC 병합, 요청한 사람만, [요청]은 한 번만', async (t) => {
  const calls: { method: string; body: any }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    calls.push({ method, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: { message_id: 900 } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', '${ADMIN}', true, true), ('조사자', '${SURV}', true, false)`);
  const CANDS: Record<string, { names: string[]; videos: string[]; field: string[] }> = {
    '2026-12-16': { names: ['가', '나', '현장이'], videos: ['영상이'], field: ['현장이'] },
    '2026-12-15': { names: ['다'], videos: [], field: [] },
  };
  let next: BrainOut = { text: '', pending: { tool: 'iwizard_request', args: { day: '2026-12-16' }, summary: '' } };
  const ran: [string, Record<string, unknown>][] = [];
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, {
    brain: async () => next,
    runCommand: async (_u, tool, args) => (ran.push([tool, args]), `${tool} 등록함`),
    cands: async (_u, day) => CANDS[day] ?? { names: [], videos: [], field: [] },
    now: () => new Date('2026-12-16T09:00:00Z'),
    defer: (p) => void jobs.push(p),
    log: () => {},
  });
  const send = async (update: Record<string, unknown>) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: JSON.stringify(update) }));
    await Promise.all(jobs.splice(0));
  };
  let n = 0;
  const say = (from: number, text: string) => send({ message: { message_id: ++n, from: { id: from }, chat: { id: GROUP, type: 'group' }, text } });
  const press = (from: number, data: string) =>
    send({ callback_query: { id: `cb${++n}`, from: { id: from }, data, message: { message_id: 900, chat: { id: GROUP, type: 'group' } } } });
  const lastEdit = () => calls.filter((c) => c.method === 'editMessageText').at(-1)!.body;
  const lastAnswer = () => calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!.body;
  const lastButtons = () => calls.filter((c) => c.method === 'sendMessage' && c.body.reply_markup).at(-1)!.body;
  const labels = (kb: any[][]) => kb.flat().map((b) => b.text);

  await say(ADMIN, '@KsaBot iwizard 올려줘');
  assert.deepEqual(labels(lastButtons().reply_markup.inline_keyboard),
    ['◀ 전날', '2026-12-16', '✅ 가', '✅ 나', '⬜ 현장이(현장)', '⬜ 영상이(영상)', '요청', '취소']); // 오늘이라 ▶ 없음, 업로더 창과 같은 기본 체크
  await press(SURV, 'k:t0'); // 다른 사람은 못 고름
  assert.match(lastAnswer().text, /요청한 사람만/);
  await press(ADMIN, 'k:t0'); // 가 빼기
  await press(ADMIN, 'k:t3'); // 영상이 넣기
  assert.match(lastEdit().text, /고른 사람: 나, 영상이\(영상\)/);
  await press(ADMIN, 'k:d-'); // 전날 = 그날 후보로 다시
  assert.deepEqual(labels(lastEdit().reply_markup.inline_keyboard), ['◀ 전날', '2026-12-15', '다음날 ▶', '✅ 다', '요청', '취소']);
  await press(ADMIN, 'k:d+');
  await press(ADMIN, 'k:t0');
  await press(ADMIN, 'k:t1');
  await press(ADMIN, 'k:go'); // 아무도 안 골랐으면 안 됨
  assert.match(lastAnswer().text, /한 명 이상/);
  assert.equal(ran.length, 0);
  await press(ADMIN, 'k:t2'); // 현장이
  await press(ADMIN, 'k:go');
  assert.deepEqual(ran.map(([tool, a]) => [tool, a.day, a.names, a.videos]), [['iwizard_request', '2026-12-16', ['현장이'], []]]);
  assert.equal(lastEdit().text, 'iwizard_request 등록함');
  assert.deepEqual(lastEdit().reply_markup.inline_keyboard, []); // 버튼 닫힘
  await press(ADMIN, 'k:go'); // 두 번째는 실행 안 함
  assert.equal(ran.length, 1);

  // 모델이 이름을 말했으면 그 사람만 미리 체크, 글로 "취소"해도 버튼 글이 닫힌다
  next = { text: '', pending: { tool: 'iwizard_request', args: { day: '2026-12-16', names: ['나'] }, summary: '' } };
  await say(ADMIN, '@KsaBot 나만 올려');
  assert.match(lastButtons().text, /고른 사람: 나$/);
  await say(ADMIN, '취소');
  assert.equal(lastEdit().text, '취소했습니다.');
  assert.equal(ran.length, 1);

  // ETC 병합 = 날짜만(앞날이면 오늘로), 그날 올린 사람 보여 줌
  next = { text: '', pending: { tool: 'etc_merge_request', args: { day: '2026-12-20' }, summary: '' } };
  await say(ADMIN, '@KsaBot 병합해줘');
  assert.match(lastButtons().text, /2026-12-16 조사DB 올린 사람: 가, 나, 현장이/);
  await press(ADMIN, 'k:d-');
  await press(ADMIN, 'k:go');
  assert.equal(ran.at(-1)![0], 'etc_merge_request');
  assert.equal(ran.at(-1)![1].day, '2026-12-15');
});

test('12-16 /weekly: 명령 권한 없는 조사자도 — 날짜·도시·메인도로/골목길 고르고 [보내기]', async (t) => {
  const calls: { method: string; body: any }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: String(url).split('/').pop()!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: { message_id: 902 } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('조사자', '${SURV}', true, false)`);
  const ran: [string, Record<string, unknown>, number | undefined][] = [];
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, {
    brain: async () => ({ text: '' }),
    runCommand: async (_u, tool, args, chat) => (ran.push([tool, args, chat]), '📸 맡겼습니다'),
    cities: async () => [{ id: 3, name: '리야드' }, { id: 7, name: '제다' }],
    now: () => new Date('2026-12-16T09:00:00Z'),
    defer: (p) => void jobs.push(p),
    log: () => {},
  });
  const send = async (update: Record<string, unknown>) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: JSON.stringify(update) }));
    await Promise.all(jobs.splice(0));
  };
  const press = (data: string) => send({ callback_query: { id: 'c', from: { id: SURV }, data, message: { message_id: 902, chat: { id: SURV, type: 'private' } } } });
  const labels = (kb: any[][]) => kb.flat().map((b) => b.text);
  await send({ message: { message_id: 1, from: { id: SURV }, chat: { id: SURV, type: 'private' }, text: '/위클리' } });
  const open = calls.find((c) => c.body.reply_markup)!.body;
  assert.deepEqual(labels(open.reply_markup.inline_keyboard), ['◀ 전날', '2026-12-16', '🔘 리야드', '⚪ 제다', '✅ 메인도로', '⬜ 골목길', '보내기', '취소']);
  await press('k:c7');
  await press('k:ralley');
  await press('k:d-');
  const last = calls.filter((c) => c.method === 'editMessageText').at(-1)!.body;
  assert.match(last.text, /2026-12-15 · 제다 · 메인도로·골목길$/);
  await press('k:rmain');
  await press('k:ralley');
  await press('k:go'); // 종류를 다 빼면 안 됨
  assert.match(calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!.body.text, /고르세요/);
  await press('k:rmain');
  await press('k:go');
  assert.deepEqual(ran.map(([tool, a, chat]) => [tool, a.day, a.city, a.tabs, chat]), [['weekly_shot', '2026-12-15', 7, ['main'], SURV]]);
});

test('12-16 /받기: 무엇·날짜·받을 PC(관리자만 여럿)·위클리 도시, /받기 D:\\폴더', async (t) => {
  const calls: { method: string; body: any }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: String(url).split('/').pop()!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: { message_id: 903 } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', '${ADMIN}', true, true), ('조사자', '${SURV}', true, false)`);
  const ran: [string, Record<string, unknown>][] = [];
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, {
    brain: async () => ({ text: '' }),
    runCommand: async (_u, tool, args) => (ran.push([tool, args]), '📥 요청함'),
    cities: async () => [{ id: 3, name: '리야드' }],
    pcPeople: async () => ['김관리', '조사자'],
    now: () => new Date('2026-12-16T09:00:00Z'),
    defer: (p) => void jobs.push(p),
    log: () => {},
  });
  const send = async (update: Record<string, unknown>) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: JSON.stringify(update) }));
    await Promise.all(jobs.splice(0));
  };
  const say = (from: number, text: string) => send({ message: { message_id: 5, from: { id: from }, chat: { id: from, type: 'private' }, text } });
  const press = (from: number, data: string) => send({ callback_query: { id: 'c', from: { id: from }, data, message: { message_id: 903, chat: { id: from, type: 'private' } } } });
  const labels = (kb: any[][]) => kb.flat().map((b) => b.text);
  const last = () => calls.filter((c) => c.body.reply_markup).at(-1)!.body;

  await say(SURV, '/받기'); // 조사자 = 내 PC만(PC 고르는 줄 없음)
  assert.deepEqual(labels(last().reply_markup.inline_keyboard), ['◀ 전날', '2026-12-16', '🔘 ETC 병합본', '⚪ 통제정보', '⚪ iWizard SHP', '⚪ 위클리 캡처', '받기', '취소']);
  assert.match(last().text, /2026-12-16 · ETC 병합본 → 조사자 PC\n폴더: 업로더 「받는 곳」$/);
  await press(SURV, 'k:go');
  assert.deepEqual([ran[0][0], ran[0][1].kind, ran[0][1].target, ran[0][1].folder], ['pc_get', 'etc', '조사자', null]);

  await say(ADMIN, '/받기 D:\\보고서'); // 관리자 = 다른 PC도, 폴더 지정
  assert.deepEqual(labels(last().reply_markup.inline_keyboard).slice(6, 9), ['🖥 배준호', '⚪ 김관리', '⚪ 조사자']);
  assert.match(last().text, /폴더: D:\\보고서$/);
  await press(ADMIN, 'k:kweekly');
  await press(ADMIN, 'k:p2');
  const edit = calls.filter((c) => c.method === 'editMessageText').at(-1)!.body;
  assert.match(edit.text, /위클리 캡처\(리야드 · 메인도로\) → 조사자 PC/);
  await press(ADMIN, 'k:go');
  assert.deepEqual([ran[1][1].kind, ran[1][1].target, ran[1][1].folder, ran[1][1].city, ran[1][1].tabs], ['weekly', '조사자', 'D:\\보고서', 3, ['main']]);
});

test('12-16 /올리기: 날짜만(14일 안), 본인 PC', async (t) => {
  const calls: { method: string; body: any }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: String(url).split('/').pop()!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: { message_id: 904 } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('조사자', '${SURV}', true, false)`);
  const ran: [string, Record<string, unknown>][] = [];
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, {
    brain: async () => ({ text: '' }), runCommand: async (_u, tool, args) => (ran.push([tool, args]), '📤 요청함'),
    cities: async () => [], now: () => new Date('2026-12-16T09:00:00Z'), defer: (p) => void jobs.push(p), log: () => {},
  });
  const send = async (update: Record<string, unknown>) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET }, body: JSON.stringify(update) }));
    await Promise.all(jobs.splice(0));
  };
  const press = (data: string) => send({ callback_query: { id: 'c', from: { id: SURV }, data, message: { message_id: 904, chat: { id: SURV, type: 'private' } } } });
  await send({ message: { message_id: 1, from: { id: SURV }, chat: { id: SURV, type: 'private' }, text: '/올리기' } });
  const open = calls.find((c) => c.body.reply_markup)!.body;
  assert.match(open.text, /^조사DB 올리기 — [\s\S]*2026-12-16 · 조사자 PC$/);
  assert.deepEqual(open.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['◀ 전날', '2026-12-16', '올리기', '취소']);
  for (let i = 0; i < 20; i++) await press('k:d-'); // 14일 전까지만
  assert.match(calls.filter((c) => c.method === 'editMessageText').at(-1)!.body.text, /2026-12-02 · 조사자 PC$/);
  await press('k:go');
  assert.deepEqual(ran.map(([tool, a]) => [tool, a.day, a.target]), [['pc_upload', '2026-12-02', '조사자']]);
});

test('12-16 /명령: 기본(/iwizard·/n1 — AI 없이 버튼), 저장·목록·삭제·실행, 알림 방 넘김, 없는 /글은 그냥 질문', async (t) => {
  const calls: { method: string; body: any }[] = [];
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: String(url).split('/').pop()!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: { message_id: 901 } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', '${ADMIN}', true, true), ('조사자', '${SURV}', true, false)`);
  const asked: string[] = [];
  const ran: [string, Record<string, unknown>, number | undefined][] = [];
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(env, pg.fetch, {
    brain: async (c) => (asked.push(c.text), { text: '답' }),
    runCommand: async (_u, tool, args, chat) => (ran.push([tool, args, chat]), '등록함'),
    cands: async () => ({ names: ['가'], videos: [], field: [] }),
    now: () => new Date('2026-12-16T09:00:00Z'),
    defer: (p) => void jobs.push(p),
    log: () => {},
  });
  let n = 0;
  const say = async (from: number, text: string) => {
    await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET },
      body: JSON.stringify({ message: { message_id: ++n, from: { id: from }, chat: { id: from, type: 'private' }, text } }) }));
    await Promise.all(jobs.splice(0));
  };
  const lastText = () => calls.filter((c) => c.method === 'sendMessage').at(-1)!.body.text as string;

  await say(ADMIN, '/iwizard');
  assert.match(lastText(), /^iWizard 업로드 요청/);
  assert.deepEqual(asked, []); // AI 안 씀
  await say(ADMIN, '/n1');
  assert.match(lastText(), /^N1 업로드 요청 — 날짜를 고르고 \[요청\]\n2026-12-16$/);
  await h(new Request('https://x.test/', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify({ callback_query: { id: 'c1', from: { id: ADMIN }, data: 'k:go', message: { message_id: 901, chat: { id: ADMIN, type: 'private' } } } }) }));
  await Promise.all(jobs.splice(0));
  assert.deepEqual([ran[0][0], ran[0][1].day, ran[0][2]], ['n1_request', '2026-12-16', ADMIN]); // 알림 받을 방도 넘김
  await say(SURV, '/iwizard');
  assert.match(lastText(), /명령 권한이 없습니다/);

  await say(ADMIN, '/저장 어제 어제 계산 결과 알려줘');
  assert.equal(lastText(), '저장했습니다: /어제 → 어제 계산 결과 알려줘');
  await say(ADMIN, '/저장 올려 /iwizard');
  await say(ADMIN, '/저장 iwizard 덮어쓰기');
  assert.match(lastText(), /^형식:/); // 기본 명령 이름은 못 씀
  await say(ADMIN, '/어제 실패도');
  assert.deepEqual(asked, ['어제 계산 결과 알려줘 실패도']);
  await say(ADMIN, '/올려');
  assert.match(lastText(), /^iWizard 업로드 요청/);
  await say(ADMIN, '/도움말');
  assert.match(lastText(), /\/iwizard — [\s\S]*내가 저장한 명령:\n\/어제 — 어제 계산 결과 알려줘\n\/올려 — \/iwizard$/);
  await say(SURV, '/어제'); // 저장은 사람마다
  assert.equal(asked.at(-1), '어제');
  await say(ADMIN, '/삭제 어제');
  assert.equal(lastText(), '지웠습니다: /어제');
  await say(ADMIN, '/어제 계산 됐어?'); // 저장 없는 /글 = 그냥 질문
  assert.equal(asked.at(-1), '어제 계산 됐어?');
  await say(ADMIN, '/status');
  assert.equal(asked.at(-1), '오늘 현황 정리해줘');
});
