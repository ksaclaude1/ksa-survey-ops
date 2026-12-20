// 169차 iWizard 작업 대기열: 요청 → 선점(한 건씩, 다른 관리자 요청도) → 단계 기록 → 완료. 끊긴 선점: 업로드 전이면 다시 대기,
// 업로드 시작 뒤면 needs_review(자동 재실행 금지). 다른 토큰·끝난 작업 갱신 = 409. 조사자 = 403.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-28T09:00:00Z');
const DAY = '2026-11-27';

async function setup(t: TestContext) {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: 'ghp_x' };
  const dispatches: { event_type: string; client_payload: Record<string, unknown> }[] = [];
  const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith('https://api.github.com/')) {
      dispatches.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }
    return pg.fetch(url, init);
  };
  const deferred: Promise<unknown>[] = []; // 12-20: 응답 뒤 일(iWizard 로그 Drive 저장 등)을 시험이 기다릴 수 있게
  const handler = makeHandler(e, fetchFn, () => NOW, quiet, { defer: (p) => void deferred.push(p) });
  const settle = () => Promise.all(deferred.splice(0));
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  const call = async (token: string, body: unknown) => {
    const r = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: r.status, body: await r.json() };
  };
  await call(admin, { action: 'me' });
  await call(surveyor, { action: 'me' });
  await pg.query(`insert into submissions(day, name, state) values ('${DAY}', '조사자', '완료')`);
  return { call, admin, surveyor, pg, dispatches, drive, settle };
}

test('12-20 iWizard 로그 Drive 저장: 끝나면 조사DB/iWizard_로그/{날짜}에 txt(실패는 오류·자세히도) · 실행기 응답은 {}', async (t) => {
  const { call, admin, pg, drive, settle } = await setup(t);
  const fileNamed = (name: string) => [...drive.files.values()].find((f) => f.name === name);
  const pathOf = (id: string): string[] => {
    const f = drive.files.get(id);
    return f ? [...pathOf(f.parent), f.name] : [];
  };
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  assert.deepEqual((await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'uploading', log: '끝 150줄' })).body, {});
  await settle();
  assert.equal([...drive.files.values()].some((f) => f.name.startsWith('iwizard_')), false); // 중간 단계는 저장 안 함
  const r = await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'failed', error: '로그인 실패', detail: '[오류 창] 인증 실패', full_log: 'ERROR 줄' });
  assert.deepEqual([r.status, r.body], [200, {}]); // 로그를 실행기로 되돌려 보내지 않는다
  await settle();
  const f = fileNamed(`iwizard_${id}_20261127_실패.txt`);
  assert.ok(f, 'Drive에 실패 로그 없음');
  assert.deepEqual(pathOf(f.parent).slice(-4), ['KSA_조사관리', '조사DB', 'iWizard_로그', '20261127']);
  assert.match(f.content!, /^iWizard 요청 \d+번 · 2026-11-27 · 조사자\n결과: 실패\n저장: 2026-11-28 12:00 \(리야드\)\n\n\[오류\]\n로그인 실패\n\n\[오류 자세히 — 오류 창·실행기 기록\]\n\[오류 창\] 인증 실패\n\n\[iWizard 로그\]\nERROR 줄$/);

  // 완료: 오류 칸 없이 로그만(full_log 없으면 마지막 실시간 로그)
  const id2 = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const c2 = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  await call(admin, { action: 'iwizard_update', id: id2, claim_token: c2.claim_token, stage: 'extracting', log: '실시간 끝' });
  await call(admin, { action: 'iwizard_update', id: id2, claim_token: c2.claim_token, stage: 'done' });
  await settle();
  assert.match(fileNamed(`iwizard_${id2}_20261127_완료.txt`)!.content!, /결과: 완료\n저장: .*\n\n\[iWizard 로그\]\n실시간 끝$/);

  // Drive가 막혀도 보고는 성공 · 문제 기록에 남긴다
  const id3 = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const c3 = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  drive.quota = true;
  assert.equal((await call(admin, { action: 'iwizard_update', id: id3, claim_token: c3.claim_token, stage: 'done', full_log: 'x' })).status, 200);
  await settle();
  drive.quota = false;
  assert.equal(fileNamed(`iwizard_${id3}_20261127_완료.txt`), undefined);
  const errs = (await pg.query(`select message from app_errors where place = 'iWizard 로그 Drive 저장'`)) as { message: string }[];
  assert.equal(errs.length, 1);
  assert.match(errs[0].message, new RegExp(`요청 ${id3}번 로그를 Drive에 저장하지 못했습니다`));
});

