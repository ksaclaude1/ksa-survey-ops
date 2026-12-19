// 12-19 비서 전체 권한 db_change: ai_writer 역할로 미리 해 보고(rollback) [실행] 때 그새 바뀌었는지 보고 바꾸며, 바꾼 행으로 되돌린다.
// 진짜 Postgres(PGlite, 마이그레이션 그대로). pg.transaction = 매개변수를 받는 Begin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg, type Pg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import { makeDb } from '../../upload-session/db.ts';
import { HttpError } from '../../upload-session/errors.ts';
import type { BotUser } from '../handler.ts';
import type { Begin } from '../reader.ts';
import { makeFull, type ChangeRow } from '../full/confirm.ts';
import { AUTO_COLS, DB_CHANGE_TOOL, MAX_OPS, dbKind, executeDb, parseOps, previewDb, undoPreviewDb } from '../full/db_change.ts';

async function rig(t: { after(fn: () => unknown): void }) {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'salt:hash', true)`);
  await pg.query(`insert into notices (title, author) values ('가', '배준호'), ('나', '배준호'), ('다', '배준호')`);
  return { pg, begin: pg.transaction as Begin };
}
type Notice = { id: number; title: string; pinned: boolean; body: string };
const notices = async (pg: Pg) => (await pg.query(`select id::int, title, pinned, body from notices order by id`)) as Notice[];
const newChange = async (pg: Pg) => Number(((await pg.query(`select public.bot_change_create('배준호', '1', 1, 'db', '시험', '{}', '{}') as id`)) as { id: number }[])[0].id);
const changeRows = async (pg: Pg, id: number) => ((await pg.query(`select public.bot_change_get($1) as g`, [id])) as { g: { rows: ChangeRow[] } }[])[0].g.rows;
const isErr = (code: string, re?: RegExp) => (e: unknown) => e instanceof HttpError && e.code === code && (!re || re.test(e.detail ?? ''));
const hangul = /[가-힣]/;

test('parseOps: 틀린 모양은 한국어 이유로 거절', async (t) => {
  const bad = (input: unknown, re: RegExp) =>
    assert.throws(() => parseOps(input), (e: unknown) => isErr('bad_ops', re)(e) && hangul.test((e as HttpError).detail ?? ''), String(JSON.stringify(input)).slice(0, 80));
  bad(undefined, /배열/);
  bad({ ops: 'delete from users' }, /배열/);
  bad({ ops: Array.from({ length: MAX_OPS + 1 }, () => ({ op: 'delete', table: 'notices', where: 'true' })) }, /10/);
  bad({ ops: [{ op: 'upsert', table: 'notices', rows: [{ title: 'x' }] }] }, /insert/);
  bad({ ops: [{ op: 'delete', table: 'notices' }] }, /where/);
  bad({ ops: [{ op: 'delete', table: 'notices', where: '  ' }] }, /where/);
  bad({ ops: [{ op: 'delete', table: 'notices', where: `id = 1; delete from users` }] }, /;/);
  bad({ ops: [{ op: 'delete', table: 'notices', where: `id = 1 -- 주석` }] }, /--/);
  bad({ ops: [{ op: 'delete', table: 'notices', where: `id = 1 /* 주석 */` }] }, /\/\*/);
  bad({ ops: [{ op: 'update', table: 'notices', where: `set_config('role', 'postgres', true) is not null`, set: { title: 'x' } }] }, /함수/);
  bad({ ops: [{ op: 'update', table: 'notices', where: `"set_config"('role', 'postgres', true) is not null`, set: { title: 'x' } }] }, /함수/);
  bad({ ops: [{ op: 'delete', table: 'notices', where: 'x'.repeat(2001) }] }, /2000/);
  bad({ ops: [{ op: 'update', table: 'notices', where: 'true' }] }, /set/);
  bad({ ops: [{ op: 'update', table: 'notices', where: 'true', set: {} }] }, /set/);
  bad({ ops: [{ op: 'insert', table: 'notices', rows: [] }] }, /rows/);
  bad({ ops: [{ op: 'insert', table: 'notices', rows: [{ title: 'a', author: 'b' }, { title: 'c' }] }] }, /칸/);
  bad({ ops: [{ op: 'insert', table: 'Notices; drop', rows: [{ title: 'a' }] }] }, /표/);
  bad({ ops: [{ op: 'update', table: 'notices', where: 'true', set: { 'title"; --': 1 } }] }, /칸/);
  // 12-19 리뷰: where가 괄호 밖으로 나가 다른 표 행을 「바꾸기 전」으로 보여 주던 길 — 따옴표 밖 괄호가 맞아야 한다
  const del = (where: string) => ({ ops: [{ op: 'delete', table: 'notices', where }] });
  bad(del(`true) order by 1 limit 1) q, lateral (select * from other_t where (true`), /괄호/);
  bad(del(`(true`), /괄호/);
  bad(del(`true)`), /괄호/);
  bad(del(`title = 'a`), /따옴표/);
  bad(del(`title = $$a)$$`), /\$/); // $$ 글·$1은 안 받는다
  bad(del(`title = E'a\\')'`), /\\/); // 역슬래시는 안 받는다(E''를 PG와 다르게 읽을 수 있어서)
  // 밖으로 보내는 함수(pg_net·http 확장) — 스키마 이름 붙은 이름, http로 시작하는 호출
  bad(del(`net.http_get('x') is not null`), /스키마/);
  bad(del(`"net"."http_get"('x') is not null`), /스키마/);
  bad(del(`vault . secrets is not null`), /스키마/);
  bad(del(`http_get('x') is not null`), /http/);
  bad(del(`"HTTP"('x') is not null`), /http/);
  // 맞는 모양은 그대로(where 앞뒤 공백만 뺀다) — 따옴표 안의 괄호·점·$는 괜찮다
  assert.deepEqual(parseOps({ ops: [{ op: 'update', table: 'notices', where: ' id = 1 ', set: { title: 'x' } }], reason: '시험' }),
    [{ op: 'update', table: 'notices', where: 'id = 1', set: { title: 'x' } }]);
  for (const w of [`id = 1 and title like 'a.b'`, `title in ('a)', '(b', 'it''s $5')`, `(id = 1 or (pinned and body <> ''))`, `"title" = 'x' and id > 0.5`, `created_at > now() - interval '1 day'`]) {
    assert.equal(parseOps(del(w))[0].where, w);
  }

  // 없는 칸·없는 표·조건식 오류는 DB를 봐야 안다 — previewDb가 같은 bad_ops로(모델이 고쳐 다시 부르게 이유를 담아)
  const { begin } = await rig(t);
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'notices', where: 'true', set: { nope: 1 } }] })), isErr('bad_ops', /nope/));
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'no_such', where: 'true' }] })), isErr('bad_ops', /no_such/));
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'notices', where: 'nope = 1' }] })), isErr('bad_ops', /1번째.*nope/));
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'insert', table: 'notices', rows: [{ title: 'x', nope: 1 }] }] })), isErr('bad_ops', /nope/));
});

