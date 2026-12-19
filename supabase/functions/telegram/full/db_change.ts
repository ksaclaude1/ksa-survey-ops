// 12-19 비서 전체 권한 — DB 바꾸기 db_change(설계 §6.4): 모델이 준 동작(최대 10개, 한 트랜잭션)을 ai_writer 역할로 미리 해 보고 rollback →
// 사람이 [실행]을 누르면 다시 해서, 동작마다 바꾸기 전 행들(개수·hash)이 미리보기와 같을 때만 bot_change_rows를 쓰고 commit(다르면 stale).
// 값(set·rows)은 매개변수(jsonb → jsonb_populate_record)로만, 칸 이름은 ai_writer가 information_schema에서 보는 것만 받는다.
// where(모델이 쓴 SQL 조건식)는 바꾸기 전 행을 고르는 select에서만 돌고, 바꾸기는 그 행들의 기본키로 한다 — 미리보기에 보인 행만 바뀐다.
import type { Db } from '../../upload-session/db.ts';
import { sha256Hex } from '../../upload-session/auth.ts';
import { HttpError } from '../../upload-session/errors.ts';
import { FORBIDDEN, type Begin, type Exec } from '../reader.ts';
import type { ToolDef } from '../tools.ts';
import type { Change, ChangeRow, KindOps } from './confirm.ts';

export type DbOp = { op: 'insert' | 'update' | 'delete'; table: string; where?: string; set?: Record<string, unknown>; rows?: Record<string, unknown>[] };
export type OpPreview = { table: string; op: DbOp['op']; count: number; sample: { before: unknown; after: unknown }[]; hash: string; undoable: boolean; warn?: string };
export const MAX_OPS = 10, MAX_ROWS = 5000;
// boundaries에서 매일 계산이 쓰는 칸 — 날 DB로 바꾸면 경고(web_action·submission_delete 먼저)
export const AUTO_COLS: readonly string[] = ['status_auto', 'status_auto_at', 'done_auto_day', 'start_auto', 'end_auto', 'done_m'];

export const DB_CHANGE_TOOL: ToolDef = {
  name: 'db_change',
  description: 'DB 행 추가·수정·삭제 — 웹 동작으로 되는 일은 web_action 먼저',
  input_schema: {
    type: 'object',
    properties: {
      ops: {
        type: 'array', minItems: 1, maxItems: MAX_OPS, description: `한 트랜잭션(전부 되거나 전부 안 됨). 한 동작 ${MAX_ROWS}행까지`,
        items: {
          type: 'object',
          properties: {
            op: { type: 'string', enum: ['insert', 'update', 'delete'] },
            table: { type: 'string', description: 'public 표 이름' },
            where: { type: 'string', description: 'SQL 조건식 하나 — update·delete에 꼭(; -- /* 안 됨, 2000자까지)' },
            set: { type: 'object', description: 'update: 칸 → 값' },
            rows: { type: 'array', items: { type: 'object' }, description: 'insert: 넣을 행들(행마다 같은 칸)' },
          },
          required: ['op', 'table'], additionalProperties: false,
        },
      },
      reason: { type: 'string', description: '왜 바꾸는지(기록에 남는다)' },
    },
    required: ['ops', 'reason'], additionalProperties: false,
  },
};

type Row = Record<string, unknown>;
type Meta = { cols: string[]; gen: Set<string>; pk: string[]; hidden: boolean; kids: string | null; blocked: string | null };
type Rec = Omit<ChangeRow, 'seq'>;
type Done = { prev: OpPreview; recs: Rec[] };