test('178차 iwizard_etc_merge: 조사DB·영상조사DB에 둘 다 있는 이름만 러너로 · 선점 토큰·겹침 없으면 거절', async (t) => {
  const { call, admin, surveyor, pg, dispatches } = await setup(t);
  await pg.query(`insert into submissions(day, name, state) values ('${DAY}', '배준호', '완료')`);
  await pg.query(`insert into video_uploads(day, name) values ('${DAY}', '조사자'), ('${DAY}', '영상가')`);
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['배준호', '조사자'], videos: ['조사자', '영상가'] })).body;
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  const nonce = '11111111-2222-3333-4444-555555555555';
  const r = await call(admin, { action: 'iwizard_etc_merge', id, claim_token: c.claim_token, nonce });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.names, ['조사자']);
  assert.deepEqual(dispatches, [{ event_type: 'iwizard_etc', client_payload: { job: id, day: DAY, names: ['조사자'], nonce } }]);
  assert.equal((await call(admin, { action: 'iwizard_etc_merge', id, claim_token: '00000000-0000-0000-0000-000000000000', nonce })).status, 409);
  assert.equal((await call(admin, { action: 'iwizard_etc_merge', id, claim_token: c.claim_token, nonce: 'x' })).status, 400);
  assert.equal((await call(surveyor, { action: 'iwizard_etc_merge', id, claim_token: c.claim_token, nonce })).status, 403);
  await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'failed' });
  const only = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['배준호'], videos: ['영상가'] })).body;
  const c2 = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  assert.equal(c2.id, only);
  assert.equal((await call(admin, { action: 'iwizard_etc_merge', id: only, claim_token: c2.claim_token, nonce })).status, 400); // 겹침 없음
  assert.equal(dispatches.length, 1);
});

test('12-16 iwizard_request 중복 막기: 같은 요청은 같은 번호, 대기·진행 중과 같은 날·같은 사람이면 409, 끝나면 다시 됨', async (t) => {
  const { call, admin, pg } = await setup(t);
  await pg.query(`insert into submissions(day, name, state) values ('${DAY}', '배준호', '완료')`);
  await pg.query(`insert into video_uploads(day, name) values ('${DAY}', '조사자')`);
  const a = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body, a); // 두 번 누름 = 같은 번호
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자', '배준호'] })).status, 409); // 겹침
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: [], videos: ['조사자'] })).status, 409); // 같은 사람 영상도
  const b = await call(admin, { action: 'iwizard_request', day: DAY, names: ['배준호'] }); // 안 겹치는 사람은 됨
  assert.equal(b.status, 200);
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job; // 진행 중에도 막힘
  assert.equal(c.id, a);
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).status, 409);
  await pg.query(`delete from iwizard_requests where id = ${b.body}`); // iwizard_live = 가장 최근 요청 — a를 보게
  await call(admin, { action: 'iwizard_update', id: a, claim_token: c.claim_token, stage: 'uploading', log: '끝 150줄', full_log: '중간엔 안 씀' });
  assert.equal((await call(admin, { action: 'iwizard_live' })).body.job.log, '끝 150줄');
  await call(admin, { action: 'iwizard_update', id: a, claim_token: c.claim_token, stage: 'done', full_log: '전체1\n전체2' }); // 실행기 v19
  const live = (await call(admin, { action: 'iwizard_live' })).body.job;
  assert.equal(live.id, a);
  assert.equal(live.log, '[iWizard 로그 — 전체]\n전체1\n전체2'); // 끝난 뒤 업로더 창 = 전체 로그
  assert.equal((await call(admin, { action: 'iwizard_update', id: a, claim_token: c.claim_token, stage: 'done', full_log: 1 })).status, 400);
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).status, 200); // 끝난 뒤 다시 올리기는 됨
});

