// 12-16 텔레그램 PC로 받기(20261217000100_pc_jobs.sql): 내 PC는 누구나·다른 PC는 관리자만, 그 사람 업로더만 가져감,
// 위클리는 이미지가 다 와야 가져감, 끝나면 이미지 지움, 텔레그램 알림(bot_outbox), 오래된 것 정리.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

test('12-16 pc_jobs: 요청·가져가기·위클리 이미지·알림', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-12-16T09:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  const call = async (token: string, body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  for (const tk of [admin, surveyor]) await call(tk, { action: 'me' });
  await pg.query(`insert into bot_users (name, tg_id) values ('조사자', '1002')`);
  const req = async (actor: string, target: string, kind: string, folder: string | null = null, files = 0, chat: number | null = null) =>
    (await pg.query('select app_pc_job_request($1, $2, $3, $4, $5, $6, $7, $8) as v', [actor, target, kind, '2026-12-15', folder, '{}', chat, files]))[0] as { v: any };

  // 조사자는 내 PC만, 관리자는 다른 PC도, 폴더는 드라이브부터
  await assert.rejects(req('조사자', '배준호', 'etc'), /forbidden/);
  await assert.rejects(req('조사자', '조사자', 'etc', 'reports'), /bad_request/);
  // 내일(리야드) — 12-17: 날짜를 박아 두면 그날이 오면 '내일'이 아니게 된다
  await assert.rejects(pg.query(`select app_pc_job_request('조사자', '조사자', 'etc', ((now() at time zone 'Asia/Riyadh')::date + 1), null, '{}', null, 0)`), /bad_request/);
  const mine = (await req('조사자', '조사자', 'etc', null, 0, 1002)).v;
  assert.equal(mine.worker_seen, null); // 그 PC 업로더가 아직 한 번도 안 옴
  const other = (await req('배준호', '조사자', 'control', 'D:\\보고서')).v;

  // 그 사람 업로더만 가져간다(다른 사람 것은 안 보임), 오래된 것부터
  assert.equal((await call(admin, { action: 'pc_job_claim', worker_id: 'pc-a' })).json.job, null);
  const j1 = (await call(surveyor, { action: 'pc_job_claim', worker_id: 'pc-s' })).json.job;
  assert.deepEqual([j1.id, j1.kind, j1.day, j1.folder, j1.status], [mine.id, 'etc', '2026-12-15', null, 'running']);
  const j2 = (await call(surveyor, { action: 'pc_job_claim', worker_id: 'pc-s' })).json.job;
  assert.deepEqual([j2.id, j2.folder], [other.id, 'D:\\보고서']);
  assert.deepEqual((await pg.query('select bot_pc_people() as v'))[0], { v: ['배준호', '조사자'] }); // 가져가러 온 업로더 = 그 PC가 있음
  assert.ok((await req('배준호', '조사자', 'etc')).v.worker_seen); // 이제 그 PC가 살아 있음을 안다

  // 끝·실패 — 남의 요청은 못 고침
  assert.equal((await call(admin, { action: 'pc_job_update', id: j1.id, status: 'done' })).status, 409);
  assert.equal((await call(surveyor, { action: 'pc_job_update', id: j1.id, status: 'done', result: 'D:\\dl\\ETC\\20261215_ETC\\x.db' })).status, 200);
  assert.equal((await call(surveyor, { action: 'pc_job_update', id: j2.id, status: 'failed', error: '없음' })).status, 200);
  assert.equal((await call(surveyor, { action: 'pc_job_update', id: j1.id, status: 'done' })).status, 409); // 이미 끝남

  // 텔레그램 알림: 요청한 방(chat) > 요청한 사람 1:1, 받는 중·끝
  const out = (await pg.query(`select chat, text from bot_outbox order by id`)) as { chat: number; text: string }[];
  assert.deepEqual(out.map((o) => o.chat), [1002, 1002]); // 내 요청만(관리자는 텔레그램 등록 안 함)
  assert.match(out[0].text, /^📥 2026-12-15 ETC 병합본 · 조사자 PC로 받기\(\d+번\)\n받는 중/);
  assert.match(out[1].text, /^✅ .*\n저장: D:\\dl\\ETC\\20261215_ETC\\x\.db$/);

  // 위클리: 이미지 2장이 다 와야 가져감 → 이미지 받기 → 끝나면 지움
  await pg.query(`update pc_jobs set status = 'cancelled' where status = 'pending'`); // 앞에서 남은 대기 비우기
  const w = (await req('조사자', '조사자', 'weekly', null, 2)).v;
  await pg.query(`select pc_job_file_put($1, 'weekly_20261215_1_main.png', $2)`, [w.id, btoa('PNG1')]);
  assert.equal((await call(surveyor, { action: 'pc_job_claim', worker_id: 'pc-s' })).json.job, null); // 한 장만 옴
  await pg.query(`select pc_job_file_put($1, 'weekly_20261215_1_alley.png', $2)`, [w.id, btoa('PNG2')]);
  assert.equal((await call(surveyor, { action: 'pc_job_claim', worker_id: 'pc-s' })).json.job.id, w.id);
  await assert.rejects(pg.query(`select pc_job_file_put($1, 'x.png', 'AA==')`, [w.id]), /conflict/); // 가져간 뒤엔 안 받음
  const files = (await call(surveyor, { action: 'pc_job_files', id: w.id })).json;
  assert.deepEqual(files.map((f: any) => [f.name, atob(f.data)]),
    [['weekly_20261215_1_alley.png', 'PNG2'], ['weekly_20261215_1_main.png', 'PNG1']]);
  assert.deepEqual((await call(admin, { action: 'pc_job_files', id: w.id })).json, []); // 남의 것은 안 보임
  await call(surveyor, { action: 'pc_job_update', id: w.id, status: 'done', result: 'D:\\dl\\위클리 (2장)' });
  assert.equal(((await pg.query(`select count(*)::int as n from pc_job_files`))[0] as { n: number }).n, 0);

  // 러너 실패 → 실패로(대기에 안 남음), 정리: 10분 소식 없는 받는 중 = 실패, 하루 지난 대기 = 취소
  const w2 = (await req('조사자', '조사자', 'weekly', null, 1)).v;
  await pg.query(`select pc_job_fail($1, '위클리 캡처 실패 — 로그인')`, [w2.id]);
  const a = (await req('배준호', '조사자', 'shp')).v;
  const b = (await req('배준호', '조사자', 'control')).v;
  await call(surveyor, { action: 'pc_job_claim', worker_id: 'pc-s' });
  await pg.query(`update pc_jobs set updated_at = now() - interval '11 minutes' where id = $1`, [a.id]);
  await pg.query(`update pc_jobs set created_at = now() - interval '2 days' where id = $1`, [b.id]);
  await pg.query('select pc_jobs_tidy()');
  assert.deepEqual(await pg.query(`select id, status from pc_jobs where id in ($1, $2, $3) order by id`, [w2.id, a.id, b.id]),
    [{ id: w2.id, status: 'failed' }, { id: a.id, status: 'failed' }, { id: b.id, status: 'cancelled' }]);
});

