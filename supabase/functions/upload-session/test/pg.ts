// 테스트용 진짜 Postgres(PGlite) + PostgREST RPC 흉내. supabase/migrations/*.sql을 이름순으로 한 번 돌린 데이터
// 디렉터리를 떠 두고, makePg()마다 그걸 새로 불러 테스트끼리 섞이지 않게 한다(새로 만들기보다 몇 배 빠르다).
// PostgREST처럼: POST /rest/v1/rpc/<fn> 본문 객체 = 이름 붙은 인자. 집합 반환 → 행 객체 배열, void → 204,
// 그 외 → 값 하나. 예외 → 400 {"code","message"}. 다른 URL은 next(보통 FakeDrive.fetch)로 넘긴다.
// 열어 둔 PGlite는 프로세스를 붙잡으므로 테스트가 끝나면 close()해야 한다.
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import type { FetchFn } from '../google_token.ts';
import { SERVICE_KEY } from './helpers.ts';

export type Pg = {
  fetch: FetchFn;
  query(sql: string, params?: unknown[]): Promise<unknown[]>;
  exec(sql: string): Promise<void>; // 여러 문장(마이그레이션 파일 다시 돌리기)
  close(): Promise<void>;
  // 12-16 왓츠앱 읽기 전용 조회 시험: 한 트랜잭션 안에서 문장 하나씩(운영은 postgres.js sql.begin). 12-19 params(db_change)
  transaction<T>(fn: (exec: (sql: string, params?: unknown[]) => Promise<unknown[]>) => Promise<T>): Promise<T>;
};

const MIGRATIONS = new URL('../../../migrations/', import.meta.url);
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

let template: Promise<File | Blob> | undefined;

async function migrated(): Promise<File | Blob> {
  const db = await PGlite.create();
  // Supabase에 미리 있는 역할 — 마이그레이션의 revoke·grant가 가리킨다.
  await db.exec('create role anon; create role authenticated; create role service_role;');
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql') && !f.startsWith('._')).sort()) {
    await db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
  }
  const dump = await db.dumpDataDir('none');
  await db.close();
  return dump;
}

const notFound: FetchFn = async () => new Response('{"message":"unexpected"}', { status: 404 });

export async function makePg(next: FetchFn = notFound): Promise<Pg> {
  const db = await PGlite.create({ loadDataDir: await (template ??= migrated()) });

  const fetch: FetchFn = async (url, init) => {
    const u = new URL(typeof url === 'string' ? url : url.toString());
    if (!u.pathname.startsWith('/rest/v1/')) return next(url, init);

    const headers = new Headers(init?.headers);
    if (headers.get('apikey') !== SERVICE_KEY || headers.get('Authorization') !== `Bearer ${SERVICE_KEY}`) {
      return new Response('{"message":"bad key"}', { status: 401 });
    }
    const fn = u.pathname.slice('/rest/v1/rpc/'.length);
    if (init?.method !== 'POST' || !u.pathname.startsWith('/rest/v1/rpc/') || !IDENT_RE.test(fn)) {
      return new Response('{"message":"unexpected"}', { status: 404 });
    }
    const args = (init.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
    const keys = Object.keys(args);
    if (!keys.every((k) => IDENT_RE.test(k))) return new Response('{"message":"bad arg"}', { status: 400 });

    const procs = await db.query<{ retset: boolean; void: boolean; json_args: string[] }>(
      `select proretset as retset, prorettype = 'void'::regtype as void,
              array(select n from unnest(coalesce(proargnames, '{}'), proargtypes::oid[]) as a(n, t)
                     where t in ('json'::regtype, 'jsonb'::regtype)) as json_args
         from pg_proc where proname = $1 and pronamespace = 'public'::regnamespace`,
      [fn],
    );
    if (procs.rows.length === 0) return Response.json({ code: 'PGRST202', message: 'not found' }, { status: 404 });
    const { retset, void: isVoid, json_args } = procs.rows[0];

    const call = `public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`;
    // json·jsonb 인자엔 본문 JSON 값을 그대로(글자 "x"도 JSON 문자열로) 넘긴다 — PostgREST와 같게.
    const params = keys.map((k) => (json_args.includes(k) ? JSON.stringify(args[k]) : args[k]));
    try {
      if (retset) return Response.json((await db.query(`select * from ${call}`, params)).rows);
      const { rows } = await db.query<{ v: unknown }>(`select ${call} as v`, params);
      return isVoid ? new Response(null, { status: 204 }) : Response.json(rows[0].v);
    } catch (err) {
      const e = err as { code?: string; message?: string };
      return Response.json({ code: e.code, message: e.message }, { status: 400 });
    }
  };

  return {
    fetch,
    query: async (sql, params) => (await db.query(sql, params)).rows,
    exec: async (sql) => void (await db.exec(sql)),
    close: () => db.close(),
    transaction: (fn) => db.transaction((tx) => fn(async (sql, params) => (await tx.query(sql, params)).rows)),
  };
}
