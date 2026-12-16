// 69차 [조사DB 내려받기](사용자 요청 2026-11-10): 오늘 제출 줄에서 고른 조사자들의 그날 조사DB(Drive 조사DB/{날짜}/{날짜}_{이름}(조사DB)/…, 14차)를
// 화면이 받아 zip으로 묶는다. survey_db_list = 사람마다 파일 목록, survey_db_get = 파일 하나 바이트(크면 조각, etc_merge_get과 같은 규칙).
// 현장 조사자(37차 is_field)는 GPSLog/… 만 — 목록과 받기 둘 다 같은 걸러내기(surveyDbFiles)를 지나야 한다. 조사자·관리자만, 읽기 전용.
import type { AppCtx } from './app.ts';
import type { DriveFile } from '../drive.ts';
import { HttpError } from '../errors.ts';
import { validSegment } from '../validate.ts';
import { dbDir } from '../paths.ts';
import { dayArg, MAX_ETC_BYTES, MAX_ETC_CHUNK } from '../etc_merge.ts';

export const MAX_SURVEY_NAMES = 50;

export type SurveyFile = { id: string; rel: string; size: number };

/** 그 사람 조사DB 폴더 트리 → 받을 파일(rel 순). 자리표시(md5 '')·Windows에 안전하지 않은 이름은 빼고, 현장 조사자면 GPSLog/ 밑만. */
export function surveyDbFiles(tree: Map<string, DriveFile>, field: boolean): SurveyFile[] {
  const out: SurveyFile[] = [];
  for (const [rel, f] of tree) {
    if (f.md5 === '' || !rel.split('/').every(validSegment)) continue;
    if (field && !rel.toLowerCase().startsWith('gpslog/')) continue;
    out.push({ id: f.id, rel, size: f.size });
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

function nameArg(x: unknown): string {
  if (typeof x !== 'string' || x.length < 1 || x.length > 20 || !validSegment(x)) throw new HttpError(400, 'bad_request');
  return x;
}

async function requireSurveyorOrAdmin(ctx: AppCtx): Promise<void> {
  const me = await ctx.db.rpc<{ is_admin?: boolean; is_surveyor?: boolean; is_viewer?: boolean }>('app_me', { p_actor: ctx.name });
  if (me?.is_admin !== true && me?.is_surveyor !== true && me?.is_viewer !== true) throw new HttpError(403, 'forbidden'); // 171차 열람자
}

async function filesOf(ctx: AppCtx, day: string, name: string): Promise<{ field: boolean; files: SurveyFile[] }> {
  const field = (await ctx.db.rpc<boolean>('is_field', { p_name: name })) === true;
  const folder = await ctx.storage.findPath(dbDir(day.replaceAll('-', ''), name));
  return { field, files: folder ? surveyDbFiles(await ctx.storage.listTree(folder), field) : [] };
}

export const SURVEY_DB_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  // {day, names[]} → {day, people:[{name, field, files:[{rel, size}]}]} (names 순서 그대로)
  async survey_db_list(ctx, body) {
    const day = dayArg(body.day, ctx.now);
    const names = body.names;
    if (!Array.isArray(names) || names.length === 0 || names.length > MAX_SURVEY_NAMES) throw new HttpError(400, 'bad_request');
    const list = names.map(nameArg);
    if (new Set(list).size !== list.length) throw new HttpError(400, 'bad_request');
    await requireSurveyorOrAdmin(ctx);
    const people = [];
    for (const name of list) {
      const { field, files } = await filesOf(ctx, day, name);
      people.push({ name, field, files: files.map(({ rel, size }) => ({ rel, size })) });
    }
    return { day, people };
  },
  // {day, name, rel, offset?, length?, size?} → 바이트. 목록과 같은 걸러내기로 다시 찾는다(현장 조사자의 GPSLog 밖은 404).
  async survey_db_get(ctx, body) {
    const day = dayArg(body.day, ctx.now);
    const name = nameArg(body.name);
    const rel = body.rel;
    if (typeof rel !== 'string' || rel.length > 500) throw new HttpError(400, 'bad_request');
    const ranged = body.offset !== undefined || body.length !== undefined;
    const offset = body.offset, length = body.length, size = body.size;
    if (ranged && !(Number.isInteger(offset) && (offset as number) >= 0 && Number.isInteger(length)
      && (length as number) >= 1 && (length as number) <= MAX_ETC_CHUNK && Number.isInteger(size))) throw new HttpError(400, 'bad_request');
    await requireSurveyorOrAdmin(ctx);
    // ponytail: 파일마다 그 사람 폴더를 다시 훑는다(listTree) — 목록과 같은 걸러내기를 그대로 쓰려고. 파일이 수백 개면 경로로 바로 찾기로.
    const file = (await filesOf(ctx, day, name)).files.find((f) => f.rel === rel);
    if (!file) throw new HttpError(404, 'not_found');
    if (file.size > MAX_ETC_BYTES) throw new HttpError(413, 'too_large');
    let range: [number, number] | undefined;
    let len = file.size;
    if (ranged) {
      if (size !== file.size) throw new HttpError(409, 'changed');
      if ((offset as number) >= file.size) throw new HttpError(400, 'bad_request');
      range = [offset as number, Math.min(file.size, (offset as number) + (length as number)) - 1];
      len = range[1] - range[0] + 1;
    }
    const stream = await ctx.storage.getBytes(file.id, range);
    if (!stream) throw new HttpError(500, 'internal');
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': String(len), 'X-Total-Size': String(file.size) },
    });
  },
};
