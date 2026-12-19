// 12-16 텔레그램 웹훅(verify_jwt 끔 — 이 파일이 유일한 문; 사용자 「텔레그램으로 하자」 — 단톡방에서 @나 /로 부르면 답).
// setWebhook secret_token이 맞아야 받고, 바로 200을 돌려준 뒤 처리는 뒤에서(defer).
//  - 1:1은 모든 글, 단톡방은 /로 시작·@봇 부름·봇 글에 답장만(봇 개인정보 모드는 꺼 둔다 — 한글 /명령도 받게). 안 부른 글은 기록도 안 한다.
//    예외: 그 사람에게 확인 기다리는 명령이 있으면 부르지 않은 "예/아니오"도 받는다(없으면 조용히 넘어감).
//  - 연결(12-17) = 웹 [텔레그램 연결] 링크의 /start 토큰, 또는 1:1에 「이름 PIN」. /start·/id(토큰 없이) = 내 텔레그램 ID와 연결 방법.
//    12-18부터 웹 [설정] 「텔레그램 비서」는 연결한 사람의 [사용]·[명령 가능]만 바꾼다(ID 입력 칸 없음).
//  - 목록(bot_users)에 없거나 꺼진 사람은 "연결 안 됨"만. 같은 메시지는 한 번만. 대화 기억·확인은 방·사람마다(chat = '{방}:{사람}').
//  - 명령은 brain이 pending으로 돌려주면 "실행할까요? (예/아니오)"를 묻고, 그 사람의 다음 글이 "예"(코드가 판정)면 실행(10분 안).
import { makeDb, type Db } from '../upload-session/db.ts';
import type { Env } from '../upload-session/auth.ts';
import type { FetchFn, Logger } from '../upload-session/google_token.ts';
import type { Defer } from '../upload-session/webhook.ts';
import { riyadhToday } from '../upload-session/validate.ts';
import { answerButton, deleteMessage, editButtons, sendButtons, sendDocument, sendText, sendTyping, setCommands, type BotEnv } from './tg.ts';
import { pinRoster, verifyPin } from '../upload-session/auth.ts';
import { makeLockout } from '../upload-session/lockout.ts';
import { flushBot } from '../upload-session/bot_notify.ts';
import { apply, load, loadPc, loadWeekly, PICK_TOOLS, view, type Cand, type PickArgs } from './picker.ts';
import { MSG, type Full } from './full/confirm.ts';
import type { FixReport, Fixes } from './full/fix.ts';

/** guest = 12-16 허가한 단톡방의 등록 안 한 사람(보기 기능만 — 명령·PC로 받기·올리기·/저장 안 됨) */
export type BotUser = { name: string; is_admin: boolean; can_command: boolean; guest?: boolean; full_control?: boolean };
export type Turn = { role: 'user' | 'assistant'; text: string };
export type Pending = { tool: string; args: Record<string, unknown>; summary: string };
// change = 12-19 전체 권한 미리보기(버튼 글로 보냄)
export type BrainOut = { text: string; files?: { name: string; bytes: Uint8Array; type: string }[]; pending?: Pending; change?: { id: number; text: string } };
export type Brain = (ctx: { user: BotUser; history: Turn[]; text: string; private: boolean; chat: number; tg: string }) => Promise<BrainOut>;
/** chat = 요청한 방(진행·완료 알림을 그 방으로) */
export type RunCommand = (user: BotUser, tool: string, args: Record<string, unknown>, chat?: number) => Promise<string>;
const PICK_CMD: Record<string, string> = { iwizard: 'iwizard_request', merge: 'etc_merge_request', '병합': 'etc_merge_request', n1: 'n1_request', weekly: 'weekly_shot', '위클리': 'weekly_shot',
  '받기': 'pc_get', get: 'pc_get', pc: 'pc_get', '올리기': 'pc_upload', upload: 'pc_upload' };
