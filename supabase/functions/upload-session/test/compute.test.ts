// Plan 4 T3: 계산 요청 dispatch(compute.ts) + 전원 제출 자동 시작(compute_auto_start) + compute_request·city_set_main_calc.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { makeDriveStorage } from '../drive.ts';
import { resetTokenCache, type FetchFn } from '../google_token.ts';
import { HttpError } from '../errors.ts';
import { dbDir } from '../paths.ts';
import { riyadhToday } from '../validate.ts';
import { dispatchCompute } from '../compute.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-05T06:00:00Z');
const DAY = riyadhToday(NOW);
const TOKEN = 'ghp_secret_test_token_value';
const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

type Sent = { url: string; headers: Headers; body: unknown };

type Setup = {
  pg: Pg;
  drive: FakeDrive;
  e: Env;
  sent: Sent[];
  logs: unknown[][];
  handler: (req: Request) => Promise<Response>;
  tokens: Record<string, string>;
};

// 사용자: 관리자(조사 안 함), 가(진행중 배정), 나(진행예정 배정), 다(완료만 배정 → "전원"에서 빠짐).
async function setup(t: TestContext, opts: { github?: boolean; status?: number; hang?: boolean } = {}): Promise<Setup> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const sent: Sent[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://api.github.com/')) {
      const body = JSON.parse(String(init?.body));
      // 30차: 같은 전원 제출에 ETC 병합 dispatch도 간다 — 이 파일은 계산만 센다(ETC는 etc_merge.test.ts).
      if (body.event_type !== 'compute') return new Response(null, { status: 204 });
      sent.push({ url: u, headers: new Headers(init?.headers), body });
      // hang: GitHub가 멈춘 것처럼 — 넘겨받은 signal이 끊을 때까지 기다린다(signal이 없으면 영영 안 끝나 테스트가 멈춘다).
      if (opts.hang) {
        const signal = init?.signal;
        assert.ok(signal instanceof AbortSignal);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      }
      return new Response(null, { status: opts.status ?? 204 });
    }
    return pg.fetch(url, init);
  };
  const e: Env = opts.github === false ? env() : { ...env(), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: TOKEN };
  const users: [string, boolean, boolean][] = [['관리자', true, false], ['가', false, true], ['나', false, true], ['다', false, true]];
  const tokens: Record<string, string> = {};
  for (const [i, [name, admin, surveyor]] of users.entries()) {
    const entry = await pinEntry(String(1000 + i), String(i).repeat(32));
    await pg.query('insert into users (name, pin_entry, is_admin, is_surveyor) values ($1, $2, $3, $4)', [name, entry, admin, surveyor]);
    tokens[name] = await tokenFor(e, name, entry);
  }
  const [{ id }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  for (const [bid, who, status] of [['B1', '가', '진행중'], ['B2', '나', '진행예정'], ['B3', '다', '완료']]) {
    await pg.query('insert into boundaries (city_id, bid, polygon, assignee, status_auto) values ($1, $2, $3::jsonb, $4, $5)', [id, bid, POLYGON, who, status]);
  }
  const logs: unknown[][] = [];
  const handler = makeHandler(e, fetchFn, () => NOW, (...a) => logs.push(a));
  return { pg, drive, e, sent, logs, handler, tokens };
}

