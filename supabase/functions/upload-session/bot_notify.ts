// 12-16(사용자 「완료되면 최종로그 텔레그램으로 · 올리는 과정도 큰 틀에서 · ai 안 써도」): iWizard·N1 단계·결과 알림 보내기.
// 글은 DB 트리거가 bot_outbox에 쌓고(20261216000600), 여기서는 실행기·업로더가 연락할 때마다 꺼내 텔레그램으로 보낸다.
// 절대 던지지 않는다 — 알림 때문에 실행기 갱신이 실패하면 안 된다.
import type { Db } from './db.ts';
import type { Env } from './auth.ts';
import type { FetchFn, Logger } from './google_token.ts';
import { sendDocument, sendText, type BotEnv } from '../telegram/tg.ts';

/** 이 액션들 끝에 쌓인 알림을 보낸다(단계를 바꾸거나, 멈춘 요청을 닫는 액션들). */
export const BOT_FLUSH = new Set(['iwizard_update', 'iwizard_claim', 'iwizard_ping', 'iwizard_cancel', 'iwizard_live',
  'n1_update', 'n1_claim', 'n1_manual', 'n1_cancel', 'n1_live', 'pc_job_claim', 'pc_job_update']);

export async function flushBot(db: Db, env: Env, fetchFn: FetchFn, log: Logger): Promise<void> {
  const token = (env as unknown as BotEnv).TG_TOKEN;
  if (!token) return;
  try {
    const rows = await db.rpc<{ chat: number; text: string; file_name?: string | null; file_text?: string | null }[]>('bot_outbox_take', {});
    const bot = env as unknown as BotEnv;
    for (const r of rows) {
      // 12-16: 로그 파일(.txt) 먼저 → 다음 줄이 결과 글(쌓인 순서 그대로)
      if (r.file_name && r.file_text != null) await sendDocument(bot, fetchFn, log, r.chat, r.file_name, new TextEncoder().encode(r.file_text), r.text);
      else await sendText(bot, fetchFn, log, r.chat, r.text);
    }
  } catch (e) {
    log('bot_notify', e instanceof Error ? e.name : 'unknown');
  }
}