const IDENT = /^[a-z_][a-z0-9_]*$/;
const NAME: Record<DbOp['op'], string> = { insert: '추가', update: '수정', delete: '삭제' };
const bad = (why: string) => new HttpError(400, 'bad_ops', why);
const isObj = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const json = (v: unknown) => JSON.stringify(v);
const q = (id: string) => `"${id.replaceAll('"', '""')}"`;
const pick = (r: Row, keys: string[]) => Object.fromEntries(keys.map((k) => [k, r[k] ?? null]));
const same = (a: unknown, b: unknown) => json(a ?? null) === json(b ?? null); // jsonb에서 온 값끼리(키 순서가 늘 같다)
const pkKey = (o: Row) => json(Object.keys(o).sort().map((k) => o[k]));
// 되돌리기가 만드는 where에 기본키 목록(우리 기록에서 온 값)을 넣을 때만 — E''라 standard_conforming_strings와 상관없이 안전
const lit = (s: string) => `E'${s.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;

/** 도구 입력 {ops, reason} → 동작 목록. 틀린 모양은 HttpError(400, 'bad_ops', 한국어 이유) — 모델이 고쳐 다시 부른다. 없는 표·칸은 previewDb가 본다. */
export function parseOps(input: unknown): DbOp[] {
  const ops = isObj(input) ? input.ops : undefined;
  if (!Array.isArray(ops)) throw bad('ops가 배열이 아닙니다');
  if (!ops.length || ops.length > MAX_OPS) throw bad(`동작은 1~${MAX_OPS}개까지입니다(지금 ${ops.length}개) — 나눠서 해 주세요`);
  return ops.map((o, i): DbOp => {
    const at = `${i + 1}번째 동작`;
    if (!isObj(o)) throw bad(`${at}이 객체가 아닙니다`);
    const { op, table, where, set, rows } = o;
    if (op !== 'insert' && op !== 'update' && op !== 'delete') throw bad(`${at}: op는 insert·update·delete 중 하나여야 합니다`);
    if (typeof table !== 'string' || !IDENT.test(table)) throw bad(`${at}: 표 이름이 맞지 않습니다`);
    const names = (keys: string[]) => {
      const odd = keys.filter((k) => !IDENT.test(k));
      if (odd.length) throw bad(`${at}: 칸 이름이 맞지 않습니다: ${odd.join(', ').slice(0, 200)}`);
    };
    if (op === 'insert') {
      if (where != null || set != null) throw bad(`${at}: insert에는 where·set 없이 rows만 씁니다`);
      if (!Array.isArray(rows) || !rows.length || !rows.every(isObj)) throw bad(`${at}: insert에는 rows(넣을 행 객체 목록)가 있어야 합니다`);
      if (rows.length > MAX_ROWS) throw bad(`${at}: 한 동작은 ${MAX_ROWS}행까지입니다 — 나눠 주세요`);
      const keys = Object.keys(rows[0]);
      const sig = [...keys].sort().join(',');
      if (!keys.length || rows.some((r) => Object.keys(r).sort().join(',') !== sig)) throw bad(`${at}: rows의 칸이 행마다 같아야 합니다(빈 행 안 됨)`);
      names(keys);
      return { op, table, rows };
    }
    if (rows != null) throw bad(`${at}: rows는 insert에만 씁니다`);
    const w = cleanWhere(at, where);
    if (op === 'delete') {
      if (set != null) throw bad(`${at}: delete에는 set을 쓰지 않습니다`);
      return { op, table, where: w };
    }
    if (!isObj(set) || !Object.keys(set).length) throw bad(`${at}: update에는 set(칸 → 값)이 있어야 합니다`);
    names(Object.keys(set));
    return { op, table, where: w, set };
  });
}

function cleanWhere(at: string, where: unknown): string {
  if (typeof where !== 'string' || !where.trim()) throw bad(`${at}: update·delete에는 where(조건식 하나)가 꼭 있어야 합니다`);
  const w = where.trim();
  if (w.length > 2000) throw bad(`${at}: where는 2000자까지입니다`);
  if (/;|--|\/\*/.test(w)) throw bad(`${at}: where에 ; -- /* 는 쓸 수 없습니다(조건식 하나만)`);
  // reader와 같은 금지 함수(set_config로 역할 되돌리기 등) — 따옴표 이름 우회까지
  if (FORBIDDEN.test(w.replaceAll('"', ''))) throw bad(`${at}: where에 쓸 수 없는 함수가 있습니다`);
  const bare = outside(at, w);
  // 12-19 리뷰: 밖으로 보내는 함수(pg_net net.http_*, extensions.http*)·다른 스키마(vault 등) — 스키마 이름 붙은 이름과 http로 시작하는 호출을 막는다.
  // 표 이름 붙은 칸(notices.id)도 같이 막힌다 — 칸 이름만 쓰게 한다.
  if (/[A-Za-z_][A-Za-z0-9_$]*\s*\.\s*[A-Za-z_]/.test(bare)) throw bad(`${at}: where에 스키마·표 이름을 붙인 이름(net.x 등)은 쓸 수 없습니다 — 칸 이름만 써 주세요`);
  if (/\bhttp\w*\s*\(/i.test(bare)) throw bad(`${at}: where에 http 함수는 쓸 수 없습니다`);
  return w;
}

/** 12-19 리뷰: where가 `(…)` 밖으로 나가 다른 표 행을 끌어오지 못하게 — 따옴표 밖 괄호가 0 아래로 안 내려가고 0으로 끝나야 한다.
 *  돌려주는 값 = 따옴표 밖 글('…' → '', "…" → 안의 이름). \와 따옴표 밖 $는 안 받는다 — E'\''·$tag$…$tag$를 PG와 다르게 읽으면
 *  괄호를 숨길 수 있어서(그 둘이 없으면 '…'·"…"는 겹따옴표까지 이 읽기와 PG가 같다). */
