// 12-19 비서 전체 권한 GitHub(설계 §6.8): 실행 보기·오류 줄·다시 실행·멈춤·수동 실행(허용 목록) + 코드 고치기용 PR 동작(Task 8).
// 토큰은 헤더로만 — 로그·오류 글·detail에 남기지 않는다. 오류는 코드만 HttpError로(github_busy·github_auth·not_found·stale).
import { REPO_RE } from '../../upload-session/compute.ts';
import { HttpError } from '../../upload-session/errors.ts';
import type { FetchFn } from '../../upload-session/google_token.ts';
import type { ToolDef } from '../tools.ts';
import type { FullTool } from './confirm.ts';

export type RunRow = { id: number; workflow: string; event: string; status: string; conclusion: string | null; started: string; minutes: number; failed_step?: string };
export type PrInfo = { number: number; head_sha: string; base_sha: string; mergeable: boolean | null; state: string; branch: string; head_repo: string }; // head_repo = owner/name(포크면 다름)
export type Gh = {
  runs(q: { workflow?: string; status?: string; limit?: number }): Promise<RunRow[]>;
  run(id: number): Promise<RunRow>; // 실행 하나(번호로) — 실패 단계는 안 찾는다
  runLog(id: number): Promise<{ job: string; step: string; lines: string[] }[]>;
  rerun(id: number, failedOnly: boolean): Promise<void>;
  cancel(id: number): Promise<void>;
  dispatch(workflow: string, inputs: Record<string, string>): Promise<void>;
  pr(n: number): Promise<PrInfo>;
  prFiles(n: number): Promise<string[]>;
  mainSha(): Promise<string>;
  merge(n: number, headSha: string): Promise<string>; // squash, 돌려주는 sha = 합친 커밋
  closePr(n: number): Promise<void>;
  deleteBranch(name: string): Promise<void>;
};

// workflow_dispatch가 있는 파일만(12-19 확인: 네 개 모두 있음). compute.yml·etc-merge.yml은 전용 도구(웹 요청)로만 — 여기서 못 돌린다.
export const DISPATCH_ALLOW: readonly string[] = ['test-python.yml', 'test-web-edge.yml', 'storage-mirror.yml', 'digging.yml'];
// 12-19 최종 리뷰 M7 다시 실행 규칙: 수동 실행 허용 목록 = 어떤 실행이든, 서버·예약이 부르는 아래 넷 = repository_dispatch·schedule로 돈 것만
// (손 실행 workflow_dispatch는 입력값을 API로 볼 수 없다 — compute.yml recompute_city·etc-merge.yml 범위 병합일 수 있음), 그 밖(ai-fix.yml 등) = 거절.
const RERUN_AUTO: readonly string[] = ['compute.yml', 'etc-merge.yml', 'iwizard-etc.yml', 'weekly-shot.yml'];
const AUTO_EVENTS: readonly string[] = ['repository_dispatch', 'schedule'];
function rerunRefusal(r: RunRow): string | null {
  if (DISPATCH_ALLOW.includes(r.workflow)) return null;
  if (!RERUN_AUTO.includes(r.workflow)) return `${r.workflow || '알 수 없는 워크플로'} 실행은 다시 실행할 수 없습니다(되는 것: ${[...DISPATCH_ALLOW, ...RERUN_AUTO].join(', ')})`;
  if (!AUTO_EVENTS.includes(r.event)) return `${r.workflow} ${r.event || '?'} 실행(손 실행)은 입력값을 확인할 수 없어 다시 실행하지 않습니다 — 웹이나 전용 도구로 다시 요청하세요`;
  return null;
}

const bad = (why: string) => new HttpError(400, 'bad_request', why);
const WF_RE = /^[A-Za-z0-9_.-]+\.ya?ml$/;
const STATUS_RE = /^[a-z_]+$/;
const MAX_RUNS = 20;
const MAX_STEP_LOOKUPS = 5; // 실패 단계 찾기(job 조회)는 실패한 앞 5개만 — 목록 하나가 호출 수십 번이 되지 않게
const MAX_LOG_JOBS = 3;
const MAX_FILE_PAGES = 10;