test('ai_writer: settings·bot_users·api_keys 쓰기 거절, users.pin_entry 수정 거절, notices 수정은 됨', async (t) => {
  const { pg, begin } = await rig(t);
  const asWriter = (sql: string) => pg.transaction(async (exec) => {
    await exec('set local role ai_writer');
    return exec(sql);
  });
  for (const sql of [
    `insert into settings (key, value) values ('x', '1')`, `update settings set value = '1'`, `delete from bot_users`, `delete from api_keys`,
    `delete from bot_full_control`, `insert into bot_change_rows (change_id) values (1)`, `update users set pin_entry = 'y'`,
    `insert into users (name, pin_entry) values ('새사람', 'y')`, `select pin_entry from users`,
  ]) await assert.rejects(asWriter(sql), /permission denied/, sql);
  await asWriter(`update notices set pinned = true where title = '가'`);
  // 12-19 최종 리뷰 I1: users는 읽기만 — 관리자·소유자·숨김·사용 칸은 web_action(관리자·소유자 규칙)으로만
  await assert.rejects(asWriter(`update users set is_admin = false where name = '배준호'`), /permission denied/);
  assert.deepEqual(await asWriter(`select name, is_admin from users`), [{ name: '배준호', is_admin: true }]);
  assert.deepEqual((await notices(pg)).map((n) => n.pinned), [true, false, false]);
  assert.deepEqual(await pg.query(`select is_admin, pin_entry from users`), [{ is_admin: true, pin_entry: 'salt:hash' }]);
  // db_change로도: pin_entry·settings는 없는 칸·표로 거절, users 고치기는 권한으로 거절(미리보기 단계에서)
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'users', where: `name = '배준호'`, set: { pin_entry: 'y' } }] })), isErr('bad_ops', /pin_entry/));
  for (const set of [{ is_admin: false }, { is_owner: true }, { hidden: true }, { active: false }]) {
    await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'users', where: `name = '배준호'`, set }] })), isErr('bad_ops', /permission denied/), JSON.stringify(set));
  }
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'insert', table: 'users', rows: [{ name: '새사람' }] }] })), isErr('bad_ops', /permission denied/));
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'settings', where: 'true' }] })), isErr('bad_ops', /settings/));
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'bot_users', where: 'true' }] })), isErr('bad_ops', /bot_users/));
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'users', where: `pin_entry = 'x'`, set: { active: false } }] })), isErr('bad_ops'));

  // 12-19 리뷰: ai_reader와 같은 비밀 칸(선점 토큰·텔레그램 방 번호)은 ai_writer도 못 보고 못 쓴다
  const tok = '00000000-0000-4000-8000-00000000abcd';
  await pg.query(`insert into iwizard_requests (actor, day, names, status, claim_token) values ('배준호', '2026-12-19', '{배준호}', 'done', '${tok}')`);
  for (const sql of [`select claim_token from iwizard_requests`, `update iwizard_requests set claim_token = null`, `update iwizard_requests set notify_chat = 1`,
    `update n1_requests set notify_chat = 1`, `update pc_jobs set notify_chat = 1`]) await assert.rejects(asWriter(sql), /permission denied/, sql);
  await asWriter(`update iwizard_requests set status = 'failed'`); // 다른 칸은 됨
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'iwizard_requests', where: 'true', set: { claim_token: null } }] })), isErr('bad_ops', /claim_token/));
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'iwizard_requests', where: `claim_token = '${tok}'` }] })), isErr('bad_ops'));
  const [d] = await previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'iwizard_requests', where: 'true' }] }));
  assert.equal(d.count, 1);
  assert.ok(!JSON.stringify(d).includes(tok) && !('claim_token' in (d.sample[0].before as object)));
  assert.equal(d.undoable, false); // 다시 넣으면 못 보는 칸이 사라진다
  assert.match(d.warn ?? '', /볼 수 없는 칸/);
  const [u] = await previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'iwizard_requests', where: 'true', set: { status: 'done' } }] }));
  assert.equal(u.undoable, true); // 고치기는 바꾼 칸만 되돌리니 됨
});

