// 12-19 비서 코드 고치기(설계 §6.9): 맡기기(code_fix → bot_fixes queued + repository_dispatch ai_fix) · 결과 받기(X-Ksa-Fix-Secret) ·
// 버튼 [합치기]/[버리기]/[다시 맡기기]. 텔레그램·GitHub는 가짜, DB는 진짜(PGlite — 마이그레이션 그대로).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import { makeDb } from '../../upload-session/db.ts';
import { HttpError } from '../../upload-session/errors.ts';
import { makeBotHandler, type BotUser } from '../handler.ts';
import { makeFull } from '../full/confirm.ts';
import type { Gh, PrInfo } from '../full/github.ts';
import { CODE_FIX_TOOL, deployHints, fixKind, makeFixes, type FixReport } from '../full/fix.ts';

const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, TG_TOKEN: 'tok', TG_SECRET: 's', TG_BOT_USERNAME: 'KsaBot',
  KSA_FIX_SECRET: 'fixsecret', GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'ghp_x' };
const ADMIN = 1001, SURV = 1002;
const admin: BotUser = { name: '배준호', is_admin: true, can_command: true, full_control: true };
const TELEGRAM_FILE = 'supabase/functions/telegram/handler.ts';

type Sent = { method: string; body: any };

function fakeGh() {
  const s = {
    pr: { number: 7, head_sha: 'aaaa111', base_sha: 'bbbb111', mergeable: true as boolean | null, state: 'open', branch: 'ai-fix/1', head_repo: 'O/R' } as PrInfo, // 저장소 이름은 대소문자 무관
    filesErr: null as unknown,
    files: [TELEGRAM_FILE], main: 'bbbb111', mergeErrs: [] as unknown[],
  };
  const calls: string[] = [];
  const no = async () => { throw new Error('안 쓰는 동작'); };
  const gh: Gh = {
    runs: no as never, run: no as never, runLog: no as never, rerun: no, cancel: no, dispatch: no,
    pr: async (n) => { calls.push(`pr:${n}`); return { ...s.pr }; },
    prFiles: async (n) => {
      calls.push(`files:${n}`);
      if (s.filesErr) throw s.filesErr;
      return [...s.files];
    },
    mainSha: async () => { calls.push('main'); return s.main; },
    merge: async (n, sha) => {
      calls.push(`merge:${n}:${sha}`);
      const e = s.mergeErrs.shift();
      if (e) throw e;
      return 'mergedcommit1234567';
    },
    closePr: async (n) => { calls.push(`close:${n}`); },
    deleteBranch: async (b) => { calls.push(`delete:${b}`); },
  };
  return { gh, s, calls };
}

