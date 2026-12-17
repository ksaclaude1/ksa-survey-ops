// 12-17 점검(사용자 「아무 조치 못하는 오류를 최소화 · 친절한 알림 + 로그 + 텔레그램」):
// 문제 기록(app_error_report — 관리자 텔레그램, 30분 안 같은 것은 횟수만), 알림 보내기(보낸 것만 지움 · 6번이면 기록),
// 2분마다 청소(ops_tick — 멈춘 iWizard·PC 받기·계산·ETC 병합을 닫고 알림), 늦은 '끝남' 바로잡기, error_report 액션.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

type Row = Record<string, unknown>;

test('12-17 문제 기록: 관리자 텔레그램으로, 30분 안 같은 것은 횟수만, 관리자만 보기·풀기', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('관리', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id) values ('관리', '7001'), ('조사자', '7002')`);
  const rep = (msg: string) => pg.query(`select app_error_report('업로더', '조사자', 'ETC 받기', $1, 'OSError') as id`, [msg]);
  const a = ((await rep('etc.db가 잠겨 있습니다 — ROMIO를 닫고 다시'))[0] as { id: number }).id;
  const b = ((await rep('etc.db가 잠겨 있습니다 — ROMIO를 닫고 다시'))[0] as { id: number }).id;
  assert.equal(a, b);
  assert.deepEqual(await pg.query(`select count from app_errors`), [{ count: 2 }]);
  const out = (await pg.query(`select chat, text from bot_outbox`)) as { chat: number; text: string }[];
  assert.deepEqual(out.map((o) => Number(o.chat)), [7001]); // 관리자에게만, 한 번만
  assert.match(out[0].text, /⚠️ 확인이 필요합니다 \(업로더 · 조사자\)\n\[ETC 받기\] etc\.db가 잠겨 있습니다/);
  await rep('다른 글'); // 글이 다르면 새 기록·새 알림
  assert.equal(((await pg.query(`select count(*)::int as n from bot_outbox`))[0] as { n: number }).n, 2);

  await assert.rejects(pg.query(`select app_errors_get('조사자')`), /forbidden/);
  const list = ((await pg.query(`select app_errors_get('관리') as v`))[0] as { v: Row[] }).v;
  assert.equal(list.length, 2);
  await pg.query(`select app_errors_resolve('관리', $1)`, [a]);
  await rep('etc.db가 잠겨 있습니다 — ROMIO를 닫고 다시'); // 12-17 사용자 「확인 누르면 2번 이상 같은 알림 보내지마」: 푼 뒤에도 횟수만
  assert.equal(((await pg.query(`select count(*)::int as n from app_errors`))[0] as { n: number }).n, 2);
  assert.equal(((await pg.query(`select count(*)::int as n from bot_outbox`))[0] as { n: number }).n, 2);
});

test('12-17 알림 보내기: 꺼낸 글은 3분 뒤 다시, 보낸 것만 지움, 6번 실패면 버리고 문제 기록', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into bot_outbox (chat, text) values (1, '가'), (2, '나')`);
  const take = async () => ((await pg.query(`select bot_outbox_take() as v`))[0] as { v: { id: number; text: string }[] }).v;
  const first = await take();
  assert.deepEqual(first.map((r) => r.text), ['가', '나']);
  assert.deepEqual(await take(), []); // 3분 안에는 다시 안 줌(두 곳이 겹쳐 보내지 않게)
  await pg.query(`select bot_outbox_done($1::bigint[])`, [[first[0].id]]); // '가'만 보냄
  await pg.query(`update bot_outbox set next_at = now()`);
  assert.deepEqual((await take()).map((r) => r.text), ['나']); // 못 보낸 것은 다시
  await pg.query(`update bot_outbox set attempts = 6, next_at = now()`);
  assert.deepEqual(await take(), []);
  assert.equal(((await pg.query(`select count(*)::int as n from bot_outbox`))[0] as { n: number }).n, 0);
  assert.match(((await pg.query(`select message from app_errors`))[0] as { message: string }).message, /6번 보내지 못해 버렸습니다: 나/);
});