test('지우면 바꿀 수 없는 표까지 함께 지워지는(cascade) 삭제는 거절', async (t) => {
  const { pg, begin } = await rig(t);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', '1001', true, true)`);
  // users를 지우면 bot_users·bot_full_control … 이 함께 지워진다(FK 동작은 표 주인 권한이라 ai_writer 막기를 건너뜀)
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'users', where: `name = '배준호'` }] })), isErr('bad_ops', /bot_users/));
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'cities', where: 'false' }] })), isErr('bad_ops', /boundary_overwrites/)); // 행이 없어도
  assert.deepEqual(await pg.query(`select count(*)::int as n from bot_users`), [{ n: 1 }]);
  assert.deepEqual(await pg.query(`select count(*)::int as n from users`), [{ n: 1 }]);
  // 바꿀 수 있는 표로만 이어지면 경고만(boundaries → boundary_days)
  const [b] = await previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'boundaries', where: 'false' }] }));
  assert.match(b.warn ?? '', /boundary_days/);
});

test('미리보기는 아무것도 안 바꾼다, 개수·전후 예시가 맞다', async (t) => {
  const { pg, begin } = await rig(t);
  const before = await notices(pg);
  const [p] = await previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'notices', where: `title in ('가', '나')`, set: { pinned: true, body: '고침' } }] }));
  assert.equal(p.table, 'notices');
  assert.equal(p.op, 'update');
  assert.equal(p.count, 2);
  assert.deepEqual(p.sample, [
    { before: { body: '', pinned: false }, after: { body: '고침', pinned: true } },
    { before: { body: '', pinned: false }, after: { body: '고침', pinned: true } },
  ]);
  assert.match(p.hash, /^[0-9a-f]{64}$/);
  assert.equal(p.undoable, true);
  assert.equal(p.warn, undefined);
  assert.deepEqual(await notices(pg), before);
  assert.deepEqual(await pg.query(`select current_user::text as u`), [{ u: 'postgres' }]); // 역할이 새지 않음
  // 넣기·지우기 예시
  const [ins, del] = await previewDb(begin, parseOps({ ops: [
    { op: 'insert', table: 'notices', rows: [{ title: '라', author: '배준호' }] },
    { op: 'delete', table: 'notices', where: `title = '다'` },
  ] }));
  assert.equal(ins.count, 1);
  assert.equal(ins.sample[0].before, null);
  assert.equal((ins.sample[0].after as Notice).title, '라');
  assert.equal(del.count, 1);
  assert.equal((del.sample[0].before as Notice).title, '다');
  assert.equal(del.sample[0].after, null);
  assert.deepEqual(await notices(pg), before);
});

