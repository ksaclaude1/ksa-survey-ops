// 12-17 사용자 「다른 것도 완료 메시지 안 받는 거 있으면 확인해서 만들어줘」: 매일 계산 다시·ETC 병합 완료 알림(20261217001200)
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from './pg.ts';

test('12-17 매일 계산·ETC 병합 완료 알림 → bot_outbox', async (t) => {
  const pg = await makePg((async () => Response.json({})) as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('관리', 'x', true), ('관리2', 'y', true)`);
  await pg.query(`insert into bot_users (name, tg_id) values ('관리', '7001')`);
  const today = `(now() at time zone 'Asia/Riyadh')::date`;
  const box = async () => (await pg.query(`select chat::text as chat, text from bot_outbox order by id`)) as { chat: string; text: string }[];
  const clear = () => pg.query('delete from bot_outbox');

  // 웹 [계산 다시] = 누른 사람 1:1로, 끝(ok)에 한 번
  const run = ((await pg.query(`select (app_compute_request('관리', ${today})->>'run_id')::bigint as id`))[0] as { id: string }).id;
  await pg.query(`update compute_runs set status = 'running' where id = $1`, [run]);
  assert.deepEqual(await box(), []);
  await pg.query(`update compute_runs set status = 'ok', finished_at = now(), warnings = '["제다: 시트: 하이더 기록 건너뜀"]' where id = $1`, [run]);
  const [m] = await box();
  assert.equal(m.chat, '7001');
  assert.match(m.text, /✅ 완료 — .* 매일 계산이 끝났습니다[\s\S]*확인할 것[\s\S]*건너뜀/);
  await clear();

  // 텔레그램 연결 안 한 관리자 = 안 보냄, 자동 계산 = 안 보냄
  const r2 = ((await pg.query(`select (app_compute_request('관리2', ${today})->>'run_id')::bigint as id`))[0] as { id: string }).id;
  await pg.query(`update compute_runs set status = 'failed' where id = $1`, [r2]);
  await pg.query(`insert into compute_runs (day, reason, status) values (${today}, 'deadline', 'queued')`);
  await pg.query(`update compute_runs set status = 'ok' where reason = 'deadline'`);
  assert.deepEqual(await box(), []);

  // 텔레그램 요청(방) — 뒤 계산에 밀려 닫히면 '실패' 대신 뒤 계산이 끝날 때 그 방으로
  const a = ((await pg.query(`select (app_compute_request('관리', ${today})->>'run_id')::bigint as id`))[0] as { id: string }).id;
  await pg.query(`select bot_set_notify('compute', $1, -500)`, [a]);
  await pg.query(`update compute_runs set status = 'running' where id = $1`, [a]);
  await pg.query(`insert into compute_runs (day, reason, status) values (${today}, 'late', 'queued')`);
  const b = ((await pg.query(`select max(id)::text as id from compute_runs`))[0] as { id: string }).id;
  await pg.query(`update compute_runs set status = 'running' where id = $1`, [b]);
  assert.deepEqual(await box(), []);
  await pg.query(`update compute_runs set status = 'failed', error = '러너 오류' where id = $1`, [b]);
  assert.deepEqual((await box()).map((x) => x.chat), ['-500']);
  assert.match((await box())[0].text, /❌ .* 매일 계산 실패[\s\S]*러너 오류/);
  await clear();

  // ETC: 웹 [다시 병합] = 누른 사람에게, 끝나면 한 번, 받는 곳은 비운다
  const day = '2026-12-15';
  const seq = ((await pg.query(`select app_etc_merge_request('관리', $1) as s`, [day]))[0] as { s: string }).s;
  await pg.query(`select etc_merge_finish($1, $2, '완료', 3, 2097152, 'ETC_20261215.zip', null)`, [day, seq]);
  const [e] = await box();
  assert.equal(e.chat, '7001');
  assert.match(e.text, /✅ 완료 — 2026-12-15 ETC 병합이 끝났습니다\n파일 3개 · 2\.0 MB\nETC_20261215\.zip/);
  assert.equal(((await pg.query(`select notify_chat from etc_merges where day = $1`, [day]))[0] as { notify_chat: unknown }).notify_chat, null);
  await clear();

  // 텔레그램 요청 방으로, 실패도
  const seq2 = ((await pg.query(`select app_etc_merge_request('관리2', $1) as s`, [day]))[0] as { s: string }).s;
  await pg.query(`select bot_set_notify_etc($1, -600)`, [day]);
  await pg.query(`select etc_merge_finish($1, $2, '실패', null, null, null, 'dispatch_failed')`, [day, seq2]);
  assert.deepEqual((await box()).map((x) => x.chat), ['-600']);
  assert.match((await box())[0].text, /❌ 2026-12-15 ETC 병합 실패[\s\S]*dispatch_failed/);
});
