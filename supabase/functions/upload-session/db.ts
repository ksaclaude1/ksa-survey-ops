// Postgres 함수를 PostgREST RPC로 부른다(서비스 키). SQL이 `raise exception '<code>'`로 낸 약속된 코드는 그 HttpError로,
// 나머지 실패는 500 internal로 바꾼다. 로그엔 상태 코드만 — 서비스 키·본문·URL은 남기지 않는다 (S7).
// 실패를 확인하지 못하면 진행하지 않는다(fail closed).
import { HttpError } from './errors.ts';
import type { Env } from './auth.ts';
import type { FetchFn, Logger } from './google_token.ts';

export type Db = { rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> };

// 17차: PostgREST가 함수를 못 찾음(404 PGRST202) — 잡지 않으면 예전처럼 500 internal. 새 함수를 쓰는 Edge가 마이그레이션보다
// 먼저 배포됐을 때 옛 함수로 돌아갈 수 있게(actions/app.ts dashboard·overview) 따로 구별한다.
export class RpcMissing extends HttpError {
  constructor() {
    super(500, 'internal');
  }
}

// 새 함수 호출이 RpcMissing이면 old()로(배포 순서가 뒤바뀐 동안만). 다른 오류는 그대로.
export async function orOld<T>(call: Promise<T>, old: () => Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (e) {
    if (e instanceof RpcMissing) return old();
    throw e;
  }
}

const DB_TIMEOUT_MS = 25_000;
const CODES: Record<string, number> ={ forbidden: 403, not_found: 404, bad_request: 400, stale: 409, conflict: 409, compute_running: 409, superseded: 409 };

export function makeDb(env: Env, fetchFn: FetchFn, log: Logger = console.error): Db {
  const key = env.SUPABASE_SERVICE_ROLE_KEY;

  return {
    async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
      let res: Response;
      let text: string;
      try {
        res = await fetchFn(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
          body: JSON.stringify(args),
          signal: AbortSignal.timeout(DB_TIMEOUT_MS), // 12-17 점검: 멈춘 DB 호출이 함수 시간 상한까지 묶이지 않게
        });
        text = await res.text();
      } catch (e) {
        log('db', fn, e instanceof Error ? e.name : 'network');
        // 12-17 점검: 연결 끊김·시간 초과 = 잠깐 기다리면 되는 일(503) — 예전엔 버그와 같은 500 internal
        throw new HttpError(503, 'upstream_busy', 'db');
      }

      if (!res.ok) {
        let message: unknown;
        let code: unknown;
        try {
          ({ message, code } = (JSON.parse(text) as { message?: unknown; code?: unknown } | null) ?? {});
        } catch {
          // 아래 500
        }
        if (typeof message === 'string' && Object.hasOwn(CODES, message)) throw new HttpError(CODES[message], message);
        log('db', fn, res.status);
        if (res.status === 404 && code === 'PGRST202') throw new RpcMissing();
        if (res.status === 502 || res.status === 503 || res.status === 504) throw new HttpError(503, 'upstream_busy', 'db'); // 12-17: 점검·과부하
        throw new HttpError(500, 'internal');
      }

      if (text === '') return null as T; // void 함수(204)
      try {
        return JSON.parse(text) as T;
      } catch {
        log('db', 'shape');
        throw new HttpError(500, 'internal');
      }
    },
  };
}