test('실행 = 미리보기 개수, bot_change_rows에 전후 행', async (t) => {
  const { pg, begin } = await rig(t);
  const ops = parseOps({ ops: [
    { op: 'update', table: 'notices', where: `title in ('가', '나')`, set: { pinned: true } },
    { op: 'insert', table: 'notices', rows: [{ title: '라', author: '배준호' }] },
  ] });
  const prev = await previewDb(begin, ops);
  const id = await newChange(pg);
  assert.deepEqual(await executeDb(begin, id, ops, prev), prev.map((p) => p.count));
  const now = await notices(pg);
  assert.deepEqual(now.map((n) => [n.title, n.pinned]), [['가', true], ['나', true], ['다', false], ['라', false]]);
  const rows = await changeRows(pg, id);
  // 넣은 행 id = 실제 id(미리보기의 rollback도 identity 번호는 쓴다)
  assert.deepEqual(rows.map((r) => [r.seq, r.tbl, r.op, r.pk]), [[1, 'notices', 'update', { id: 1 }], [2, 'notices', 'update', { id: 2 }], [3, 'notices', 'insert', { id: now[3].id }]]);
  assert.deepEqual(rows.slice(0, 2).map((r) => [(r.old_row as Notice).pinned, (r.new_row as Notice).pinned]), [[false, true], [false, true]]);
  assert.equal(rows[2].old_row, null);
  assert.equal((rows[2].new_row as Notice).title, '라');
  assert.deepEqual(await pg.query(`select current_user::text as u`), [{ u: 'postgres' }]);
});

