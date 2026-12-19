// 12-16 텔레그램 비서 자유 조회(읽기 전용): 한 트랜잭션에서 역할을 ai_reader로 바꾸고(쓰기 권한 없음·비밀 칸 안 보임),
// 읽기 전용·10초 상한을 건 뒤 select 하나를 최대 500행. 막는 건 DB 권한이 하고, 여기선 문장 하나만 받는다.
import { HttpError } from '../upload-session/errors.ts';

export type Exec = (sql: string, params?: unknown[]) => Promise<unknown[]>; // 12-19 params = db_change 값(매개변수로만)
export type Begin = <T>(fn: (exec: Exec) => Promise<T>) => Promise<T>;

export const MAX_ROWS = 500;

// 함수 연결(postgres)에서 set role 했으므로 set_config('role', …)로 다시 바꿀 수 있고, query_to_xml 류는 그 뒤 새 쿼리를 돌린다 —
// 둘을 이름으로 막고(따옴표·U& 이름 우회 포함), 끝나면 current_user가 그대로 ai_reader인지 본다. 쓰기는 읽기 전용 트랜잭션이 따로 막는다.
// ponytail: 이름 막기는 목록 방식 — 비서 전용 로그인 역할(AI_READER_DB_URL)로 붙으면 필요 없어진다(내부용이라 지금은 이걸로).
export const FORBIDDEN = /\b(set_config|\w*_to_xml\w*|dblink\w*|lo_\w+|pg_read_\w+|pg_ls_\w+|pg_stat_file|pg_sleep\w*|ts_stat|ts_rewrite|pg_\w*advisory\w*)\b|u&/i;

export function cleanSql(sql: unknown): string {
  if (typeof sql !== 'string') throw new HttpError(400, 'bad_sql');
  const s = sql.trim().replace(/;\s*$/, '');
  if (!s || s.length > 20000 || s.includes(';')) throw new HttpError(400, 'bad_sql'); // 문장 하나만
  if (FORBIDDEN.test(s.replaceAll('"', ''))) throw new HttpError(400, 'bad_sql');
  return s;
}

async function asReader<T>(begin: Begin, fn: (exec: Exec) => Promise<T>): Promise<T> {
  return begin(async (exec) => {
    try {
      await exec('set local role ai_reader');
    } catch {
      throw new HttpError(503, 'reader_unavailable'); // 역할 설정이 안 됨(마이그레이션 확인) — "볼 수 없는 칸"과 섞지 않게
    }
    await exec('set local transaction_read_only = on');
    await exec(`set local statement_timeout = '10s'`);
    const out = await fn(exec);
    const [me] = (await exec('select current_user::text as u')) as { u: string }[];
    if (me?.u !== 'ai_reader') throw new HttpError(400, 'bad_sql'); // 역할이 바뀌었으면 결과를 버린다
    return out;
  });
}

export async function readQuery(begin: Begin, sql: unknown): Promise<{ rows: unknown[]; truncated: boolean }> {
  const s = cleanSql(sql);
  const rows = await asReader(begin, (exec) => exec(`select * from (\n${s}\n) as q limit ${MAX_ROWS + 1}`));
  return { rows: rows.slice(0, MAX_ROWS), truncated: rows.length > MAX_ROWS };
}

/** 비서가 볼 수 있는 표·칸 — ai_reader 권한 그대로(권한 없는 칸은 information_schema에도 안 나온다). */
export async function readSchema(begin: Begin): Promise<Record<string, string[]>> {
  const rows = await asReader(begin, (exec) => exec(
    `select table_name, string_agg(column_name || ' ' || data_type, ', ' order by ordinal_position) as cols
       from information_schema.columns where table_schema = 'public' group by table_name order by table_name`)) as { table_name: string; cols: string }[];
  return Object.fromEntries(rows.map((r) => [r.table_name, r.cols.split(', ')]));
}