test('12-16 iwizard_claim cities: 그날 이하 마지막 upload_city 도시, 없으면 빠짐', async (t) => {
  const { call, admin, pg } = await setup(t);
  await pg.query(`insert into cities(name) values ('제다'), ('리야드')`);
  await pg.query(`insert into upload_city(name, day, city_id) select '조사자', '2026-11-20', id from cities where name = '리야드'`);
  await pg.query(`insert into upload_city(name, day, city_id) select '조사자', '${DAY}', id from cities where name = '제다'`);
  await pg.query(`insert into upload_city(name, day, city_id) select '조사자', '2026-11-28', id from cities where name = '리야드'`); // 뒤 날은 안 씀
  await pg.query(`insert into upload_city(name, day, city_id) select '배준호', '2026-11-20', id from cities where name = '리야드'`); // 영상만 — 앞선 날
  await pg.query(`insert into video_uploads(day, name) values ('${DAY}', '배준호'), ('${DAY}', '영상가')`);
  await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'], videos: ['배준호', '영상가'] });
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  assert.deepEqual(c.cities, { 조사자: '제다', 배준호: '리야드' });
});

test('iwizard_jobs: 요청 → 선점 → 단계 → 완료, 대기 없으면 null', async (t) => {
  const { call, admin } = await setup(t);
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'laptop-1' })).body.job;
  assert.equal(c.id, id);
  assert.equal(c.day, DAY);
  assert.deepEqual(c.names, ['조사자']);
  assert.match(c.claim_token, /^[0-9a-f-]{36}$/);
  assert.equal((await call(admin, { action: 'iwizard_claim', worker_id: 'laptop-1' })).body.job, null); // 한 건만
  for (const stage of ['uploading', 'extracting', 'publishing', 'done']) {
    assert.equal((await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage })).status, 200);
  }
  const jobs = (await call(admin, { action: 'iwizard_jobs', day: DAY })).body;
  assert.equal(jobs[0].status, 'done');
  assert.equal(jobs[0].stage, 'done');
  assert.equal((await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'failed' })).status, 409); // 끝난 작업
});

test('177차 iwizard_request: 영상조사DB(그날 올린 이름)만 또는 함께 · 안 올린 이름 400 · 선점·목록에 videos', async (t) => {
  const { call, admin, pg } = await setup(t);
  await pg.query(`insert into video_uploads(day, name) values ('${DAY}', '영상가')`);
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: [], videos: ['없는사람'] })).status, 400);
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: [], videos: [] })).status, 400);
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'], videos: ['영상가'] })).body;
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'], videos: ['영상가'] })).body, id); // 두 번 눌러도 하나
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: [], videos: ['영상가'] })).status, 409); // 12-16 겹침 막기
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  assert.deepEqual([c.id, c.names, c.videos], [id, ['조사자'], ['영상가']]);
  const jobs = (await call(admin, { action: 'iwizard_jobs', day: DAY })).body;
  assert.deepEqual(jobs.map((j: { videos: string[] }) => j.videos), [['영상가']]);
});

