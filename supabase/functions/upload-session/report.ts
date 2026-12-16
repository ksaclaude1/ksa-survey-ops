// 12-17 점검(사용자 「도저히 해결이 안될 것 같은 건 … 친절한 알림 + 로그 + 텔레그램」): 서버가 스스로 못 푼 일을 문제 기록에 남기고
// 관리자 텔레그램으로(app_error_report — 30분 안 같은 것은 횟수만, 20261217000500). 절대 던지지 않는다 — 알리기 때문에 본 일이 실패하면 안 된다.
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';

export async function report(db: Db, place: string, message: string, detail = ''): Promise<void> {
  try {
    await db.rpc('app_error_report', { p_source: '서버', p_who: '', p_place: place, p_message: message, p_detail: detail.slice(0, 500) });
  } catch {
    // 기록도 못 하면(DB가 멈춤) 함수 로그만 남는다
  }
}

/** 오류 → 사람이 읽을 짧은 원인(코드·상세만 — 토큰·본문 없음) */
export const cause = (e: unknown): string =>
  e instanceof HttpError ? `${e.code}${e.detail ? `:${e.detail}` : ''}` : e instanceof Error ? e.name : 'unknown';
