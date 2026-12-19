// 12-20 비서 묶음 작업 video_delete(설계 2026-12-20-video-delete-design.md) — 그날 그 이름(label)의 영상조사DB를 한 번에:
// 기록(video_uploads 한 줄)·Drive 영상조사DB 폴더·ETC 복사본({날}_{label}_영상_etc.db, 휴지통 — 영구 삭제 없음).
// 틀은 조사DB 삭제(submission.ts)와 같다: 확인 → Drive 휴지통(실패하면 되살림) → SQL(한 트랜잭션, 백업은 bot_change_rows) → 병합이 끝났던 날만 ETC 병합 재요청.
// 영상조사DB는 제출·계산 기록이 없어 7일 제한이 없다. 규칙은 마이그레이션 20261220000100.
import type { Env } from '../../upload-session/auth.ts';
import type { Db } from '../../upload-session/db.ts';
import type { Storage } from '../../upload-session/drive.ts';
import { HttpError } from '../../upload-session/errors.ts';
import { afterSubmissionEtc } from '../../upload-session/etc_merge.ts';
import type { FetchFn, Logger } from '../../upload-session/google_token.ts';
import { etcDir, videoDbDir, videoEtcName } from '../../upload-session/paths.ts';
import { validSegment } from '../../upload-session/validate.ts';
import type { ToolDef } from '../tools.ts';
import { PartialFailure, type Change, type KindOps } from './confirm.ts';
import type { DriveItem } from './drive.ts';
import { as409, cause, definite, flip, itemsOf, size } from './submission.ts';

export const VIDEO_DELETE_TOOL: ToolDef = {
  name: 'video_delete',
  description: '영상조사DB 삭제 — 그날 그 이름(label)의 영상조사DB 기록·Drive 폴더·ETC 복사본을 한 번에. 영상조사DB를 지워 달라면 이것만. 사람이 [실행]을 눌러야 된다',
  input_schema: {
    type: 'object',
    properties: { day: { type: 'string', description: 'YYYY-MM-DD' }, label: { type: 'string', description: '영상조사DB 이름(폴더 {날짜}_{label}(조사DB)의 label — 보통 조사자 이름)' } },
    required: ['day', 'label'], additionalProperties: false,
  },
};

type Deps = { db: Db; storage: Storage; env: Env; fetchFn: FetchFn; log: Logger };
type Plan = { row: Record<string, unknown> | null; etc: string | null; iwizard: number[] };
const LABEL_MAX = 40; // upload-session/actions/video_db.ts args와 같은 규칙

const bad = (why: string) => new HttpError(400, 'bad_request', why);

function args(x: Record<string, unknown>): { day: string; label: string } {
  const day = typeof x.day === 'string' ? x.day.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) throw bad('day는 YYYY-MM-DD 날짜여야 합니다');
  const label = typeof x.label === 'string' ? x.label.normalize('NFC').trim() : '';
  if (label.length < 1 || label.length > LABEL_MAX || !validSegment(label) || /[()]/.test(label)) throw bad('label이 영상조사DB 이름 모양이 아닙니다(괄호·슬래시 없이 40자 안)');
  return { day, label };
}

// 되돌리기 SQL: conflict = 새로 올라온 같은 이름, stale = 그날 ETC 병합 중
const restoreErr = (e: unknown): never => {
  if (e instanceof HttpError && e.status === 409) throw new HttpError(409, e.code === 'stale' ? 'etc_merging' : 'video_exists', e.detail);
  throw e;
};

const planOf =(d: Deps, day: string, label: string) => d.db.rpc<Plan>('bot_video_plan', { p_day: day, p_label: label });

/** 그날(dday = YYYYMMDD) 그 label의 Drive 두 곳 — 영상조사DB 폴더(파일 수·크기)·ETC 복사본. 휴지통 것은 찾기에 안 나온다. */
export async function videoDriveItems(storage: Storage, dday: string, label: string): Promise<DriveItem[]> {
  const out: DriveItem[] = [];
  const dir = await storage.findPath(videoDbDir(dday, label));
  if (dir) {
    const tree = await storage.listTree(dir);
    out.push({ id: dir, path: `영상조사DB/${dday}/${dday}_${label}(조사DB)`, folder: true, files: tree.size, size: [...tree.values()].reduce((a, f) => a + f.size, 0) });
  }
  const etc = await storage.findPath(etcDir(dday));
  for (const f of etc ? await storage.listFiles(etc) : []) {
    if (f.name === videoEtcName(dday, label)) out.push({ id: f.id, path: `ETC/${dday}_ETC/${f.name}`, folder: false, size: f.size });
  }
  return out;
}

