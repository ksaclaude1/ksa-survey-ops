// Google Sheets API v4 공용 — 호출·오류 코드·A1 탭 이름·주소. 액세스 토큰은 drive.ts와 같은 것.
// 범위: drive.file은 이 앱이 만든 파일만 열 수 있어 사람이 만든 시트에는 못 쓰지만, refresh token에 함께 받은
// `spreadsheets` 범위(scripts/google_login.py SCOPES)는 그 계정이 편집할 수 있는 모든 시트를 연다 — 이 경로는 그걸 쓴다.
// 쓰기는 11차 [시트 업로드](actions/sheet_upload.ts)만 — 기존 탭의 정해진 칸만(6차 A의 새 탭 내보내기는 없앰).
// 구글 원문·토큰은 로그·응답에 넣지 않는다 (S7) — 상태 코드만.
import { HttpError } from './errors.ts';
import type { FetchFn, Logger } from './google_token.ts';

/** A1 표기의 탭 이름 — 항상 홑따옴표로 감싸고 안의 홑따옴표는 두 번(한글·공백·밑줄이 든 이름도 안전). */
export function a1Tab(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

// 6차 D 시트 도시 읽기(actions/sheets.ts)도 이 함수 하나로 — 오류 코드가 한 벌.
export async function call(fetchFn: FetchFn, log: Logger, token: string, url: string, method: string, body?: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    log('sheets', 'network');
    throw new HttpError(502, 'sheet_failed');
  }
  if (res.status === 403) {
    // 이유(reason)만 로그에 — 원문은 남기지 않는다(S7). SERVICE_DISABLED = 그 GCP 프로젝트에서 Sheets API가 꺼짐,
    // ACCESS_TOKEN_SCOPE_INSUFFICIENT = 옛 refresh token에 spreadsheets 범위 없음, 그 밖(PERMISSION_DENIED 등) = 공유 안 함.
    const reason = forbiddenReason(await res.json().catch(() => null));
    log('sheets', 403, reason);
    if (reason === 'SERVICE_DISABLED') throw new HttpError(403, 'sheet_api_disabled');
    throw new HttpError(403, 'sheet_forbidden');
  }
  if (res.status === 404) throw new HttpError(404, 'sheet_not_found');
  // 읽기(GET)의 400 = 없는 탭 범위(values GET) — 쓰기의 400(이미 있는 탭 등)은 아래 502 그대로.
  if (res.status === 400 && method === 'GET') {
    await res.body?.cancel();
    throw new HttpError(404, 'sheet_not_found');
  }
  if (!res.ok) {
    log('sheets', res.status);
    throw new HttpError(502, 'sheet_failed');
  }
  return res.json().catch(() => null);
}

// 구글 오류 본문 { error: { status, details: [{ reason }], errors: [{ reason }] } }에서 이유 하나(영문 식별자만).
export function forbiddenReason(body: unknown): string {
  const e = (body as { error?: { status?: unknown; details?: { reason?: unknown }[]; errors?: { reason?: unknown }[] } } | null)?.error;
  const found = [...(e?.details ?? []), ...(e?.errors ?? [])].map((d) => d?.reason).find((r) => typeof r === 'string');
  const reason = typeof found === 'string' ? found : typeof e?.status === 'string' ? e.status : 'unknown';
  return /^[A-Za-z_]{1,64}$/.test(reason) ? reason : 'unknown';
}

export function sheetUrl(sheetId: string, gid: number): string {
  return `https://docs.google.com/spreadsheets/d/${sheetId}/edit#gid=${gid}`;
}
