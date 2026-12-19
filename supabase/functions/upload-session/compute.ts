// 매일 계산 요청(Plan 4 T3): run을 만든 뒤 GitHub repository_dispatch로 Actions 러너를 깨운다.
// 토큰·URL·응답 본문은 로그에 남기지 않는다(S7).
import type { Env } from './auth.ts';
import type { Db } from './db.ts';
import type { FetchFn, Logger } from './google_token.ts';
import { HttpError } from './errors.ts';
import { afterSubmissionEtc } from './etc_merge.ts';
import { report } from './report.ts';

export type ComputePayload = { day: string; reason: 'all_done' | 'manual' | 'late'; run_id: number };

// 'owner/name' — 이상한 값이 URL 경로를 바꾸지 못하게. 모양이 틀리면 설정 안 된 것으로 본다.
export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function githubConfigured(env: Env): boolean {
  return REPO_RE.test(env.GITHUB_REPO ?? '') && (env.GITHUB_TOKEN ?? '') !== '';
}

export function dispatchCompute(env: Env, fetchFn: FetchFn, payload: ComputePayload): Promise<void> {
  return dispatchGithub(env, fetchFn, 'compute', payload);
}

// 30차: ETC 병합(etc-merge.yml)도 같은 길로 — event_type만 다르다.
export async function dispatchGithub(env: Env, fetchFn: FetchFn, eventType: string, payload: Record<string, unknown>): Promise<void> {
  let status: number;
  // 토큰을 붙여 넣을 때 딸려 온 줄바꿈·공백은 헤더를 깨서 fetch가 바로 던진다("연결 못 함"으로 보였다) — 앞뒤는 다듬고,
  // 가운데에 쓸 수 없는 글자가 있으면 따로 알린다. 토큰 값 자체는 어디에도 남기지 않는다.
  const tok = (env.GITHUB_TOKEN ?? '').trim();
  if (!/^[!-~]+$/.test(tok)) throw new HttpError(502, 'dispatch_failed', 'github_bad_token');
  try {
    const res = await fetchFn(`https://api.github.com/repos/${(env.GITHUB_REPO ?? '').trim()}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'ksa-survey-ops', // GitHub API는 UA 없는 요청을 거절한다
      },
      body: JSON.stringify({ event_type: eventType, client_payload: payload }),
      signal: AbortSignal.timeout(10_000), // GitHub가 멈춰도 업로드 응답이 묶이지 않게 — 시간 초과 = 보내기 실패
    });
    status = res.status;
    await res.body?.cancel();
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new HttpError(502, 'dispatch_failed', timeout ? 'github_timeout' : 'github_unreachable');
  }
  // GitHub 응답 코드만 detail로 — 토큰 만료(401)·권한(403)·저장소 이름(404)을 화면이 구분해 알려 준다
  if (status !== 204) throw new HttpError(502, 'dispatch_failed', `github_${status}`);
}

function failRun(db: Db, run: number, error: string): Promise<unknown> {
  return db.rpc('compute_run_finish', { p_run: run, p_status: 'failed', p_warnings: [], p_error: error });
}

// 만든 run을 보낸다(설정 확인은 부르는 쪽이 먼저 — 설정이 없으면 run 행을 만들지 않는다).
// 보내기 실패면 run을 failed('dispatch_failed')로 닫고 502를 던진다 — queued로 남겨 두면 대시보드가 "대기"로 속고
// compute_auto_start가 30분간 새 run을 막는다.
export async function sendRun(db: Db, env: Env, fetchFn: FetchFn, payload: ComputePayload): Promise<void> {
  try {
    await dispatchCompute(env, fetchFn, payload);
  } catch (err) {
    // run 오류 글은 화면이 'dispatch_failed' 그대로 비교한다 — 원인(github_401 등)은 관리자 알림(reportDispatch)과 502 detail로
    await failRun(db, payload.run_id, 'dispatch_failed').catch(() => {});
    throw err;
  }
}

/** 12-17 점검: GitHub를 못 깨우면(토큰 만료·권한·저장소) 사람이 고쳐야 한다 — 관리자에게 할 일과 함께 */
export async function reportDispatch(db: Db, what: string, err: unknown): Promise<void> {
  const d = err instanceof HttpError ? err.detail ?? err.code : 'unknown';
  const hint = /github_(401|403|bad_token)/.test(d) ? 'GitHub 토큰(GITHUB_TOKEN)이 만료됐거나 권한이 없습니다 — 새 토큰을 supabase secrets set GITHUB_TOKEN=… 으로 넣어 주세요.'
    : /github_404/.test(d) ? 'GitHub 저장소 이름(GITHUB_REPO)이 맞지 않습니다 — 비밀값을 확인해 주세요.'
    : 'GitHub에 잠시 연결되지 않았습니다 — 웹에서 다시 요청해 주세요(17:00·18:05 자동 계산도 다시 시도합니다).';
  await report(db, what, `${what}을(를) GitHub 러너에 맡기지 못했습니다. ${hint}`, d);
}

// 업로드 완료·오늘 안 함 뒤(day = 'YYYY-MM-DD', today = 리야드 오늘). 전원 제출이면 run 시작 + dispatch. 절대 던지지 않는다 —
// 업로드 누락 0이 우선이라 계산 요청 실패가 업로드 응답을 실패로 만들면 안 된다(로그만, 17:00 cron이 받친다).
export async function afterSubmission(db: Db, env: Env, fetchFn: FetchFn, log: Logger, day: string, today: string = day): Promise<void> {
  if (!githubConfigured(env)) {
    log('compute', 'github_not_configured');
    return;
  }
  try {
    type Started = { run_id: number; reason: 'all_done' | 'late' } | null;
    // 43차: 지난 날로 올렸으면 compute_past_start만 — 오늘−6 ~ 어제면 전원 제출을 기다리지 않고 그날 다시 계산, 그보다 앞이면(7~14일 전)
    // null = 계산 없음. 리뷰 C1: 지난 날은 compute_auto_start로 넘기지 않는다(rst가 지워진 날을 다시 계산하면 다른 사람 기록이 지워진다).
    // 오늘이면 예전 그대로 전원 제출일 때만(compute_auto_start).
    const started = day < today
      ? await db.rpc<Started>('compute_past_start', { p_day: day, p_today: today })
      : await db.rpc<Started>('compute_auto_start', { p_day: day });
    if (started) await sendRun(db, env, fetchFn, { day, reason: started.reason, run_id: started.run_id });
  } catch (err) {
    log('compute', err instanceof HttpError ? err.code : 'unknown');
    if (err instanceof HttpError && err.code === 'dispatch_failed') await reportDispatch(db, `매일 계산 ${day}`, err);
  }
  await afterSubmissionEtc(db, env, fetchFn, log, day); // 30차: 같은 "전원 제출"에 ETC 병합도 — 이것도 던지지 않는다
}