export function extractErrors(log: string, tail = 200): string[] {
  const lines = log.split(/\r?\n/).map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, '').slice(0, 300)); // 러너 시각 머리는 뗀다
  const from = Math.max(0, lines.length - tail);
  const keep = new Set<number>();
  for (let i = from; i < lines.length; i++) if (/Error|Traceback|FAIL|error:/.test(lines[i])) keep.add(i);
  for (let i = Math.max(0, lines.length - 30); i < lines.length; i++) keep.add(i);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (!lines[i].trim() || seen.has(lines[i])) continue;
    seen.add(lines[i]);
    out.push(lines[i]);
  }
  return out;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- GitHub 응답 모양은 쓰는 칸만 본다

export function makeGh(env: { GITHUB_TOKEN?: string; GITHUB_REPO?: string }, fetchFn: FetchFn): Gh {
  const repo = (env.GITHUB_REPO ?? '').trim();
  const tok = (env.GITHUB_TOKEN ?? '').trim();

  async function send(method: string, url: string, body?: unknown, auth = true, manual = false): Promise<Response> {
    if (!REPO_RE.test(repo) || !tok) throw new HttpError(500, 'github_not_configured');
    if (!/^[!-~]+$/.test(tok)) throw new HttpError(502, 'github_auth'); // compute.ts dispatchGithub와 같은 토큰 모양 검사
    let res: Response;
    try {
      res = await fetchFn(url, {
        method,
        headers: {
          ...(auth ? { Authorization: `Bearer ${tok}` } : {}),
          Accept: 'application/vnd.github+json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          'User-Agent': 'ksa-survey-ops',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: manual ? 'manual' : 'follow',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new HttpError(503, 'github_busy'); // 연결·시간 초과 = 잠깐 안 됨
    }
    return res;
  }
  // 성공(2xx, manual이면 3xx도) 아니면 코드로 바꿔 던진다. 본문은 읽지 않고 버린다(비밀·긴 글 방지).
  async function ok(res: Response, manual = false): Promise<Response> {
    const s = res.status;
    if ((s >= 200 && s < 300) || (manual && s >= 300 && s < 400)) return res;
    await res.body?.cancel().catch(() => {});
    if (s >= 500 || s === 429) throw new HttpError(503, 'github_busy');
    if (s === 401 || s === 403) throw new HttpError(502, 'github_auth');
    if (s === 404) throw new HttpError(404, 'not_found');
    if (s === 405) throw new HttpError(409, 'not_mergeable'); // 12-19 합치기: 합칠 수 없음(충돌·브랜치 보호) — 머리가 바뀐 409와 따로
    if (s === 409) throw new HttpError(409, 'stale'); // 합치기: 머리가 바뀜
    throw new HttpError(502, 'dispatch_failed', `github_${s}`);
  }
  const api = async (method: string, path: string, body?: unknown): Promise<Response> => ok(await send(method, `https://api.github.com/repos/${repo}${path}`, body));
  const getJson = async (path: string): Promise<Json> => (await api('GET', path)).json();
  const post = async (path: string, body?: unknown) => { await (await api('POST', path, body)).body?.cancel(); };

  const failedStep = (job: Json): string => (job.steps ?? []).find((s: Json) => s.conclusion === 'failure')?.name ?? '';
  async function failedJobs(id: number): Promise<Json[]> {
    const j = await getJson(`/actions/runs/${id}/jobs?per_page=100`);
    return (j.jobs ?? []).filter((x: Json) => x.conclusion === 'failure');
  }
  const toRow = (r: Json): RunRow => {
    const started = String(r.run_started_at ?? r.created_at ?? '');
    return {
      id: Number(r.id), workflow: String(r.path ?? r.name ?? '').split('@')[0].split('/').pop() ?? '', event: String(r.event ?? ''), status: String(r.status), conclusion: r.conclusion ?? null, started,
      minutes: Math.round((Date.parse(String(r.updated_at ?? '')) - Date.parse(started)) / 6000) / 10 || 0,
    };
  };
  const branchPath = (b: string) => b.split('/').map(encodeURIComponent).join('/');
  // 12-19 칸이 없으면 'undefined' 글자를 돌려주지 말고 던진다(그 글자로 합치기 조건이 맞아 보이지 않게)
  const need = (v: unknown): string => {
    if (typeof v !== 'string' || !v) throw new HttpError(502, 'dispatch_failed', 'github_bad_response');
    return v;
  };

  const gh: Gh = {
    async runs(q) {
      if (q.workflow !== undefined && !WF_RE.test(q.workflow)) throw bad('워크플로 이름은 파일 이름(예: digging.yml)이어야 합니다');
      if (q.status !== undefined && !STATUS_RE.test(q.status)) throw bad('status 값이 맞지 않습니다(예: failure, in_progress, completed)');
      const n = Math.min(Math.max(Math.trunc(q.limit ?? 10) || 10, 1), MAX_RUNS);
      const qs = `per_page=${n}${q.status ? `&status=${q.status}` : ''}`;
      const j = await getJson(q.workflow ? `/actions/workflows/${q.workflow}/runs?${qs}` : `/actions/runs?${qs}`);
      let lookups = 0;
      const out: RunRow[] = [];
      for (const r of (j.workflow_runs ?? []) as Json[]) {
        const row = toRow(r);
        if (r.conclusion === 'failure' && lookups < MAX_STEP_LOOKUPS) {
          lookups++;
          try {
            const f = (await failedJobs(row.id))[0];
            if (f) row.failed_step = `${f.name} / ${failedStep(f)}`;
          } catch { /* 목록은 그대로 — 실패 단계만 비운다 */ }
        }
        out.push(row);
      }
      return out;
    },
    run: async (id) => toRow(await getJson(`/actions/runs/${id}`)),
    async runLog(id) {
      const out: { job: string; step: string; lines: string[] }[] = [];
      for (const job of (await failedJobs(id)).slice(0, MAX_LOG_JOBS)) {
        // 로그는 302로 임시 주소에 있다 — 따라가되 그 주소에는 토큰을 보내지 않는다
        let res = await ok(await send('GET', `https://api.github.com/repos/${repo}/actions/jobs/${job.id}/logs`, undefined, true, true), true);
        const loc = res.headers.get('location');
        if (res.status >= 300 && loc) {
          if (!/^https:\/\//.test(loc)) throw new HttpError(502, 'dispatch_failed', 'github_redirect');
          res = await ok(await send('GET', loc, undefined, false));
        }
        out.push({ job: String(job.name), step: failedStep(job), lines: extractErrors(await res.text()) });
      }
      return out;
    },
    rerun: (id, failedOnly) => post(`/actions/runs/${id}/${failedOnly ? 'rerun-failed-jobs' : 'rerun'}`),
    cancel: (id) => post(`/actions/runs/${id}/cancel`),
    async dispatch(workflow, inputs) {
      if (!DISPATCH_ALLOW.includes(workflow)) throw bad(`${workflow}는 수동 실행 허용 목록에 없습니다(${DISPATCH_ALLOW.join(', ')})`);
      await post(`/actions/workflows/${workflow}/dispatches`, { ref: 'main', inputs });
    },
    async pr(n) {
      const p = await getJson(`/pulls/${n}`);
      return { number: Number(p.number), head_sha: need(p.head?.sha), base_sha: need(p.base?.sha), mergeable: p.mergeable ?? null, state: need(p.state), branch: need(p.head?.ref),
        head_repo: need(p.head?.repo?.full_name) };
    },
    async prFiles(n) {
      // 12-19 최종 리뷰 M6: 이름 바꾸기는 옛 경로도(supabase/migrations/ 밖으로 옮긴 것도 DB 구조 변경), 쪽 상한에 닿으면 나머지를 모른다 → too_many_files
      const out: string[] = [];
      for (let page = 1; page <= MAX_FILE_PAGES; page++) {
        const f = (await (await api('GET', `/pulls/${n}/files?per_page=100&page=${page}`)).json()) as Json[];
        for (const x of f) out.push(String(x.filename), ...(typeof x.previous_filename === 'string' ? [x.previous_filename] : []));
        if (f.length < 100) return out;
      }
      throw new HttpError(409, 'too_many_files');
    },
    async mainSha() {
      return need((await getJson('/git/ref/heads/main')).object?.sha);
    },
    async merge(n, headSha) {
      const r = await (await api('PUT', `/pulls/${n}/merge`, { merge_method: 'squash', sha: headSha })).json() as Json;
      return need(r.sha);
    },
    async closePr(n) { await (await api('PATCH', `/pulls/${n}`, { state: 'closed' })).body?.cancel(); },
    async deleteBranch(name) {
      // 12-19 이미 없는 브랜치(404 없음·422 참조 없음)는 성공 — 합치기 때 GitHub가 지웠을 수도 있다
      const res = await send('DELETE', `https://api.github.com/repos/${repo}/git/refs/heads/${branchPath(name)}`);
      if (res.status === 404 || res.status === 422) return void (await res.body?.cancel());
      await (await ok(res)).body?.cancel();
    },
  };
  return gh;
}

// ── 도구 ──
const obj = (props: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const RUN_ID = { type: 'integer', description: 'GitHub Actions 실행 번호(gh_runs의 id)' };
const GH_RUNS: ToolDef = { name: 'gh_runs', description: 'GitHub Actions 최근 실행 목록(워크플로·결과·걸린 분·실패 단계). workflow = 파일 이름(예: digging.yml), status = failure·in_progress·completed 등', input_schema: obj({ workflow: { type: 'string' }, status: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: MAX_RUNS } }) };
const GH_RUN_LOG: ToolDef = { name: 'gh_run_log', description: 'GitHub Actions 실행 하나의 실패한 작업·단계와 오류 줄(길면 줄여서)', input_schema: obj({ run_id: RUN_ID }, ['run_id']) };
const GH_RERUN: ToolDef = { name: 'gh_rerun', description: 'GitHub Actions 끝난 실행을 다시 실행(기본 = 실패한 작업만). 사람이 [실행]을 눌러야 됨, 되돌리기 없음', input_schema: obj({ run_id: RUN_ID, failed_only: { type: 'boolean', description: '기본 true — false면 전체 다시' } }, ['run_id']) };
const GH_CANCEL: ToolDef = { name: 'gh_cancel', description: 'GitHub Actions 진행 중인 실행을 멈춘다. 사람이 [실행]을 눌러야 됨, 되돌리기 없음', input_schema: obj({ run_id: RUN_ID }, ['run_id']) };
const GH_DISPATCH: ToolDef = { name: 'gh_dispatch', description: `GitHub 워크플로를 main에서 수동 실행 — 허용: ${DISPATCH_ALLOW.join(', ')}. 사람이 [실행]을 눌러야 됨, 되돌리기 없음`, input_schema: obj({ workflow: { type: 'string', enum: [...DISPATCH_ALLOW] }, inputs: { type: 'object', description: '문자열 값만(보통 없음)' } }, ['workflow']) };

function runId(input: Record<string, unknown>): number {
  const id = input.run_id;
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) throw bad('run_id가 양의 정수가 아닙니다');
  return id;
}
const runLine = (r: RunRow) => `#${r.id} ${r.workflow}(${r.event || '?'}) — ${r.status}${r.conclusion ? `/${r.conclusion}` : ''}, ${r.minutes}분, ${r.started}${r.failed_step ? `, 실패: ${r.failed_step}` : ''}`;
// 미리보기용 실행 정보: 최근 목록에서 찾는다(없으면 번호만 — 실행할 때 GitHub가 없는 번호를 거절한다)
async function findRun(gh: Gh, id: number): Promise<RunRow | undefined> {
  return (await gh.runs({ limit: MAX_RUNS })).find((r) => r.id === id);
}
const note = (r: RunRow | undefined, id: number) => (r ? runLine(r) : `#${id} (최근 ${MAX_RUNS}개 밖의 실행)`);

export function githubTools(gh: Gh): Record<string, FullTool> {
  return {
    gh_runs: { def: GH_RUNS, read: (_u, input) => gh.runs({ workflow: input.workflow as string | undefined, status: input.status as string | undefined, limit: input.limit as number | undefined }) },
    gh_run_log: { def: GH_RUN_LOG, read: (_u, input) => gh.runLog(runId(input)) },
    gh_rerun: {
      def: GH_RERUN,
      change: {
        async preview(_user, input) {
          const id = runId(input);
          const failedOnly = input.failed_only !== false;
          const r = await gh.run(id); // 12-19 M7: 번호로 직접(최근 목록 밖이어도 워크플로·이벤트를 보고 정한다), 없는 번호 = not_found
          if (r.status !== 'completed') throw bad('아직 끝나지 않은 실행은 다시 실행할 수 없습니다 — 멈추려면 gh_cancel');
          const no = rerunRefusal(r);
          if (no) throw bad(no);
          return { kind: 'github', summary: `GitHub 실행 #${id} 다시 실행`, detail: { run_id: id, failed_only: failedOnly }, preview: {}, undoable: false,
            text: `${runLine(r)}\n다시 실행: ${failedOnly ? '실패한 작업만' : '전체'}` };
        },
        async execute(_user, change) {
          const id = runId(change.detail);
          await gh.rerun(id, change.detail.failed_only !== false);
          return `GitHub 실행 #${id} 다시 실행을 시작했습니다`;
        },
      },
    },
    gh_cancel: {
      def: GH_CANCEL,
      change: {
        async preview(_user, input) {
          const id = runId(input);
          const r = await findRun(gh, id);
          if (r && r.status === 'completed') throw bad('이미 끝난 실행이라 멈출 수 없습니다');
          return { kind: 'github', summary: `GitHub 실행 #${id} 멈추기`, detail: { run_id: id }, preview: {}, undoable: false, text: `${note(r, id)}\n멈춥니다` };
        },
        async execute(_user, change) {
          const id = runId(change.detail);
          await gh.cancel(id);
          return `GitHub 실행 #${id} 멈춤을 요청했습니다`;
        },
      },
    },
    gh_dispatch: {
      def: GH_DISPATCH,
      change: {
        async preview(_user, input) {
          const wf = typeof input.workflow === 'string' ? input.workflow : '';
          if (!DISPATCH_ALLOW.includes(wf)) throw bad(`${wf || '(없음)'}는 수동 실행 허용 목록에 없습니다(${DISPATCH_ALLOW.join(', ')})`);
          const inputs = input.inputs ?? {};
          if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) || Object.values(inputs).some((v) => typeof v !== 'string')) throw bad('inputs는 문자열 값만 가진 객체여야 합니다');
          const i = inputs as Record<string, string>;
          return { kind: 'github', summary: `GitHub ${wf} 수동 실행`, detail: { workflow: wf, inputs: i }, preview: {}, undoable: false,
            text: `${wf} 를 main에서 수동 실행${Object.keys(i).length ? `\n${JSON.stringify(i)}` : ''}` };
        },
        async execute(_user, change) {
          const wf = String(change.detail.workflow);
          await gh.dispatch(wf, (change.detail.inputs ?? {}) as Record<string, string>);
          return `GitHub ${wf} 수동 실행을 시작했습니다`;
        },
      },
    },
  };
}