// 병합이 끝났던 날 — 영상 업로드와 같은 길(지난 날 always=true)로 다시 요청. afterSubmissionEtc는 안 던지니 요청이 선 것은 상태로 본다
// (GitHub 미설정·보내기 실패 = '대기'가 안 됨). 글 한 줄.
async function remerge(d: Deps, day: string, label: string): Promise<string> {
  await afterSubmissionEtc(d.db, d.env, d.fetchFn, d.log, day, true);
  const etc = await planOf(d, day, label).then((p) => p.etc, () => null);
  return etc === '대기' || etc === '병합 중' ? 'ETC 병합을 다시 요청했습니다' : 'ETC 병합은 다시 요청해 주세요(/merge)';
}

async function remove(d: Deps, user: { name: string }, change: Change): Promise<string> {
  const { day, label } = args(change.detail);
  const items = itemsOf(change.detail.drive);
  const want = change.preview as { row?: boolean };
  const plan = await planOf(d, day, label);
  if (plan.etc === '병합 중') throw new HttpError(409, 'etc_merging');
  if (!!plan.row !== !!want.row) throw new HttpError(409, 'stale', '그새 바뀌었습니다 — 다시 말씀해 주세요');
  // 미리보기 뒤 Drive가 바뀌었나 — 지금 찾은 것과 미리보기의 목록(id·파일 수·크기)이 같아야 한다(새로 올라온 것·덮어쓴 것도 잡음)
  const sig = (xs: DriveItem[]) => xs.map((i) => `${i.id}:${i.files ?? 0}:${i.size}`).sort().join('|');
  const now = await videoDriveItems(d.storage, day.replaceAll('-', ''), label);
  if (sig(now) !== sig(items)) throw new HttpError(409, 'stale', '미리보기 뒤 Drive가 바뀌었습니다 — 다시 말씀해 주세요');
  const done: string[] = [];
  try {
    for (const it of items) {
      await d.storage.trash(it.id);
      done.push(it.id);
    }
  } catch (e) {
    const stuck = await flip(d.storage, done, 'untrash');
    const head = `Drive ${done.length + 1}번째 휴지통 보내기 실패(${cause(e)})`;
    if (stuck) throw new PartialFailure(`${head} — 앞의 ${done.length - stuck}개 되살림, 되살리지 못한 ${stuck}개 · 기록은 그대로`);
    throw new HttpError(502, 'drive_failed', `${head} — 앞의 ${done.length}개는 되살렸습니다`);
  }
  let out: { rows?: number; etc_done?: boolean } = {};
  try {
    out = await d.db.rpc<typeof out>('bot_video_delete', { p_change: change.id, p_actor: user.name, p_day: day, p_label: label }).catch(as409('etc_merging'));
  } catch (e) {
    // 줄이 처음부터 없었으면 DB에 바뀔 것이 없다 — 모르는 실패도 확정 실패와 같이 Drive만 되살리면 된다
    if (definite(e) || !want.row) {
      const stuck = await flip(d.storage, done, 'untrash');
      if (stuck) throw new PartialFailure(`기록 지우기 실패 — Drive ${done.length - stuck}개 되살림, 되살리지 못한 ${stuck}개`);
      throw e;
    }
    // 응답을 못 받음 — 줄이 사라졌는지 보고 정한다. 모르면 Drive를 되살리지 않는다(되살리면 기록·Drive가 갈린다).
    const gone = await planOf(d, day, label).then((p) => !p.row, () => null);
    if (!gone) {
      throw new PartialFailure(`확인 필요 — 기록 지우기 응답을 못 받았습니다(${cause(e)}). Drive ${done.length}개는 휴지통에 그대로 둡니다 — 같은 요청을 다시 하면 남은 기록만 지웁니다(이미 지워졌으면 「영상조사DB가 없습니다」로 끝납니다)`);
    }
    out = { rows: 1, etc_done: plan.etc === '완료' }; // 응답은 잃었지만 지워졌다 — 병합 상태는 실행 직전 값으로
  }
  const lines = [
    `영상조사DB를 지웠습니다 — ${day} ${label}`,
    `- 기록: 영상 완료 ${out.rows ?? '?'}줄`,
    `- Drive 휴지통 ${done.length}개`,
    `- ${out.etc_done ? await remerge(d, day, label) : 'ETC 병합: 그날 병합이 끝나 있지 않아 그대로 둡니다'}`,
    '되돌리려면 「되돌려」라고 말씀해 주세요',
  ];
  return lines.join('\n');
}

