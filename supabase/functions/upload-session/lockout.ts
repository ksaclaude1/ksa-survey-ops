// login 잠금: Postgres 함수 login_charge·login_reset(마이그레이션 20261102000000)을 db.rpc로 부른다.
// 세기와 잠그기는 DB 안에서 원자적으로 한다. 실패는 500 — 잠금을 확인하지 못하면 로그인시키지 않는다(fail closed).
import { HttpError } from './errors.ts';
import type { Db } from './db.ts';
import type { Logger } from './google_token.ts';

export type Lockout = { charge(name: string, now: Date): Promise<boolean>; reset(name: string): Promise<void> };

export function makeLockout(db: Db, log: Logger = console.error): Lockout {
  return {
    // 시도 1회를 센다. 잠겨 있으면 false.
    async charge(name, now) {
      const rows = await db.rpc<unknown>('login_charge', { p_name: name, p_now: now.toISOString() });
      const allowed = Array.isArray(rows) ? (rows[0] as { allowed?: unknown } | undefined)?.allowed : undefined;
      if (typeof allowed !== 'boolean') {
        log('lockout', 'shape');
        throw new HttpError(500, 'internal');
      }
      return allowed;
    },
    async reset(name) {
      await db.rpc('login_reset', { p_name: name });
    },
  };
}