test('그새 바뀌면 stale, 아무것도 안 바뀜', async (t) => {
  const { pg, begin } = await rig(t);
  const ops = parseOps({ ops: [{ op: 'update', table: 'notices', where: `title in ('가', '나')`, set: { pinned: true } }] });
  const prev = await previewDb(begin, ops);
  await pg.query(`update notices set body = '사람이 고침' where title = '나'`); // 대상 행 하나를 그새 고침
  const id = await newChange(pg);
  await assert.rejects(executeDb(begin, id, ops, prev), (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === 'stale');
  assert.deepEqual((await notices(pg)).map((n) => n.pinned), [false, false, false]);
  assert.deepEqual(await changeRows(pg, id), []);
  // 개수가 달라져도 stale
  const del = parseOps({ ops: [{ op: 'delete', table: 'notices', where: `title = '가'` }] });
  const prevDel = await previewDb(begin, del);
  await pg.query(`insert into notices (title, author) values ('가', '배준호')`);
  await assert.rejects(executeDb(begin, id, del, prevDel), isErr('stale'));
  assert.equal((await notices(pg)).length, 4);
});

test('5000행 넘으면 거절', async (t) => {
  const { pg, begin } = await rig(t);
  await pg.exec(`create table public.big_t (id int primary key, v int not null default 0);
    insert into public.big_t (id) select g from generate_series(1, 5001) g;
    select public.ai_writer_grant_all();`);
  await assert.rejects(previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'big_t', where: 'true', set: { v: 1 } }] })), isErr('bad_ops', /5000/));
  const [p] = await previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'big_t', where: 'id <= 5000', set: { v: 1 } }] }));
  assert.equal(p.count, 5000);
  assert.equal(p.sample.length, 10);
  assert.throws(() => parseOps({ ops: [{ op: 'insert', table: 'big_t', rows: Array.from({ length: 5001 }, (_, i) => ({ id: 6000 + i })) }] }), isErr('bad_ops', /5000/));
  assert.deepEqual(await pg.query(`select count(*)::int as n from big_t where v = 1`), [{ n: 0 }]);
});

test('여러 동작은 한 트랜잭션 — 두 번째가 실패하면 첫 번째도 없음', async (t) => {
  const { pg, begin } = await rig(t);
  // 미리보기에서 두 번째가 실패 → 이유에 몇 번째인지
  await assert.rejects(previewDb(begin, parseOps({ ops: [
    { op: 'update', table: 'notices', where: `title = '가'`, set: { pinned: true } },
    { op: 'insert', table: 'notices', rows: [{ title: ' ', author: '배준호' }] }, // title 검사 제약 위반
  ] })), isErr('bad_ops', /2번째/));
  // 실행 때 두 번째가 실패(그새 같은 키가 생김) → 첫 번째도 되돌아감
  await pg.exec(`create table public.atom_t (k text primary key); select public.ai_writer_grant_all();`);
  const ok = parseOps({ ops: [
    { op: 'update', table: 'notices', where: `title = '가'`, set: { pinned: true } },
    { op: 'insert', table: 'atom_t', rows: [{ k: 'a' }] },
  ] });
  const prev = await previewDb(begin, ok);
  await pg.query(`insert into atom_t (k) values ('a')`); // 그새 같은 키
  const id = await newChange(pg);
  await assert.rejects(executeDb(begin, id, ok, prev), isErr('bad_ops', /2번째/));
  assert.deepEqual((await notices(pg)).map((n) => n.pinned), [false, false, false]);
  assert.deepEqual(await changeRows(pg, id), []);
});

test('되돌리기: delete→다시 넣음, update→원래 값, insert→지움, 그 뒤 바뀐 행은 conflicts', async (t) => {
  const { pg, begin } = await rig(t);
  const ops = parseOps({ ops: [
    { op: 'delete', table: 'notices', where: `title = '가'` },
    { op: 'update', table: 'notices', where: `title in ('나', '다')`, set: { pinned: true } },
    { op: 'insert', table: 'notices', rows: [{ title: '라', author: '배준호' }] },
  ] });
  const id = await newChange(pg);
  await executeDb(begin, id, ops, await previewDb(begin, ops));
  await pg.query(`update notices set body = '사람이 고침' where title = '다'`); // 그 뒤에 사람이 고친 행
  const { ops: undo, conflicts } = await undoPreviewDb(begin, await changeRows(pg, id));
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /notices.*"id":3/);
  const done = await notices(pg);
  const prev = await previewDb(begin, undo, true);
  assert.deepEqual(done.map((n) => [n.id, n.title, n.pinned]), [[2, '나', true], [3, '다', true], [done[2].id, '라', false]]);
  assert.deepEqual(await notices(pg), done); // 미리보기는 안 바꿈
  const uid = await newChange(pg);
  await executeDb(begin, uid, undo, prev, true);
  assert.deepEqual(await notices(pg), [
    { id: 1, title: '가', pinned: false, body: '' }, // 지운 행이 같은 id로 돌아옴(identity)
    { id: 2, title: '나', pinned: false, body: '' },
    { id: 3, title: '다', pinned: true, body: '사람이 고침' }, // 그 뒤 바뀐 행은 건너뜀
  ]);
  assert.equal((await changeRows(pg, uid)).length, 3); // 되돌리기도 기록(다시 되돌릴 수 있게)
});

