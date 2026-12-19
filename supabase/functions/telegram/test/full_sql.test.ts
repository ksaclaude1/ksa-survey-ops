// 12-19 비서 전체 권한 표(bot_full_control)·변경 기록(bot_changes) SQL 시험 — 진짜 Postgres(PGlite), 마이그레이션 그대로
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg, type Pg } from '../../upload-session/test/pg.ts';

async function setup(pg: Pg) {
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'salt:hash', true)`);
  await pg.query(`insert into bot_users (name, tg_id, can_command) values ('배준호', '111', true)`);
  await pg.query(`insert into bot_full_control (tg_id, name) values ('111', '배준호') on conflict do nothing`);
}
const full = async (pg: Pg, tg: string) =>
  ((await pg.query(`select public.bot_user_by_tg($1)->'full_control' as f`, [tg])) as { f: unknown }[])[0]?.f;
const create = async (pg: Pg) =>
  ((await pg.query(`select public.bot_change_create('배준호','111',5,'db','요약','{}','{}') as id`)) as { id: string }[])[0].id;
const take = async (pg: Pg, id: string, tg: string) =>
  ((await pg.query(`select public.bot_change_take($1::bigint,$2) as r`, [id, tg])) as { r: { status: string; change?: { status: string } } }[])[0].r;

test('bot_user_by_tg: full_control은 표 + 같은 이름 + 관리자일 때만', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  assert.equal(await full(pg, '111'), true);
  // 다른 tg로 배준호 로그인 — 표에 그 tg가 없다
  await pg.query(`update bot_users set tg_id = '222' where name = '배준호'`);
  assert.equal(await full(pg, '222'), false);
  await pg.query(`update bot_users set tg_id = '111' where name = '배준호'`);
  assert.equal(await full(pg, '111'), true);
  await pg.query(`update users set is_admin = false where name = '배준호'`);
  assert.equal(await full(pg, '111'), false);
});

test('웹 저장·로그아웃 뒤에도 full_control 유지', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  await pg.query(`delete from bot_users`);
  await pg.query(`insert into bot_users (name, tg_id, can_command) values ('배준호', '111', true)`);
  assert.equal(await full(pg, '111'), true);
});

test('take는 한 번만', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  const id = await create(pg);
  const r = await take(pg, id, '111');
  assert.equal(r.status, 'ok');
  assert.equal(r.change?.status, 'running');
  assert.deepEqual(await take(pg, id, '111'), { status: 'gone' });
  assert.deepEqual(await take(pg, '999999', '111'), { status: 'gone' });
});

test('take는 다른 tg면 forbidden', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  const id = await create(pg);
  assert.deepEqual(await take(pg, id, '222'), { status: 'forbidden' });
  assert.equal((await take(pg, id, '111')).status, 'ok'); // 막힌 시도는 상태를 안 바꾼다
});

test('take는 10분 지나면 expired', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  const id = await create(pg);
  await pg.query(`update bot_changes set created_at = now() - interval '11 minutes' where id = $1`, [id]);
  assert.deepEqual(await take(pg, id, '111'), { status: 'expired' });
  assert.deepEqual(await pg.query(`select status from bot_changes where id = $1`, [id]), [{ status: 'expired' }]);
});

test('cancel·finish·get', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  const a = await create(pg);
  const q = async (sql: string, p: unknown[]) => ((await pg.query(sql, p)) as { v: unknown }[])[0].v;
  assert.equal(await q(`select public.bot_change_cancel($1::bigint,'222') as v`, [a]), false);
  assert.equal(await q(`select public.bot_change_cancel($1::bigint,'111') as v`, [a]), true);
  assert.equal(await q(`select public.bot_change_cancel($1::bigint,'111') as v`, [a]), false);
  const b = await create(pg);
  await take(pg, b, '111');
  await pg.query(`select public.bot_change_set_msg($1::bigint, 42)`, [b]);
  await pg.query(`select public.bot_change_finish($1::bigint,'executed','ok')`, [b]);
  await pg.query(`insert into bot_change_rows (change_id, seq, tbl, op, pk, old_row, new_row) values ($1, 1, 'users', 'update', '{}', '{}', '{}')`, [b]);
  const g = (await q(`select public.bot_change_get($1::bigint) as v`, [b])) as { change: { status: string; msg: number; executed_at: string | null }; rows: unknown[] };
  assert.equal(g.change.status, 'executed');
  assert.equal(g.change.msg, 42);
  assert.ok(g.change.executed_at);
  assert.equal(g.rows.length, 1);
});

test('cleanup은 30일 지난 것만 지우고 rows도 함께', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  const oldId = await create(pg);
  const newId = await create(pg);
  for (const id of [oldId, newId]) {
    await pg.query(`insert into bot_change_rows (change_id, seq, tbl, op) values ($1, 1, 'users', 'insert')`, [id]);
  }
  await pg.query(`update bot_changes set created_at = now() - interval '31 days' where id = $1`, [oldId]);
  const n = ((await pg.query(`select public.bot_changes_cleanup() as n`)) as { n: number }[])[0].n;
  assert.equal(n, 1);
  assert.deepEqual(await pg.query(`select id::text from bot_changes`), [{ id: String(newId) }]);
  assert.deepEqual(await pg.query(`select change_id::text from bot_change_rows`), [{ change_id: String(newId) }]);
});
