// 152차 영상조사DB(사용자 11-26 「업로더에 영상조사DB 업로더 탭을 추가로 … 거기서 올리는 조사 DB는 클라우드에 영상조사DB 폴더 …
// 영상조사DB가 업로드 되면 그것들도 ETC 병합이랑 공사정보 추출하는 거에 추가해서 같이」): 업로더 [영상조사DB] 탭이 폴더
// {날짜}_{이름}(조사DB) 하나씩 올린다. 일반 sessions·complete와 같은 재개형 업로드·대조, 다른 점:
//  - 자리 = 영상조사DB/{날짜}/{날짜}_{label}(조사DB) (label = 폴더 이름의 {이름} — 올리는 사람 이름이 아니다. 관리자가 여럿 것을 올린다)
//  - 날짜 = 폴더 이름의 날(지난 날도 — 내려받기와 같은 400일 안), 제출·계산 기록 없음(app_record_upload 안 부름), 늘 덮어쓰기 허용
//  - DB/etc.db → ETC/{날짜}_ETC/{날짜}_{label}_영상_etc.db → 그날 ETC 병합 요청(지난 날은 전원 검사 없이 — 뒤 날 병합본·공사정보도 러너가 다시)
import type { AppCtx } from './app.ts';
import { foldTree, type DriveFile } from '../drive.ts';
import { HttpError } from '../errors.ts';
import { asObject, isPastDay, type Rules, uploadRules, validateDownloadDay, validateFiles, validSegment } from '../validate.ts';
import { etcDir, videoDbDir, videoEtcName } from '../paths.ts';
import { afterSubmissionEtc } from '../etc_merge.ts';
import { assertAllowed } from './session.ts';
import { syncVideoSheets } from '../video_sheet.ts';

const LABEL_MAX = 40;

function args(body: Record<string, unknown>, now: Date) {
  const { day, label, files } = body;
  if (typeof day !== 'string') throw new HttpError(400, 'bad_request');
  validateDownloadDay(day, now);
  if (typeof label !== 'string' || label.length < 1 || label.length > LABEL_MAX || !validSegment(label) || /[()]/.test(label)) {
    throw new HttpError(400, 'bad_request');
  }
  const list = validateFiles(files, uploadRules, day, true);
  if (list.length === 0 || list.some((f) => f.rel.toLowerCase().startsWith('rst/'))) throw new HttpError(400, 'bad_request');
  return { day, label, files: list };
}

async function readTree(ctx: AppCtx, day: string, label: string): Promise<Map<string, DriveFile>> {
  const id = await ctx.storage.findPath(videoDbDir(day, label));
  return id ? await ctx.storage.listTree(id) : new Map();
}

// 12-13: 여러 날(이름 앞 날짜)을 한 날 폴더로 받으니 하루 상한(GPSLog 폴더 수·용량)을 그 날 수만큼 늘린다.
export function videoRules(rels: string[]): Rules {
  const days = new Set(rels.map((r) => /\/(\d{8})/.exec(r)?.[1]).filter(Boolean));
  const n = Math.max(1, days.size);
  return {
    ...uploadRules,
    max_files_per_day: uploadRules.max_files_per_day * n,
    max_gpslog_dirs_per_day: uploadRules.max_gpslog_dirs_per_day * n,
    max_bytes_per_day: uploadRules.max_bytes_per_day * n,
    max_issued_bytes_per_day: uploadRules.max_issued_bytes_per_day * n,
  };
}