async function rig(t: { after(fn: () => unknown): void }, over: Partial<typeof env> = {}) {
  const sent: Sent[] = [];
  const dispatches: { url: string; body: any }[] = [];
  let dispatchStatus = 204;
  let mid = 100;
  const flags = { failReport: false, failSend: false };
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith('https://api.github.com/')) {
      dispatches.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: dispatchStatus });
    }
    const method = String(url).split('/').pop()!;
    sent.push({ method, body: JSON.parse(String(init?.body)) });
    if (flags.failSend && method === 'sendMessage') return Response.json({ ok: false }, { status: 400 }); // 400 = 다시 시도 없이 실패
    return Response.json({ ok: true, result: { message_id: method === 'sendMessage' ? ++mid : 0 } });
  };
  const pg = await makePg(api as never);
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('조사자', 'y', false)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', '${ADMIN}', true, true), ('조사자', '${SURV}', true, true)`);
  await pg.query(`insert into bot_full_control (tg_id, name) values ('${ADMIN}', '배준호') on conflict do nothing`);
  const pf: typeof pg.fetch = async (url, init) => (flags.failReport && String(url).includes('/rpc/bot_fix_report') ? new Response('{"message":"boom"}', { status: 503 }) : pg.fetch(url, init));
  const db = makeDb(env as never, pf, () => {});
  const g = fakeGh();
  const e = { ...env, ...over };
  const fixes = makeFixes({ db, gh: g.gh, env: e, fetchFn: pf, log: () => {} });
  const full = makeFull(db, { code_fix: { def: CODE_FIX_TOOL, change: fixKind({ db, env: e as never, fetchFn: pf }) } }, () => {});
  const jobs: Promise<unknown>[] = [];
  const h = makeBotHandler(e, pf, { brain: async () => ({ text: '' }), full, fixes, runCommand: async () => '', defer: (p) => void jobs.push(p), log: () => {} });
  let n = 0;
  const post = async (headers: Record<string, string>, body: unknown) => {
    const res = await h(new Request('https://x.test/t', { method: 'POST', headers, body: JSON.stringify(body) }));
    await Promise.all(jobs.splice(0));
    return res.status;
  };
  const click = (from: number, data: string, msg = 101) =>
    post({ 'X-Telegram-Bot-Api-Secret-Token': 's' }, { update_id: 1, callback_query: { id: `cb${++n}`, from: { id: from }, message: { message_id: msg, chat: { id: from, type: 'private' }, text: 'x' }, data } });
  const queue = async () => ((await pg.query(`select bot_fix_create(null, '배준호', '${ADMIN}', ${ADMIN}, '제다 계산이 틀립니다', null)::int as id`)) as { id: number }[])[0].id;
  const payload = (id: number, o: Partial<FixReport> & Record<string, unknown> = {}): FixReport => ({ fix_id: id, status: 'changed', pr: 7, branch: `ai-fix/${id}`, head_sha: 'aaaa111', base_sha: 'bbbb111',
    files: [TELEGRAM_FILE], tests: [{ name: 'python', ok: true }, { name: 'web-edge', ok: true }], summary: '계산 오류를 고쳤습니다', ...o });
  const report = (r: unknown, secret = 'fixsecret') => post({ 'X-Ksa-Fix-Secret': secret }, { ksa_fix: r });
  const fix = async (id: number) => ((await pg.query(`select status, has_migration, msg from bot_fixes where id = ${id}`)) as { status: string; has_migration: boolean; msg: number | null }[])[0];
  const lastButtons = () => sent.filter((x) => x.method === 'sendMessage' && x.body.reply_markup?.inline_keyboard?.length).at(-1)!;
  const keys = (m: Sent) => (m.body.reply_markup.inline_keyboard as { text: string; callback_data: string }[][]).flat().map((k) => k.text);
  const edits = () => sent.filter((x) => x.method === 'editMessageText');
  const answers = () => sent.filter((x) => x.method === 'answerCallbackQuery').map((x) => x.body.text as string);
  return { flags, pg, db, g, sent, dispatches, setDispatch: (c: number) => { dispatchStatus = c; }, full, fixes, post, click, queue, payload, report, fix, lastButtons, keys, edits, answers };
}

test('code_fix 실행 → bot_fixes queued + repository_dispatch ai_fix 1번(fix_id·problem)', async (t) => {
  const r = await rig(t);
  const p = await r.full.preview(admin, 'code_fix', { problem: '제다 계산이 틀립니다', run_id: 77 }, ADMIN, String(ADMIN));
  assert.match(p.text, /제다 계산이 틀립니다/);
  assert.equal(r.dispatches.length, 0, '미리보기는 맡기지 않는다');
  const out = await r.full.execute(admin, p.id, String(ADMIN));
  assert.match(out, /맡겼습니다/);
  assert.equal(r.dispatches.length, 1);
  assert.match(r.dispatches[0].url, /\/repos\/o\/r\/dispatches$/);
  assert.equal(r.dispatches[0].body.event_type, 'ai_fix');
  assert.deepEqual(r.dispatches[0].body.client_payload, { fix_id: 1, problem: '제다 계산이 틀립니다', run_id: 77 });
  const [row] = (await r.pg.query(`select status, who, chat::int, change_id::int, run_id::int from bot_fixes`)) as { status: string; who: string; chat: number; change_id: number; run_id: number }[];
  assert.deepEqual(row, { status: 'queued', who: '배준호', chat: ADMIN, change_id: p.id, run_id: 77 });
  assert.equal(await r.full.execute(admin, p.id, String(ADMIN)), '이미 처리했습니다');
  assert.equal(r.dispatches.length, 1, '한 번만 맡긴다');
});