test('12-09 iwizard_request 여러 날: 앞선 날(more)을 한 요청에 · 선점에 more · 같은 날/뒤 날·안 낸 이름 400', async (t) => {
  const { call, admin, pg } = await setup(t);
  await pg.query(`insert into submissions(day, name, state) values ('2026-11-25', '배준호', '완료')`);
  const more = [{ day: '2026-11-25', names: ['배준호'], videos: [] }];
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'], videos: [], more })).body;
  assert.equal(typeof id, 'number');
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'], more: [{ day: DAY, names: ['조사자'], videos: [] }] })).status, 400);
  assert.equal((await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'], more: [{ day: '2026-11-25', names: ['조사자'], videos: [] }] })).status, 400);
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  assert.deepEqual([c.id, c.day, c.names, c.more], [id, DAY, ['조사자'], more]);
});

test('12-09 n1_par: 관리자만 저장·설정 여부(원문 안 줌)·원문 받기 · 모양 틀리면 400 · 조사자 403', async (t) => {
  const { call, admin, surveyor } = await setup(t);
  const url = 'https://abc.objectstorage.me-riyadh-1.oci.customer-oci.com/p/TOKEN/n/ns/b/bucket/o/';
  assert.deepEqual((await call(admin, { action: 'n1_par_info' })).body, { par_set: false, par_saved_at: null });
  assert.equal((await call(admin, { action: 'n1_par_get' })).body.url, null);
  assert.equal((await call(admin, { action: 'n1_par_set', url: 'https://example.com/x' })).status, 400);
  assert.equal((await call(surveyor, { action: 'n1_par_set', url })).status, 403);
  assert.equal((await call(admin, { action: 'n1_par_set', url })).status, 200);
  const info = (await call(admin, { action: 'n1_par_info' })).body;
  assert.equal(info.par_set, true);
  assert.ok(!JSON.stringify(info).includes('TOKEN'));
  assert.equal((await call(admin, { action: 'n1_par_get' })).body.url, url);
  assert.equal((await call(surveyor, { action: 'n1_par_get' })).status, 403);
});

test('12-09 iwizard_candidates: 지난 날 조사DB 낸 이름·영상조사DB 이름 · 내일 400 · 조사자 403', async (t) => {
  const { call, admin, surveyor, pg } = await setup(t);
  await pg.query(`insert into video_uploads(day, name) values ('${DAY}', '영상가')`);
  await pg.query(`insert into submissions(day, name, state) values ('2026-11-26', '배준호', '완료')`);
  assert.deepEqual((await call(admin, { action: 'iwizard_candidates', day: DAY })).body, { day: DAY, names: ['조사자'], videos: ['영상가'], field: [] });
  await pg.query(`update users set is_field = true where name = '조사자'`);
  assert.deepEqual((await call(admin, { action: 'iwizard_candidates', day: DAY })).body.field, ['조사자']); // 현장 조사자 — 미리 체크 안 함
  assert.deepEqual((await call(admin, { action: 'iwizard_candidates', day: '2026-11-26' })).body.names, ['배준호']);
  assert.equal((await call(admin, { action: 'iwizard_candidates', day: '2026-11-29' })).status, 400);
  assert.equal((await call(surveyor, { action: 'iwizard_candidates', day: DAY })).status, 403);
});

test('iwizard_jobs: 다른 토큰 409 · 실패 이유 저장 · 조사자 403', async (t) => {
  const { call, admin, surveyor } = await setup(t);
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  assert.equal((await call(admin, { action: 'iwizard_update', id, claim_token: '00000000-0000-0000-0000-000000000000', stage: 'uploading' })).status, 409);
  assert.equal((await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'failed', error: '로그인 실패' })).status, 200);
  assert.equal((await call(admin, { action: 'iwizard_jobs', day: DAY })).body[0].error, '로그인 실패');
  assert.equal((await call(surveyor, { action: 'iwizard_claim', worker_id: 'w' })).status, 403);
  assert.equal((await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'weird' })).status, 400);
});