// 12-17 사용자 「/ 메뉴에 /받는폴더·/도움말 등」: 입력창 / 메뉴 — 텔레그램은 영어 소문자·숫자·_만 받아서 영어 이름으로.
// 함수가 켜질 때(2분마다 깨우는 ksa_tick) 한 번 맞춘다 — 봇 토큰을 사람이 다룰 필요 없음.
export const MENU: { command: string; description: string }[] = [
  { command: 'help', description: '명령 전체 도움말 (= /도움말)' },
  { command: 'status', description: '오늘 현황 (= /현황)' },
  { command: 'get', description: '파일 받기 — 채팅으로 또는 PC로 (= /받기)' },
  { command: 'folder', description: 'PC로 받을 내 폴더 저장·보기 (= /받는폴더)' },
  { command: 'upload', description: '내 PC 업로더가 조사DB 올리기 (= /올리기)' },
  { command: 'weekly', description: '위클리 지도 캡처 사진 (= /위클리)' },
  { command: 'iwizard', description: 'iWizard 업로드 요청 (관리자)' },
  { command: 'merge', description: 'ETC 병합 요청 (= /병합, 관리자)' },
  { command: 'n1', description: 'N1 업로드 요청 (관리자)' },
  { command: 'logout', description: '이 텔레그램 연결 끊기 (= /로그아웃)' },
];
// /도움말 — 명령이 늘면 여기에도 적는다(12-17 사용자 「'/' 명령어 전부 '/도움말'에 자세하게」)
export const HELP = [
  '📖 AI agents 비서 — 명령 전체',
  '명령 없이 그냥 물어봐도 됩니다(예: 오늘 현황 알려줘 · 제다 진행률은? · 어제 계산 실패 있어?). 단톡방에서는 @봇이름 또는 /로 시작하거나 봇 글에 답장.',
  '',
  '━ 요청 (버튼으로 날짜·대상을 고르고 [요청]) ━',
  '/iwizard ⭐ — iWizard 업로드 요청. 날짜 ◀▶, 올릴 조사자·영상조사DB 체크 → 회사 랩탑이 받아 올리고 SHP 추출. 단계·완료(로그 파일 포함)를 이 방으로 알림',
  '/merge (= /병합) ⭐ — ETC 병합 요청. 날짜 고르기(그날 올린 사람 전원 병합). 끝나면 완료 알림',
  '/n1 ⭐ — N1 업로드 요청. 날짜 고르기 → 요청 받는 업로더 PC가 올림. 시작·완료(로그 파일) 알림',
  '/weekly (= /위클리) — 위클리 지도 캡처를 사진으로. 날짜·도시·메인도로/골목길 고르기(1~2분 뒤 사진)',
  '/받기 (= /get, /pc) — ETC 병합본·통제정보·iWizard SHP(YYYYMMDD_survey_Data.zip)·위클리 캡처 받기.',
  '   · [💬 이 채팅으로] = 이 방에 파일로(50MB 넘으면 PC로)',
  '   · [🖥 PC로] = 업로더가 받음 — [업로더 폴더(항목별)]: 받는 곳\\ETC · \\통제정보 · \\SHP · \\위클리 / [📁 저장한 폴더]: 그 폴더 바로 밑',
  '   · /받기 D:\\보고서 = 이번만 그 폴더로. 관리자는 받을 PC(다른 사람)도 고를 수 있음',
  '/받는폴더 D:\\경로 (= /folder) — PC로 받을 때 고를 내 폴더 저장(한 개). /받는폴더 = 보기 · /받는폴더 지우기 = 지움',
  '/올리기 (= /upload) — 내 PC 업로더가 그날 조사DB 올리기(14일 안, 본인 PC만). 올리기와 그 매일 계산이 끝나면 한 번에 알림',
  '',
  '━ 확인 ━',
  '/status (= /현황) — 오늘 현황 정리(조사DB 제출·계산·병합·iWizard)',
  '/start · /id — 내 텔레그램 ID와 연결 방법',
  '',
  '━ 자주 쓰는 말 저장 ━',
  '/저장 이름 내용 — 예: /저장 어제 어제 계산 결과랑 실패 있는지 알려줘 → 이후 /어제 로 바로(30개까지, 이름은 띄어쓰기 없이 20자)',
  '/삭제 이름 — 저장한 명령 지우기',
  '/도움말 (= /help, /목록) — 이 목록',
  '',
  '━ 연결 ━',
  '연결: 웹 [텔레그램 연결] → [시작] 한 번(또는 1:1에 「이름 PIN」 한 줄)',
  '/logout (= /로그아웃) — 이 텔레그램 계정 연결 끊기(1:1 대화방에서)',
  '',
  '━ 말로 하는 명령(⭐, 실행 전에 「예/아니오」로 확인) ━',
  '「어제 계산 다시 돌려」 = 매일 계산 다시(끝나면 알림) · 「N1 요청 취소」 · 「iWizard 요청 취소」(업로드 시작 전까지)',
  '',
  '━ 알림 ━',
  '⚠️ 확인이 필요합니다 = 같은 문제는 한 번만 옵니다. [확인]을 누르면 처리 완료로 표시(관리자). 기록은 웹 [설정] 「문제 기록」',
].join('\n');
// 위클리 캡처는 등록된 사람 누구나(읽기만 — 데이터를 안 바꾼다), 나머지는 [명령 가능]만
const allowed = (user: BotUser, tool: string) => (user.guest ? tool === 'weekly_shot' : ['weekly_shot', 'pc_get', 'pc_upload'].includes(tool) || user.can_command);
// 버튼 글을 그리는 데 필요한 것: 위클리·PC로 받기 = 도시 목록, 나머지 = 그날 iWizard 후보
const needs = (tool: string): 'cities' | 'cands' => (['weekly_shot', 'pc_get', 'pc_upload'].includes(tool) ? 'cities' : 'cands');

export const BUILTIN = new Set(['start', 'id', 'help', '도움말', '목록', '저장', '삭제', '받는폴더', 'folder', 'status', '현황', ...Object.keys(PICK_CMD)]);
/** cands = 그날 iWizard 후보(iwizard_candidates) — 있으면 iWizard·ETC 병합 명령은 "예/아니오" 대신 버튼으로 고른다. */
export type BotDeps = { brain: Brain; runCommand: RunCommand; defer: Defer; log?: Logger;
  cands?: (user: BotUser, day: string) => Promise<Cand>; cities?: () => Promise<{ id: number; name: string }[]>; pcPeople?: () => Promise<string[]>; now?: () => Date; full?: Full; fixes?: Fixes };
type Callback = { id: string; from: TgUser; data?: string; message?: { message_id: number; chat: { id: number; type: string }; text?: string } };

