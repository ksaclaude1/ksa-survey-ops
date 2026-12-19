// 12-19 비서 묶음 작업 submission_delete(설계 §6.7) — 그날 한 조사자의 조사DB를 통째로: 기록(submissions·upload_city·counted_links)·
// Drive 세 곳(휴지통 — 영구 삭제 없음)·바운더리 자동 칸 되돌리기 + 다시 쌓기 목록(compute_rebuild)·그날부터 다시 계산을 한 번에.
// 순서는 업로드 이름 바꾸기(upload-session/actions/user_admin.ts uploadRename)와 같다: SQL 확인 + 잠금 → Drive → SQL(한 트랜잭션) → 계산 요청.
// 되돌리기(7일 안 = 다시 계산 창): Drive 꺼내기 → 기록 다시 넣기 + 자동 칸 다시 되돌리기 → 다시 계산. 규칙은 마이그레이션 20261219000350.
import type { Env } from '../../upload-session/auth.ts';
import { githubConfigured, sendRun } from '../../upload-session/compute.ts';
import type { Db } from '../../upload-session/db.ts';
import type { Storage } from '../../upload-session/drive.ts';
import { HttpError } from '../../upload-session/errors.ts';
import type { FetchFn } from '../../upload-session/google_token.ts';
import { dbDayRoot, etcDir, rstRoot } from '../../upload-session/paths.ts';
import { validSegment } from '../../upload-session/validate.ts';
import type { ToolDef } from '../tools.ts';
import { PartialFailure, type Change, type KindOps } from './confirm.ts';
import type { DriveItem } from './drive.ts';

export const SUBMISSION_DELETE_TOOL: ToolDef = {
  name: 'submission_delete',
  description: '조사DB 삭제 — 그날 그 조사자의 기록·Drive·계산을 한 번에. 조사DB 지워 달라면 이것만. 7일 안의 날만. 사람이 [실행]을 눌러야 된다',
  input_schema: {
    type: 'object',
    properties: { day: { type: 'string', description: 'YYYY-MM-DD' }, name: { type: 'string', description: '조사자 이름' } },
    required: ['day', 'name'], additionalProperties: false,
  },
};

type Deps = { db: Db; storage: Storage; env: Env; fetchFn: FetchFn; now: () => Date };
type Plan = {
  submission: { state?: string; rst_files?: number } | null; cities: number[]; counted_links: number; etc_merged: boolean;
  iwizard: number[]; too_old: boolean; computing: boolean; boundaries: { city_id: number; bid: string; human: boolean }[];
};
const SHOW_BIDS = 20;

const bad = (why: string) => new HttpError(400, 'bad_request', why);
export const cause = (e: unknown) => (e instanceof HttpError ? `${e.status}` : '알 수 없는 오류');
// 약속된 코드(권한·없음·거절·충돌) = SQL이 확실히 안 바꿈. 그 밖(500·503 끊김) = 커밋됐는지 모름
export const definite = (e: unknown) => e instanceof HttpError && [400, 403, 404, 409].includes(e.status);
export const size = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
// 12-19 최종 리뷰 M3: SQL의 conflict(잠금·새 제출)를 조사DB 글로 — 공통 conflict 글은 iWizard 이야기라 맞지 않는다. 409 그대로(definite)
export const as409 = (code: string) => (e: unknown): never => {
  throw e instanceof HttpError && e.code === 'conflict' ? new HttpError(409, code, e.detail) : e;
};

function args(x: Record<string, unknown>): { day: string; name: string } {
  const day = typeof x.day === 'string' ? x.day.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) throw bad('day는 YYYY-MM-DD 날짜여야 합니다');
  const name = typeof x.name === 'string' ? x.name.normalize('NFC').trim() : '';
  if (name.length < 1 || name.length > 20 || !validSegment(name)) throw bad('name이 조사자 이름 모양이 아닙니다');
  return { day, name };
}

export function itemsOf(v: unknown): DriveItem[] {
  if (!Array.isArray(v) || !v.every((i) => i && typeof i === 'object' && typeof (i as DriveItem).id === 'string')) {
    throw new HttpError(500, 'not_found', 'Drive 기록이 없습니다');
  }
  return v as DriveItem[];
}