test('12-15 iwizard_ping·live: 실행기 살아 있음 + 작업 중 로그(마지막 것) · 조사자 403', async (t) => {
  const { call, admin, surveyor } = await setup(t);
  assert.equal((await call(admin, { action: 'iwizard_live' })).body.agent, null);
  assert.equal((await call(admin, { action: 'iwizard_ping', worker_id: 'w', state: '요청 기다리는 중', version: 14 })).status, 200);
  assert.equal((await call(admin, { action: 'iwizard_ping', worker_id: 'w', state: 1, version: 14 })).status, 400);
  assert.equal((await call(surveyor, { action: 'iwizard_ping', worker_id: 'w', state: 'x', version: 14 })).status, 403);
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'uploading', log: '[INFO] 1' });
  await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'uploading' }); // 로그 없는 하트비트는 로그를 지우지 않는다
  const live = (await call(admin, { action: 'iwizard_live' })).body;
  assert.equal(live.agent.state, '요청 기다리는 중');
  assert.equal(live.agent.version, 14);
  assert.equal(live.job.id, id);
  assert.equal(live.job.log, '[INFO] 1');
  assert.equal((await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'uploading', log: 3 })).status, 400);
  assert.equal((await call(surveyor, { action: 'iwizard_live' })).status, 403);
});

test('12-15 admin_day: 조사자별 제출·영상 + 계산·ETC·iWizard 한 번에 · 조사자 403 · 미래 400', async (t) => {
  const { call, admin, surveyor, pg } = await setup(t);
  await pg.query(`insert into video_uploads(day, name) values ('${DAY}', '배준호')`);
  await pg.query(`insert into compute_runs(day, reason, status, error, finished_at) values ('${DAY}', 'manual', 'failed', 'timeout', now())`);
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const r = await call(admin, { action: 'admin_day', day: DAY });
  assert.equal(r.status, 200);
  const by = Object.fromEntries(r.body.people.map((p: { name: string }) => [p.name, p]));
  assert.equal(by['조사자'].state, '완료');
  assert.ok(by['조사자'].at);
  assert.ok(by['배준호'].video_at);
  assert.equal(r.body.compute.status, 'failed');
  assert.equal(r.body.compute.error, 'timeout');
  assert.ok('status' in r.body.etc);
  assert.equal(r.body.iwizard[0].id, id);
  assert.equal((await call(surveyor, { action: 'admin_day', day: DAY })).status, 403);
  assert.equal((await call(admin, { action: 'admin_day', day: '2099-01-01' })).status, 400);
});

test('12-15 status_tab: 웹에서 고른 관리자만 업로더 [현황] 탭 · 조사자는 고를 수 없음 · 설정은 관리자만', async (t) => {
  const { call, admin, surveyor } = await setup(t);
  assert.equal((await call(admin, { action: 'status_tab_mine' })).body.shown, false); // 테스트 DB엔 배준호가 마이그레이션 뒤에 생겨 기본값 없음
  const got = (await call(admin, { action: 'status_tab_get' })).body;
  assert.deepEqual(got.users, ['배준호']);
  assert.equal((await call(admin, { action: 'status_tab_set', names: ['조사자'] })).status, 400); // 관리자 아님
  assert.equal((await call(admin, { action: 'status_tab_set', names: ['배준호'] })).status, 200);
  assert.equal((await call(admin, { action: 'status_tab_mine' })).body.shown, true);
  assert.equal((await call(surveyor, { action: 'status_tab_mine' })).body.shown, false);
  assert.equal((await call(surveyor, { action: 'status_tab_get' })).status, 403);
  assert.equal((await call(surveyor, { action: 'status_tab_set', names: [] })).status, 403);
  assert.equal((await call(admin, { action: 'status_tab_set', names: [] })).status, 200);
  assert.equal((await call(admin, { action: 'status_tab_mine' })).body.shown, false);
});