async function restore(d: Deps, user: { name: string }, change: Change): Promise<string> {
  const { day, label } = args(change.detail);
  const dday = day.replaceAll('-', '');
  const items = itemsOf(change.detail.drive);
  const plan = await planOf(d, day, label);
  if (plan.row || (await d.storage.findPath(videoDbDir(dday, label)))) throw new HttpError(409, 'video_exists');
  if (plan.etc === '병합 중') throw new HttpError(409, 'etc_merging');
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
  let out: { rows?: number; etc_done?: boolean } = {};
  try {
    out = await d.db.rpc<typeof out>('bot_video_restore', { p_change: Number(change.detail.target), p_actor: user.name }).catch(restoreErr);
  } catch (e) {
    // 줄이 없었던 삭제(Drive만 지움)는 DB에 되돌릴 것이 없다
    if (definite(e) || !change.detail.had_row) {
      const stuck = await flip(d.storage, back, 'trash');
      if (stuck) throw new PartialFailure(`기록 되돌리기 실패 — 꺼낸 Drive 중 ${stuck}개를 다시 휴지통에 못 넣음`);
      throw e;
    }
    const landed = await planOf(d, day, label).then((p) => !!p.row, () => null);
    if (!landed) throw new PartialFailure(`확인 필요 — 되돌리기 응답을 못 받았습니다(${cause(e)}). 꺼낸 Drive ${back.length}개는 그대로 둡니다`);
    out = { rows: 1, etc_done: plan.etc === '완료' };
  }
  return [
    `되돌렸습니다 — ${day} ${label}: 기록 ${out.rows ?? 0}줄 다시 넣음 · Drive ${back.length}개 꺼냄`,
    `- ${out.etc_done ? await remerge(d, day, label) : 'ETC 병합: 그날 병합이 끝나 있지 않아 그대로 둡니다'}`,
  ].join('\n');
}

export function videoKind(deps: Deps): KindOps {
  return {
    async preview(_user, input) {
      const { day, label } = args(input);
      const plan = await planOf(deps, day, label);
      if (plan.etc === '병합 중') throw new HttpError(409, 'etc_merging');
      const items = await videoDriveItems(deps.storage, day.replaceAll('-', ''), label);
      if (!plan.row && items.length === 0) throw new HttpError(404, 'not_found', '그날 그 이름 영상조사DB가 없습니다');
      const lines = [
        `지울 기록: ${plan.row ? '영상 완료 기록 1줄' : '영상 완료 기록 없음(Drive만 남음)'}`,
        `Drive 휴지통 ${items.length}개:`,
        ...items.map((i) => `- ${i.path} (${i.folder ? `파일 ${i.files ?? 0}개·` : ''}${size(i.size)})`),
        `ETC 병합 다시 요청: ${plan.etc === '완료' ? '함(그날 병합이 끝나 있음)' : '안 함(그날 병합이 끝나 있지 않음)'}`,
      ];
      if (plan.iwizard.length) lines.push(`⚠ iWizard 요청 ${plan.iwizard.map((i) => `#${i}`).join(', ')}에 영상조사DB로 들어 있습니다 — iWizard 쪽은 되돌릴 수 없음`);
      lines.push('Drive 휴지통은 30일 안에 되돌릴 수 있습니다');
      return {
        kind: 'recipe', summary: `영상조사DB 삭제 — ${day} ${label}`,
        detail: { day, label, drive: items },
        preview: { row: !!plan.row, drive: items.length },
        text: lines.join('\n'), undoable: true,
      };
    },
    execute: (user, change) => (change.kind === 'undo' ? restore(deps, user, change) : remove(deps, user, change)),
    async undo(_user, change) {
      const { day, label } = args(change.detail);
      const items = itemsOf(change.detail.drive);
      const plan = await planOf(deps, day, label);
      if (plan.row || (await deps.storage.findPath(videoDbDir(day.replaceAll('-', ''), label)))) throw new HttpError(409, 'video_exists');
      if (plan.etc === '병합 중') throw new HttpError(409, 'etc_merging');
      const lines = [`기록 다시 넣기 + ETC 병합 ${plan.etc === '완료' ? '다시 요청' : '그대로(그날 병합이 끝나 있지 않음)'}`, `Drive 꺼내기 ${items.length}개:`];
      for (const it of items) {
        const m = await deps.storage.meta(it.id);
        lines.push(`- ${it.path}${!m ? ' (Drive에 없음 — 건너뜀)' : m.trashed ? '' : ' (휴지통에 없음 — 건너뜀)'}`);
      }
      return {
        kind: 'undo', summary: `되돌리기 #${change.id} — 영상조사DB ${day} ${label}`,
        detail: { target: change.id, day, label, drive: items, had_row: !!(change.preview as { row?: boolean }).row }, preview: { drive: items.length }, text: lines.join('\n'), undoable: false,
      };
    },
  };
}