/** 그날(dday = YYYYMMDD) 그 사람 몫 Drive 세 곳 — 조사DB 폴더·계산용 rst 폴더·ETC 파일(user_admin.ts dayDriveMoves와 같은 찾기). 폴더면 파일 수·크기. */
export async function dayDriveItems(storage: Storage, dday: string, name: string): Promise<DriveItem[]> {
  const [db, rst, etc] = await Promise.all([dbDayRoot(dday), [...rstRoot(), dday], etcDir(dday)].map((p) => storage.findPath(p)));
  const out: DriveItem[] = [];
  const folder = async (parent: string | null, want: string, base: string) => {
    for (const c of parent ? await storage.listChildren(parent) : []) {
      if (c.name !== want) continue;
      const tree = await storage.listTree(c.id);
      out.push({ id: c.id, path: `${base}/${want}`, folder: true, files: tree.size, size: [...tree.values()].reduce((a, f) => a + f.size, 0) });
    }
  };
  await folder(db, `${dday}_${name}(조사DB)`, `조사DB/${dday}`);
  await folder(rst, name, `계산용/rst/${dday}`);
  for (const f of etc ? await storage.listFiles(etc) : []) {
    if (f.name === `${dday}_${name}_etc.db`) out.push({ id: f.id, path: `ETC/${dday}_ETC/${f.name}`, folder: false, size: f.size });
  }
  return out;
}

// ids를 거꾸로 trash/untrash — 못 한 개수
export async function flip(storage: Storage, ids: string[], op: 'trash' | 'untrash'): Promise<number> {
  let stuck = 0;
  for (const id of [...ids].reverse()) {
    try { await storage[op](id); } catch { stuck++; }
  }
  return stuck;
}

const isEmpty = (p: Plan) => !p.submission && p.counted_links === 0 && p.cities.length === 0;
const firstN = (xs: string[]) => `${xs.slice(0, SHOW_BIDS).join(', ')}${xs.length > SHOW_BIDS ? ` …외 ${xs.length - SHOW_BIDS}개` : ''}`;

async function requestCompute(d: Deps, actor: string, day: string, chat: number): Promise<string> {
  if (!githubConfigured(d.env)) return '계산은 다시 요청해 주세요(GitHub 설정 없음)';
  try {
    const { run_id } = await d.db.rpc<{ run_id: number }>('app_compute_request', { p_actor: actor, p_day: day });
    await sendRun(d.db, d.env, d.fetchFn, { day, reason: 'manual', run_id });
    await d.db.rpc('bot_set_notify', { p_kind: 'compute', p_id: run_id, p_chat: chat }).catch(() => {});
    return `${day} 매일 계산 요청 run ${run_id}(뒤 날짜도 이어서 다시 — 끝나면 이 방으로 알림)`;
  } catch (e) {
    return `계산은 다시 요청해 주세요(${e instanceof HttpError ? e.code : '오류'})`; // 삭제는 됐다 — 이미 계산 중·GitHub 오류
  }
}

