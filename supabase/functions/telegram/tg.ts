// 12-16 텔레그램 Bot API로 보내기(글·문서). 토큰(주소에 들어감)·본문은 로그에 남기지 않는다(상태 코드만).
import type { FetchFn, Logger } from '../upload-session/google_token.ts';

export type BotEnv = {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  TG_TOKEN?: string; // @BotFather가 준 봇 토큰
  TG_SECRET?: string; // setWebhook secret_token — 텔레그램이 X-Telegram-Bot-Api-Secret-Token으로 돌려준다
  TG_BOT_USERNAME?: string; // 봇 아이디(@ 빼고) — 단톡방에서 @로 불렀는지 본다
  ANTHROPIC_API_KEY?: string;
  GITHUB_REPO?: string;
  GITHUB_TOKEN?: string;
  KSA_FIX_SECRET?: string; // 12-19 코드 고치기 러너가 결과를 보낼 때 X-Ksa-Fix-Secret으로 보내는 비밀값(TG_SECRET과 따로)
};

const MAX_TEXT = 4000; // 텔레그램 글 한 개 상한(4096) 아래

export function splitText(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim() || '(빈 답)';
  while (rest.length > MAX_TEXT) {
    const cut = rest.lastIndexOf('\n', MAX_TEXT) > MAX_TEXT / 2 ? rest.lastIndexOf('\n', MAX_TEXT) : MAX_TEXT;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  out.push(rest);
  return out;
}

// 12-17 점검: 429(retry_after)·5xx·연결 끊김은 한 번 더(최대 5초 기다림). 예전엔 연결 오류가 그대로 던져져 답·알림이 사라졌다.
// 'message is not modified'(같은 글로 고쳐 쓰기)는 성공으로 본다.
async function post(env: BotEnv, fetchFn: FetchFn, log: Logger, method: string, body: () => BodyInit, json: boolean): Promise<Response | null> {
  for (let i = 0; ; i++) {
    let res: Response;
    try {
      res = await fetchFn(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, {
        method: 'POST', headers: json ? { 'Content-Type': 'application/json' } : {}, body: body(), signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      log('tg_send', method, e instanceof Error ? e.name : 'error');
      if (i === 0) continue;
      return null;
    }
    if (res.ok) return res;
    const text = await res.text().catch(() => '');
    if (res.status === 400 && text.includes('message is not modified')) return new Response('{}', { status: 200 });
    log('tg_send', method, res.status);
    if (i === 0 && (res.status === 429 || res.status >= 500)) {
      const after = Number((JSON.parse(text || '{}') as { parameters?: { retry_after?: number } }).parameters?.retry_after ?? 1);
      await new Promise((r) => setTimeout(r, Math.min(5, Math.max(0, after || 1)) * 1000));
      continue;
    }
    return null;
  }
}

async function call(env: BotEnv, fetchFn: FetchFn, log: Logger, method: string, body: () => BodyInit, json: boolean): Promise<boolean> {
  const res = await post(env, fetchFn, log, method, body, json);
  await res?.body?.cancel();
  return !!res;
}

/** 보냈으면 true(나눈 조각이 하나라도 실패하면 false — 대화 기록에 '보낸 답'으로 남기지 않게). reply = 단톡방에서 그 글에 답장으로. */
export async function sendText(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, text: string, reply?: number): Promise<boolean> {
  let ok = true;
  for (const part of splitText(text)) {
    const body = { chat_id: chat, text: part, link_preview_options: { is_disabled: true },
      ...(reply ? { reply_parameters: { message_id: reply, allow_sending_without_reply: true } } : {}) };
    ok = (await call(env, fetchFn, log, 'sendMessage', () => JSON.stringify(body), true)) && ok;
  }
  return ok;
}

type Keyboard = { text: string; callback_data: string }[][];

/** 버튼 달린 글 — 보낸 글 번호(나중에 고쳐 쓰려고), 실패면 null. */
export async function sendButtons(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, text: string, keyboard: Keyboard, reply?: number): Promise<number | null> {
  const res = await post(env, fetchFn, log, 'sendMessage', () => JSON.stringify({ chat_id: chat, text: text.slice(0, MAX_TEXT),
    reply_markup: { inline_keyboard: keyboard }, ...(reply ? { reply_parameters: { message_id: reply, allow_sending_without_reply: true } } : {}) }), true);
  if (!res) return null;
  const id = ((await res.json().catch(() => ({}))) as { result?: { message_id?: number } }).result?.message_id;
  return typeof id === 'number' ? id : null;
}

/** 버튼 글 고쳐 쓰기 — keyboard null이면 버튼을 없앤다(끝난 요청). */
export function editButtons(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, msg: number, text: string, keyboard: Keyboard | null): Promise<boolean> {
  return call(env, fetchFn, log, 'editMessageText', () => JSON.stringify({ chat_id: chat, message_id: msg, text: text.slice(0, MAX_TEXT),
    reply_markup: { inline_keyboard: keyboard ?? [] } }), true);
}

export function answerButton(env: BotEnv, fetchFn: FetchFn, log: Logger, id: string, text?: string): Promise<boolean> {
  return call(env, fetchFn, log, 'answerCallbackQuery', () => JSON.stringify({ callback_query_id: id, ...(text ? { text: text.slice(0, 190) } : {}) }), true);
}

/** 보냈으면 true — 12-17: 못 보내면 부르는 쪽이 글로 알린다(예전엔 조용히 사라졌다). */
export function sendDocument(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, name: string, bytes: Uint8Array, caption?: string): Promise<boolean> {
  return call(env, fetchFn, log, 'sendDocument', () => {
    const form = new FormData();
    form.append('chat_id', String(chat));
    if (caption) form.append('caption', caption.slice(0, 1000)); // 텔레그램 상한 1024
    form.append('document', new Blob([bytes as BlobPart]), name);
    return form;
  }, false);
}

/** 12-17 로그인: PIN이 든 글을 대화방에서 지운다(1:1에서 봇은 받은 글을 48시간 안에 지울 수 있다). */
/** 12-17: 입력창 / 메뉴(영어 소문자·숫자·_만 됨 — 한글 명령은 메뉴에 못 넣는다). */
export function setCommands(env: BotEnv, fetchFn: FetchFn, log: Logger, commands: { command: string; description: string }[]): Promise<boolean> {
  return call(env, fetchFn, log, 'setMyCommands', () => JSON.stringify({ commands }), true);
}

export function deleteMessage(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, msg: number): Promise<boolean> {
  return call(env, fetchFn, log, 'deleteMessage', () => JSON.stringify({ chat_id: chat, message_id: msg }), true);
}

/** '입력 중…' 표시 — AI 답이 오래 걸릴 때 받았다는 것만(실패해도 그만). */
export function sendTyping(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number): Promise<boolean> {
  return call(env, fetchFn, log, 'sendChatAction', () => JSON.stringify({ chat_id: chat, action: 'typing' }), true);
}