test('boundaries 자동 칸을 set하면 warn', async (t) => {
  const { begin } = await rig(t);
  assert.ok(AUTO_COLS.includes('status_auto') && AUTO_COLS.includes('done_m'));
  const [p] = await previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'boundaries', where: 'false', set: { status_auto: '완료', note: 'x' } }] }));
  assert.match(p.warn ?? '', /status_auto/);
  assert.match(p.warn ?? '', /web_action/);
  const [q] = await previewDb(begin, parseOps({ ops: [{ op: 'update', table: 'boundaries', where: 'false', set: { note: 'x' } }] }));
  assert.equal(q.warn, undefined);
  // 다른 표 행까지 함께 지우는 삭제(on delete cascade)는 경고 + 되돌리기 안 됨
  const [d] = await previewDb(begin, parseOps({ ops: [{ op: 'delete', table: 'boundaries', where: 'false' }] }));
  assert.match(d.warn ?? '', /boundary_days/);
  assert.equal(d.undoable, false);
});

test('dbKind: makeFull 미리보기 → [실행] → change_undo → [실행]', async (t) => {
  const { pg, begin } = await rig(t);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', '1001', true, true)`);
  await pg.query(`insert into bot_full_control (tg_id, name) values ('1001', '배준호') on conflict do nothing`);
  const db = makeDb({ SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY } as never, pg.fetch, () => {});
  const full = makeFull(db, { db_change: { def: DB_CHANGE_TOOL, change: dbKind(begin, db) } }, () => {});
  const admin: BotUser = { name: '배준호', is_admin: true, can_command: true, full_control: true };
  assert.ok(full.tools().some((d) => d.name === 'db_change'));
  await assert.rejects(full.preview(admin, 'db_change', { ops: [{ op: 'delete', table: 'notices' }] }, 1001, '1001'), isErr('bad_ops', /where/));
  const p = await full.preview(admin, 'db_change', { ops: [{ op: 'update', table: 'notices', where: `title <> '다'`, set: { pinned: true } }], reason: '시험' }, 1001, '1001');
  assert.match(p.text, /notices 2행 수정/);
  assert.match(p.text, /되돌리기: 됨$/);
  assert.match(await full.execute(admin, p.id, '1001'), /^바꿨습니다.*notices 2행 수정/);
  assert.deepEqual((await notices(pg)).map((n) => n.pinned), [true, true, false]);
  const u = await full.preview(admin, 'change_undo', { change_id: p.id }, 1001, '1001');
  assert.match(u.text, /^되돌리기/);
  assert.match(await full.execute(admin, u.id, '1001'), /^되돌렸습니다/);
  assert.deepEqual((await notices(pg)).map((n) => n.pinned), [false, false, false]);
  assert.deepEqual(await pg.query(`select id::int, status from bot_changes order by id`), [{ id: p.id, status: 'undone' }, { id: u.id, status: 'executed' }]);
  // 그새 바뀐 실행 = 실패 글, 아무것도 안 바뀜
  const p2 = await full.preview(admin, 'db_change', { ops: [{ op: 'delete', table: 'notices', where: `title = '가'` }] }, 1001, '1001');
  await pg.query(`update notices set body = '고침' where title = '가'`);
  assert.match(await full.execute(admin, p2.id, '1001'), /^실패: 그새 데이터가 바뀌었습니다/);
  assert.equal((await notices(pg)).length, 3);
});