async function remove(d: Deps, user: { name: string }, change: Change): Promise<string> {
  const { day, name } = args(change.detail);
  const items = itemsOf(change.detail.drive);
  const want = change.preview as { submission?: boolean; counted_links?: number };
  const plan = await d.db.rpc<Plan>('bot_submission_begin', { p_actor: user.name, p_day: day, p_name: name }).catch(as409('submission_busy')); // 확인 + 잠금
  const release = () => d.db.rpc('bot_submission_end', { p_day: day, p_name: name }).catch(() => {});
  try {
    if (!!plan.submission !== !!want.submission || plan.counted_links !== want.counted_links) throw new HttpError(409, 'stale', '그새 바뀌었습니다 — 다시 말씀해 주세요');
    for (const it of items) {
      const m = await d.storage.meta(it.id);
      if (!m || m.trashed) throw new HttpError(409, 'stale', `미리보기 뒤 Drive가 바뀌었습니다(${it.path}) — 다시 말씀해 주세요`);
    }
  } catch (e) {
    await release();
    throw e;
  }
  const done: string[] = [];
  try {
    for (const it of items) {
      await d.storage.trash(it.id);
      done.push(it.id);
    }
  } catch (e) {
    const stuck = await flip(d.storage, done, 'untrash');
    await release();
    const head = `Drive ${done.length + 1}번째 휴지통 보내기 실패(${cause(e)})`;
    if (stuck) throw new PartialFailure(`${head} — 앞의 ${done.length - stuck}개 되살림, 되살리지 못한 ${stuck}개 · 기록은 그대로`);
    throw new HttpError(502, 'drive_failed', `${head} — 앞의 ${done.length}개는 되살렸습니다`);
  }
  let out: { submissions?: number; upload_city?: number; counted_links?: number; boundaries?: number } = {};
  try {
    out = await d.db.rpc<typeof out>('bot_submission_delete', { p_change: change.id, p_actor: user.name, p_day: day, p_name: name }).catch(as409('submission_busy'));
  } catch (e) {
    if (definite(e)) {
      const stuck = await flip(d.storage, done, 'untrash');
      await release();
      if (stuck) throw new PartialFailure(`기록 지우기 실패 — Drive ${done.length - stuck}개 되살림, 되살리지 못한 ${stuck}개`);
      throw e;
    }
    // 응답을 못 받음 — 끝났는지(그날 그 사람 기록이 사라졌는지) 보고 정한다. 모르면 Drive를 되살리지 않는다(되살리면 기록·Drive가 갈린다).
    const gone = await d.db.rpc<Plan>('bot_submission_plan', { p_day: day, p_name: name }).then(isEmpty, () => null);
    if (!gone) {
      await release();
      // 12-19 최종 리뷰 M2: 다음 할 일 — 다시 하면 휴지통 것은 찾기에 안 나와 남은 기록만 지운다(이미 지워졌으면 「업로드가 없습니다」)
      throw new PartialFailure(`확인 필요 — 기록 지우기 응답을 못 받았습니다(${cause(e)}). Drive ${done.length}개는 휴지통에 그대로 둡니다 — 같은 요청을 다시 하면 남은 기록만 지웁니다(이미 지워졌으면 「업로드가 없습니다」로 끝납니다)`);
    }
  }
  const lines = [
    `조사DB를 지웠습니다 — ${day} ${name}`,
    `- 기록: 제출 ${out.submissions ?? '?'} · 업로드 도시 ${out.upload_city ?? '?'} · 센 링크 ${out.counted_links ?? '?'}`,
    `- Drive 휴지통 ${done.length}개`,
    `- 다시 계산할 바운더리 ${out.boundaries ?? plan.boundaries.length}개`,
    `- ${await requestCompute(d, user.name, day, change.chat)}`,
  ];
  if (plan.etc_merged) lines.push('⚠ 그날 ETC 병합이 끝나 있었습니다 — ETC 병합을 다시 하세요(/merge)');
  lines.push('되돌리려면 「되돌려」라고 말씀해 주세요(7일 안)');
  return lines.join('\n');
}

async function restore(d: Deps, user: { name: string }, change: Change): Promise<string> {
  const { day, name } = args(change.detail);
  const items = itemsOf(change.detail.drive);
  const back: string[] = [];
  try {
    for (const it of items) {
      if (!(await d.storage.meta(it.id))?.trashed) continue; // 이미 꺼냈거나 없음 — 건너뜀
      await d.storage.untrash(it.id);
      back.push(it.id);
    }
  } catch (e) {
    const stuck = await flip(d.storage, back, 'trash');
    if (stuck) throw new PartialFailure(`Drive 꺼내기 실패(${cause(e)}) — 꺼낸 것 중 ${stuck}개를 다시 휴지통에 못 넣음 · 기록은 그대로`);
    throw new HttpError(502, 'drive_failed', `Drive 꺼내기 실패(${cause(e)})`);
  }
  try {
    await d.db.rpc('bot_submission_restore', { p_change: Number(change.detail.target), p_actor: user.name }).catch(as409('submission_exists'));
  } catch (e) {
    if (definite(e)) {
      const stuck = await flip(d.storage, back, 'trash');
      if (stuck) throw new PartialFailure(`기록 되돌리기 실패 — 꺼낸 Drive 중 ${stuck}개를 다시 휴지통에 못 넣음`);
      throw e;
    }
    const landed = await d.db.rpc<Plan>('bot_submission_plan', { p_day: day, p_name: name }).then((p) => !isEmpty(p), () => null);
    if (!landed) throw new PartialFailure(`확인 필요 — 되돌리기 응답을 못 받았습니다(${cause(e)}). 꺼낸 Drive ${back.length}개는 그대로 둡니다`);
  }
  return [`되돌렸습니다 — ${day} ${name}: 기록 다시 넣음 · Drive ${back.length}개 꺼냄`, `- ${await requestCompute(d, user.name, day, change.chat)}`].join('\n');
}