test('code_fix: problem이 비었거나 너무 길면 거절, GitHub에 못 맡기면 failed + 실패 글', async (t) => {
  const r = await rig(t);
  await assert.rejects(r.full.preview(admin, 'code_fix', { problem: '  ' }, ADMIN, String(ADMIN)), (e: unknown) => e instanceof HttpError && e.code === 'bad_request');
  await assert.rejects(r.full.preview(admin, 'code_fix', { problem: 'x'.repeat(2001) }, ADMIN, String(ADMIN)), (e: unknown) => e instanceof HttpError);
  r.setDispatch(401);
  const p = await r.full.preview(admin, 'code_fix', { problem: '문제' }, ADMIN, String(ADMIN));
  assert.match(await r.full.execute(admin, p.id, String(ADMIN)), /^실패/);
  assert.equal((await r.fix(1)).status, 'failed');
});

test('ksa_fix: 비밀값 틀리면 401, TG_SECRET만으로는 안 됨', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  assert.equal(await r.report(r.payload(id), 'wrong'), 401);
  assert.equal(await r.post({ 'X-Telegram-Bot-Api-Secret-Token': 's' }, { ksa_fix: r.payload(id) }), 200); // 텔레그램 길로는 무시
  assert.equal(await r.post({ 'X-Ksa-Fix-Secret': 'wrong', 'X-Telegram-Bot-Api-Secret-Token': 's' }, { ksa_fix: r.payload(id) }), 401, 'TG 비밀값이 맞아도 고치기 헤더가 틀리면 401');
  assert.equal((await r.fix(id)).status, 'queued');
  assert.equal(r.sent.filter((x) => x.method === 'sendMessage').length, 0);
  assert.equal(await r.report(r.payload(id)), 200);
  assert.equal((await r.fix(id)).status, 'reported');
  // 서버에 KSA_FIX_SECRET이 없으면 어떤 값도 401
  const r2 = await rig(t, { KSA_FIX_SECRET: '' });
  assert.equal(await r2.report(r2.payload(1), ''), 401);
  assert.equal(await r2.report(r2.payload(1), 'x'), 401);
});

test('결과 기록 RPC가 실패하면 503(러너가 다시 보냄)·행은 queued, 다시 보내면 한 번만 처리', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  r.flags.failReport = true;
  assert.equal(await r.report(r.payload(id)), 503);
  assert.equal((await r.fix(id)).status, 'queued');
  assert.equal(r.sent.filter((x) => x.method === 'sendMessage').length, 0);
  r.flags.failReport = false;
  assert.equal(await r.report(r.payload(id)), 200);
  assert.equal((await r.fix(id)).status, 'reported');
  assert.equal(r.sent.filter((x) => x.method === 'sendMessage').length, 1);
  assert.equal(await r.report(r.payload(id)), 200, '이미 받은 결과를 다시 보내면 200');
  assert.equal(r.sent.filter((x) => x.method === 'sendMessage').length, 1, '두 번째 글 없음');
});

test('결과를 텔레그램으로 못 보내면 문제 기록(app_errors)에 남긴다 — 버튼 글·일반 글 둘 다', async (t) => {
  const r = await rig(t);
  const a = await r.queue();
  r.flags.failSend = true;
  assert.equal(await r.report(r.payload(a)), 200);
  assert.equal((await r.fix(a)).status, 'reported');
  assert.equal((await r.fix(a)).msg, null);
  const rows = () => r.pg.query(`select place, message from app_errors`) as Promise<{ place: string; message: string }[]>;
  let e = await rows();
  assert.equal(e.length, 1);
  assert.match(e[0].message, new RegExp(`#${a}`));
  const b = await r.queue();
  await r.report({ fix_id: b, status: 'no_change', summary: '문제 없음' });
  e = await rows();
  assert.equal(e.length, 2);
});

