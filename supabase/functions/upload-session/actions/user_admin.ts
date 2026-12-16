// 74차 사용자 이름 바꾸기·삭제(관리자). 이름이 든 곳 목록·규칙은 supabase/migrations/20261110009000_user_rename_delete.sql 머리말.
// 이름 바꾸기 순서: SQL 확인(권한·같은 이름, 안 바꿈) → Drive 이름 바꾸기 → SQL 바꾸기(트랜잭션 하나). Drive가 중간에 실패하거나
// SQL이 실패하면 그때까지 바꾼 Drive 이름을 되돌린다 — 되돌리기까지 실패하면 남은 개수를 detail로 알린다(같은 이름으로 다시
// 하면 아직 옛 이름인 것만 마저 바꾼다). Drive는 이름만(files.update name) — 지우거나 옮기지 않는다.
// 삭제는 Drive를 건드리지 않는다.
import type { AppCtx } from './app.ts';
import type { Storage } from '../drive.ts';
import { HttpError } from '../errors.ts';
import { validSegment } from '../validate.ts';
import { dbDayRoot, etcDir, ROOT, rstRoot } from '../paths.ts';
import { dayArg } from '../etc_merge.ts';
import { githubConfigured, sendRun } from '../compute.ts';

export type DriveMove = { id: string; from: string; to: string };

const DAY_RE = /^\d{8}$/;
const ETC_DAY_RE = /^(\d{8})_ETC$/;
const BATCH = 10; // 날짜 폴더 목록을 한 번에 몇 개씩 읽나(Drive 호출 수 = 날짜 수라 순서대로면 느리다)

// users.name 규칙과 같다(app.ts userNameArg) — 새 이름은 Drive 폴더 이름이 되므로 validSegment도.
function nameArg(x: unknown): string {
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  const name = x.normalize('NFC').trim();
  if (name.length < 1 || name.length > 20 || !validSegment(name)) throw new HttpError(400, 'bad_request');
  return name;
}

async function inBatches<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += BATCH) out.push(...(await Promise.all(items.slice(i, i + BATCH).map(fn))));
  return out;
}

/** 그 사람 이름이 든 Drive 항목 → 바꿀 목록. 조사DB/{날짜}/{날짜}_{이름}(조사DB) · 계산용/rst/{날짜}/{이름}(폴더) ·
 *  ETC/{날짜}_ETC/{날짜}_{이름}_etc.db(파일). 같은 자리에 새 이름이 이미 있으면 섞이지 않게 409 drive_conflict(아무것도 안 바꿈). */
export async function driveMoves(storage: Storage, from: string, to: string): Promise<DriveMove[]> {
  const moves: DriveMove[] = [];
  let clash = false;
  const pick = (names: { id: string; name: string }[], oldName: string, newName: string) => {
    const src = names.filter((c) => c.name === oldName);
    if (src.length && names.some((c) => c.name === newName)) clash = true;
    moves.push(...src.map((c) => ({ id: c.id, from: oldName, to: newName })));
  };

  const dbRoot = await storage.findPath([ROOT, '조사DB']);
  const dbDays = dbRoot ? (await storage.listChildren(dbRoot)).filter((d) => DAY_RE.test(d.name)) : [];
  const rstTop = await storage.findPath(rstRoot());
  const rstDays = rstTop ? (await storage.listChildren(rstTop)).filter((d) => DAY_RE.test(d.name)) : [];
  const etcRoot = await storage.findPath([ROOT, 'ETC']);
  const etcDays = etcRoot ? (await storage.listChildren(etcRoot)).filter((d) => ETC_DAY_RE.test(d.name)) : [];

  await inBatches(dbDays, async (d) => pick(await storage.listChildren(d.id), `${d.name}_${from}(조사DB)`, `${d.name}_${to}(조사DB)`));
  await inBatches(rstDays, async (d) => pick(await storage.listChildren(d.id), from, to));
  await inBatches(etcDays, async (d) => {
    const day = ETC_DAY_RE.exec(d.name)![1];
    pick(await storage.listFiles(d.id), `${day}_${from}_etc.db`, `${day}_${to}_etc.db`);
  });
  if (clash) throw new HttpError(409, 'drive_conflict');
  return moves;
}