async function videoSessions(ctx: AppCtx, body: Record<string, unknown>) {
  const { day, label, files } = args(body, ctx.now);
  const rawTree = await readTree(ctx, day, label);
  const tree = foldTree(rawTree);
  const rels = [...rawTree.keys()];
  const rules = videoRules([...rels, ...files.map((f) => f.rel)]);
  type Issue = { existing: DriveFile } | { dirNames: string[]; fileName: string } | null;
  const plan: Issue[] = [];
  for (const file of files) {
    const key = file.rel.toLowerCase();
    const existing = tree.get(key);
    if (existing && existing.md5 === file.md5) {
      plan.push(null);
      continue;
    }
    await assertAllowed(rules, day, file, tree, existing, ctx.now, async () => false, true);
    if (existing) {
      existing.declared = Math.max(file.size, existing.declared);
      existing.pending = file.md5;
      existing.issued += 1;
      plan.push({ existing });
      continue;
    }
    const segments = file.rel.split('/');
    const fileName = segments.pop()!;
    const prefix = `${segments.join('/').toLowerCase()}/`;
    const sibling = rels.find((r) => r.toLowerCase().startsWith(prefix));
    const dirNames = sibling ? sibling.split('/').slice(0, segments.length) : segments;
    rels.push([...dirNames, fileName].join('/'));
    tree.set(key, { id: '', md5: '', size: 0, declared: file.size, replacements: 0, pending: '', issued: 1 });
    plan.push({ dirNames, fileName });
  }
  const folders = new Map<string, string>();
  const results: ({ rel: string; url: string } | { rel: string; skip: true })[] = [];
  for (const [i, issue] of plan.entries()) {
    const { rel, size } = files[i];
    if (!issue) {
      results.push({ rel, skip: true });
      continue;
    }
    let id: string;
    if ('existing' in issue) {
      const e = issue.existing;
      await ctx.storage.setDeclared(e.id, e.declared, e.replacements, e.pending, e.issued);
      id = e.id;
    } else {
      const dirKey = issue.dirNames.join('/');
      let folderId = folders.get(dirKey);
      if (!folderId) {
        folderId = await ctx.storage.ensurePath([...videoDbDir(day, label), ...issue.dirNames]);
        folders.set(dirKey, folderId);
      }
      id = await ctx.storage.createPlaceholder(folderId, issue.fileName, size);
    }
    results.push({ rel, url: await ctx.storage.startUpload(id, size) });
  }
  return { results };
}

async function videoComplete(ctx: AppCtx, body: Record<string, unknown>) {
  const { day, label, files } = args(body, ctx.now);
  const tree = foldTree(await readTree(ctx, day, label));
  const missing = files.filter((f) => {
    const a = tree.get(f.rel.toLowerCase());
    return !a || a.size !== f.size || a.md5 !== f.md5;
  }).map((f) => f.rel);
  if (missing.length > 0) return { missing };
  const dirId = await ctx.storage.ensurePath(videoDbDir(day, label));
  const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
  const etc = tree.get('db/etc.db');
  if (etc && files.some((f) => f.rel.toLowerCase() === 'db/etc.db')) {
    const etcDirId = await ctx.storage.ensurePath(etcDir(day));
    const fileName = videoEtcName(day, label);
    const old = await ctx.storage.findFile(etcDirId, fileName);
    if (!old || old.md5 !== etc.md5) {
      if (old) await ctx.storage.remove(old.id);
      await ctx.storage.copy(etc.id, etcDirId, fileName);
    }
    await afterSubmissionEtc(ctx.db, ctx.env, ctx.fetchFn, ctx.log, iso, isPastDay(day, ctx.now));
  }
  await ctx.storage.putSmall(dirId, '_manifest.json',
    JSON.stringify({ day, label, uploader: ctx.name, files, completed_at: ctx.now.toISOString() }));
  // 155차 제출 줄 「영상 완료」 — 표시용이라 실패해도 업로드는 끝난 것(마이그레이션 전이면 함수가 없다)
  // 12-17 업로더가 고른 도시(city_id, 없으면 null) — 마이그레이션 전이면 도시 없이 다시
  const city = typeof body.city_id === 'number' && Number.isSafeInteger(body.city_id) && body.city_id > 0 ? body.city_id : null;
  const rec = (a: Record<string, unknown>) => ctx.db.rpc('video_upload_record', { p_day: iso, p_name: label, ...a });
  await (city ? rec({ p_city: city }).catch(() => rec({})) : rec({})).catch(() => ctx.log('video_upload_record', 'failed'));
  await syncVideoSheets(ctx); // 174차: 영상조사 관리시트 → 영상 조사 현황(실패해도 업로드는 성공, 실패 로그에)
  return { missing: [] };
}

export const VIDEO_DB_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  video_sessions: (ctx, body) => videoSessions(ctx, asObject(body)),
  video_complete: (ctx, body) => videoComplete(ctx, asObject(body)),
};