function outside(at: string, w: string): string {
  if (w.includes('\\')) throw bad(`${at}: where에 \\ 는 쓸 수 없습니다`);
  let out = '';
  let depth = 0;
  for (let i = 0; i < w.length; i++) {
    const ch = w[i];
    if (ch === "'" || ch === '"') {
      const end = w.indexOf(ch, i + 1);
      if (end < 0) throw bad(`${at}: where의 따옴표가 닫히지 않았습니다`);
      out += ch === "'" ? "''" : w.slice(i + 1, end).replace(/[^A-Za-z0-9_]/g, '_');
      i = end;
    } else if (ch === '$') {
      throw bad(`${at}: where의 따옴표 밖에 $ 는 쓸 수 없습니다`);
    } else {
      if (ch === '(') depth++;
      if (ch === ')' && --depth < 0) throw bad(`${at}: where의 괄호가 맞지 않습니다(조건식 하나만)`);
      out += ch;
    }
  }
  if (depth !== 0) throw bad(`${at}: where의 괄호가 맞지 않습니다(조건식 하나만)`);
  return out;
}

const ROLLBACK = new Error('rollback');
/** 한 트랜잭션: ai_writer + 15초. commit=false(미리보기)면 끝에 rollback. */
async function asWriter<T>(begin: Begin, commit: boolean, fn: (exec: Exec) => Promise<T>): Promise<T> {
  let out: T | undefined;
  try {
    await begin(async (exec) => {
      try {
        await exec('set local role ai_writer');
      } catch {
        throw new HttpError(503, 'writer_unavailable'); // 역할이 없음(마이그레이션 확인)
      }
      await exec(`set local statement_timeout = '15s'`);
      out = await fn(exec);
      if (!commit) throw ROLLBACK;
    });
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
  return out as T;
}

/** ai_writer가 보는 칸(권한 없는 표·칸은 information_schema에 안 나온다), 기본키, 못 보는 칸이 있는지,
 *  지우면 함께 바뀌는 표(on delete cascade·set null·set default — cascade는 끝까지 따라감)와 그중 ai_writer가 못 바꾸는 표. */
async function metaOf(exec: Exec, table: string, cache: Map<string, Meta>): Promise<Meta> {
  const hit = cache.get(table);
  if (hit) return hit;
  const cols = (await exec(`select column_name::text as name, is_generated = 'ALWAYS' as gen from information_schema.columns
     where table_schema = 'public' and table_name = $1 order by ordinal_position`, [table])) as { name: string; gen: boolean }[];
  if (!cols.length) throw bad(`없는 표이거나 바꿀 수 없는 표입니다: ${table}`);
  // 12-19 리뷰: FK 동작은 표 주인 권한으로 돈다(ai_writer 막기를 건너뜀) — 지우기가 닿는 표마다 ai_writer가 그 동작(지우기·칸 고치기)을 할 수 있어야 한다
  const [k] = (await exec(`with recursive x as (select format('public.%I', $1::text)::regclass::oid as t),
       down(rel) as (select t from x union select f.conrelid from pg_constraint f join down d on f.confrelid = d.rel where f.contype = 'f' and f.confdeltype = 'c'),
       hit as (select f.conrelid, f.confdeltype, f.conkey from pg_constraint f join down d on f.confrelid = d.rel where f.contype = 'f' and f.confdeltype in ('c', 'n', 'd'))
     select array(select a.attname::text from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where i.indrelid = x.t and i.indisprimary order by array_position(i.indkey::int2[], a.attnum)) as pk,
       (select count(*)::int from pg_attribute where attrelid = x.t and attnum > 0 and not attisdropped) as ncols,
       (select string_agg(distinct conrelid::regclass::text, ', ') from hit) as kids,
       (select string_agg(distinct conrelid::regclass::text, ', ') from hit h
         where case when h.confdeltype = 'c' then not has_table_privilege('ai_writer', h.conrelid, 'DELETE')
               else not coalesce((select bool_and(has_column_privilege('ai_writer', h.conrelid, c, 'UPDATE')) from unnest(h.conkey) c), false) end) as blocked
     from x`, [table])) as { pk: string[]; ncols: number; kids: string | null; blocked: string | null }[];
  const names = cols.map((c) => c.name);
  const m: Meta = {
    cols: names, gen: new Set(cols.filter((c) => c.gen).map((c) => c.name)), pk: k.pk.every((p) => names.includes(p)) ? k.pk : [],
    hidden: Number(k.ncols) > names.length, kids: k.kids, blocked: k.blocked,
  };
  cache.set(table, m);
  return m;
}

async function runOp(exec: Exec, op: DbOp, m: Meta, restore: boolean, expect?: OpPreview): Promise<Done> {
  const keys = Object.keys((op.op === 'insert' ? op.rows?.[0] : op.set) ?? {});
  const unknown = keys.filter((k) => !m.cols.includes(k));
  if (unknown.length) throw bad(`${op.table}에 없는(또는 바꿀 수 없는) 칸: ${unknown.join(', ')}`);
  const pkSet = op.op === 'update' ? keys.filter((k) => m.pk.includes(k)) : [];
  if (pkSet.length) throw bad(`기본키 칸(${pkSet.join(', ')})은 db_change로 못 바꿉니다 — web_action을 쓰거나 지우고 다시 넣어 주세요`);
  if (op.op === 'delete' && m.blocked) throw bad(`${op.table}를 지우면 바꿀 수 없는 표(${m.blocked})의 행도 함께 지워지거나 바뀝니다 — db_change로는 못 합니다(web_action을 쓰세요)`);
  const T = `public.${q(op.table)}`;
  const all = m.cols.map(q).join(', ');
  const pks = m.pk.map(q).join(', ');
  const ret = `returning ${all}) select to_jsonb(w) as j from w`;
  const js = async (p: Promise<unknown[]>) => ((await p) as { j: Row }[]).map((r) => r.j);

  let before: Row[] = [];
  if (op.op !== 'insert') {
    // where가 도는 곳은 여기 하나 — 고른 행은 잠가(for update) 실행 끝까지 아무도 못 바꾼다. 순서 = 기본키(hash가 늘 같게)
    const ord = m.pk.length ? m.pk.map((k) => `r.${q(k)}`).join(', ') : 'to_jsonb(r)::text';
    before = await js(exec(`select to_jsonb(r) as j from (select ${all} from ${T} where (${op.where})${m.pk.length ? ` order by ${pks}` : ''}
      limit ${MAX_ROWS + 1} for update) r order by ${ord}`));
    if (before.length > MAX_ROWS) throw bad(`${op.table}: 한 동작은 ${MAX_ROWS}행까지입니다 — where를 나눠 주세요`);
  }
  const count = op.op === 'insert' ? (op.rows?.length ?? 0) : before.length;
  const hash = await sha256Hex(json(before));
  if (expect && (expect.table !== op.table || expect.op !== op.op || expect.count !== count || expect.hash !== hash)) throw new HttpError(409, 'stale');

  // 바꾸기 = 위에서 고른 행만(기본키로). ponytail: 기본키 없는 표(지금 바꿀 수 있는 표엔 없음)는 where 그대로 + 아래 개수 확인.
  const target = (n: number) => (m.pk.length ? `(${pks}) in (select ${pks} from jsonb_populate_recordset(null::${T}, $${n}::jsonb))` : `(${op.where})`);
  const keyList = m.pk.length ? [json(before.map((r) => pick(r, m.pk)))] : [];
  let after: Row[] = [];
  if (op.op === 'insert') {
    const ks = keys.map(q).join(', ');
    // restore(되돌리기로 다시 넣기) = 지운 행을 원래 id 그대로(generated always identity 포함)
    after = await js(exec(`with w as (insert into ${T} (${ks})${restore ? ' overriding system value' : ''}
      select ${ks} from jsonb_populate_recordset(null::${T}, $1::jsonb) ${ret}`, [json(op.rows)]));
  } else if (before.length && op.op === 'update') {
    const set = keys.map((k) => `${q(k)} = (select ${q(k)} from jsonb_populate_record(null::${T}, $1::jsonb))`).join(', ');
    after = await js(exec(`with w as (update ${T} set ${set} where ${target(2)} ${ret}`, [json(op.set), ...keyList]));
  } else if (before.length) {
    after = await js(exec(`with w as (delete from ${T} where ${target(1)} ${ret}`, keyList));
  }
  if (after.length !== count) throw bad(`${op.table}: 바뀐 행 수(${after.length})가 고른 행 수(${count})와 다릅니다 — 멈춤`);
  const [me] = (await exec('select current_user::text as u')) as { u: string }[];
  if (me?.u !== 'ai_writer') throw bad('역할이 바뀌었습니다 — 멈춤'); // where가 역할을 되돌렸으면 결과를 버린다

  const pkOf = (r: Row) => (m.pk.length ? pick(r, m.pk) : null);
  const afterBy = new Map(after.map((r) => [pkKey(pick(r, m.pk)), r]));
  const recs: Rec[] = op.op === 'insert' ? after.map((r) => ({ tbl: op.table, op: op.op, pk: pkOf(r), old_row: null, new_row: r }))
    : before.map((r, i) => ({
      tbl: op.table, op: op.op, pk: pkOf(r), old_row: r,
      new_row: op.op === 'delete' ? null : (m.pk.length ? afterBy.get(pkKey(pick(r, m.pk))) : after[i]) ?? null, // 기본키 없으면 차례로(예시용)
    }));
  const sample = recs.slice(0, 10).map((r) => {
    if (op.op !== 'update') return { before: r.old_row, after: r.new_row };
    const o = r.old_row as Row | null, n = r.new_row as Row | null;
    const ch = Object.keys(n ?? o ?? {}).filter((k) => !same(o?.[k], n?.[k])); // 바뀐 칸만
    return { before: o && pick(o, ch), after: n && pick(n, ch) };
  });
  const warn: string[] = [];
  const auto = op.table === 'boundaries' ? keys.filter((k) => AUTO_COLS.includes(k)) : [];
  if (auto.length) warn.push(`boundaries 자동 칸(${auto.join(', ')})은 매일 계산이 다시 씁니다 — 바운더리 상태·완료일은 web_action(조사DB 삭제는 submission_delete)을 먼저 쓰세요`);
  const cascade = op.op === 'delete' && !!m.kids;
  if (cascade) warn.push(`이 표를 가리키는 표(${m.kids})의 행도 함께 지워지거나 바뀝니다 — 그 행은 되돌리기로 안 돌아옵니다`);
  const lost = op.op === 'delete' && m.hidden; // 다시 넣을 때 못 보는 칸(비밀 칸)이 사라진다
  if (lost) warn.push(`${op.table}에는 볼 수 없는 칸이 있어 지운 행은 되돌리기로 그대로 안 돌아옵니다`);
  return {
    prev: { table: op.table, op: op.op, count, sample, hash, undoable: m.pk.length > 0 && !cascade && !lost, ...(warn.length ? { warn: warn.join(' · ') } : {}) },
    recs,
  };
}

async function runAll(exec: Exec, ops: DbOp[], restore: boolean, expected?: OpPreview[]): Promise<Done[]> {
  if (expected && expected.length !== ops.length) throw new HttpError(409, 'stale');
  const cache = new Map<string, Meta>();
  const out: Done[] = [];
  for (const [i, op] of ops.entries()) {
    try {
      out.push(await runOp(exec, op, await metaOf(exec, op.table, cache), restore, expected?.[i]));
    } catch (e) {
      if (e instanceof HttpError && e.code !== 'bad_ops') throw e;
      // DB 오류(조건식·제약 위반·권한)도 이유를 담아 bad_ops로 — 모델이 고쳐 다시 부르게
      const why = e instanceof HttpError ? e.detail ?? '' : String(e instanceof Error ? e.message : e).slice(0, 300);
      throw bad(`${i + 1}번째 동작(${op.table} ${NAME[op.op]}): ${why}`);
    }
  }
  return out;
}

/** 미리 해 보기 — 끝에 rollback(아무것도 안 바뀐다). restore = 되돌리기의 다시 넣기. */
export async function previewDb(begin: Begin, ops: DbOp[], restore = false): Promise<OpPreview[]> {
  return asWriter(begin, false, async (exec) => (await runAll(exec, ops, restore)).map((d) => d.prev));
}

/** 실행 — 동작마다 개수·hash가 미리보기(expected)와 같을 때만 계속(다르면 rollback + 409 stale). 바꾼 행은 bot_change_rows에. 돌려주는 값 = 동작마다 바뀐 행 수. */
export async function executeDb(begin: Begin, changeId: number, ops: DbOp[], expected: OpPreview[], restore = false): Promise<number[]> {
  return asWriter(begin, true, async (exec) => {
    const done = await runAll(exec, ops, restore, expected);
    const recs = done.flatMap((d) => d.recs).map((r, i) => ({ ...r, seq: i + 1 }));
    await exec('reset role'); // 기록 표는 함수 연결(postgres)만 쓴다 — ai_writer는 bot_* 권한이 없다
    if (recs.length) {
      await exec(`insert into public.bot_change_rows (change_id, seq, tbl, op, pk, old_row, new_row)
        select $1::bigint, (x->>'seq')::int, x->>'tbl', x->>'op', nullif(x->'pk', 'null'), nullif(x->'old_row', 'null'), nullif(x->'new_row', 'null')
          from jsonb_array_elements($2::jsonb) x`, [String(changeId), json(recs)]);
    }
    return done.map((d) => d.prev.count);
  });
}

/** 기록(bot_change_rows) → 되돌리는 동작. 행마다 처음 상태로: 지운 행 = 다시 넣기, 고친 행 = 원래 값, 넣은 행 = 지우기.
 *  지금 행이 「바꾼 뒤」 그대로가 아니면(그 뒤에 누가 바꿈) 건너뛰고 conflicts에. 같은 표·같은 값끼리 동작 하나로 묶는다(기록 역순). */
export async function undoPreviewDb(begin: Begin, rows: ChangeRow[]): Promise<{ ops: DbOp[]; conflicts: string[] }> {
  return asWriter(begin, false, async (exec) => {
    const conflicts: string[] = [];
    type Chain = { tbl: string; pk: Row; first: Row | null; last: Row | null; seq: number };
    const chains = new Map<string, Chain>(); // 표·기본키마다 첫 기록의 바꾸기 전(insert면 없음) ~ 마지막 기록의 바꾼 뒤(delete면 없음)
    for (const r of [...rows].sort((a, b) => a.seq - b.seq)) {
      if (!r.pk) {
        conflicts.push(`${r.tbl}: 기본키가 없어 되돌릴 수 없음`);
        continue;
      }
      const key = `${r.tbl} ${pkKey(r.pk)}`;
      const c = chains.get(key);
      if (c) Object.assign(c, { last: r.new_row as Row | null, seq: r.seq });
      else chains.set(key, { tbl: r.tbl, pk: r.pk, first: r.old_row as Row | null, last: r.new_row as Row | null, seq: r.seq });
    }
    const cache = new Map<string, Meta>();
    const groups = new Map<string, { op: DbOp; pks: Row[]; seq: number }>();
    const put = (key: string, op: () => DbOp, c: Chain, row?: Row) => {
      const g = groups.get(key) ?? { op: op(), pks: [], seq: 0 };
      groups.set(key, g);
      g.pks.push(c.pk);
      if (row) g.op.rows!.push(row);
      g.seq = Math.max(g.seq, c.seq);
    };
    for (const tbl of new Set([...chains.values()].map((c) => c.tbl))) {
      const m = await metaOf(exec, tbl, cache);
      const mine = [...chains.values()].filter((c) => c.tbl === tbl);
      if (!m.pk.length) {
        conflicts.push(...mine.map((c) => `${tbl} ${json(c.pk)}: 기본키가 없어 되돌릴 수 없음`));
        continue;
      }
      const T = `public.${q(tbl)}`, pks = m.pk.map(q).join(', ');
      const inPks = (list: Row[]) => `(${pks}) in (select ${pks} from jsonb_populate_recordset(null::${T}, ${lit(json(list))}::jsonb))`;
      const now = new Map(((await exec(`select to_jsonb(r) as j from (select ${m.cols.map(q).join(', ')} from ${T} where ${inPks(mine.map((c) => c.pk))}) r`)) as { j: Row }[])
        .map(({ j }) => [pkKey(pick(j, m.pk)), j]));
      for (const c of mine) {
        const cur = now.get(pkKey(c.pk));
        const last = c.last;
        if (last ? !cur || !Object.keys(last).every((k) => same(cur[k], last[k])) : cur) {
          conflicts.push(`${tbl} ${json(c.pk)}: 그 뒤에 바뀌어 건너뜀`);
          continue;
        }
        const first = c.first;
        if (!first) {
          if (last) put(`delete ${tbl}`, () => ({ op: 'delete', table: tbl }), c);
          continue; // 넣었다 지운 행 = 할 일 없음
        }
        if (!last) {
          const row = Object.fromEntries(Object.entries(first).filter(([k]) => m.cols.includes(k) && !m.gen.has(k)));
          put(`insert ${tbl} ${Object.keys(row).sort().join(',')}`, () => ({ op: 'insert', table: tbl, rows: [] }), c, row);
          continue;
        }
        const changed = Object.keys(first).filter((k) => m.cols.includes(k) && !m.gen.has(k) && !m.pk.includes(k) && !same(cur![k], first[k]));
        if (!changed.length) continue;
        const set = pick(first, changed);
        put(`update ${tbl} ${json(set)}`, () => ({ op: 'update', table: tbl, set }), c);
      }
      for (const g of groups.values()) if (g.op.table === tbl && g.op.op !== 'insert') g.op.where = inPks(g.pks);
    }
    return { ops: [...groups.values()].sort((a, b) => b.seq - a.seq).map((g) => g.op), conflicts };
  });
}

const line = (s: string) => (s.length > 300 ? `${s.slice(0, 300)}…` : s);
const brief = (list: { table: string; op: DbOp['op']; count: number }[]) =>
  list.slice(0, 3).map((p) => `${p.table} ${p.count}행 ${NAME[p.op]}`).join(', ') + (list.length > 3 ? ` 외 동작 ${list.length - 3}개` : '');
function render(prev: OpPreview[]): string {
  return prev.map((p, i) => [
    `${i + 1}) ${p.table} ${p.count}행 ${NAME[p.op]}${p.undoable ? '' : ' — 되돌리기 안 됨'}`,
    ...(p.warn ? [`⚠ ${p.warn}`] : []),
    ...p.sample.map((s) => line(p.op === 'insert' ? `+ ${json(s.after)}` : p.op === 'delete' ? `- ${json(s.before)}` : `${json(s.before)} → ${json(s.after)}`)),
    ...(p.count > p.sample.length ? [`…외 ${p.count - p.sample.length}행`] : []),
  ].join('\n')).join('\n');
}
const rowsOf = async (db: Db, id: number) => (await db.rpc<{ rows?: ChangeRow[] } | null>('bot_change_get', { p_id: id }))?.rows ?? [];
const expectedOf = (c: Change) => (Array.isArray(c.preview.ops) ? c.preview.ops : []) as OpPreview[];
const counted = (ops: DbOp[], counts: number[]) => brief(ops.map((o, i) => ({ table: o.table, op: o.op, count: counts[i] ?? 0 })));

/** makeFull registry의 db_change 동작. 되돌리기 실행(change.kind 'undo')은 원래 기록을 다시 읽어 되돌리는 동작을 다시 만들고, 미리보기와 같을 때만. */
export function dbKind(begin: Begin, db: Db): KindOps {
  return {
    async preview(_user, input) {
      const ops = parseOps(input);
      const prev = await previewDb(begin, ops);
      const reason = typeof input.reason === 'string' ? input.reason.slice(0, 500) : '';
      return { kind: 'db', summary: `DB 바꾸기 — ${brief(prev)}`, detail: { ops, reason }, preview: { ops: prev }, text: render(prev), undoable: prev.every((p) => p.undoable) };
    },
    async execute(_user, change) {
      if (change.kind === 'undo') {
        const { ops } = await undoPreviewDb(begin, await rowsOf(db, Number(change.detail.target)));
        return `되돌렸습니다 — ${counted(ops, await executeDb(begin, change.id, ops, expectedOf(change), true))}`;
      }
      const ops = parseOps(change.detail);
      return `바꿨습니다 — ${counted(ops, await executeDb(begin, change.id, ops, expectedOf(change)))}`;
    },
    async undo(_user, change) {
      if (expectedOf(change).some((p) => !p.undoable)) throw bad('되돌리기 안 되는 기록입니다(기본키 없는 표이거나 다른 표 행까지 함께 지운 삭제)');
      const { ops, conflicts } = await undoPreviewDb(begin, await rowsOf(db, change.id));
      if (!ops.length) throw new HttpError(409, 'stale', conflicts.length ? `되돌릴 행이 없습니다 — ${conflicts.length}행이 그 뒤에 바뀜` : '되돌릴 행이 없습니다');
      const prev = await previewDb(begin, ops, true);
      const skipped = conflicts.length ? [`⚠ 그 뒤에 바뀐 ${conflicts.length}행은 건너뜁니다:`, ...conflicts.slice(0, 20).map(line)] : [];
      return {
        kind: 'undo', summary: `되돌리기 #${change.id} — ${brief(prev)}`, detail: { target: change.id, skipped: conflicts.length },
        preview: { ops: prev }, text: [...skipped, render(prev)].join('\n'), undoable: prev.every((p) => p.undoable),
      };
    },
  };
}