test('12-16 pc_jobs upload: 본인 PC만(관리자도 남의 PC 안 됨)·14일 안·같은 날 겹치면 409·알림 글', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id) values ('조사자', '1002')`);
  const today = ((await pg.query(`select ((now() at time zone 'Asia/Riyadh')::date)::text as d`))[0] as { d: string }).d;
  const old = ((await pg.query(`select ((now() at time zone 'Asia/Riyadh')::date - 15)::text as d`))[0] as { d: string }).d;
  const req = (actor: string, target: string, day: string, folder: string | null = null) =>
    pg.query('select app_pc_job_request($1, $2, $3, $4, $5, $6, $7, $8) as v', [actor, target, 'upload', day, folder, '{}', null, 0]);
  await assert.rejects(req('배준호', '조사자', today), /forbidden/); // 관리자도 남의 PC로 올리기는 안 됨
  await assert.rejects(req('조사자', '조사자', old), /bad_request/);
  await assert.rejects(req('조사자', '조사자', today, 'D:\\x'), /bad_request/); // 올리기엔 폴더 없음
  const id = ((await req('조사자', '조사자', today))[0] as { v: { id: number } }).v.id;
  await assert.rejects(req('조사자', '조사자', today), /conflict/);
  await pg.query(`update pc_jobs set status = 'running' where id = $1`, [id]);
  await pg.query(`update pc_jobs set status = 'done', result = '올렸습니다 — 파일 12개' where id = $1`, [id]);
  const out = (await pg.query(`select text from bot_outbox order by id`)) as { text: string }[];
  assert.match(out[0].text, new RegExp(`^📥 ${today} 조사DB 올리기 · 조사자 PC\\(\\d+번\\)\\n올리는 중`));
  assert.equal(out.length, 1); // 12-17: 올리기 끝은 바로 안 보내고 계산을 기다린다
  assert.equal(((await req('조사자', '조사자', today))[0] as { v: { id: number } }).v.id > id, true); // 끝난 뒤엔 다시 됨
});

test('12-17 계산 하나가 시작되면 결과를 못 적고 남은 앞 계산(running)은 실패로 닫힘 — 그 실패는 올리기 알림에 안 감', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id) values ('조사자', '1002')`);
  const day = ((await pg.query(`select ((now() at time zone 'Asia/Riyadh')::date)::text as d`))[0] as { d: string }).d;
  const jid = ((await pg.query('select app_pc_job_request($1, $1, $2, $3, null, $4, null, 0) as v', ['조사자', 'upload', day, '{}']))[0] as { v: { id: number } }).v.id;
  await pg.query(`update pc_jobs set status = 'running', started_at = now() - interval '10 minutes' where id = $1`, [jid]);
  await pg.query(`update pc_jobs set status = 'done', finished_at = now() where id = $1`, [jid]);
  const add = async () => ((await pg.query(`insert into compute_runs (day, reason, status, requested_at) values ($1, 'late', 'queued', clock_timestamp()) returning id`, [day]))[0] as { id: number }).id;
  const dead = await add();
  await pg.query(`update compute_runs set status = 'running' where id = $1`, [dead]); // 러너가 결과를 못 적고 끝남
  const next = await add();
  await pg.query(`update compute_runs set status = 'running' where id = $1`, [next]);
  const rows = await pg.query(`select id, status, error from compute_runs order by id`) as { id: number; status: string; error: string | null }[];
  assert.deepEqual(rows.map((r) => r.status), ['failed', 'running']);
  assert.match(rows[0].error!, new RegExp(`뒤 계산 run ${next}가 이어서`));
  const texts = async () => ((await pg.query(`select text from bot_outbox order by id`)) as { text: string }[]).map((r) => r.text);
  assert.equal((await texts()).filter((x) => x.startsWith('✅')).length, 0); // 밀려 닫힌 계산의 실패는 알리지 않음
  await pg.query(`update compute_runs set status = 'ok', finished_at = now() where id = $1`, [next]);
  assert.match((await texts()).at(-1)!, new RegExp(`📊 매일 계산 끝\\(run ${next}\\)`));
});