test('report 통과 → [합치기][버리기], 같은 결과를 또 보내도 한 번만', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  const b = r.lastButtons();
  assert.deepEqual(r.keys(b), ['합치기', '버리기']);
  assert.deepEqual(b.body.reply_markup.inline_keyboard[0].map((k: any) => k.callback_data), [`f:merge:${id}`, `f:drop:${id}`]);
  assert.match(b.body.text, /계산 오류를 고쳤습니다/);
  assert.match(b.body.text, /바뀐 파일 1개/);
  assert.match(b.body.text, /handler\.ts/);
  assert.match(b.body.text, /시험.*통과/);
  assert.equal(b.body.chat_id, ADMIN, '요청한 1:1 방으로');
  assert.equal((await r.fix(id)).msg, 101);
  await r.report(r.payload(id));
  assert.equal(r.sent.filter((x) => x.method === 'sendMessage').length, 1);
});

test('report migration 포함 → 「컴퓨터에서 합칩니다」·[버리기]만(러너가 has_migration:false라 해도 서버가 계산)', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id, { files: [TELEGRAM_FILE, 'supabase/migrations/20261220000100_x.sql'], has_migration: false }));
  const b = r.lastButtons();
  assert.deepEqual(r.keys(b), ['버리기']);
  assert.match(b.body.text, new RegExp(`DB 구조 변경이 들어 있어 컴퓨터에서 합칩니다 — 브랜치 ai-fix/${id}`));
  assert.equal((await r.fix(id)).has_migration, true);
  await r.click(ADMIN, `f:merge:${id}`); // 버튼이 없어도 누르면 막힌다
  assert.ok(!r.g.calls.some((c) => c.startsWith('merge')));
});

test('report 시험 실패 → 실패 이름 + [다시 맡기기][버리기]', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id, { tests: [{ name: 'telegram', ok: true }, { name: 'upload-session', ok: false }] }));
  const b = r.lastButtons();
  assert.deepEqual(r.keys(b), ['다시 맡기기', '버리기']);
  assert.match(b.body.text, /upload-session/);
  assert.match(b.body.text, /실패/);
});

test('report no_change·error → 이유만(버튼 없음), 결과 모양이 틀린 changed도 오류 글', async (t) => {
  const r = await rig(t);
  const a = await r.queue();
  await r.report({ fix_id: a, status: 'no_change', summary: '코드에는 문제가 없습니다' });
  const b = await r.queue();
  await r.report({ fix_id: b, status: 'error', summary: '시험이 시작되지 않았습니다' });
  const c = await r.queue();
  await r.report({ fix_id: c, status: 'changed', summary: 'PR 번호 없음' });
  const msgs = r.sent.filter((x) => x.method === 'sendMessage');
  assert.equal(msgs.length, 3);
  assert.ok(msgs.every((m) => !m.body.reply_markup?.inline_keyboard?.length));
  assert.match(msgs[0].body.text, /코드에는 문제가 없습니다/);
  assert.match(msgs[1].body.text, /시험이 시작되지 않았습니다/);
  assert.deepEqual([(await r.fix(a)).status, (await r.fix(b)).status, (await r.fix(c)).status], ['failed', 'failed', 'failed']);
});

test('merge 정상 → merge(n, head_sha) 1번, 브랜치 삭제, 글에 합친 커밋 + telegram 배포 명령', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  r.g.s.pr.branch = `ai-fix/${id}`;
  await r.click(ADMIN, `f:merge:${id}`);
  assert.deepEqual(r.g.calls.filter((c) => c.startsWith('merge')), ['merge:7:aaaa111']);
  assert.deepEqual(r.g.calls.filter((c) => c.startsWith('delete')), [`delete:ai-fix/${id}`]);
  assert.equal((await r.fix(id)).status, 'merged');
  const e = r.edits().at(-1)!;
  assert.match(e.body.text, /mergedc/);
  assert.match(e.body.text, /cd "D:\\02_KSA 프로그램\\조사관리_자동화\\wt-viewer"\n/);
  assert.match(e.body.text, /npx --yes supabase functions deploy telegram --project-ref uzyghxjsqrynzbiqjsnw --no-verify-jwt --yes/);
  assert.deepEqual(e.body.reply_markup.inline_keyboard, []);
  await r.click(ADMIN, `f:merge:${id}`);
  assert.equal(r.g.calls.filter((c) => c.startsWith('merge')).length, 1, '두 번 눌러도 한 번');
  assert.equal(r.answers().at(-1), '이미 처리했습니다');
});

