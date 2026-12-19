// 12-19 비서 코드 고치기(설계 §6.9): 코드 버그 고치기를 GitHub 러너(ai_fix)에 맡김 → 러너가 PR을 만들고 결과를 보냄(X-Ksa-Fix-Secret) →
// 텔레그램에 결과 + [합치기]/[버리기]/[다시 맡기기]. DB 구조(supabase/migrations) 변경이 든 고침은 컴퓨터에서 합친다(버튼 없음).
// 공개 저장소 원칙: GitHub로 가는 것은 repository_dispatch payload(fix_id·problem·run_id)뿐이고 PR·브랜치·커밋 글은 일반 문구만 — 이 파일은 PR 글을 쓰지 않는다.
import type { Env } from '../../upload-session/auth.ts';
import { dispatchGithub } from '../../upload-session/compute.ts';
import type { Db } from '../../upload-session/db.ts';
import { HttpError } from '../../upload-session/errors.ts';
import type { FetchFn, Logger } from '../../upload-session/google_token.ts';
import type { BotUser } from '../handler.ts';
import { editButtons, sendButtons, sendText, type BotEnv } from '../tg.ts';
import { errText, type ToolDef } from '../tools.ts';
import { MSG, type Change, type KindOps } from './confirm.ts';
import type { Gh, PrInfo } from './github.ts';

export type FixReport = { fix_id: number; status: 'changed' | 'no_change' | 'error'; pr?: number; branch?: string; head_sha?: string; base_sha?: string;
  files?: string[]; tests?: { name: string; ok: boolean }[]; summary: string };
export type Fixes = {
  // 결과를 DB에 기록(실패하면 던짐 → 러너가 다시 보내게 503). 돌려주는 notify = 글 + 버튼을 요청한 1:1 방에 보내기(못 보내면 던짐), 이미 받은 결과면 null
  report(r: FixReport): Promise<(() => Promise<void>) | null>;
  button(user: BotUser, tg: string, action: 'merge' | 'drop' | 'retry', id: number): Promise<string>; // 돌려주는 글 = 버튼 위 알림(toast)
};

export const CODE_FIX_TOOL: ToolDef = {
  name: 'code_fix',
  description: '코드 버그 고치기를 GitHub에 맡김 — 원인이 코드일 때만(데이터·설정 문제면 쓰지 말 것), 몇 분 뒤 결과가 텔레그램으로 옴. problem = 무엇이 어떻게 틀렸는지 구체적으로, run_id = 관련 GitHub 실행 번호(선택). 사람이 [실행]을 눌러야 되고, 결과의 [합치기]도 사람이 누른다',
  input_schema: { type: 'object', properties: { problem: { type: 'string', description: '틀린 점·재현 방법·기대한 결과' }, run_id: { type: 'integer', description: '관련 GitHub 실행 번호(gh_runs의 id)' } }, required: ['problem'], additionalProperties: false },
};

const MAX_PROBLEM = 2000;
const REPO_DIR = 'D:\\02_KSA 프로그램\\조사관리_자동화\\wt-viewer';
const PROJECT_REF = 'uzyghxjsqrynzbiqjsnw';
const MIGRATIONS = 'supabase/migrations/';
const bad = (why: string) => new HttpError(400, 'bad_request', why);
const num = (v: unknown) => (v == null ? null : Number(v));