test('12-17 ops_tick: 멈춘 iWizard·PC 받기·계산·ETC 병합을 닫고 관리자에게 알림(대기 중인 계산은 그대로)', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('관리', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id) values ('관리', '7001')`);
  // iWizard: 올리는 중 연락 40분 없음 → 확인 필요, 받는 중 40분 → 다시 대기
  const iw = async (stage: string) => ((await pg.query(
    `insert into iwizard_requests (actor, day, names, status, stage, claimed_at, updated_at)
     values ('관리', '2026-12-16', '{조사자}', 'claimed', $1, now() - interval '40 minutes', now() - interval '40 minutes') returning id`, [stage]))[0] as { id: number }).id;
  const up = await iw('uploading'), dl = await iw('downloading');
  // PC 받기: 20분 대기 + 그 PC 업로더 소식 없음 → 취소 / 업로더가 살아 있으면 그대로
  await pg.query(`insert into pc_workers (name, worker, seen_at) values ('관리', 'pc-a', now())`);
  const pj = async (target: string) => ((await pg.query(
    `insert into pc_jobs (requested_by, target, kind, day, created_at, updated_at) values ('관리', $1, 'etc', '2026-12-16', now() - interval '20 minutes', now()) returning id`, [target]))[0] as { id: number }).id;
  const dead = await pj('조사자'), alive = await pj('관리');
  // 계산: 7시간 전에 시작해 아직 running → 실패 / 3시간 전 요청 queued → 그대로 / 5시간 전 요청, 방금 시작 → 그대로
  const run = async (status: string, req: string) => ((await pg.query(
    `insert into compute_runs (day, reason, status, requested_at) values ('2026-12-16', 'manual', 'queued', now() - $1::interval) returning id`, [req]))[0] as { id: number }).id;
  const stuck = await run('running', '8 hours'), queued = await run('queued', '3 hours'), fresh = await run('running', '5 hours');
  // 12-17(20261217001000): 러너는 한 번에 하나 — running은 하나씩(새로 시작하면 앞 running은 닫힘). fresh는 첫 청소 뒤에 시작.
  await pg.query(`update compute_runs set status = 'running' where id = $1`, [stuck]);
  await pg.query(`update compute_runs set started_at = now() - interval '7 hours' where id = $1`, [stuck]);
  // ETC: 2시간 전 시작한 병합 중 → 실패
  await pg.query(`insert into etc_merges (day, status, started_at, requested_at) values ('2026-12-16', '병합 중', now() - interval '2 hours', now() - interval '2 hours')`);

  const r = ((await pg.query(`select ops_tick() as v`))[0] as { v: Row }).v;
  assert.deepEqual(r, { iwizard: 2, pc_jobs: 1, compute: 1, etc: 1 });
  const st = async (tbl: string, id: number) => ((await pg.query(`select status from ${tbl} where id = $1`, [id]))[0] as { status: string }).status;
  assert.equal(await st('iwizard_requests', up), 'needs_review');
  assert.equal(await st('iwizard_requests', dl), 'pending');
  assert.equal(await st('pc_jobs', dead), 'cancelled');
  assert.equal(await st('pc_jobs', alive), 'pending');
  assert.equal(await st('compute_runs', stuck), 'failed');
  assert.equal(await st('compute_runs', queued), 'queued');
  await pg.query(`update compute_runs set status = 'running' where id = $1`, [fresh]);
  await pg.query(`select ops_tick()`);
  assert.equal(await st('compute_runs', fresh), 'running'); // 5시간 전 요청이어도 방금 시작 → 그대로
  assert.deepEqual(await pg.query(`select status from etc_merges`), [{ status: '실패' }]);
  const places = ((await pg.query(`select place from app_errors order by id`)) as { place: string }[]).map((x) => x.place);
  // 계산은 둘: 멈춘 것을 닫음 + 3시간째 대기(상태는 그대로, 알림만 한 번)
  assert.deepEqual(places, [`iWizard 업로드 ${up}번`, '매일 계산 2026-12-16', '매일 계산 2026-12-16', 'ETC 병합 2026-12-16']);
  assert.match(((await pg.query(`select message from app_errors order by id desc limit 1 offset 1`))[0] as { message: string }).message, /3시간째 시작되지 않았습니다/);
  assert.match(((await pg.query(`select error from pc_jobs where id = $1`, [dead]))[0] as { error: string }).error, /업로더를 켜고/);
  // 두 번째 차례: 이미 닫은 것은 또 알리지 않는다
  assert.deepEqual(((await pg.query(`select ops_tick() as v`))[0] as { v: Row }).v, { iwizard: 0, pc_jobs: 0, compute: 0, etc: 0 });
});

test('12-17 늦은 끝남 바로잡기 + error_report 액션(누구 = 로그인 이름, 출처는 정해진 것만)', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 조사자: eS }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-12-16T09:00:00Z'), () => {});
  const tok = await tokenFor(e, '조사자', eS);
  const call = async (body: Row) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as unknown };
  };
  await call({ action: 'me' });

  // 서버가 '소식 없음'으로 먼저 닫은 받기를 업로더가 늦게 '끝남' 보고 → 끝남으로, 다른 이유로 실패한 것은 그대로 409
  const job = async (err: string) => ((await pg.query(
    `insert into pc_jobs (requested_by, target, kind, day, status, error) values ('조사자', '조사자', 'etc', '2026-12-16', 'failed', $1) returning id`, [err]))[0] as { id: number }).id;
  const late = await job('업로더 소식 없음(10분) — 그 PC 업로더가 꺼졌을 수 있습니다');
  const real = await job('etc.db가 잠김');
  assert.equal((await call({ action: 'pc_job_update', id: late, status: 'done', result: 'D:\\x.db' })).status, 200);
  assert.deepEqual(await pg.query(`select status, error from pc_jobs where id = $1`, [late]), [{ status: 'done', error: null }]);
  assert.equal((await call({ action: 'pc_job_update', id: real, status: 'done' })).status, 409);

  assert.equal((await call({ action: 'error_report', source: '업로더', place: 'ETC 받기', message: 'C: 공간 부족 — 정리 후 다시', detail: 'ENOSPC', pc: 'DESKTOP-1' })).status, 200);
  assert.deepEqual(await pg.query(`select source, who, place, detail from app_errors`),
    [{ source: '업로더', who: '조사자 · DESKTOP-1', place: 'ETC 받기', detail: 'ENOSPC' }]);
  assert.equal((await call({ action: 'error_report', source: '서버', place: 'x', message: 'y' })).status, 400); // 서버 출처는 흉내 못 냄
  assert.equal((await call({ action: 'error_report', source: '웹', place: ' ', message: 'y' })).status, 400);
  assert.equal((await call({ action: 'errors_get' })).status, 403); // 조사자는 못 봄
});
