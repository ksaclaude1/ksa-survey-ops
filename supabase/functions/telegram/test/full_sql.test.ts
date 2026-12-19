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

test('12-19 최종 리뷰 M1: 2분 청소(ops_tick)가 30분 넘게 「실행 중」인 바꾸기·2시간 넘게 결과 없는 코드 고치기를 실패로 닫는다', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  // 바꾸기: [실행]은 만든 뒤 10분 안 — 만든 지 41분이면 30분 넘게 돈 것, 15분이면 아직
  const stuck = await create(pg), fresh = await create(pg), idle = await create(pg);
  for (const id of [stuck, fresh]) await take(pg, id, '111');
  await pg.query(`update bot_changes set created_at = now() - interval '41 minutes' where id in ($1, $2)`, [stuck, idle]); // idle = 미리보기만(실행 안 누름)
  await pg.query(`update bot_changes set created_at = now() - interval '15 minutes' where id = $1`, [fresh]);
  // 코드 고치기: 3시간 전 queued → 실패 + 요청한 방에 알림, 1시간 전은 그대로, 3시간 전이라도 결과가 온 것(reported)은 그대로
  const fix = async (ago: string) => {
    const [{ id }] = (await pg.query(`select bot_fix_create(null, '배준호', '111', 111, '문제', null)::int as id`)) as { id: number }[];
    await pg.query(`update bot_fixes set created_at = now() - $2::interval where id = $1`, [id, ago]);
    return id;
  };
  const late = await fix('3 hours'), soon = await fix('1 hour'), done = await fix('3 hours');
  await pg.query(`select bot_fix_report($1, '{"status":"changed","pr":7,"head_sha":"aaaa111","base_sha":"bbbb111"}'::jsonb)`, [done]);

  await pg.query(`select ops_tick()`);
  const ch = (await pg.query(`select id::text, status, result from bot_changes order by id`)) as { id: string; status: string; result: string | null }[];
  assert.deepEqual(ch.map((c) => [c.id, c.status]), [[String(stuck), 'failed'], [String(fresh), 'running'], [String(idle), 'previewed']]);
  assert.equal(ch[0].result, '실행 중 끊김 — 바뀐 것이 있는지 확인 필요');
  const fx = (await pg.query(`select id::int, status from bot_fixes order by id`)) as { id: number; status: string }[];
  assert.deepEqual(fx, [{ id: late, status: 'failed' }, { id: soon, status: 'queued' }, { id: done, status: 'reported' }]);
  const out = (await pg.query(`select chat::int, text from bot_outbox`)) as { chat: number; text: string }[];
  assert.equal(out.length, 1);
  assert.equal(out[0].chat, 111);
  assert.match(out[0].text, new RegExp(`코드 고치기 #${late}.*2시간`));
  // 다음 차례: 이미 닫은 것은 또 알리지 않는다
  assert.deepEqual(((await pg.query(`select public.bot_stuck_sweep() as v`)) as { v: unknown }[])[0].v, { changes: 0, fixes: 0 });
  assert.equal(((await pg.query(`select count(*)::int as n from bot_outbox`)) as { n: number }[])[0].n, 1);
});

test('12-19 최종 리뷰 I1·I2: ai_writer는 users를 읽기만(관리자·소유자 칸 못 씀), 계산·ETC 병합의 텔레그램 방 번호는 못 본다', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await setup(pg);
  const asWriter = (sql: string) => pg.transaction(async (exec) => {
    await exec('set local role ai_writer');
    return exec(sql);
  });
  for (const sql of [`update users set is_admin = false`, `update users set is_owner = true`, `update users set hidden = true`, `update users set active = false`,
    `insert into users (name) values ('새사람')`, `delete from users`,
    `select notify_chat from compute_runs`, `update compute_runs set notify_chat = 1`, `select notify_chat from etc_merges`, `update etc_merges set notify_chat = 1`,
  ]) await assert.rejects(asWriter(sql), /permission denied/, sql);
  assert.deepEqual(await asWriter(`select name, is_admin from users`), [{ name: '배준호', is_admin: true }]); // 읽기는 됨
  await asWriter(`update compute_runs set status = status`); // 다른 칸은 그대로 됨
  await asWriter(`select status from etc_merges`);
  assert.deepEqual(await pg.query(`select is_admin from users`), [{ is_admin: true }]);
});
