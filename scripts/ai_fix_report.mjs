// 12-19 ai-fix 러너 → 텔레그램 함수로 결과(FixReport) 보내기. 입력은 env만, 비밀값·요약 글은 출력하지 않는다(공개 저장소 로그).
// 함수 응답: 200 = 기록됨(이미 받은 것 포함), 503 = 기록 못 함(다시 보냄), 401 = 비밀값 틀림.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
const GENERIC = '러너가 중간에 멈춰 결과를 만들지 못했습니다';

const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const ok = (r) => (r === 'skipped' || r === '' || r == null ? null : r === 'success');

/** env → { ksa_fix: FixReport }. 모양이 안 맞는 'changed'는 보내지 않고 error로 낮춘다(함수도 한 번 더 확인). */
export function buildReport(env, readFile = (p) => readFileSync(p, 'utf8')) {
  const fix_id = Number(env.FIX_ID);
  if (!Number.isInteger(fix_id) || fix_id <= 0) throw new Error('FIX_ID가 양의 정수가 아닙니다');
  let summary = '';
  try { summary = env.SUMMARY_FILE ? readFile(env.SUMMARY_FILE).trim().slice(0, 1500) : ''; } catch { /* 없으면 아래 기본 글 */ }
  const tests = [['python', env.TESTS_PY], ['web-edge', env.TESTS_WEB]].map(([name, r]) => [name, ok(r)]).filter(([, v]) => v !== null).map(([name, v]) => ({ name, ok: v }));
  let status = env.STATUS === 'changed' || env.STATUS === 'no_change' ? env.STATUS : 'error';
  const pr = Number(env.PR);
  const head_sha = String(env.HEAD_SHA ?? ''), base_sha = String(env.BASE_SHA ?? '');
  if (status === 'changed' && !(Number.isInteger(pr) && pr > 0 && SHA.test(head_sha) && SHA.test(base_sha) && env.BRANCH === `ai-fix/${fix_id}`)) {
    status = 'error';
    summary = '결과 모양이 맞지 않아 합칠 수 없습니다(PR 번호·sha 없음)';
  }
  const rep = { fix_id, status, summary: summary || (status === 'no_change' ? '고칠 곳을 찾지 못했습니다' : GENERIC) };
  if (status === 'changed') Object.assign(rep, { pr, branch: env.BRANCH, head_sha, base_sha, files: json(env.FILES, []), tests });
  return { ksa_fix: rep };
}

/** 최대 3번 보낸다(503·네트워크 오류는 다시, 401·400 등은 바로 실패). 주소·비밀값은 오류 글에 넣지 않는다. */
export async function send(env, body, fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const url = `${String(env.SUPABASE_URL).replace(/\/+$/, '')}/functions/v1/telegram`;
  let last = 'unknown';
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Ksa-Fix-Secret': env.KSA_FIX_SECRET }, body: JSON.stringify(body) });
      if (res.status === 200) return i;
      last = `http ${res.status}`;
      if (res.status !== 503 && res.status < 500) break; // 다시 보내도 같다
    } catch (e) {
      last = e instanceof Error ? e.name : 'error';
    }
    if (i < 3) await sleep(5000 * i);
  }
  throw new Error(`결과 보내기 실패(${last})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const n = await send(process.env, buildReport(process.env));
    console.log(`결과 보냄(${n}번째 시도)`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : '실패');
    process.exit(1);
  }
}