function call(s: Setup, who: string, body: unknown): Promise<Response> {
  return s.handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${s.tokens[who]}` }, body: JSON.stringify(body) }));
}

async function runs(pg: Pg): Promise<{ id: number; reason: string; status: string; error: string | null }[]> {
  return (await pg.query('select id::int as id, reason, status, error from compute_runs order by id')) as never;
}

const isHttp = (status: number, code: string) => (e: unknown) => e instanceof HttpError && e.status === status && e.code === code;

test('dispatch_sends_repository_dispatch: URL·헤더·본문, 토큰은 로그에 없음', async (t) => {
  const s = await setup(t);
  assert.equal((await call(s, '가', { action: 'skip_today' })).status, 200);
  assert.equal((await call(s, '나', { action: 'skip_today' })).status, 200);

  assert.equal(s.sent.length, 1);
  const [{ url, headers, body }] = s.sent;
  const [run] = await runs(s.pg);
  assert.equal(url, 'https://api.github.com/repos/owner/repo/dispatches');
  assert.equal(headers.get('Authorization'), `Bearer ${TOKEN}`);
  assert.equal(headers.get('Accept'), 'application/vnd.github+json');
  assert.deepEqual(body, { event_type: 'compute', client_payload: { day: DAY, reason: 'all_done', run_id: run.id } });
  assert.ok(!JSON.stringify(s.logs).includes(TOKEN));
});

test('dispatch_non_204_502: 204가 아니거나 네트워크 오류면 502 dispatch_failed', async () => {
  const e = { ...env(), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: TOKEN };
  const payload = { day: DAY, reason: 'manual' as const, run_id: 1 };
  for (const status of [200, 401, 404, 500]) {
    await assert.rejects(() => dispatchCompute(e, async () => new Response('{}', { status }), payload), isHttp(502, 'dispatch_failed'));
  }
  await assert.rejects(() => dispatchCompute(e, async () => { throw new TypeError('net'); }, payload), isHttp(502, 'dispatch_failed'));
});

test('all_done_triggers_once: 마지막 사람이 낼 때 한 번, 재시도는 queued가 막음, 완료만 배정된 사람은 안 기다림', async (t) => {
  const s = await setup(t);
  await call(s, '가', { action: 'skip_today' });
  assert.equal(s.sent.length, 0);
  assert.deepEqual(await runs(s.pg), []);

  await call(s, '나', { action: 'skip_today' });
  await call(s, '나', { action: 'skip_today' }); // 같은 날 다시(재시도)
  await call(s, '가', { action: 'skip_today' });

  const r = await runs(s.pg);
  assert.equal(r.length, 1);
  assert.deepEqual([r[0].reason, r[0].status], ['all_done', 'queued']);
  assert.equal(s.sent.length, 1);
});

test('late_upload_after_ok_triggers_late: 그날 ok 뒤의 제출은 late', async (t) => {
  const s = await setup(t);
  await call(s, '가', { action: 'skip_today' });
  await call(s, '나', { action: 'skip_today' });
  const [first] = await runs(s.pg);
  await s.pg.query("select compute_run_finish($1, 'ok', '[]'::jsonb, null)", [first.id]);

  await call(s, '가', { action: 'skip_today' });

  const r = await runs(s.pg);
  assert.deepEqual(r.map((x) => x.reason), ['all_done', 'late']);
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent[1].body, { event_type: 'compute', client_payload: { day: DAY, reason: 'late', run_id: r[1].id } });
});

test('upload_succeeds_even_if_dispatch_fails: dispatch 500이어도 complete는 200, 제출 기록 완료, run은 failed', async (t) => {
  const s = await setup(t, { status: 500 });
  await call(s, '가', { action: 'skip_today' });
  const day = DAY.replace(/-/g, '');
  const storage = makeDriveStorage(s.e, s.drive.fetch, () => {});
  const folder = await storage.ensurePath([...dbDir(day, '나'), 'DB']);
  await storage.putSmall(folder, 'etc.db', 'db');
  const f = (await storage.findFile(folder, 'etc.db'))!;

  const res = await call(s, '나', { action: 'complete', day, files: [{ rel: 'DB/etc.db', size: f.size, md5: f.md5 }] });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { missing: [] });
  assert.deepEqual(await s.pg.query('select state from submissions where day = $1 and name = $2', [DAY, '나']), [{ state: '완료' }]);
  assert.equal(s.sent.length, 1);
  const r = await runs(s.pg);
  assert.deepEqual(r.map((x) => [x.reason, x.status, x.error]), [['all_done', 'failed', 'dispatch_failed']]);

  // compute_auto_start 자체가 없어져도(DB 오류) 업로드는 성공.
  await s.pg.query('drop function compute_auto_start(date)');
  assert.equal((await call(s, '가', { action: 'skip_today' })).status, 200);
});

test('compute_request_admin_only: 조사자 403(run 없음), 관리자 {run_id} + manual dispatch, 보내기 실패는 502 + failed', async (t) => {
  const s = await setup(t);
  const today = riyadhToday(new Date()); // app_compute_request의 7일 창은 SQL now() 기준
  const denied = await call(s, '가', { action: 'compute_request', day: today });
  assert.equal(denied.status, 403);
  assert.deepEqual(await runs(s.pg), []);
  assert.equal((await call(s, '관리자', { action: 'compute_request', day: 'x' })).status, 400);

  const ok = await call(s, '관리자', { action: 'compute_request', day: today });
  assert.equal(ok.status, 200);
  const { run_id } = (await ok.json()) as { run_id: number };
  assert.deepEqual(s.sent.map((x) => x.body), [{ event_type: 'compute', client_payload: { day: today, reason: 'manual', run_id } }]);

  const s2 = await setup(t, { status: 422 });
  const bad = await call(s2, '관리자', { action: 'compute_request', day: today });
  assert.equal(bad.status, 502);
  assert.deepEqual(await bad.json(), { error: 'dispatch_failed', detail: 'github_422' });
  assert.deepEqual((await runs(s2.pg)).map((x) => [x.reason, x.status, x.error]), [['manual', 'failed', 'dispatch_failed']]);
});

test('github_not_configured_logs_only: 설정 없으면 run 행 없이 로그만, compute_request는 503', async (t) => {
  const s = await setup(t, { github: false });
  const res = await call(s, '관리자', { action: 'compute_request', day: riyadhToday(new Date()) });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'github_not_configured' });
  await call(s, '가', { action: 'skip_today' });
  assert.equal((await call(s, '나', { action: 'skip_today' })).status, 200);

  assert.equal(s.sent.length, 0);
  assert.deepEqual(await runs(s.pg), []);
  assert.ok(s.logs.some((l) => l[0] === 'compute' && l[1] === 'github_not_configured'));
});

test('no_targets_no_run: 진행중·진행예정 배정 조사자가 없으면 제출해도 run 없음', async (t) => {
  const s = await setup(t);
  await s.pg.query("update boundaries set status_auto = '완료' where bid in ('B1', 'B2')");
  const [{ n }] = (await s.pg.query("select count(*)::int as n from v_boundaries where status <> '완료'")) as { n: number }[];
  assert.equal(n, 0);
  assert.equal((await call(s, '다', { action: 'skip_today' })).status, 200);
  assert.deepEqual(await runs(s.pg), []);
  assert.equal(s.sent.length, 0);
});

test('dispatch_timeout_upload_still_ok: GitHub가 멈추면 시간 초과로 끊고 업로드는 200, run은 failed (10초)', async (t) => {
  const s = await setup(t, { hang: true });
  await call(s, '가', { action: 'skip_today' });
  assert.equal((await call(s, '나', { action: 'skip_today' })).status, 200);
  assert.deepEqual((await runs(s.pg)).map((x) => [x.reason, x.status, x.error]), [['all_done', 'failed', 'dispatch_failed']]);
});

test('running_rerun_is_late: 그날 run이 running이면 새 제출은 late', async (t) => {
  const s = await setup(t);
  await call(s, '가', { action: 'skip_today' });
  await call(s, '나', { action: 'skip_today' });
  const [first] = await runs(s.pg);
  await s.pg.query("select compute_run_finish($1, 'running', '[]'::jsonb, null)", [first.id]);
  await call(s, '가', { action: 'skip_today' });
  assert.deepEqual((await runs(s.pg)).map((x) => x.reason), ['all_done', 'late']);
});

test('city_set_main_calc: 관리자만, rst/gps만', async (t) => {
  const s = await setup(t);
  const [{ id }] = (await s.pg.query('select id::int as id from cities')) as { id: number }[];
  assert.equal((await call(s, '관리자', { action: 'city_set_main_calc', city_id: id, mode: 'x' })).status, 400);
  assert.equal((await call(s, '가', { action: 'city_set_main_calc', city_id: id, mode: 'gps' })).status, 403);
  const res = await call(s, '관리자', { action: 'city_set_main_calc', city_id: id, mode: 'gps' });
  assert.deepEqual(await res.json(), { main_calc: 'gps' });
});

test('skip_today_for_admin_only: 관리자만(조사자 403), 이름 검사 400, 조사자 아닌 이름 403, 완료면 409, 마지막이면 계산 요청', async (t) => {
  const s = await setup(t);
  const state = async (name: string) => (await s.pg.query('select state from submissions where day = $1 and name = $2', [DAY, name])) as { state: string }[];

  assert.equal((await call(s, '가', { action: 'skip_today_for', name: '나' })).status, 403);
  assert.deepEqual(await state('나'), []);
  for (const name of [undefined, null, '', 'x'.repeat(21), 3]) {
    assert.equal((await call(s, '관리자', { action: 'skip_today_for', name })).status, 400, String(name));
  }
  assert.equal((await call(s, '관리자', { action: 'skip_today_for', name: '관리자' })).status, 403); // 조사자 아님
  assert.equal((await call(s, '관리자', { action: 'skip_today_for', name: '없는사람' })).status, 403);

  await s.pg.query("insert into users (name, pin_entry, is_admin, is_surveyor, hidden) values ('숨은', $1, false, true, true)", [await pinEntry('1234')]);
  assert.equal((await call(s, '관리자', { action: 'skip_today_for', name: '숨은' })).status, 403); // 숨은 활성 조사자
  assert.deepEqual(await state('숨은'), []);

  const ok = await call(s, '관리자', { action: 'skip_today_for', name: '가' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { name: '가', state: '없음', rst_files: 0 });
  assert.deepEqual(await state('가'), [{ state: '없음' }]);
  assert.ok(s.logs.some((l) => l[0] === 'admin' && l[1] === 'skip_today_for' && l[2] === '가'));
  assert.ok(s.logs.some((l) => l[0] === 'req' && l[1] === '관리자' && l[2] === 'skip_today_for'));

  await s.pg.query("update submissions set state = '완료' where name = '가'");
  assert.equal((await call(s, '관리자', { action: 'skip_today_for', name: '가' })).status, 409); // 완료를 없음으로 안 내림
  assert.equal(s.sent.length, 0);
  assert.equal((await call(s, '관리자', { action: 'skip_today_for', name: '나' })).status, 200);
  assert.equal(s.sent.length, 1); // 전원 제출 → 계산 요청(조사자 본인 경로와 같다)
});

// 43차: 업로더에서 지난 날을 골라 올리면 그날을 다시 계산한다 — 전원 제출을 기다리지 않음, 오늘−6 ~ 어제만, 30분 안 중복 없음.
test('compute_past_start: 어제·6일 전은 late run, 오늘·7일 전은 null, 대기 run이 있으면 null', async (t) => {
  const s = await setup(t);
  const start = async (day: string) => ((await s.pg.query('select compute_past_start($1::date, $2::date) as r', [day, '2026-11-05'])) as { r: unknown }[])[0].r;
  assert.equal(await start('2026-11-05'), null);
  assert.equal(await start('2026-11-06'), null);
  assert.equal(await start('2026-10-29'), null); // 7일 전
  assert.equal(((await start('2026-11-04')) as { reason: string }).reason, 'late');
  assert.equal(await start('2026-11-04'), null); // 같은 날 대기 run
  assert.equal(((await start('2026-10-30')) as { reason: string }).reason, 'late');
  assert.deepEqual((await runs(s.pg)).map((x) => [x.reason, x.status]), [['late', 'queued'], ['late', 'queued']]);
});

test('past_day_upload_recomputes: 지난 날 complete는 전원 제출이 아니어도 그날 late 계산 dispatch, 오늘 것은 예전 그대로', async (t) => {
  const s = await setup(t);
  const past = '20261103';
  const storage = makeDriveStorage(s.e, s.drive.fetch, () => {});
  const folder = await storage.ensurePath([...dbDir(past, '가'), 'DB']);
  await storage.putSmall(folder, 'etc.db', 'db');
  const f = (await storage.findFile(folder, 'etc.db'))!;
  const res = await call(s, '가', { action: 'complete', day: past, files: [{ rel: 'DB/etc.db', size: f.size, md5: f.md5 }], edit: true });
  assert.equal(res.status, 200);
  assert.deepEqual((await runs(s.pg)).map((x) => x.reason), ['late']);
  assert.deepEqual(s.sent.map((x) => (x.body as { client_payload: { day: string } }).client_payload.day), ['2026-11-03']);
  await call(s, '가', { action: 'skip_today' }); // 오늘 — 나는 아직이라 run 없음
  assert.equal((await runs(s.pg)).length, 1);
});

// 리뷰 C1: 7~14일 전 지난 날 업로드는 계산하지 않는다 — compute_auto_start로 넘어가면 전원 제출·ok run이 있는 날에 'late'가 돌아
// 그날 다른 사람 daily_done·센 링크가 지워진다(rst가 지워진 날).
test('old_past_day_upload_no_compute: 8일 전 complete는 전원 제출·ok run이 있어도 run도 dispatch도 없음', async (t) => {
  const s = await setup(t);
  const old = '20261028'; // NOW(11-05) − 8일
  await s.pg.query("insert into submissions (day, name, state, rst_files) values ('2026-10-28', '나', '완료', 1), ('2026-10-28', '가', '완료', 1)");
  await s.pg.query("insert into compute_runs (day, reason, status, requested_at, finished_at) values ('2026-10-28', 'deadline', 'ok', now(), now())");
  const storage = makeDriveStorage(s.e, s.drive.fetch, () => {});
  const folder = await storage.ensurePath([...dbDir(old, '가'), 'DB']);
  await storage.putSmall(folder, 'etc.db', 'db');
  const f = (await storage.findFile(folder, 'etc.db'))!;
  const res = await call(s, '가', { action: 'complete', day: old, files: [{ rel: 'DB/etc.db', size: f.size, md5: f.md5 }], edit: true });
  assert.equal(res.status, 200);
  assert.deepEqual((await runs(s.pg)).map((x) => x.reason), ['deadline']); // 새 run 없음
  assert.equal(s.sent.length, 0);
});

test('compute_run_finish_skipped: 러너가 보관 창 밖의 날을 skipped + 이유로 닫는다', async (t) => {
  const s = await setup(t);
  const [{ id }] = (await s.pg.query("select compute_run_start('2026-10-28'::date, 'late', null)::int as id")) as { id: number }[];
  await s.pg.query("select compute_run_finish($1, 'skipped', '[]'::jsonb, 'rst 보관 기간')", [id]);
  assert.deepEqual((await runs(s.pg)).map((x) => [x.status, x.error]), [['skipped', 'rst 보관 기간']]);
});

// 112차(사용자 「각자 계산은 개인이 업로드 할 때마다 바로」): 전원 제출 전이어도 새 '완료' 제출마다 그날 계산 — 대기 run이 있으면 합침
test('b112_each_upload_starts_run_merged_while_queued', async (t) => {
  const s = await setup(t);
  const start = async () => ((await s.pg.query('select compute_auto_start($1) as r', [DAY])) as { r: { reason: string } | null }[])[0].r;
  assert.equal(await start(), null); // 제출 없음
  await s.pg.query("insert into submissions (day, name, state, rst_files) values ($1, '나', '완료', 1)", [DAY]);
  assert.equal((await start())?.reason, 'late'); // '가'가 아직인데도(전원 제출 전) 시작
  assert.equal(await start(), null); // 대기 run이 있으면 합침
  const [first] = await runs(s.pg);
  await s.pg.query("select compute_run_finish($1, 'ok', '[]'::jsonb, null)", [first.id]);
  assert.equal(await start(), null); // 그 뒤 새 완료 제출이 없음
  await s.pg.query("update submissions set at = now() + interval '1 second' where day = $1 and name = '나'", [DAY]); // 다시 올림
  assert.equal((await start())?.reason, 'late');
  const [, second] = await runs(s.pg);
  await s.pg.query("select compute_run_finish($1, 'ok', '[]'::jsonb, null)", [second.id]);
  await s.pg.query("insert into submissions (day, name, state, rst_files) values ($1, '가', '없음', 0)", [DAY]);
  assert.equal((await start())?.reason, 'late'); // '없음'이 마지막 사람이면 전원 제출 → 시작(ok가 있으니 late)
});

test('b123_alley_reset: 골목길만 처음으로(백업 남김), 메인도로·영상·담당은 그대로', async (t) => {
  const { readFileSync } = await import('node:fs');
  const s = await setup(t);
  const [{ id }] = (await s.pg.query("select id from cities where name = '테스트시'")) as { id: number }[];
  await s.pg.query("insert into boundaries (city_id, bid, polygon, kind, assignee, status_auto) values ($1, 'M1', $2::jsonb, 'main', '가', '진행중')", [id, POLYGON]);
  await s.pg.query(`update boundaries set status_manual = '완료', status_manual_at = now(), manual_by = '관리자', manual_at = now(),
      start_manual = '2026-11-01', end_manual = '2026-11-03', done_m = 500, done_rk4_m = 100, field_done = true, field_done_at = now(),
      video_done = true, note = 'n' where city_id = $1 and bid in ('B1', 'M1')`, [id]);
  await s.pg.query("insert into counted_links (city_id, kind, link_idx, bid, first_day) values ($1, 'alley', 1, 'B1', '2026-11-02'), ($1, 'main', 2, 'M1', '2026-11-02')", [id]);
  await s.pg.query("insert into boundary_days (city_id, day, bid, status, done_m) values ($1, '2026-11-02', 'B1', '진행중', 5), ($1, '2026-11-02', 'M1', '진행중', 5)", [id]);
  await s.pg.query('drop table backup_123_boundaries, backup_123_counted_links, backup_123_boundary_days');
  await s.pg.exec(readFileSync(new URL('../../../migrations/20261124000900_alley_reset.sql', import.meta.url), 'utf8'));
  const q = async (bid: string) => ((await s.pg.query(`select status_manual, status_auto, manual_done, start_manual, end_manual, done_m, done_rk4_m,
      field_done, video_done, assignee, note from boundaries where city_id = $1 and bid = $2`, [id, bid])) as Record<string, unknown>[])[0];
  const b1 = await q('B1');
  assert.deepEqual([b1.status_manual, b1.status_auto, b1.manual_done, b1.start_manual, b1.end_manual, Number(b1.done_m), Number(b1.done_rk4_m), b1.field_done],
    [null, '진행예정', false, null, null, 0, 0, false]);
  assert.deepEqual([b1.video_done, b1.assignee, b1.note], [true, '가', 'n']);
  const m1 = await q('M1');
  assert.deepEqual([m1.status_manual, Number(m1.done_m)], ['완료', 500]);
  assert.equal((await q('B3')).status_auto, '진행예정'); // 자동 완료도 내린다
  const kinds = (await s.pg.query('select kind from counted_links where city_id = $1', [id])) as { kind: string }[];
  assert.deepEqual(kinds.map((r) => r.kind), ['main']);
  assert.deepEqual(((await s.pg.query('select bid from boundary_days')) as { bid: string }[]).map((r) => r.bid), ['M1']);
  assert.equal(((await s.pg.query("select count(*)::int as n from backup_123_boundaries where status_manual = '완료'")) as { n: number }[])[0].n, 1);
  assert.equal(((await s.pg.query('select count(*)::int as n from backup_123_counted_links')) as { n: number }[])[0].n, 1);
});