test('merge 막힘: base_sha ≠ main → 합치지 않고 「main이 바뀌었습니다」+ [다시 맡기기]', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  r.g.s.pr.branch = `ai-fix/${id}`;
  r.g.s.main = 'bbbb222';
  await r.click(ADMIN, `f:merge:${id}`);
  assert.ok(!r.g.calls.some((c) => c.startsWith('merge')));
  const e = r.edits().at(-1)!;
  assert.match(e.body.text, /main이 바뀌었습니다/);
  assert.deepEqual((e.body.reply_markup.inline_keyboard as { text: string }[][]).flat().map((k) => k.text), ['다시 맡기기', '버리기']);
  assert.equal((await r.fix(id)).status, 'reported');
});

test('merge 막힘: PR 상태(머리 바뀜·충돌·닫힘·확인 중·다른 브랜치) → 합치지 않음', async (t) => {
  for (const [patch, text, status] of [
    [{ head_sha: 'cccc999' }, /그새 바뀌었습니다/, 'reported'],
    [{ mergeable: false }, /합칠 수 없/, 'reported'],
    [{ mergeable: null }, /확인 중/, 'reported'],
    [{ state: 'closed' }, /이미 합쳐졌거나 닫힌/, 'failed'],
    [{ branch: 'main' }, /브랜치가 아닙니다/, 'reported'],
    [{ head_repo: 'evil/r' }, /브랜치가 아닙니다/, 'reported'], // 12-19 최종 리뷰 I3: 포크의 같은 이름 브랜치(ai-fix/N)
  ] as [Partial<PrInfo>, RegExp, string][]) {
    const r = await rig(t);
    const id = await r.queue();
    await r.report(r.payload(id));
    Object.assign(r.g.s.pr, { branch: `ai-fix/${id}` }, patch);
    await r.click(ADMIN, `f:merge:${id}`);
    assert.ok(!r.g.calls.some((c) => c.startsWith('merge') || c.startsWith('delete')), JSON.stringify(patch));
    assert.match(r.answers().at(-1)!, text, JSON.stringify(patch));
    assert.equal((await r.fix(id)).status, status, JSON.stringify(patch));
  }
});

test('merge 막힘: prFiles에 supabase/migrations → 합치지 않음(러너 보고가 틀려도)', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  r.g.s.pr.branch = `ai-fix/${id}`;
  r.g.s.files = [TELEGRAM_FILE, 'supabase/migrations/20261220000100_x.sql'];
  await r.click(ADMIN, `f:merge:${id}`);
  assert.ok(!r.g.calls.some((c) => c.startsWith('merge')));
  const e = r.edits().at(-1)!;
  assert.match(e.body.text, /컴퓨터에서 합칩니다/);
  assert.deepEqual((e.body.reply_markup.inline_keyboard as { text: string }[][]).flat().map((k) => k.text), ['버리기']);
  assert.equal((await r.fix(id)).status, 'reported');
});

test('12-19 최종 리뷰 M6: 바뀐 파일이 쪽 상한을 넘으면(too_many_files) 합치지 않고 [버리기]만', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  r.g.s.pr.branch = `ai-fix/${id}`;
  r.g.s.filesErr = new HttpError(409, 'too_many_files');
  await r.click(ADMIN, `f:merge:${id}`);
  assert.ok(!r.g.calls.some((c) => c.startsWith('merge')));
  const e = r.edits().at(-1)!;
  assert.match(e.body.text, /컴퓨터에서 합칩니다/);
  assert.deepEqual((e.body.reply_markup.inline_keyboard as { text: string }[][]).flat().map((k) => k.text), ['버리기']);
  assert.equal((await r.fix(id)).status, 'reported');
});

