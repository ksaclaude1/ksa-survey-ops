// 12-16 텔레그램 비서 읽기 전용 조회: 쓰기·비밀 칸·여러 문장은 막히고 읽기는 된다(진짜 Postgres — PGlite, 마이그레이션 그대로)
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { readQuery, readSchema, type Begin } from '../reader.ts';

test('12-16 readQuery: ai_reader 읽기만', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'salt:hash', true)`);
  await pg.query(`insert into settings (key, value) values ('n1_test_secret', '"x"') on conflict do nothing`);
  const begin = pg.transaction as Begin;

  assert.deepEqual((await readQuery(begin, 'select name from users;')).rows, [{ name: '배준호' }]);
  await assert.rejects(readQuery(begin, 'select pin_entry from users'), /permission denied/);
  await assert.rejects(readQuery(begin, 'select * from users'), /permission denied/); // * 에 pin_entry가 있어 막힘
  await assert.rejects(readQuery(begin, 'select * from settings'), /permission denied/);
  await assert.rejects(readQuery(begin, 'select * from bot_users'), /permission denied/);
  await assert.rejects(readQuery(begin, 'select 1; delete from users'), /bad_sql/);
  await assert.rejects(readQuery(begin, 'delete from users'), /syntax|error/i); // select 안에 못 들어간다
  await assert.rejects(readQuery(begin, `select set_config('role', 'postgres', true)`), /bad_sql/);
  await assert.rejects(readQuery(begin, `select "set_config"('role', 'postgres', true)`), /bad_sql/);
  await assert.rejects(readQuery(begin, `select query_to_xml('select value from settings', true, false, '')`), /bad_sql/);
  await assert.rejects(readQuery(begin, `select U&"set\\005fconfig"('role', 'postgres', true)`), /bad_sql/);
  await assert.rejects(readQuery(begin, `select * from ts_stat('select ''se''||''t''')`), /bad_sql/);
  await assert.rejects(readQuery(begin, `select pg_advisory_lock(1)`), /bad_sql/);
  await assert.rejects(readQuery(begin, 'with x as (delete from users returning 1) select * from x'), /read-only|permission denied|WITH/i);
  const big = await readQuery(begin, 'select g from generate_series(1, 600) g');
  assert.equal(big.rows.length, 500);
  assert.equal(big.truncated, true);
  assert.equal((await pg.query(`select count(*)::int as n from users`))[0] instanceof Object, true);
  assert.deepEqual(await pg.query(`select name from users`), [{ name: '배준호' }]); // 아무것도 안 바뀜

  const schema = await readSchema(begin);
  assert.ok(schema.users.some((c) => c.startsWith('name ')));
  assert.ok(!schema.users.some((c) => c.startsWith('pin_entry')));
  assert.ok(!('settings' in schema) && !('bot_users' in schema) && !('api_keys' in schema));
  assert.ok('boundaries' in schema && 'compute_runs' in schema && 'n1_requests' in schema);
  // 12-17 ai_reader_grant_all: 대시보드 뷰·뒤에 생긴 표·뒤에 생긴 칸도 보이고, 방 번호·위클리 이미지는 안 보인다
  assert.ok('v_boundaries' in schema && 'pc_jobs' in schema && 'app_errors' in schema && 'storage_mirror' in schema);
  assert.ok(schema.iwizard_requests.some((c) => c.startsWith('full_log ')));
  assert.ok(!schema.iwizard_requests.some((c) => /^(claim_token|notify_chat) /.test(c)));
  assert.ok(!schema.n1_requests.some((c) => c.startsWith('notify_chat ')) && !schema.pc_jobs.some((c) => c.startsWith('notify_chat ')));
  assert.ok(!('pc_job_files' in schema));
  assert.deepEqual((await readQuery(begin, 'select count(*)::int as n from v_boundaries')).rows, [{ n: 0 }]);
  await assert.rejects(readQuery(begin, 'select notify_chat from n1_requests'), /permission denied/);
});
