// 12-19 비서 전체 권한 GitHub(설계 §6.8): 실행 보기·오류 줄·다시 실행·멈춤·수동 실행(허용 목록) + PR 동작. 가짜 fetch(URL·method 기록)만 쓴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../../upload-session/errors.ts';
import type { BotUser } from '../handler.ts';
import type { Change } from '../full/confirm.ts';
import { DISPATCH_ALLOW, extractErrors, githubTools, makeGh } from '../full/github.ts';
import { errText } from '../tools.ts';

const admin = { name: '배준호' } as BotUser;
const ENV = { GITHUB_TOKEN: 'ghp_secretvalue', GITHUB_REPO: 'o/r' };
type Call = { url: string; method: string; body?: unknown; auth: boolean };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const base = 'https://api.github.com/repos/o/r';

function rig(route: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const c: Call = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: !!(init?.headers as Record<string, string> | undefined)?.Authorization };
    calls.push(c);
    return route(c);
  }) as unknown as typeof fetch;
  return { calls, gh: makeGh(ENV, fetchFn) };
}
const RUNS = { workflow_runs: [
  { id: 11, path: '.github/workflows/compute.yml@refs/heads/main', event: 'repository_dispatch', status: 'completed', conclusion: 'failure', run_started_at: '2026-12-19T01:00:00Z', updated_at: '2026-12-19T01:12:30Z' },
  { id: 12, path: '.github/workflows/digging.yml', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', run_started_at: '2026-12-19T02:00:00Z', updated_at: '2026-12-19T02:03:00Z' },
] };
// 12-19 최종 리뷰 M7: 다시 실행하면 안 되는 것 — 손으로 돌린 compute.yml(recompute_city일 수 있음)·ai-fix.yml(번호로만 찾는다)
const OTHER_RUNS = [
  { id: 13, path: '.github/workflows/compute.yml', event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', run_started_at: '2026-12-19T03:00:00Z', updated_at: '2026-12-19T03:10:00Z' },
  { id: 14, path: '.github/workflows/ai-fix.yml', event: 'repository_dispatch', status: 'completed', conclusion: 'failure', run_started_at: '2026-12-19T04:00:00Z', updated_at: '2026-12-19T04:10:00Z' },
  { id: 15, path: '.github/workflows/etc-merge.yml', event: 'schedule', status: 'in_progress', conclusion: null, run_started_at: '2026-12-19T05:00:00Z', updated_at: '2026-12-19T05:01:00Z' },
];
const JOBS = { jobs: [
  { id: 901, name: 'build', conclusion: 'success', steps: [{ name: 'Set up', conclusion: 'success' }] },
  { id: 902, name: 'compute', conclusion: 'failure', steps: [{ name: 'Checkout', conclusion: 'success' }, { name: 'Run compute', conclusion: 'failure' }] },
] };
const routeAll = (c: Call) => {
  if (/\/actions\/runs\/11\/jobs/.test(c.url)) return json(JOBS);
  if (/\/actions\/jobs\/902\/logs/.test(c.url)) return new Response(null, { status: 302, headers: { location: 'https://logs.example/blob' } });
  if (c.url === 'https://logs.example/blob') return new Response(['2026-12-19T01:00:00.1Z ok', ...Array.from({ length: 300 }, (_, i) => `2026-12-19T01:00:01Z line ${i}`), '2026-12-19T01:00:02Z Traceback (most recent call last):', '2026-12-19T01:00:02Z ValueError: boom', '2026-12-19T01:00:02Z ValueError: boom'].join('\n'));
  if (/\/actions\/runs(\?|$)/.test(c.url) || /workflows\/.*\/runs/.test(c.url)) return json(RUNS);
  const one = /\/actions\/runs\/(\d+)$/.exec(c.url);
  if (one && c.method === 'GET') {
    const r = [...RUNS.workflow_runs, ...OTHER_RUNS].find((x) => x.id === Number(one[1]));
    return r ? json(r) : json({}, 404);
  }
  if (/\/actions\/runs\/\d+\/(rerun|rerun-failed-jobs|cancel)$/.test(c.url)) return json({}, 201);
  if (/\/dispatches$/.test(c.url)) return new Response(null, { status: 204 });
  return json({}, 404);
};

test('runs: 워크플로별 결과·분·실패 단계', async () => {
  const { gh, calls } = rig(routeAll);
  const r = await gh.runs({ limit: 5 });
  assert.deepEqual(r.map((x) => [x.id, x.workflow, x.conclusion, x.minutes]), [[11, 'compute.yml', 'failure', 12.5], [12, 'digging.yml', 'success', 3]]);
  assert.equal(r[0].failed_step, 'compute / Run compute');
  assert.equal(r[1].failed_step, undefined);
  assert.ok(calls.every((c) => c.method === 'GET' && c.auth));
  assert.match(calls[0].url, /\/actions\/runs\?.*per_page=5/);
});

test('runs: 워크플로·상태 고르기 — 이상한 이름은 거절', async () => {
  const { gh, calls } = rig(routeAll);
  await gh.runs({ workflow: 'digging.yml', status: 'failure' });
  assert.match(calls[0].url, /\/actions\/workflows\/digging\.yml\/runs\?.*status=failure/);
  await assert.rejects(gh.runs({ workflow: '../x' }), isErr('bad_request'));
});

test('runLog: 실패 job의 실패 단계만, extractErrors로 줄임(302 따라감)', async () => {
  const { gh, calls } = rig(routeAll);
  const out = await gh.runLog(11);
  assert.equal(out.length, 1);
  assert.equal(out[0].job, 'compute');
  assert.equal(out[0].step, 'Run compute');
  assert.ok(out[0].lines.length <= 40 && out[0].lines.some((l) => /Traceback/.test(l)));
  assert.equal(out[0].lines.filter((l) => /ValueError/.test(l)).length, 1, '중복 제거');
  assert.ok(!out[0].lines.some((l) => /^20\d\d-/.test(l)), '시각 머리 제거');
  const blob = calls.find((c) => c.url === 'https://logs.example/blob');
  assert.ok(blob && !blob.auth, '이동한 주소에는 토큰을 안 붙인다');
});

test('extractErrors: 끝 200줄 중 오류 줄 + 마지막 30줄', () => {
  const log = ['Error: 아주 앞', ...Array.from({ length: 400 }, (_, i) => `l${i}`), 'FAIL here', ...Array.from({ length: 5 }, () => 'tail')].join('\n');
  const l = extractErrors(log);
  assert.ok(!l.includes('Error: 아주 앞'), '끝 200줄 밖');
  assert.ok(l.includes('FAIL here') && l.includes('tail'));
  assert.equal(l.filter((x) => x === 'tail').length, 1);
});

test('dispatch: 허용 목록 밖·compute.yml 거절, 허용이면 main으로 POST 1번', async () => {
  const { gh, calls } = rig(routeAll);
  assert.deepEqual([...DISPATCH_ALLOW].sort(), ['digging.yml', 'storage-mirror.yml', 'test-python.yml', 'test-web-edge.yml']);
  await assert.rejects(gh.dispatch('compute.yml', {}), isErr('bad_request'));
  await assert.rejects(gh.dispatch('etc-merge.yml', {}), isErr('bad_request'));
  assert.equal(calls.length, 0);
  await gh.dispatch('digging.yml', {});
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].method, calls[0].url, calls[0].body], ['POST', `${base}/actions/workflows/digging.yml/dispatches`, { ref: 'main', inputs: {} }]);
});