test('12-17 올리기 끝 알림 =그 업로드 뒤 계산이 끝날 때 한 번(경고 포함) · 계산이 안 돌면 10분 뒤 올리기만', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id) values ('조사자', '1002')`);
  const day = ((await pg.query(`select ((now() at time zone 'Asia/Riyadh')::date)::text as d`))[0] as { d: string }).d;
  const job = async () => {
    const id = ((await pg.query('select app_pc_job_request($1, $1, $2, $3, null, $4, null, 0) as v', ['조사자', 'upload', day, '{}']))[0] as { v: { id: number } }).v.id;
    await pg.query(`update pc_jobs set status = 'running', started_at = now() - interval '2 minutes' where id = $1`, [id]);
    return id;
  };
  const run = async (ago: string) => ((await pg.query(`insert into compute_runs (day, reason, status, requested_at) values ($1, 'late', 'running', now() - $2::interval) returning id`, [day, ago]))[0] as { id: number }).id;
  const finish = (rid: number, w: string[]) => pg.query(`update compute_runs set status = 'ok', finished_at = now(), warnings = $2::jsonb where id = $1`, [rid, JSON.stringify(w)]);
  const texts = async () => ((await pg.query(`select text from bot_outbox order by id`)) as { text: string }[]).map((r) => r.text);
  const waiting = async () => ((await pg.query(`select compute_upload_waiting($1::date) as w`, [day]))[0] as { w: boolean }).w;

  const id = await job();
  const before = await run('5 minutes'); // 업로드 전에 요청된 계산
  assert.equal(await waiting(), true); // 올리는 중 — 러너는 경고를 따로 안 보낸다
  await pg.query(`update pc_jobs set status = 'done', result = '올렸습니다', finished_at = now() where id = $1`, [id]);
  await finish(before, ['메카: 시트: 시트 탭 없음(메카) — 시트 기록 건너뜀']);
  assert.equal((await texts()).length, 1); // 앞선 계산이 끝나도 아직(📥 올리는 중만)
  const mine = await run('0 minutes');
  await finish(mine, ['메카: 시트: 시트 탭 없음(메카) — 시트 기록 건너뜀', '제다: ZD_1 완료된 바운더리 — 계산값 무시']);
  const t1 = (await texts()).at(-1)!;
  assert.match(t1, new RegExp(`^✅ ${day} 조사DB 올리기 · 조사자 PC\\(${id}번\\)\\n올렸습니다\\n📊 매일 계산 끝\\(run ${mine}\\)`));
  assert.match(t1, /⚠ 확인할 것\(웹 계산 기록\):\n- 메카: 시트: 시트 탭 없음\(메카\) — 시트 기록 건너뜀$/);
  assert.equal(await waiting(), false);
  await pg.query('select pc_jobs_tidy()');
  assert.equal((await texts()).length, 2); // 두 번 안 보냄

  // 계산이 안 돌면(전원 제출 전): 10분 뒤 올리기 결과만
  const id2 = await job();
  await pg.query(`update pc_jobs set status = 'done', finished_at = now() - interval '11 minutes', started_at = now() - interval '12 minutes' where id = $1`, [id2]);
  await pg.query(`delete from compute_runs`);
  await pg.query('select pc_jobs_tidy()');
  assert.match((await texts()).at(-1)!, /^✅ .*\(\d+번\)\n📊 매일 계산은 아직 안 돌았습니다/);
});