/** 1) code_fix 도구: 미리보기(맡길 내용) → [실행] → bot_fixes queued + repository_dispatch ai_fix. 되돌리기 없음. */
export function fixKind(deps: { db: Db; env: Env; fetchFn: FetchFn }): KindOps {
  return {
    async preview(_user, input) {
      const problem = typeof input.problem === 'string' ? input.problem.trim() : '';
      if (!problem) throw bad('problem(무엇이 틀렸는지)이 비었습니다');
      if (problem.length > MAX_PROBLEM) throw bad(`problem이 ${MAX_PROBLEM}자를 넘습니다`);
      const run = input.run_id;
      if (run != null && !(typeof run === 'number' && Number.isInteger(run) && run > 0)) throw bad('run_id가 양의 정수가 아닙니다');
      return { kind: 'code_fix', summary: '코드 고치기 맡기기', detail: { problem, run_id: run ?? null }, preview: {}, undoable: false,
        text: `GitHub에 코드 고치기를 맡깁니다(몇 분 뒤 결과가 옵니다).\n\n문제: ${problem}${run != null ? `\n관련 실행: #${run}` : ''}` };
    },
    async execute(_user: BotUser, change: Change) {
      const problem = String(change.detail.problem ?? '');
      const run = num(change.detail.run_id);
      const id = Number(await deps.db.rpc<number | string>('bot_fix_create', { p_change: change.id, p_who: change.who, p_tg: change.tg, p_chat: change.chat, p_problem: problem, p_run: run }));
      try {
        await dispatchGithub(deps.env, deps.fetchFn, 'ai_fix', { fix_id: id, problem, ...(run != null ? { run_id: run } : {}) });
      } catch (e) {
        await deps.db.rpc('bot_fix_finish', { p_id: id, p_status: 'failed' }).catch(() => {}); // 못 맡긴 건 결과가 안 온다 — 닫아 둔다
        throw e;
      }
      return `GitHub에 코드 고치기를 맡겼습니다(고치기 #${id}) — 몇 분 뒤 결과가 옵니다`;
    },
  };
}

/** 경로별 배포 안내 — cd부터 그대로 붙여 넣을 수 있게. 맞는 경로가 없으면 빈 배열. */
export function deployHints(files: string[]): string[] {
  const out: string[] = [];
  // 두 함수는 코드를 나눠 쓴다(telegram이 ../upload-session을 묶고, upload-session의 bot_notify가 ../telegram/tg.ts를 가져옴) — functions 밑이 바뀌면 둘 다 배포
  if (files.some((p) => p.startsWith('supabase/functions/'))) {
    const deploy = (f: string) => `npx --yes supabase functions deploy ${f} --project-ref ${PROJECT_REF} --no-verify-jwt --yes`;
    out.push(`cd "${REPO_DIR}"`,
      // PowerShell 5.1(&& 없음): 합친 main을 받는 데 실패하면 배포하지 않는다
      `git pull --ff-only origin main; if ($?) { ${deploy('telegram')}; if ($?) { ${deploy('upload-session')} } }`,
      'git pull이 실패하면(이 PC main에 안 올린 커밋이 있으면) 배포하지 말고 컴퓨터에서 Claude에게 main을 맞춰 달라고 하세요');
  }
  if (files.some((p) => p.startsWith('web/'))) out.push('웹 Pages 다시 올리기 필요');
  if (files.some((p) => p.startsWith('uploader/'))) out.push('업로더 다시 빌드 필요');
  if (files.some((p) => p.startsWith('ci/'))) out.push('ci/ 바뀜 — 다음 실행부터 적용');
  return out;
}

type Kb = { text: string; callback_data: string }[][];
type FixRow = { id: number | string; change_id: number | string | null; who: string; tg_id: string; chat: number | string; problem: string; run_id: number | string | null;
  status: string; pr: number | null; branch: string | null; head_sha: string | null; base_sha: string | null; files: string[] | null;
  tests: { name: string; ok: boolean }[] | null; summary: string | null; has_migration: boolean; msg: number | null };

const SHA_RE = /^[0-9a-f]{7,64}$/i;
const MAX_SHOWN = 12;
const EXPIRED = '24시간이 지나 버튼이 만료됐습니다 — 다시 맡겨 주세요';
const migrationNote = (id: number) => `DB 구조 변경이 들어 있어 컴퓨터에서 합칩니다 — 브랜치 ai-fix/${id}`;
// 12-19 최종 리뷰 M5: 러너는 건너뛴 시험을 빼고 보낸다 — 두 시험 결과가 다 있고 전부 통과여야 통과
const REQUIRED_TESTS = ['python', 'web-edge'];
const missingTests = (f: FixRow) => REQUIRED_TESTS.filter((n) => !f.tests?.some((t) => t.name === n));
const allPassed = (f: FixRow) => !missingTests(f).length && f.tests!.every((t) => t.ok);

const keyDrop = (id: number) => ({ text: '버리기', callback_data: `f:drop:${id}` });
const keyRetry = (id: number) => ({ text: '다시 맡기기', callback_data: `f:retry:${id}` });
const keyMerge = (id: number) => ({ text: '합치기', callback_data: `f:merge:${id}` });
/** 결과 글 버튼: 시험 실패 → [다시 맡기기][버리기], DB 구조 변경 → [버리기], 그 밖 → [합치기][버리기] */
function keyboard(f: FixRow): Kb {
  const id = Number(f.id);
  if (!allPassed(f)) return [[keyRetry(id), keyDrop(id)]];
  if (f.has_migration) return [[keyDrop(id)]];
  return [[keyMerge(id), keyDrop(id)]];
}

function resultText(f: FixRow): string {
  const id = Number(f.id);
  const files = f.files ?? [];
  const tests = f.tests ?? [];
  const failed = tests.filter((t) => !t.ok);
  const missing = missingTests(f);
  const testLine = failed.length ? `시험 실패 ${failed.length}/${tests.length}: ${failed.map((t) => String(t.name).slice(0, 80)).join(', ')}`
    : missing.length ? `시험: ${missing.join('·')} 결과 없음(통과로 보지 않습니다)`
    : `시험: 전부 통과(${tests.length}개)`;
  const lines = [`🛠 코드 고치기 #${id} 결과`, '', (f.summary ?? '').slice(0, 1500), '', `바뀐 파일 ${files.length}개`, ...files.slice(0, MAX_SHOWN).map((p) => `- ${p.slice(0, 120)}`)];
  if (files.length > MAX_SHOWN) lines.push(`…외 ${files.length - MAX_SHOWN}개`);
  lines.push('', testLine);
  if (f.has_migration) lines.push('', migrationNote(id));
  return lines.join('\n').slice(0, 3800);
}

export function makeFixes(deps: { db: Db; gh: Gh; env: BotEnv; fetchFn: FetchFn; log: Logger }): Fixes {
  const { db, gh, env, fetchFn, log } = deps;
  const finish = (id: number, status: string) => db.rpc('bot_fix_finish', { p_id: id, p_status: status });
  const norm = (r: FixRow): FixRow => ({ ...r, id: Number(r.id), chat: Number(r.chat) });
  const branchOf = (f: FixRow) => `ai-fix/${Number(f.id)}`; // 브랜치 이름은 늘 이 모양 — 러너가 다른 이름을 보내도 이것만 지운다
  // 12-19 최종 리뷰 I3: 이 고치기의 PR = 우리 저장소(포크 아님)의 ai-fix/N. 저장소 이름은 대소문자 무관
  const repo = (env.GITHUB_REPO ?? '').trim().toLowerCase();
  const ours = (f: FixRow, p: PrInfo) => p.branch === branchOf(f) && !!repo && p.head_repo.toLowerCase() === repo;

  async function show(f: FixRow, text: string, kb: Kb | null): Promise<void> {
    const chat = Number(f.chat);
    if (f.msg && (await editButtons(env, fetchFn, log, chat, f.msg, text, kb))) return;
    await sendText(env, fetchFn, log, chat, text); // 글을 못 고치면 새 글로(결과가 사라지지 않게)
  }
  /** 합치기가 막힘: reported로 되돌려(버튼 다시) 이유를 글에 붙이고 kb를 보여 준다 */
  async function back(f: FixRow, reason: string, kb: Kb): Promise<string> {
    await finish(Number(f.id), 'reported');
    await show(f, `${resultText(f)}\n\n⚠ ${reason}`, kb);
    return reason;
  }
  async function closeAndDelete(f: FixRow, strict: boolean): Promise<void> {
    const step = async (fn: () => Promise<void>) => {
      try { await fn(); } catch (e) {
        if (strict && !(e instanceof HttpError && e.code === 'not_found')) throw e;
        log('bot_fix', 'cleanup_failed', e instanceof Error ? e.name : 'unknown');
      }
    };
    if (f.pr) {
      await step(async () => {
        const p = await gh.pr(f.pr!);
        if (ours(f, p) && p.state === 'open') await gh.closePr(f.pr!); // 이 고치기의 PR만 닫는다
      });
    }
    await step(() => gh.deleteBranch(branchOf(f)));
  }

  async function merge(f: FixRow): Promise<string> {
    const id = Number(f.id);
    const retryKb = [[keyRetry(id), keyDrop(id)]];
    const n = f.pr;
    if (!n || !f.head_sha || !f.base_sha) return back(f, '결과 정보가 맞지 않습니다 — 합치지 않았습니다', retryKb);
    if (f.has_migration) return back(f, migrationNote(id), [[keyDrop(id)]]);
    if (!allPassed(f)) return back(f, '시험이 통과하지 않았습니다 — 합치지 않았습니다', retryKb);
    const p = await gh.pr(n);
    if (!ours(f, p)) return back(f, '이 PR은 이 고치기의 브랜치가 아닙니다(다른 브랜치이거나 다른 저장소) — 합치지 않았습니다', [[keyDrop(id)]]);
    if (p.state !== 'open') {
      await finish(id, 'failed');
      const t = '이미 합쳐졌거나 닫힌 PR입니다 — GitHub에서 확인해 주세요';
      await show(f, `${resultText(f)}\n\n⚠ ${t}`, null);
      return t;
    }
    if (p.mergeable === null) { // GitHub가 아직 계산 중 — 버튼 글은 그대로
      await finish(id, 'reported');
      return 'GitHub가 아직 확인 중입니다 — 잠시 뒤 다시 눌러 주세요';
    }
    if (!p.mergeable) return back(f, '합칠 수 없는 상태입니다(충돌) — [다시 맡기기]', retryKb);
    if (p.head_sha !== f.head_sha) return back(f, 'PR 내용이 그새 바뀌었습니다 — [다시 맡기기]', retryKb);
    if (p.base_sha !== f.base_sha || (await gh.mainSha()) !== f.base_sha) return back(f, 'main이 바뀌었습니다 — [다시 맡기기]', retryKb);
    if ((await gh.prFiles(n)).some((x) => x.startsWith(MIGRATIONS))) return back(f, migrationNote(id), [[keyDrop(id)]]); // 러너 보고와 달라도 여기서 다시 확인
    const sha = await gh.merge(n, f.head_sha);
    let note = '';
    try { await gh.deleteBranch(branchOf(f)); } catch { log('bot_fix', 'branch_delete_failed'); note = `\n(브랜치 ${branchOf(f)}는 못 지웠습니다 — GitHub에서 지워 주세요)`; }
    try { await finish(id, 'merged'); } catch { log('bot_fix', 'finish_failed'); } // 합친 건 되돌릴 수 없다 — 기록만 못 한 것
    const hints = deployHints(f.files ?? []);
    const text = `✅ 합쳤습니다 — 커밋 ${sha.slice(0, 7)}${note}${hints.length ? `\n\n배포 안내:\n${hints.join('\n')}` : ''}`;
    await show(f, text, null);
    return text;
  }

  async function drop(f: FixRow): Promise<string> {
    await closeAndDelete(f, true);
    await finish(Number(f.id), 'dropped');
    const t = `🗑 버렸습니다 — 고치기 #${Number(f.id)}`;
    await show(f, t, null);
    return t;
  }

  async function retry(f: FixRow): Promise<string> {
    const nid = Number(await db.rpc<number | string>('bot_fix_create', { p_change: num(f.change_id), p_who: f.who, p_tg: f.tg_id, p_chat: Number(f.chat), p_problem: f.problem, p_run: num(f.run_id) }));
    const run = num(f.run_id);
    try {
      await dispatchGithub(env as unknown as Env, fetchFn, 'ai_fix', { fix_id: nid, problem: f.problem, ...(run != null ? { run_id: run } : {}) });
    } catch (e) {
      await finish(nid, 'failed').catch(() => {});
      throw e; // button()이 원래를 reported로 되돌리고 이유를 알린다
    }
    await closeAndDelete(f, false); // 옛 PR 정리는 실패해도 계속
    await finish(Number(f.id), 'dropped');
    const t = `🔁 다시 맡겼습니다(고치기 #${nid}) — 몇 분 뒤 결과가 옵니다`;
    await show(f, `🛠 코드 고치기 #${Number(f.id)} — 버렸습니다\n${t}`, null);
    return t;
  }

  return {
    async report(r) {
      const id = Number(r?.fix_id);
      if (!Number.isInteger(id) || id <= 0) return log('bot_fix', 'report_bad_id'), null;
      let p: FixReport = { ...r, fix_id: id };
      const okChanged = p.status === 'changed' && Number.isInteger(p.pr) && p.pr! > 0 && SHA_RE.test(String(p.head_sha)) && SHA_RE.test(String(p.base_sha));
      if (p.status !== 'no_change' && p.status !== 'error' && !okChanged) {
        p = { fix_id: id, status: 'error', summary: p.status === 'changed' ? '결과 모양이 맞지 않아 합칠 수 없습니다(PR 번호·sha 없음)' : String(p.summary ?? '').slice(0, 500) || '알 수 없는 결과' };
      }
      const files = Array.isArray(p.files) ? p.files.filter((x) => typeof x === 'string').slice(0, 500) : [];
      const tests = Array.isArray(p.tests) ? p.tests.filter((t) => t && typeof t.name === 'string').map((t) => ({ name: t.name.slice(0, 100), ok: t.ok === true })).slice(0, 50) : [];
      const row = await db.rpc<FixRow | null>('bot_fix_report', { p_id: id, p_payload: {
        status: p.status, pr: p.pr, branch: p.branch, head_sha: p.head_sha, base_sha: p.base_sha, files, tests, summary: String(p.summary ?? '').slice(0, 2000) } });
      if (!row) return log('bot_fix', 'report_ignored'), null; // 없는 번호·이미 받은 결과(다시 보낸 것)
      const f = norm(row);
      return async () => {
        if (p.status !== 'changed') {
          const why = p.status === 'no_change' ? '고칠 곳을 찾지 못했습니다' : '실패했습니다';
          if (!(await sendText(env, fetchFn, log, Number(f.chat), `🛠 코드 고치기 #${id} — ${why}\n${(f.summary ?? '').slice(0, 1500)}`))) throw new Error('send_failed');
          return;
        }
        const msg = await sendButtons(env, fetchFn, log, Number(f.chat), resultText(f), keyboard(f));
        if (msg === null) throw new Error('send_failed');
        await db.rpc('bot_fix_set_msg', { p_id: id, p_msg: msg });
      };
    },

    async button(user, tg, action, id) {
      if (!user.full_control) return MSG.forbidden;
      const r = await db.rpc<{ status: string; change?: FixRow }>('bot_fix_take', { p_id: id, p_tg: tg });
      if (r.status === 'expired') return EXPIRED;
      if (r.status === 'forbidden') return MSG.forbidden;
      if (r.status !== 'ok' || !r.change) return MSG.gone;
      const f = norm(r.change);
      try {
        return await { merge, drop, retry }[action](f);
      } catch (e) {
        log('bot_fix', 'button_failed', action);
        // merging에 갇히지 않게 되돌린다(버튼 다시). 합치기 중 GitHub 거절은 코드별 안내.
        const code = e instanceof HttpError ? e.code : '';
        if (action === 'merge' && code === 'not_mergeable') return back(f, 'GitHub가 합칠 수 없다고 합니다(충돌이거나 브랜치 보호 규칙) — [다시 맡기기]', [[keyRetry(id), keyDrop(id)]]).catch(() => errText(e));
        if (action === 'merge' && code === 'stale') return back(f, 'PR 내용이 그새 바뀌었습니다 — [다시 맡기기]', [[keyRetry(id), keyDrop(id)]]).catch(() => errText(e));
        // 12-19 최종 리뷰 M6: 파일 목록을 끝까지 못 봄 = DB 구조 변경이 없다고 할 수 없다 → 컴퓨터에서
        if (action === 'merge' && code === 'too_many_files') return back(f, `바뀐 파일이 너무 많아 다 확인할 수 없어 컴퓨터에서 합칩니다 — 브랜치 ai-fix/${id}`, [[keyDrop(id)]]).catch(() => errText(e));
        await finish(id, 'reported').catch(() => log('bot_fix', 'finish_failed'));
        return errText(e);
      }
    },
  };
}