const asChange = (tool: string, detail: Record<string, unknown>): Change => ({ id: 1, kind: 'github', who: '배준호', tg: '1', chat: 1, detail: { ...detail, _tool: tool }, preview: {} });
const isErr = (code: string) => (e: unknown) => e instanceof HttpError && e.code === code && /[가-힣]/.test(e.detail ?? '');

test('gh_rerun·gh_cancel 미리보기 = 실행 정보 글(POST 없음), 실행 = 해당 POST 1번', async () => {
  const { gh, calls } = rig(routeAll);
  const t = githubTools(gh);
  const rr = t.gh_rerun.change!;
  const p = await rr.preview(admin, { run_id: 11 });
  assert.equal(p.kind, 'github');
  assert.equal(p.undoable, false);
  assert.match(p.text, /compute\.yml/);
  assert.match(p.text, /repository_dispatch/); // 12-19 M7: 무엇이 부른 실행인지
  assert.match(p.text, /실패한 작업만/);
  assert.ok(calls.every((c) => c.method === 'GET'), '미리보기는 읽기만');
  calls.length = 0;
  await rr.execute(admin, asChange('gh_rerun', p.detail));
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [['POST', `${base}/actions/runs/11/rerun-failed-jobs`]]);
  calls.length = 0;
  const all = await rr.preview(admin, { run_id: 11, failed_only: false });
  calls.length = 0;
  await rr.execute(admin, asChange('gh_rerun', all.detail));
  assert.equal(calls[0].url, `${base}/actions/runs/11/rerun`);

  const cn = t.gh_cancel.change!;
  const c = await cn.preview(admin, { run_id: 12 }).catch((e) => e);
  assert.ok(c instanceof HttpError && /이미 끝/.test(c.detail ?? ''), '끝난 실행은 멈출 수 없다');
  await assert.rejects(rr.preview(admin, { run_id: 'x' }), isErr('bad_request'));
});