/** 바꾼 것을 거꾸로 되돌린다. 되돌리지 못한 개수. */
async function undoMoves(storage: Storage, done: DriveMove[]): Promise<number> {
  let left = 0;
  for (const m of [...done].reverse()) {
    try {
      await storage.rename(m.id, m.from);
    } catch {
      left++;
    }
  }
  return left;
}

async function userRename(ctx: AppCtx, body: Record<string, unknown>): Promise<unknown> {
  const from = nameArg(body.name);
  const to = nameArg(body.new_name);
  const args = { p_actor: ctx.name, p_old: from, p_new: to };
  if (from === to) return ctx.db.rpc('app_user_rename', args); // 바뀌는 것 없음(재시도) — SQL이 changed:false
  await ctx.db.rpc('app_user_rename_check', args); // Drive를 건드리기 전에 권한·같은 이름

  let moves: DriveMove[];
  try {
    moves = await driveMoves(ctx.storage, from, to);
  } catch (e) {
    if (e instanceof HttpError && e.code === 'drive_conflict') throw e;
    throw new HttpError(500, 'drive_rename_failed');
  }
  const done: DriveMove[] = [];
  try {
    for (const m of moves) {
      await ctx.storage.rename(m.id, m.to);
      done.push(m);
    }
  } catch {
    const left = await undoMoves(ctx.storage, done);
    throw new HttpError(500, 'drive_rename_failed', left ? `left_${left}` : undefined);
  }

  let result: Record<string, unknown>;
  try {
    result = await ctx.db.rpc<Record<string, unknown>>('app_user_rename', args);
  } catch (e) {
    const left = await undoMoves(ctx.storage, done);
    if (left) throw new HttpError(500, 'rename_split', `left_${left}`);
    throw e;
  }
  return { ...result, drive_renamed: done.length };
}

/** 104차: 그날(dday = YYYYMMDD) 한 사람 몫만 — 조사DB 폴더·계산용 rst 폴더·ETC 파일. 옛 이름이 하나라도 있는데 새 이름이 세 곳
 *  어디든 있으면 409(Codex 104: 옛 이름이 없는 자리의 새 이름 자료 — 예: 올리던 중인 rst — 와 섞인다). 옛 이름이 하나도 없으면 [](손으로 이미 바꿈). */
export async function dayDriveMoves(storage: Storage, dday: string, from: string, to: string): Promise<DriveMove[]> {
  const moves: DriveMove[] = [];
  let hasNew = false;
  const pick = (names: { id: string; name: string }[], oldName: string, newName: string) => {
    if (names.some((c) => c.name === newName)) hasNew = true;
    moves.push(...names.filter((c) => c.name === oldName).map((c) => ({ id: c.id, from: oldName, to: newName })));
  };
  const [db, rst, etc] = await Promise.all([dbDayRoot(dday), [...rstRoot(), dday], etcDir(dday)].map((p) => storage.findPath(p)));
  if (db) pick(await storage.listChildren(db), `${dday}_${from}(조사DB)`, `${dday}_${to}(조사DB)`);
  if (rst) pick(await storage.listChildren(rst), from, to);
  if (etc) pick(await storage.listFiles(etc), `${dday}_${from}_etc.db`, `${dday}_${to}_etc.db`);
  if (moves.length && hasNew) throw new HttpError(409, 'drive_conflict');
  return moves;
}

/** SQL 응답을 못 받았을 때(실패·끊김) 그날 제출이 이미 새 이름으로 옮겨졌는가 — 그렇다면 커밋된 것(또는 같은 요청이 먼저 끝남)이라
 *  Drive를 되돌리면 안 된다(Codex 104 high: 되돌리면 제출은 새 이름, Drive는 옛 이름으로 갈라진다). */
async function renameLanded(ctx: AppCtx, day: string, from: string, to: string): Promise<boolean> {
  try {
    const r = await ctx.db.rpc<{ submissions: { name: string }[] }>('app_submissions_for', { p_actor: ctx.name, p_day: day });
    const names = new Set(r.submissions.map((x) => x.name));
    return names.has(to) && !names.has(from);
  } catch {
    return false; // 확인도 못 함 — 부르는 쪽이 되돌리지 않고 알린다
  }
}