test('12-19 최종 리뷰 M5: python·web-edge 둘 중 하나라도 결과가 없으면 통과로 보지 않는다(버튼·합치기)', async (t) => {
  for (const tests of [[{ name: 'python', ok: true }], [{ name: 'web-edge', ok: true }], [{ name: 'python', ok: true }, { name: 'telegram', ok: true }]]) {
    const r = await rig(t);
    const id = await r.queue();
    await r.report(r.payload(id, { tests }));
    const b = r.lastButtons();
    assert.deepEqual(r.keys(b), ['다시 맡기기', '버리기'], JSON.stringify(tests));
    assert.match(b.body.text, /결과 없음/);
    assert.ok(!/전부 통과/.test(b.body.text));
    r.g.s.pr.branch = `ai-fix/${id}`;
    await r.click(ADMIN, `f:merge:${id}`); // 버튼이 없어도 누르면 막힌다
    assert.ok(!r.g.calls.some((c) => c.startsWith('merge')), JSON.stringify(tests));
    assert.equal((await r.fix(id)).status, 'reported');
  }
});

test('merge 503 → 상태 reported로 돌아가고 「다시 눌러 주세요」, 다시 누르면 됨', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  r.g.s.pr.branch = `ai-fix/${id}`;
  r.g.s.mergeErrs.push(new HttpError(503, 'github_busy'));
  await r.click(ADMIN, `f:merge:${id}`);
  assert.match(r.answers().at(-1)!, /다시 눌러 주세요/);
  assert.equal((await r.fix(id)).status, 'reported');
  assert.equal(r.edits().length, 0, '글(버튼)은 그대로');
  assert.ok(!r.g.calls.some((c) => c.startsWith('delete')));
  await r.click(ADMIN, `f:merge:${id}`);
  assert.equal((await r.fix(id)).status, 'merged');
  assert.equal(r.g.calls.filter((c) => c.startsWith('merge')).length, 2);
});

test('merge 405(합칠 수 없음)·409(머리 바뀜)는 다른 글 + [다시 맡기기]', async (t) => {
  for (const [code, text] of [['not_mergeable', /합칠 수 없다고/], ['stale', /그새 바뀌었습니다/]] as const) {
    const r = await rig(t);
    const id = await r.queue();
    await r.report(r.payload(id));
    r.g.s.pr.branch = `ai-fix/${id}`;
    r.g.s.mergeErrs.push(new HttpError(409, code));
    await r.click(ADMIN, `f:merge:${id}`);
    assert.match(r.edits().at(-1)!.body.text, text);
    assert.equal((await r.fix(id)).status, 'reported');
  }
});

test('24시간 지난 버튼·다른 사람 → 거절(GitHub 호출 없음)', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  await r.click(SURV, `f:merge:${id}`);
  assert.equal(r.answers().at(-1), '권한이 없습니다');
  assert.equal(((await r.pg.query(`select bot_fix_take(${id}, '${SURV}') as v`)) as { v: { status: string } }[])[0].v.status, 'forbidden');
  await r.pg.query(`update bot_fixes set reported_at = now() - interval '25 hours' where id = ${id}`);
  await r.click(ADMIN, `f:merge:${id}`);
  assert.match(r.answers().at(-1)!, /24시간/);
  assert.equal(r.g.calls.length, 0);
  assert.equal((await r.fix(id)).status, 'reported');
  await r.click(ADMIN, 'f:merge:999');
  assert.equal(r.answers().at(-1), '이미 처리했습니다');
});

test('drop → PR 닫힘·브랜치 삭제·dropped', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  r.g.s.pr.branch = `ai-fix/${id}`;
  await r.click(ADMIN, `f:drop:${id}`);
  assert.deepEqual(r.g.calls.filter((c) => /^(close|delete)/.test(c)), ['close:7', `delete:ai-fix/${id}`]);
  assert.equal((await r.fix(id)).status, 'dropped');
  assert.deepEqual(r.edits().at(-1)!.body.reply_markup.inline_keyboard, []);
});