export function submissionKind(deps: Deps): KindOps {
  return {
    async preview(_user, input) {
      const { day, name } = args(input);
      const plan = await deps.db.rpc<Plan>('bot_submission_plan', { p_day: day, p_name: name });
      if (plan.too_old) throw bad('7일 지난 날(또는 앞날)은 다시 계산할 수 없어 조사DB 삭제를 못 합니다');
      if (plan.computing) throw new HttpError(409, 'compute_running'); // 도는 계산이 지운 것을 다시 쓸 수 있다
      const dday = day.replaceAll('-', '');
      const items = await dayDriveItems(deps.storage, dday, name);
      if (isEmpty(plan)) {
        throw new HttpError(404, 'not_found', items.length ? '그날 그 이름 업로드 기록(DB)이 없습니다 — Drive만 남았으면 drive_change로 지우세요' : '그날 그 이름 업로드가 없습니다');
      }
      const bids = plan.boundaries.map((b) => b.bid);
      const human = plan.boundaries.filter((b) => b.human).map((b) => b.bid);
      const s = plan.submission;
      const lines = [
        `지울 기록: ${s ? `제출 1건(${s.state ?? '?'}, rst ${s.rst_files ?? 0}개)` : '제출 없음'} · 업로드 도시 ${plan.cities.length}곳 · 센 링크 ${plan.counted_links}개`,
        `Drive 휴지통 ${items.length}개:`,
        ...items.map((i) => `- ${i.path} (${i.folder ? `파일 ${i.files ?? 0}개·` : ''}${size(i.size)})`),
        `다시 계산할 바운더리 ${bids.length}개: ${firstN(bids)}`,
        `그 뒤 ${day} 매일 계산을 다시 요청합니다(뒤 날짜도 이어서 다시).`,
      ];
      // 사람 값과 자동 값은 시각으로 겨룬다 — 다시 계산이 자동 시각을 새로 찍어 지금 이기는 사람 값이 질 수 있다(알려진 한계)
      if (human.length) lines.push(`⚠ 사람이 고친 값이 있는 바운더리 — 다시 계산 뒤 화면 값 확인 필요: ${firstN(human)}`);
      if (plan.etc_merged) lines.push('⚠ 그날 ETC 병합이 끝났습니다 — 실행 뒤 ETC 병합을 다시 하세요(/merge)');
      if (plan.iwizard.length) lines.push(`⚠ iWizard 요청 ${plan.iwizard.map((i) => `#${i}`).join(', ')}에 들어 있습니다 — iWizard 쪽은 되돌릴 수 없음`);
      lines.push('되돌리기는 7일 안만 됩니다');
      return {
        kind: 'recipe', summary: `조사DB 삭제 — ${day} ${name}`,
        detail: { day, name, drive: items },
        preview: { submission: !!s, counted_links: plan.counted_links, boundaries: bids.length, drive: items.length },
        text: lines.join('\n'), undoable: true,
      };
    },
    execute: (user, change) => (change.kind === 'undo' ? restore(deps, user, change) : remove(deps, user, change)),
    async undo(_user, change) {
      const { day, name } = args(change.detail);
      const items = itemsOf(change.detail.drive);
      const plan = await deps.db.rpc<Plan>('bot_submission_plan', { p_day: day, p_name: name });
      if (plan.too_old) throw bad('7일 지난 날이라 되돌릴 수 없습니다(다시 계산이 안 됨)');
      if (plan.computing) throw new HttpError(409, 'compute_running');
      if (plan.submission) throw new HttpError(409, 'submission_exists');
      const lines = [`기록 다시 넣기 + ${day} 다시 계산`, `Drive 꺼내기 ${items.length}개:`];
      for (const it of items) {
        const m = await deps.storage.meta(it.id);
        lines.push(`- ${it.path}${!m ? ' (Drive에 없음 — 건너뜀)' : m.trashed ? '' : ' (휴지통에 없음 — 건너뜀)'}`);
      }
      return {
        kind: 'undo', summary: `되돌리기 #${change.id} — 조사DB ${day} ${name}`,
        detail: { target: change.id, day, name, drive: items }, preview: { drive: items.length }, text: lines.join('\n'), undoable: false,
      };
    },
  };
}