// 104차 [업로드 이름 바꾸기](관리자): 그날 한 사람의 업로드를 다른 조사자 이름으로. 순서는 userRename과 같다(SQL 확인 → Drive → SQL,
// 실패면 Drive 되돌림). Drive에서 이미 손으로 바꿨으면(옛 이름 없음) Drive는 건너뛰고 제출 기록만 옮긴다. 끝나면 그날 다시 계산 요청
// (GitHub 설정 전·이미 계산 중·보내기 실패는 compute에 적고 이름 바꾸기는 성공으로). 7일 지난 날은 SQL 확인이 막는다(bad_request).
async function uploadRename(ctx: AppCtx, body: Record<string, unknown>): Promise<unknown> {
  if (body.day == null) throw new HttpError(400, 'bad_request');
  const day = dayArg(body.day, ctx.now);
  const from = nameArg(body.name);
  const to = nameArg(body.new_name);
  const args = { p_actor: ctx.name, p_day: day, p_old: from, p_new: to };
  await ctx.db.rpc('app_upload_rename_begin', args); // 확인 + 그날 옛·새 이름 잠금(Codex 104 2차: 동시 요청이 서로의 Drive를 되돌리지 않게)
  const release = () => ctx.db.rpc('app_upload_rename_end', args).catch(() => {});

  let moves: DriveMove[];
  try {
    moves = await dayDriveMoves(ctx.storage, day.replaceAll('-', ''), from, to);
  } catch (e) {
    await release();
    if (e instanceof HttpError && e.code === 'drive_conflict') throw e;
    throw new HttpError(500, 'drive_rename_failed');
  }
  const done: DriveMove[] = [];
  try {
    for (const m of moves) {
      await ctx.storage.rename(m.id, m.to);
      done.push(m);
    }
  } catch {
    const left = await undoMoves(ctx.storage, done);
    await release();
    throw new HttpError(500, 'drive_rename_failed', left ? `left_${left}` : undefined);
  }
  let result: Record<string, unknown>;
  try {
    result = await ctx.db.rpc<Record<string, unknown>>('app_upload_rename', args);
  } catch (e) {
    // 약속된 코드(conflict·forbidden…) = SQL이 확실히 되돌려짐 → Drive도 되돌린다. 그 밖(500·끊김) = 커밋됐는지 모름(Codex 104 2차:
    // 끊긴 뒤에 커밋될 수도 있다) → 제출이 옮겨졌으면 성공, 아니면 Drive를 되돌리지 않고 알린다 — 같은 요청을 다시 하면 Drive는 이미
    // 새 이름이라 제출만 옮긴다(원래 SQL이 늦게 커밋됐으면 다시 하기가 conflict = 이미 끝남).
    const definite = e instanceof HttpError && e.status !== 500;
    if (!definite && (await renameLanded(ctx, day, from, to))) result = { submissions: 1, counted_links: null };
    else if (!definite) {
      await release();
      throw new HttpError(500, 'rename_split', 'unknown');
    } else {
      const left = await undoMoves(ctx.storage, done);
      await release();
      if (left) throw new HttpError(500, 'rename_split', `left_${left}`);
      throw e;
    }
  }
  if (done.length === 0 && result.submissions === 0) throw new HttpError(404, 'not_found'); // 그날 옛 이름 업로드가 없음(바뀐 것 없음)
  ctx.log('admin', 'upload_rename', day);

  let compute: string;
  if (!githubConfigured(ctx.env)) compute = 'github_not_configured';
  else {
    try {
      const { run_id } = await ctx.db.rpc<{ run_id: number }>('app_compute_request', { p_actor: ctx.name, p_day: day });
      await sendRun(ctx.db, ctx.env, ctx.fetchFn, { day, reason: 'manual', run_id });
      compute = 'requested';
    } catch (e) {
      compute = e instanceof HttpError ? e.code : 'failed'; // bad_request = 7일 지난 날, compute_running = 이미 도는 중
    }
  }
  return { ...result, day, name: from, new_name: to, drive_renamed: done.length, compute };
}

export const USER_ADMIN_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  user_rename: userRename,
  upload_rename: uploadRename,
  // 삭제 확인 대화상자의 숫자(진행예정·진행중·완료 담당 바운더리 수)
  user_delete_info(ctx, body) {
    return ctx.db.rpc('app_user_delete_info', { p_actor: ctx.name, p_name: nameArg(body.name) });
  },
  user_delete(ctx, body) {
    if (typeof body.confirm_name !== 'string') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_user_delete', { p_actor: ctx.name, p_name: nameArg(body.name), p_confirm: body.confirm_name.normalize('NFC') });
  },
};