test('12-19 최종 리뷰 M7 gh_rerun: 손으로 돌린 compute.yml·ai-fix.yml·끝나지 않은 실행은 거절(POST 없음), 수동 허용 목록은 손 실행도 됨', async () => {
  const { gh, calls } = rig(routeAll);
  const rr = githubTools(gh).gh_rerun.change!;
  for (const [id, re] of [[13, /compute\.yml.*workflow_dispatch/], [14, /ai-fix\.yml/], [15, /끝나지 않은/]] as const) {
    const e = await rr.preview(admin, { run_id: id }).catch((x) => x);
    assert.ok(isErr('bad_request')(e), `${id}`);
    assert.match(e.detail, re, `${id}`);
  }
  assert.equal((await rr.preview(admin, { run_id: 999 }).catch((x) => x)).code, 'not_found'); // 없는 번호는 미리보기에서
  const ok = await rr.preview(admin, { run_id: 12 }); // digging.yml = 수동 실행 허용 목록 — 손 실행이어도 됨
  assert.match(ok.text, /digging\.yml.*workflow_dispatch/);
  assert.ok(calls.every((c) => c.method === 'GET'));
});

test('gh_cancel: 진행 중이면 미리보기 뒤 POST cancel 1번', async () => {
  const run = { id: 21, path: '.github/workflows/digging.yml', status: 'in_progress', conclusion: null, run_started_at: '2026-12-19T03:00:00Z', updated_at: '2026-12-19T03:01:00Z' };
  const { gh, calls } = rig((c) => (/\/actions\/runs\?/.test(c.url) ? json({ workflow_runs: [run] }) : json({}, 202)));
  const cn = githubTools(gh).gh_cancel.change!;
  const p = await cn.preview(admin, { run_id: 21 });
  assert.match(p.text, /digging\.yml/);
  calls.length = 0;
  await cn.execute(admin, asChange('gh_cancel', p.detail));
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [['POST', `${base}/actions/runs/21/cancel`]]);
});

test('gh_dispatch 도구: 허용 목록 밖 거절, 허용이면 확인 글 → 실행', async () => {
  const { gh, calls } = rig(routeAll);
  const d = githubTools(gh).gh_dispatch.change!;
  await assert.rejects(d.preview(admin, { workflow: 'compute.yml' }), isErr('bad_request'));
  const p = await d.preview(admin, { workflow: 'storage-mirror.yml' });
  assert.match(p.text, /storage-mirror\.yml/);
  assert.equal(calls.length, 0);
  await d.execute(admin, asChange('gh_dispatch', p.detail));
  assert.equal(calls.length, 1);
});