test('failure_log: iWizard 실패(오류 창·로그 detail)와 계산 실패를 한 목록으로, 조사자 403', async (t) => {
  const { call, admin, surveyor, pg } = await setup(t);
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  await call(admin, { action: 'iwizard_update', id, claim_token: c.claim_token, stage: 'failed', error: '로그인 실패', detail: '[오류 창] 인증 실패\n[로그] ERROR x' });
  await pg.query(`insert into compute_runs(day, reason, status, error, finished_at) values ('${DAY}', 'manual', 'failed', 'Drive 오류', now())`);
  const r = await call(admin, { action: 'failure_log', days: 30 });
  assert.equal(r.status, 200);
  const iw = r.body.find((x: { source: string }) => x.source === 'iWizard');
  assert.equal(iw.message, '로그인 실패');
  assert.match(iw.detail, /오류 창/);
  assert.ok(r.body.some((x: { source: string; message: string }) => x.source === '계산' && x.message === 'Drive 오류'));
  assert.equal((await call(surveyor, { action: 'failure_log' })).status, 403);
  assert.equal((await call(admin, { action: 'failure_log', days: 0 })).status, 400);
});

test('180차 iwizard_cancel: 대기·받는 중만 · 실행기 다음 갱신 409 · 업로드 시작 뒤 409 · 조사자 403', async (t) => {
  const { call, admin, surveyor } = await setup(t);
  const a = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  assert.equal((await call(surveyor, { action: 'iwizard_cancel', id: a })).status, 403);
  assert.equal((await call(admin, { action: 'iwizard_cancel', id: 'x' })).status, 400);
  assert.equal((await call(admin, { action: 'iwizard_cancel', id: a })).status, 200); // 대기
  assert.equal((await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job, null); // 취소된 건 안 가져감
  assert.equal((await call(admin, { action: 'iwizard_cancel', id: a })).status, 409); // 이미 취소
  const b = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body; // 같은 내용 다시 요청 가능
  assert.notEqual(b, a);
  const c = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  assert.equal((await call(admin, { action: 'iwizard_cancel', id: b })).status, 200); // 받는 중
  assert.equal((await call(admin, { action: 'iwizard_update', id: b, claim_token: c.claim_token, stage: 'uploading' })).status, 409);
  const jobs = (await call(admin, { action: 'iwizard_jobs', day: DAY })).body;
  assert.deepEqual(jobs.map((j: { status: string }) => j.status), ['cancelled', 'cancelled']);
  assert.match(jobs[0].error, /배준호 님이 취소/);
  const d = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  const c2 = (await call(admin, { action: 'iwizard_claim', worker_id: 'w' })).body.job;
  await call(admin, { action: 'iwizard_update', id: d, claim_token: c2.claim_token, stage: 'uploading' });
  assert.equal((await call(admin, { action: 'iwizard_cancel', id: d })).status, 409); // 업로드 시작 뒤
});

test('iwizard_jobs: 끊긴 선점 — 업로드 전이면 다시 대기, 업로드 시작 뒤면 needs_review(재실행 안 함)', async (t) => {
  const { call, admin, pg } = await setup(t);
  const id = (await call(admin, { action: 'iwizard_request', day: DAY, names: ['조사자'] })).body;
  await call(admin, { action: 'iwizard_claim', worker_id: 'w' });
  await pg.query(`update iwizard_requests set updated_at = now() - interval '31 minutes' where id = ${id}`);
  const again = (await call(admin, { action: 'iwizard_claim', worker_id: 'w2' })).body.job; // downloading에서 끊김 → 다시 선점
  assert.equal(again.id, id);
  await call(admin, { action: 'iwizard_update', id, claim_token: again.claim_token, stage: 'uploading' });
  await pg.query(`update iwizard_requests set updated_at = now() - interval '31 minutes' where id = ${id}`);
  assert.equal((await call(admin, { action: 'iwizard_claim', worker_id: 'w3' })).body.job, null);
  const job = (await call(admin, { action: 'iwizard_jobs', day: DAY })).body[0];
  assert.equal(job.status, 'needs_review');
  assert.match(job.error, /확인/);
});
