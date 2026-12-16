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

async function call(env: BotEnv, fetchFn: FetchFn, log: Logger, method: string, body: BodyInit, json: boolean): Promise<boolean> {
  const res = await fetchFn(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, {
    method: 'POST',
    headers: json ? { 'Content-Type': 'application/json' } : {},
    body,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) log('tg_send', method, res.status);
  await res.body?.cancel();
  return res.ok;
}

/** 보냈으면 true(나눈 조각이 하나라도 실패하면 false — 대화 기록에 '보낸 답'으로 남기지 않게). reply = 단톡방에서 그 글에 답장으로. */
export async function sendText(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, text: string, reply?: number): Promise<boolean> {
  let ok = true;
  for (const part of splitText(text)) {
    const body = { chat_id: chat, text: part, link_preview_options: { is_disabled: true },
      ...(reply ? { reply_parameters: { message_id: reply, allow_sending_without_reply: true } } : {}) };
    ok = (await call(env, fetchFn, log, 'sendMessage', JSON.stringify(body), true)) && ok;
  }
  return ok;
}

type Keyboard = { text: string; callback_data: string }[][];

/** 버튼 달린 글 — 보낸 글 번호(나중에 고쳐 쓰려고), 실패면 null. */
export async function sendButtons(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, text: string, keyboard: Keyboard, reply?: number): Promise<number | null> {
  const res = await fetchFn(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, reply_markup: { inline_keyboard: keyboard },
      ...(reply ? { reply_parameters: { message_id: reply, allow_sending_without_reply: true } } : {}) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    log('tg_send', 'sendButtons', res.status);
    await res.body?.cancel();
    return null;
  }
  const id = ((await res.json().catch(() => ({}))) as { result?: { message_id?: number } }).result?.message_id;
  return typeof id === 'number' ? id : null;
}

/** 버튼 글 고쳐 쓰기 — keyboard null이면 버튼을 없앤다(끝난 요청). */
export function editButtons(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, msg: number, text: string, keyboard: Keyboard | null): Promise<boolean> {
  return call(env, fetchFn, log, 'editMessageText', JSON.stringify({ chat_id: chat, message_id: msg, text,
    reply_markup: { inline_keyboard: keyboard ?? [] } }), true);
}

export function answerButton(env: BotEnv, fetchFn: FetchFn, log: Logger, id: string, text?: string): Promise<boolean> {
  return call(env, fetchFn, log, 'answerCallbackQuery', JSON.stringify({ callback_query_id: id, ...(text ? { text } : {}) }), true);
}

export async function sendDocument(env: BotEnv, fetchFn: FetchFn, log: Logger, chat: number, name: string, bytes: Uint8Array, caption?: string): Promise<void> {
  const form = new FormData();
  form.append('chat_id', String(chat));
  if (caption) form.append('caption', caption.slice(0, 1000)); // 텔레그램 상한 1024
  form.append('document', new Blob([bytes as BlobPart]), name);
  await call(env, fetchFn, log, 'sendDocument', form, false);
}