test('도구 모양: 읽기 2개·바꾸기 3개', () => {
  const t = githubTools(rig(routeAll).gh);
  assert.deepEqual(Object.keys(t).sort(), ['gh_cancel', 'gh_dispatch', 'gh_rerun', 'gh_run_log', 'gh_runs']);
  assert.ok(t.gh_runs.read && !t.gh_runs.change && t.gh_run_log.read && !t.gh_run_log.change);
  assert.ok(['gh_rerun', 'gh_cancel', 'gh_dispatch'].every((k) => t[k].change && !t[k].read && !t[k].change!.undo));
});

test('503·429 → github_busy, 401 → github_auth 글, 404 → not_found', async () => {
  for (const [st, code, text] of [[503, 'github_busy', /다시 눌러/], [429, 'github_busy', /다시 눌러/], [401, 'github_auth', /토큰 권한·만료를 확인하세요/], [403, 'github_auth', /토큰/], [404, 'not_found', /없습니다/]] as const) {
    const { gh } = rig(() => json({ message: 'x' }, st));
    const e = await gh.cancel(1).catch((x) => x);
    assert.ok(e instanceof HttpError && e.code === code, `${st}`);
    assert.match(errText(e), text);
  }
  const net = makeGh(ENV, (async () => { throw new TypeError('network'); }) as never);
  assert.equal((await net.mainSha().catch((x) => x)).code, 'github_busy');
});

test('토큰·저장소 모양이 틀리면 요청 없이 거절', async () => {
  let n = 0;
  const f = (async () => { n++; return json({}); }) as never;
  assert.equal((await makeGh({ GITHUB_TOKEN: 'a b', GITHUB_REPO: 'o/r' }, f).mainSha().catch((x) => x)).code, 'github_auth');
  assert.equal((await makeGh({ GITHUB_TOKEN: 'abc', GITHUB_REPO: 'o/r/../x' }, f).mainSha().catch((x) => x)).code, 'github_not_configured');
  assert.equal((await makeGh({}, f).mainSha().catch((x) => x)).code, 'github_not_configured');
  assert.equal(n, 0);
});

