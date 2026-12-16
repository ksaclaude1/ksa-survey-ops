// 구글 OAuth refresh-token 교환. 액세스 토큰은 만료 60초 전까지 모듈에 캐시한다.
// 토큰 원문·요청 본문(client_secret·refresh_token)은 어디에도 로그하지 않는다 (S7).
import { HttpError } from './errors.ts';
import type { Env } from './auth.ts';

export type FetchFn = typeof fetch;
export type Logger = (...args: unknown[]) => void;

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const EXPIRY_SKEW_MS = 60_000;

let cache: { token: string; expiresAt: number } | null = null;

// 테스트 전용 — 모듈 캐시를 초기화한다.
export function resetTokenCache(): void {
  cache = null;
}

// 캐시된 토큰의 남은 유효시간(초) — download_list(Task 22a)가 exe에 그대로 넘긴다(exe는 이걸로 만료 전에
// relist()할지 가늠한다). getAccessToken으로 캐시를 채운 뒤에만 의미가 있다 — 캐시가 없으면 0.
export function tokenExpiresInSeconds(): number {
  return cache ? Math.max(0, Math.round((cache.expiresAt - Date.now()) / 1000)) : 0;
}

export async function getAccessToken(env: Env, fetchFn: FetchFn, log: Logger = console.error): Promise<string> {
  const now = Date.now();
  if (cache && now < cache.expiresAt - EXPIRY_SKEW_MS) return cache.token;

  let res: Response;
  try {
    res = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: env.GOOGLE_REFRESH_TOKEN,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(15_000), // 12-17 점검
    });
  } catch {
    log('google_token', 'network');
    throw new HttpError(503, 'upstream_busy', 'google'); // 12-17: 잠깐 기다리면 되는 일 — 예전엔 500 internal
  }

  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const errorCode = body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
    log('google_token', res.status, errorCode);
    const isInvalidGrant = res.status === 400 && errorCode === 'invalid_grant';
    if (isInvalidGrant) throw new HttpError(503, 'google_auth');
    throw res.status >= 500 ? new HttpError(503, 'upstream_busy', 'google') : new HttpError(500, 'internal');
  }

  const data = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: number } | null;
  if (data === null || typeof data.access_token !== 'string') {
    log('google_token', 'no access_token');
    throw new HttpError(500, 'internal');
  }

  cache = { token: data.access_token, expiresAt: now + (data.expires_in ?? 0) * 1000 };
  return cache.token;
}