test('drop: 남의 브랜치 PR이면 닫지 않는다(main 같은 브랜치는 지우지 않음)', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  r.g.s.pr.branch = 'main';
  await r.click(ADMIN, `f:drop:${id}`);
  assert.ok(!r.g.calls.some((c) => c.startsWith('close')));
  assert.ok(r.g.calls.every((c) => c !== 'delete:main'));
});

test('12-19 최종 리뷰 I3 drop: 포크의 같은 이름 브랜치 PR은 닫지 않는다(우리 저장소의 ai-fix/N만 지움)', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id));
  Object.assign(r.g.s.pr, { branch: `ai-fix/${id}`, head_repo: 'evil/r' });
  await r.click(ADMIN, `f:drop:${id}`);
  assert.ok(!r.g.calls.some((c) => c.startsWith('close')));
  assert.deepEqual(r.g.calls.filter((c) => c.startsWith('delete')), [`delete:ai-fix/${id}`]);
  assert.equal((await r.fix(id)).status, 'dropped');
});

test('retry → 같은 problem으로 새 fix(ai_fix 1번), 원래는 dropped', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id, { tests: [{ name: 'telegram', ok: false }] }));
  r.g.s.pr.branch = `ai-fix/${id}`;
  await r.click(ADMIN, `f:retry:${id}`);
  assert.equal(r.dispatches.length, 1);
  assert.deepEqual(r.dispatches[0].body.client_payload, { fix_id: id + 1, problem: '제다 계산이 틀립니다' });
  assert.equal(r.dispatches[0].body.event_type, 'ai_fix');
  assert.equal((await r.fix(id)).status, 'dropped');
  assert.equal((await r.fix(id + 1)).status, 'queued');
  assert.match(r.answers().at(-1)!, new RegExp(`#${id + 1}`));
  assert.ok(r.g.calls.includes('close:7'), '옛 PR 정리');
});

test('retry: GitHub에 못 맡기면 새 fix는 failed, 원래는 reported로 돌아가 다시 누를 수 있다', async (t) => {
  const r = await rig(t);
  const id = await r.queue();
  await r.report(r.payload(id, { tests: [{ name: 'telegram', ok: false }] }));
  r.setDispatch(503);
  await r.click(ADMIN, `f:retry:${id}`);
  assert.equal((await r.fix(id)).status, 'reported');
  assert.equal((await r.fix(id + 1)).status, 'failed');
});

test('deployHints: functions 밑이 바뀌면 둘 다(공유 코드), pull 실패 시 배포 안 하는 PowerShell 5.1 문장', () => {
  const NPX = (f: string) => `npx --yes supabase functions deploy ${f} --project-ref uzyghxjsqrynzbiqjsnw --no-verify-jwt --yes`;
  for (const files of [['supabase/functions/telegram/full/fix.ts'], ['supabase/functions/upload-session/compute.ts']]) {
    const t = deployHints(files);
    assert.equal(t[0], 'cd "D:\\02_KSA 프로그램\\조사관리_자동화\\wt-viewer"');
    assert.equal(t[1], `git pull --ff-only origin main; if ($?) { ${NPX('telegram')}; if ($?) { ${NPX('upload-session')} } }`);
    assert.match(t[2], /git pull이 실패하면\(이 PC main에 안 올린 커밋이 있으면\) 배포하지 말고 컴퓨터에서 Claude에게 main을 맞춰 달라고 하세요/);
    assert.ok(!t.some((l) => l.includes('&&')), 'PowerShell 5.1에는 && 가 없다');
    assert.ok(!t.includes('git pull --ff-only origin main'), 'pull 단독 줄 없음(실패해도 다음 줄이 배포되므로)');
  }
  const both = deployHints(['supabase/functions/upload-session/compute.ts', 'supabase/functions/telegram/tg.ts', 'web/app.js', 'uploader/x.py', 'ci/run.py']);
  assert.equal(both.filter((l) => l.startsWith('cd ')).length, 1);
  assert.ok(both.some((l) => /웹 Pages 다시 올리기 필요/.test(l)) && both.some((l) => /업로더 다시 빌드 필요/.test(l)) && both.some((l) => /다음 실행부터 적용/.test(l)));
  assert.deepEqual(deployHints(['docs/x.md']), []);
});