const YES = new Set(['예', '네', '응', 'ㅇㅇ', 'ㅇ', 'yes', 'y', 'ok', '확인', '실행', '좋아']);
const NO = new Set(['아니오', '아니요', '아니', '노', 'no', 'n', '취소', 'ㄴㄴ']);
const norm = (t: string) => t.toLowerCase().replace(/[\s.!?,~'"]+/g, '');
export const isYes = (t: string) => YES.has(norm(t));
export const isNo = (t: string) => NO.has(norm(t));

type TgUser = { id: number; is_bot?: boolean; username?: string; first_name?: string };
type TgMsg = {
  message_id: number; from?: TgUser; chat: { id: number; type: string; title?: string }; text?: string; caption?: string;
  reply_to_message?: { from?: TgUser };
};

function sameSecret(a: string, b: string | null): boolean {
  if (!a || b === null || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function makeBotHandler(env: BotEnv, fetchFn: FetchFn, deps: BotDeps): (req: Request) => Promise<Response> {
  const log = deps.log ?? console.error;
  const db: Db = makeDb(env as unknown as Env, fetchFn, log);
  const bot = (env.TG_BOT_USERNAME ?? '').replace(/^@/, '').toLowerCase();
  const mention = bot ? new RegExp(`@${bot.replace(/[^a-z0-9_]/g, '')}\\b`, 'gi') : null;
  const today = () => riyadhToday(deps.now?.() ?? new Date());
  // 누구인지: 등록된 사람, 아니면 허가한 단톡방(bot_groups)에서는 손님(보기만), 아니면 null. 단톡방은 불릴 때마다 기억한다(관리자가 웹에서 켠다).
  // 12-17 점검: 스스로 못 푼 일은 문제 기록 + 관리자 텔레그램(app_error_report, 30분 안 같은 것은 횟수만). 절대 던지지 않는다.
  const report = (place: string, message: string, detail: string) =>
    db.rpc('app_error_report', { p_source: '텔레그램', p_who: '', p_place: place, p_message: message, p_detail: detail.slice(0, 500) })
      .catch(() => log('bot', 'report_failed'));
  const why = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300);
  // 12-17 1:1 로그인: 웹·업로더 login과 같은 명단·PIN 확인·잠금(5번마다 잠김, 잠길수록 길게). 모르는 이름도 틀린 PIN과 같은 답.
  const lockout = makeLockout(db, log);
  let menuSet = false; // / 메뉴를 이 함수(인스턴스)에서 이미 맞췄는지
  async function checkPin(name: string, pin: string): Promise<'ok' | 'bad' | 'locked'> {
    const entry = (await pinRoster(env as unknown as Env, db)).get(name);
    if (!entry) return 'bad';
    if (!(await lockout.charge(name, deps.now?.() ?? new Date()))) return 'locked';
    if (!(await verifyPin(entry, pin))) return 'bad';
    await lockout.reset(name);
    return 'ok';
  }

  const welcome = (me: BotUser) => `✅ ${me.name}님, 연결됐습니다. 이제 그냥 물어보세요.\n예: 오늘 현황 알려줘 · 제다 진행률은? · 내 조사DB 올려줘\n/도움말 = 바로 쓰는 명령 · /logout = 로그아웃` +
    (me.can_command ? '' : '\n(계산·병합·iWizard 요청 같은 명령은 관리자만 됩니다)');

  async function whoIs(from: TgUser, chat: { id: number; type: string; title?: string }): Promise<BotUser | null> {
    const user = await db.rpc<BotUser | null>('bot_user_by_tg', { p_tg: String(from.id) });
    if (chat.type === 'private') return user;
    // 12-17: DB 오류를 '등록 안 됨'으로 보여 주지 않는다(예전엔 .catch(() => false)) — 등록된 사람은 그대로, 손님 판단만 못 하면 오류로
    const ok = await db.rpc<boolean>('bot_group_seen', { p_chat: chat.id, p_title: chat.title ?? '' }).catch((e) => {
      log('bot', 'group_seen_failed');
      if (user) return false;
      throw e;
    });
    if (user) return user;
    return ok ? { name: `단톡방 손님 ${(from.first_name ?? '').slice(0, 20) || from.id}`, is_admin: false, can_command: false, guest: true } : null;
  }

  async function handle(m: TgMsg): Promise<void> {
    const from = m.from;
    if (!from || from.is_bot) return;
    const chatId = m.chat.id;
    const group = m.chat.type !== 'private';
    const raw = (m.text ?? '').trim();
    const called = !group || raw.startsWith('/') || (!!mention && (mention.lastIndex = 0, mention.test(raw))) ||
      (!!bot && m.reply_to_message?.from?.username?.toLowerCase() === bot);
    const text = (mention ? raw.replace(mention, '') : raw).replace(/^\/+/, '').trim();
    const key = `${chatId}:${from.id}`;
    const reply = (t: string) => sendText(env, fetchFn, log, chatId, t, group ? m.message_id : undefined);
    const save = async (t: string) => {
      if (await reply(t)) await db.rpc('bot_save', { p_chat: key, p_text: t }); // 못 보낸 답은 기억에 안 남긴다
    };

    // 12-17(사용자 「claude·gpt처럼 봇 채팅방에 접속해서 대화하듯이, 비밀번호는 걸려 있어야 · 연결을 더 쉽고 간편하게」):
    // 1:1 대화방에서 이름·PIN으로 스스로 로그인 → 그때부터 그냥 대화. 단톡방에서는 PIN을 받지 않는다.
    if (!group) {
      const first = (text.split(/\s+/)[0] ?? '').toLowerCase();
      if (raw.startsWith('/') && (first === 'logout' || first === '로그아웃')) {
        await db.rpc('bot_logout', { p_tg: String(from.id) });
        return void (await reply('로그아웃했습니다. 다시 쓰려면 이름과 PIN을 보내 주세요. 예: 홍길동 1234'));
      }
      // 웹 [텔레그램 연결] 링크(t.me/봇?start=토큰) → [시작] 한 번 = 연결(입력 없음)
      const link = /^\/start(?:@\S+)?\s+([A-Za-z0-9_-]{32,64})$/.exec(raw);
      if (link) {
        const me = await db.rpc<BotUser | null>('bot_link_claim', { p_token: link[1], p_tg: String(from.id) }).catch((e) => {
          if (/disabled/.test(String(e))) return 'disabled' as const;
          throw e;
        });
        if (me === 'disabled') return void (await reply('관리자가 이 사람의 텔레그램 비서를 꺼 두었습니다. 관리자에게 문의해 주세요.'));
        if (!me) return void (await reply('연결 링크가 지났거나 이미 쓰였습니다. 웹에서 [텔레그램 연결]을 다시 눌러 주세요.'));
        return void (await reply(welcome(me)));
      }
      const known = await db.rpc<BotUser | null>('bot_user_by_tg', { p_tg: String(from.id) });
      if (!known) {
        const lg = /^(?:\/?(?:login|로그인)\s+)?(\S{1,30})\s+(\d{1,6})$/i.exec(raw);
        if (!lg) {
          return void (await reply('🔒 AI agents 비서입니다. 처음 한 번만 연결해 주세요.\n· 가장 쉬운 방법: 웹에서 [텔레그램 연결] 누르기 → 여기서 [시작]\n· 또는 이름과 PIN(웹·업로더와 같은 번호)을 한 줄로 보내기. 예: 홍길동 1234\n(PIN이 든 글은 바로 지웁니다)'));
        }
        await deleteMessage(env, fetchFn, log, chatId, m.message_id); // PIN이 대화방에 남지 않게(못 지워도 로그인은 계속)
        const r = await checkPin(lg[1], lg[2]);
        if (r === 'locked') return void (await reply('여러 번 틀려 잠시 잠겼습니다. 조금 뒤 다시 보내 주세요(계속 안 되면 관리자에게).'));
        if (r !== 'ok') return void (await reply('이름 또는 PIN이 맞지 않습니다. 웹·업로더에 로그인할 때와 같은 이름·PIN으로 보내 주세요.'));
        const me = await db.rpc<BotUser | null>('bot_login', { p_name: lg[1], p_tg: String(from.id) }).catch((e) => {
          if (/disabled/.test(String(e))) return 'disabled' as const;
          throw e;
        });
        if (me === 'disabled') return void (await reply('관리자가 이 사람의 텔레그램 비서를 꺼 두었습니다. 관리자에게 문의해 주세요.'));
        return void (await reply(welcome(me ?? { name: lg[1], is_admin: false, can_command: false })));
      }
    }

    if (called && /^(start|id)(@\S+)?$/i.test(text.split(/\s+/)[0] ?? '') && raw.startsWith('/')) {
      if (group) await db.rpc('bot_group_seen', { p_chat: chatId, p_title: m.chat.title ?? '' }).catch(() => false);
      await reply(`텔레그램 ID: ${from.id}\n연결은 웹에서 [텔레그램 연결]을 누르거나, ${bot ? `@${bot} ` : '봇과의 '}1:1 대화방에서 이름과 PIN을 한 번 보내면 됩니다(예: 홍길동 1234).` +
        (group ? `\n이 단톡방(${m.chat.title ?? chatId})은 [설정] 「허가한 단톡방」에서 켜면 등록 안 한 사람도 보기 기능을 쓸 수 있습니다.` : ''));
      return;
    }
    const answerOnly = !called && (isYes(raw) || isNo(raw)); // 부르지 않은 "예/아니오" — 기다리는 명령이 있을 때만
    if (!called && !answerOnly) return;
    const user = await whoIs(from, m.chat);
    if (!user) {
      if (called) await reply(`아직 연결되지 않았습니다. 웹에서 [텔레그램 연결]을 누르거나, ${bot ? `@${bot} ` : '봇과의 '}1:1 대화방에서 이름과 PIN을 한 번 보내면 연결됩니다(예: 홍길동 1234).`);
      return;
    }
    const id = await db.rpc<number | null>('bot_seen', { p_msg_id: `${chatId}:${m.message_id}`, p_chat: key, p_text: raw || (m.caption ? `[파일] ${m.caption}` : '[파일]') });
    if (id === null) return; // 재전송
    if (!raw) return void (await save('글로 보내 주세요(사진·음성·파일은 아직 못 읽습니다).'));

    // 버튼 글 열기(iWizard·ETC 병합·N1) — want = 모델이 정한 날짜·이름(있으면 미리 체크)
    async function openPicker(tool: string, want: { day?: unknown; names?: unknown; videos?: unknown; city_id?: unknown; kind?: unknown; target?: unknown; folder?: unknown }): Promise<void> {
      const t = today();
      const day = typeof want.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(want.day) && want.day <= t ? want.day : t;
      const a = tool === 'weekly_shot' ? loadWeekly(await deps.cities!(), day, want.city_id)
        : tool === 'pc_upload' ? { ...loadWeekly([], day), target: user!.name } // 본인 PC만
        : tool === 'pc_get' ? loadPc(await deps.cities!(), user!.name, user!.is_admin && deps.pcPeople ? await deps.pcPeople() : [], day,
            { ...want, saved: user!.guest ? null : await db.rpc<string | null>('bot_folder_get', { p_owner: user!.name }).catch(() => null) })
        : await load((d) => deps.cands!(user!, d), day);
      if (Array.isArray(want.names)) a.names = a.all_names.filter((n) => (want.names as unknown[]).includes(n));
      if (Array.isArray(want.videos)) a.videos = a.all_videos.filter((n) => (want.videos as unknown[]).includes(n));
      const v = view(tool, a, t);
      const msg = await sendButtons(env, fetchFn, log, chatId, v.text, v.keyboard, group ? m.message_id : undefined);
      if (msg !== null) await db.rpc('bot_pending_set', { p_chat: key, p_tool: tool, p_args: { ...a, msg }, p_summary: v.text.split('\n')[0] });
      else await reply('버튼 글을 보내지 못했습니다(텔레그램 오류) — 잠시 뒤 같은 명령을 다시 보내 주세요.'); // 12-17: 예전엔 아무 답 없음
    }

    // 12-16(사용자 「자주 쓰는 명령어는 저장 해놓을 수 없어?」): /명령 — 기본(AI 없이 바로) + 사람마다 저장한 것
    let ask = text;
    let cmd = raw.startsWith('/') ? (text.split(/\s+/)[0] ?? '').toLowerCase() : '';
    let rest = text.slice(text.split(/\s+/)[0]?.length ?? 0).trim();
    if (cmd && !BUILTIN.has(cmd)) {
      const body = await db.rpc<string | null>('bot_shortcut_get', { p_owner: user.name, p_name: cmd });
      if (body) {
        ask = `${body.replace(/^\/+/, '')} ${rest}`.trim();
        cmd = body.trim().startsWith('/') ? (ask.split(/\s+/)[0] ?? '').toLowerCase() : '';
        rest = cmd ? ask.slice(cmd.length).trim() : rest;
      } // 없으면 그냥 질문(단톡방 "/어제 계산 됐어?")
    }
    if (PICK_CMD[cmd]) {
      if (!allowed(user, PICK_CMD[cmd]) || !deps[needs(PICK_CMD[cmd])]) return void (await reply('명령 권한이 없습니다(웹 [설정] 「텔레그램 비서」에서 [명령 가능]).'));
      return void (await openPicker(PICK_CMD[cmd], PICK_CMD[cmd] === 'pc_get' && /^[A-Za-z]:\\/.test(rest) ? { folder: rest } : {})); // /받기 D:\보고서
    }
    // 12-17 사용자 「컴퓨터로 받으면 … 내가 텔레그램에서 따로 받을 폴더를 저장할 수 있게」: /받는폴더 D:\경로 · /받는폴더(보기) · /받는폴더 지우기
    if (cmd === '받는폴더' || cmd === 'folder') {
      if (user.guest) return void (await reply('받는 폴더 저장은 등록된 사람만 됩니다.'));
      if (!rest) {
        const f = await db.rpc<string | null>('bot_folder_get', { p_owner: user.name });
        return void (await reply(f ? `저장한 받는 폴더: ${f}\n바꾸기: /받는폴더 D:\\새경로 · 지우기: /받는폴더 지우기` : '저장한 받는 폴더가 없습니다. 예: /받는폴더 D:\\텔레그램받기'));
      }
      if (rest === '지우기') {
        await db.rpc('bot_folder_set', { p_owner: user.name, p_folder: null });
        return void (await reply('저장한 받는 폴더를 지웠습니다(이제 업로더 폴더로만 받습니다).'));
      }
      const saved = await db.rpc<string | null>('bot_folder_set', { p_owner: user.name, p_folder: rest }).catch(() => null);
      return void (await reply(saved ? `저장했습니다: ${saved}\n/받기 에서 [📁 ${saved}]를 고르면 그 폴더에 받습니다.` : '폴더는 D:\\텔레그램받기 처럼 드라이브부터 적어 주세요.'));
    }
    if (cmd === 'help' || cmd === '도움말' || cmd === '목록') {
      const mine = await db.rpc<{ name: string; body: string }[]>('bot_shortcut_list', { p_owner: user.name });
      // 12-17 사용자 「'/' 명령어 전부 '/도움말'에 자세하게 적어줘」
      return void (await reply([
        HELP,
        ...(user.can_command ? [] : ['', '※ ⭐ 표시 명령은 [명령 가능]인 관리자만 됩니다.']),
        '',
        mine.length ? '📌 내가 저장한 명령:' : '📌 저장한 명령 없음', ...mine.map((s) => `/${s.name} — ${s.body}`),
      ].join('\n')));
    }
    if (user.guest && (cmd === '저장' || cmd === '삭제')) return void (await reply('명령 저장은 연결한 사람만 됩니다(웹 [텔레그램 연결] → [시작] 한 번).'));
    if (cmd === '저장') {
      const name = (rest.split(/\s+/)[0] ?? '').replace(/^\/+/, '').toLowerCase();
      const body = rest.slice(rest.split(/\s+/)[0]?.length ?? 0).trim();
      if (!/^[^\s/@]{1,20}$/.test(name) || BUILTIN.has(name) || !body || body.length > 500) {
        return void (await reply('형식: /저장 이름 내용 (이름은 띄어쓰기 없이 20자 안, 기본 명령 이름은 못 씀, 내용 500자 안)'));
      }
      const ok = await db.rpc<string | null>('bot_shortcut_save', { p_owner: user.name, p_name: name, p_body: body });
      return void (await reply(ok ? `저장했습니다: /${ok} → ${body}` : '저장한 명령이 30개라 더 못 넣습니다. /삭제 이름 으로 지운 뒤 넣어 주세요.'));
    }
    if (cmd === '삭제') {
      const name = (rest.split(/\s+/)[0] ?? '').replace(/^\/+/, '');
      const ok = name && await db.rpc<boolean>('bot_shortcut_delete', { p_owner: user.name, p_name: name });
      return void (await reply(ok ? `지웠습니다: /${name.toLowerCase()}` : `/${name} 은(는) 저장된 명령이 아닙니다.`));
    }
    if (cmd === 'status' || cmd === '현황') ask = `오늘 현황 정리해줘 ${rest}`.trim();

    // 12-17 점검: 버튼 글(iWizard·병합 등)이 열려 있으면 다른 말을 해도 지우지 않는다(예전엔 질문 하나로 버튼이 '끝난 요청'이 됐다).
    // 예/아니오로 확인하는 명령만 꺼낸다 — 다른 말이 오면 예전처럼 취소(엉뚱한 '예'로 옛 명령이 돌지 않게).
    const peeked = await db.rpc<Pending | null>('bot_pending_peek', { p_chat: key });
    const picker = !!peeked && PICK_TOOLS.has(peeked.tool);
    const pending = picker ? null : peeked && await db.rpc<Pending | null>('bot_pending_take', { p_chat: key });
    if (picker && isNo(ask)) { // 글로 "취소" = 버튼 글도 닫기(예전 그대로)
      await db.rpc('bot_pending_take', { p_chat: key });
      if (typeof peeked!.args.msg === 'number') await editButtons(env, fetchFn, log, chatId, peeked!.args.msg, '취소했습니다.', null);
      return void (await save('취소했습니다.'));
    }
    if (picker && isYes(ask)) return void (await reply('위 버튼 글에서 [요청]을 눌러 주세요.'));
    const close = (t: string) => typeof pending?.args.msg === 'number' && editButtons(env, fetchFn, log, chatId, pending.args.msg, t, null); // 버튼 글도 닫는다
    if (pending && isYes(ask)) {
      const done = await deps.runCommand(user, pending.tool, pending.args, chatId);
      await close(done);
      return void (await save(done));
    }
    if (pending && isNo(ask)) {
      await close('취소했습니다.');
      return void (await save('취소했습니다.'));
    }
    if (!pending && (isYes(ask) || isNo(ask))) {
      // 확인할 명령이 없는데 "예" — 10분 지났거나 이미 처리됨. 모델에 넘기지 않는다(예전 명령을 다시 하지 않게). 안 부른 글이면 조용히.
      if (called) await save('확인할 명령이 없습니다(10분이 지났으면 다시 말씀해 주세요).');
      return;
    }

    const history = await db.rpc<Turn[]>('bot_history', { p_chat: key, p_before: id });
    await sendTyping(env, fetchFn, log, chatId); // 12-17: AI 답이 오래 걸려도 받았다는 표시
    let out: BrainOut;
    try {
      out = await deps.brain({ user, history, text: ask, private: !group, chat: chatId, tg: String(from.id) });
    } catch (e) {
      // 12-17 점검: AI(Anthropic)가 바쁘거나 멈춰도 AI 없는 명령은 된다 — 그걸 알려 준다
      log('bot', 'brain_failed', e instanceof Error ? e.name : 'unknown');
      await report('텔레그램 AI 답', 'AI가 답하지 못했습니다(Anthropic 바쁨·키 문제일 수 있음). 계속되면 ANTHROPIC_API_KEY·사용량을 확인하세요.', why(e));
      return void (await reply('AI가 지금 답하지 못합니다 — 잠시 뒤 다시 물어봐 주세요.\n/status /weekly /iwizard /merge /n1 /받기 /올리기 는 AI 없이 바로 됩니다.'));
    }
    let answer = out.text;
    if (out.change) {
      // 12-19 전체 권한: 미리보기 = 버튼 글([실행]·[취소]) — 글자 「예」로는 실행 안 됨.
      // 12-20: 이 턴의 비서 글은 보내지 않는다 — 실행 전에 「했습니다」라고 말하는 거짓말 막기(코드가 만든 미리보기 + 버튼만)
      const c = out.change;
      const msg = await sendButtons(env, fetchFn, log, chatId, c.text, [[{ text: '실행', callback_data: `c:go:${c.id}` }, { text: '취소', callback_data: `c:no:${c.id}` }]]);
      if (msg === null) return void (await reply('확인 버튼 글을 보내지 못했습니다(텔레그램 오류) — 잠시 뒤 다시 말씀해 주세요.'));
      await db.rpc('bot_change_set_msg', { p_id: c.id, p_msg: msg });
      // 다음 턴의 모델이 미리보기가 떠 있음을 알게 대화 기록에 남긴다(코드가 만든 글, 아직 실행 안 됨 표시)
      await db.rpc('bot_save', { p_chat: key, p_text: `[미리보기 — 아직 실행 안 됨, [실행]을 눌러야 바뀜] ${c.text}` }).catch(() => {});
      return;
    }
    if (out.pending && PICK_TOOLS.has(out.pending.tool) && deps[needs(out.pending.tool)]) {
      // 12-16: iWizard·ETC 병합·N1 = 버튼으로 날짜·조사자 고르기. 모델이 이름을 말했으면 그 사람들만 체크해 둔다.
      if (answer.trim()) await save(answer);
      return void (await openPicker(out.pending.tool, out.pending.args));
    }
    if (out.pending) {
      await db.rpc('bot_pending_set', { p_chat: key, p_tool: out.pending.tool, p_args: out.pending.args, p_summary: out.pending.summary });
      answer = `${answer ? `${answer}\n\n` : ''}▶ ${out.pending.summary}\n실행할까요? (예/아니오, 10분 안에)`;
    }
    await save(answer);
    for (const f of out.files ?? []) {
      if (!(await sendDocument(env, fetchFn, log, chatId, f.name, f.bytes))) await reply(`파일(${f.name})을 보내지 못했습니다 — 잠시 뒤 다시 요청해 주세요.`);
    }
  }

  // 12-16 버튼 누름: 그 버튼 글을 연 사람(같은 방·같은 사람의 기다리는 명령, 글 번호 일치)만. [요청]은 take로 한 번만 실행.
  async function button(cq: Callback): Promise<void> {
    const ans = (t?: string) => answerButton(env, fetchFn, log, cq.id, t);
    const chatId = cq.message!.chat.id, msg = cq.message!.message_id, key = `${chatId}:${cq.from.id}`;
    // 12-19 전체 권한 미리보기 [실행]·[취소] — 누른 사람이 미리보기를 연 사람인지·권한은 SQL(bot_change_take)이 본다
    const ch = /^c:(go|no):(\d{1,18})$/.exec(cq.data ?? '');
    if (ch) {
      if (!deps.full) return void (await ans('지원하지 않는 버튼입니다'));
      const user = await whoIs(cq.from, cq.message!.chat);
      if (!user) return void (await ans(MSG.forbidden));
      const id = Number(ch[2]), tg = String(cq.from.id);
      const done = ch[1] === 'go' ? await deps.full.execute(user, id, tg) : await deps.full.cancel(user, id, tg);
      // 이미 처리했거나 권한 없음 = 원래 글(진짜 결과)을 덮지 않고 알림만
      if (done === MSG.gone || done === MSG.forbidden) return void (await ans(done));
      if (!(await editButtons(env, fetchFn, log, chatId, msg, done, null))) await sendText(env, fetchFn, log, chatId, done);
      await db.rpc('bot_save', { p_chat: key, p_text: done });
      return void (await ans());
    }
    // 12-19 코드 고치기 결과 [합치기]·[버리기]·[다시 맡기기] — 권한·24시간·한 번만은 SQL(bot_fix_take)이 본다. 글 고치기는 fixes가 하고 여기선 알림만.
    const fx = /^f:(merge|drop|retry):(\d{1,18})$/.exec(cq.data ?? '');
    if (fx) {
      if (!deps.fixes) return void (await ans('지원하지 않는 버튼입니다'));
      const user = await whoIs(cq.from, cq.message!.chat);
      if (!user) return void (await ans(MSG.forbidden));
      const done = await deps.fixes.button(user, String(cq.from.id), fx[1] as 'merge' | 'drop' | 'retry', Number(fx[2]));
      if (done !== MSG.gone && done !== MSG.forbidden) await db.rpc('bot_save', { p_chat: key, p_text: done });
      return void (await ans(done));
    }
    // 12-17 문제 알림 [확인](20261217001300) — 풀었음 표시, 버튼 없애고 누가 확인했는지
    const err = /^e:(\d{1,18})$/.exec(cq.data ?? '');
    if (err) {
      const who = await db.rpc<string | null>('bot_error_resolve', { p_id: Number(err[1]), p_tg: String(cq.from.id) });
      if (!who) return void (await ans('관리자만 확인할 수 있습니다'));
      await editButtons(env, fetchFn, log, chatId, msg, `${cq.message!.text ?? `기록 #${err[1]}`}\n✅ ${who}님이 확인함`, null);
      return void (await ans('확인했습니다'));
    }
    const p = await db.rpc<Pending | null>('bot_pending_peek', { p_chat: key });
    if (!p || p.args.msg !== msg || !PICK_TOOLS.has(p.tool)) return void (await ans('끝난 요청이거나, 요청한 사람만 고를 수 있습니다'));
    const user = await whoIs(cq.from, cq.message!.chat);
    if (!user || !allowed(user, p.tool)) return void (await ans('명령 권한이 없습니다'));
    const a = p.args as unknown as PickArgs;
    const t = today();
    if (cq.data === 'k:no') {
      if (await db.rpc('bot_pending_take', { p_chat: key })) await editButtons(env, fetchFn, log, chatId, msg, '취소했습니다.', null);
      return void (await ans());
    }
    if (cq.data === 'k:go') {
      if (p.tool === 'iwizard_request' && !a.names.length && !a.videos.length) return void (await ans('한 명 이상 고르세요'));
      if ((p.tool === 'weekly_shot' || (p.tool === 'pc_get' && a.kind === 'weekly')) && (!a.tabs?.length || a.city == null)) return void (await ans('도시와 메인도로·골목길을 고르세요'));
      if (!(await db.rpc('bot_pending_take', { p_chat: key }))) return void (await ans('이미 처리했습니다'));
      await ans('요청하는 중…');
      const done = await deps.runCommand(user, p.tool, a as unknown as Record<string, unknown>, chatId);
      // 12-17: 버튼 글을 못 고치면(텔레그램 오류) 결과를 새 글로 — 예전엔 결과가 사라졌다
      if (!(await editButtons(env, fetchFn, log, chatId, msg, done, null))) await sendText(env, fetchFn, log, chatId, done);
      await db.rpc('bot_save', { p_chat: key, p_text: done });
      return;
    }
    // ponytail: 아주 빨리 두 번 누르면 나중 것만 남을 수 있다(읽고-고쳐 쓰기) — 화면이 지금 상태를 보여 주니 다시 누르면 된다
    const next = await apply((d) => deps.cands!(user, d), a, cq.data ?? '', t);
    if (next !== a) {
      const v = view(p.tool, next, t);
      await db.rpc('bot_pending_set', { p_chat: key, p_tool: p.tool, p_args: next, p_summary: v.text.split('\n')[0] });
      await editButtons(env, fetchFn, log, chatId, msg, v.text, v.keyboard);
    }
    await ans();
  }

  async function runButton(cq: Callback): Promise<void> {
    try {
      await button(cq);
    } catch (e) {
      log('bot', 'button_failed', e instanceof Error ? e.name : 'unknown');
      await report('텔레그램 버튼', '버튼을 처리하다 오류가 났습니다.', why(e));
      try {
        await answerButton(env, fetchFn, log, cq.id, '처리하다 오류가 났습니다');
        // 12-17: 버튼 알림 글은 놓치기 쉽다 — 방에 글로도
        if (cq.message) await sendText(env, fetchFn, log, cq.message.chat.id, '버튼을 처리하다 오류가 났습니다 — 잠시 뒤 같은 명령을 다시 보내 주세요. (관리자에게 자동으로 알렸습니다)');
      } catch { /* 로그만 */ }
    }
  }

  async function run(m: TgMsg): Promise<void> {
    try {
      await handle(m);
    } catch (e) {
      log('bot', 'failed', e instanceof Error ? e.name : 'unknown');
      await report('텔레그램 메시지', '메시지를 처리하다 오류가 났습니다.', why(e));
      try {
        await sendText(env, fetchFn, log, m.chat.id, '처리하다 오류가 났습니다. 잠시 뒤 다시 보내 주세요. (관리자에게 자동으로 알렸습니다)', m.chat.type !== 'private' ? m.message_id : undefined);
      } catch { /* 보내기도 실패 — 로그만 */ }
    }
  }

  return async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return new Response('method', { status: 405 });
    // 12-19 코드 고치기 러너가 결과를 보내는 길 — TG_SECRET보다 먼저. 헤더가 있으면 KSA_FIX_SECRET만 본다(틀리면 401, TG_SECRET은 통하지 않음).
    const fixSecret = req.headers.get('X-Ksa-Fix-Secret');
    if (fixSecret !== null) {
      if (!sameSecret(env.KSA_FIX_SECRET ?? '', fixSecret)) return new Response('secret', { status: 401 });
      const body = await req.text();
      if (body.length > 1_000_000) return new Response('too large', { status: 413 });
      let rep: FixReport | undefined;
      try {
        rep = (JSON.parse(body) as { ksa_fix?: FixReport }).ksa_fix;
      } catch { /* 아래에서 400 */ }
      if (!rep || typeof rep !== 'object' || !Number.isInteger(rep.fix_id)) return new Response('bad', { status: 400 });
      if (!deps.fixes) return new Response('off', { status: 404 });
      // 기록은 응답 전에(못 하면 503 → 러너가 다시 보냄, 이미 받은 결과는 null이라 200). 텔레그램 보내기만 뒤에서 — 못 보내면 문제 기록 + 관리자 알림.
      let notify: (() => Promise<void>) | null;
      try {
        notify = await deps.fixes.report(rep);
      } catch (e) {
        log('bot_fix', 'report_failed', e instanceof Error ? e.name : 'unknown');
        return new Response('busy', { status: 503 });
      }
      if (notify) {
        deps.defer(notify().catch((e) => report('코드 고치기 결과', `코드 고치기 #${rep!.fix_id} 결과를 텔레그램으로 보내지 못했습니다(GitHub PR에서 확인해 주세요).`, why(e))));
      }
      return new Response('ok', { status: 200 });
    }
    if (!sameSecret(env.TG_SECRET ?? '', req.headers.get('X-Telegram-Bot-Api-Secret-Token'))) return new Response('secret', { status: 401 });
    const raw = await req.text();
    if (raw.length > 1_000_000) return new Response('too large', { status: 413 });
    let update: { message?: TgMsg; callback_query?: Callback; ksa_tick?: boolean };
    try {
      update = JSON.parse(raw);
    } catch {
      return new Response('ok', { status: 200 }); // 텔레그램이 다시 보내지 않게
    }
    // 12-17: pg_cron(ops_cron, 20261217000600)이 2분마다 깨움 — 쌓인 알림 보내기(밤에도). 비밀값은 위에서 이미 확인.
    if (update?.ksa_tick === true) {
      deps.defer(flushBot(db, env as unknown as Env, fetchFn, log));
      if (!menuSet) { // 이 함수가 켜진 뒤 한 번 / 메뉴를 코드와 맞춘다(실패하면 다음에 다시)
        menuSet = true;
        deps.defer(setCommands(env, fetchFn, log, MENU).then((ok) => { if (!ok) menuSet = false; }));
      }
      return new Response('ok', { status: 200 });
    }
    const m = update?.message; // 수정·채널 등 다른 업데이트는 무시
    if (m?.chat && typeof m.message_id === 'number') deps.defer(run(m));
    const cq = update?.callback_query;
    if (cq?.id && cq.from && cq.message?.chat && !cq.from.is_bot) deps.defer(runButton(cq));
    return new Response('ok', { status: 200 });
  };
}