test('PR 동작: pr·prFiles(쪽 넘김)·mainSha·merge(squash+sha)·closePr·deleteBranch', async () => {
  const { gh, calls } = rig((c) => {
    if (/\/pulls\/7$/.test(c.url) && c.method === 'GET') return json({ number: 7, state: 'open', mergeable: true, head: { sha: 'h1', ref: 'ai-fix/3', repo: { full_name: 'O/r' } }, base: { sha: 'b1' } });
    if (/\/pulls\/7\/files/.test(c.url)) return json(/&page=1$/.test(c.url) ? Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}` })) : [{ filename: 'supabase/migrations/x.sql' }]);
    if (/git\/ref\/heads\/main$/.test(c.url)) return json({ object: { sha: 'm1' } });
    if (/\/pulls\/7\/merge$/.test(c.url)) return json({ sha: 'merged1', merged: true });
    if (/\/pulls\/7$/.test(c.url) && c.method === 'PATCH') return json({});
    if (/git\/refs\/heads\//.test(c.url)) return new Response(null, { status: 204 });
    return json({}, 404);
  });
  assert.deepEqual(await gh.pr(7), { number: 7, head_sha: 'h1', base_sha: 'b1', mergeable: true, state: 'open', branch: 'ai-fix/3', head_repo: 'O/r' });
  const files = await gh.prFiles(7);
  assert.equal(files.length, 101);
  assert.equal(files[100], 'supabase/migrations/x.sql');
  assert.equal(await gh.mainSha(), 'm1');
  calls.length = 0;
  assert.equal(await gh.merge(7, 'h1'), 'merged1');
  await gh.closePr(7);
  await gh.deleteBranch('ai-fix/3');
  assert.deepEqual(calls.map((c) => [c.method, c.url.replace(base, ''), c.body]), [
    ['PUT', '/pulls/7/merge', { merge_method: 'squash', sha: 'h1' }],
    ['PATCH', '/pulls/7', { state: 'closed' }],
    ['DELETE', '/git/refs/heads/ai-fix/3', undefined],
  ]);
});

test('12-19 칸이 빠진 응답은 「undefined」 글자 대신 던진다(pr·mainSha·merge)', async () => {
  const e1 = await rig(() => json({ number: 7, state: 'open', head: {}, base: { sha: 'b' } })).gh.pr(7).catch((x) => x);
  assert.ok(e1 instanceof HttpError && e1.code === 'dispatch_failed' && e1.detail === 'github_bad_response');
  assert.equal((await rig(() => json({ number: 7, state: 'open', head: { sha: 'h', ref: 'r', repo: { full_name: 'o/r' } } })).gh.pr(7).catch((x) => x)).code, 'dispatch_failed'); // base 없음
  // 12-19 최종 리뷰 I3: head 저장소(포크인지 볼 칸)가 없으면(지워진 포크 등) 던진다
  assert.equal((await rig(() => json({ number: 7, state: 'open', head: { sha: 'h', ref: 'r', repo: null }, base: { sha: 'b' } })).gh.pr(7).catch((x) => x)).code, 'dispatch_failed');
  assert.equal((await rig(() => json({ object: {} })).gh.mainSha().catch((x) => x)).code, 'dispatch_failed');
  assert.equal((await rig(() => json({ merged: true })).gh.merge(7, 'h').catch((x) => x)).code, 'dispatch_failed');
});

test('12-19 최종 리뷰 M6 prFiles: 이름 바꾸기의 옛 경로도 넣고, 쪽 상한(1000개)에 닿으면 too_many_files로 막는다', async () => {
  const renamed = rig(() => json([{ filename: 'supabase/x.sql', previous_filename: 'supabase/migrations/20261219000100_a.sql' }]));
  assert.deepEqual(await renamed.gh.prFiles(7), ['supabase/x.sql', 'supabase/migrations/20261219000100_a.sql']);
  const full = rig(() => json(Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}` }))));
  const e = await full.gh.prFiles(7).catch((x) => x);
  assert.ok(e instanceof HttpError && e.code === 'too_many_files', String(e));
  assert.equal(full.calls.length, 10);
  assert.match(errText(e), /[가-힣]/);
});

test('12-19 merge 405(합칠 수 없음)는 409(머리 바뀜)와 다른 코드, 글도 따로', async () => {
  const a = await rig(() => json({}, 405)).gh.merge(7, 'h').catch((x) => x);
  const b = await rig(() => json({}, 409)).gh.merge(7, 'h').catch((x) => x);
  assert.deepEqual([a.code, b.code], ['not_mergeable', 'stale']);
  assert.notEqual(errText(a), errText(b));
  assert.match(errText(a), /합칠 수 없/);
});

test('12-19 deleteBranch: 이미 없음(404·422)은 성공, 그 밖의 오류는 그대로 던진다', async () => {
  await rig(() => json({}, 404)).gh.deleteBranch('ai-fix/3');
  await rig(() => json({ message: 'Reference does not exist' }, 422)).gh.deleteBranch('ai-fix/3');
  assert.equal((await rig(() => json({}, 503)).gh.deleteBranch('ai-fix/3').catch((x) => x)).code, 'github_busy');
  assert.equal((await rig(() => json({}, 403)).gh.deleteBranch('ai-fix/3').catch((x) => x)).code, 'github_auth');
});

test('merge: 머리가 바뀌었으면(409) stale, 503은 github_busy', async () => {
  assert.equal((await rig(() => json({}, 409)).gh.merge(7, 'h').catch((x) => x)).code, 'stale');
  assert.equal((await rig(() => json({}, 503)).gh.merge(7, 'h').catch((x) => x)).code, 'github_busy');
  assert.match(errText(new HttpError(409, 'stale')), /다시 말씀/);
});
