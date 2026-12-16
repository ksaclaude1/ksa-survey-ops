// 76차 투입 계획표: work_schedule_set(관리자) — 도시 계획표 통째로 바꾸기 + 원본 파일을 Drive 도시 바운더리 폴더/투입계획표에.
// DB가 진실 — 먼저 DB(트랜잭션 하나)에 넣고, 원본 올리기는 그 뒤. Drive가 실패해도 계획표는 저장된 채 drive: 'failed'(화면이 알린다).
// 새 원본을 다 올린 뒤에만 그 폴더의 옛 파일을 휴지통으로(44차 규칙 — 30일 안에 되살림).
import type { Storage } from '../drive.ts';
import type { Db } from '../db.ts';
import type { Logger } from '../google_token.ts';
import { HttpError } from '../errors.ts';
import { asObject, validSegment } from '../validate.ts';
import { boundaryDir } from '../paths.ts';

export const MAX_SCHEDULE_ROWS = 5000;
// ponytail: 원본은 base64로 본문에 실어 온다 — 요청 본문 상한(256 KB) 안. 계획표 엑셀은 수십 KB, 더 크면 화면이 원본을 빼고 보낸다.
export const MAX_SCHEDULE_FILE_B64 = 200_000;
export const SCHEDULE_DIR = '투입계획표';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const bad = (): never => {
  throw new HttpError(400, 'bad_request');
};

const isDay = (x: unknown): x is string => typeof x === 'string' && DATE_RE.test(x) && new Date(`${x}T00:00:00Z`).toISOString().slice(0, 10) === x;

type Row = { name: string; day: string; kind: 'main' | 'alley' };

export function scheduleRowsArg(x: unknown): Row[] {
  if (!Array.isArray(x) || x.length > MAX_SCHEDULE_ROWS) bad();
  const seen = new Set<string>();
  return (x as unknown[]).map((r) => {
    const { name, day, kind } = asObject(r);
    if (typeof name !== 'string' || name.trim() !== name || name.length < 1 || name.length > 20) bad();
    if (!isDay(day) || (kind !== 'main' && kind !== 'alley')) bad();
    const key = `${name}|${day}`;
    if (seen.has(key)) bad();
    seen.add(key);
    return { name: name as string, day: day as string, kind: kind as Row['kind'] };
  });
}

function fileArg(x: unknown): { name: string; bytes: Uint8Array<ArrayBuffer> } | null {
  if (x === undefined || x === null) return null;
  const { name, data } = asObject(x);
  if (typeof name !== 'string' || name.length > 120 || !validSegment(name) || !/\.(xlsx|csv)$/i.test(name)) bad();
  if (typeof data !== 'string' || !data.length || data.length > MAX_SCHEDULE_FILE_B64 || data.length % 4 !== 0 || !B64_RE.test(data)) bad();
  const bin = atob(data as string);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { name: name as string, bytes };
}

/** 'YYYYMMDD-HHMMSS'(리야드) — 같은 이름 원본을 다시 올려도 Drive에서 서로 다른 파일. */
const stamp = (now: Date) => new Date(now.getTime() + 3 * 3_600_000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');

export async function workScheduleSet(storage: Storage, db: Db, actor: string, body: Record<string, unknown>, now: Date, log: Logger) {
  const city = body.city_id;
  if (typeof city !== 'number' || !Number.isInteger(city) || city < 1) bad();
  const rows = scheduleRowsArg(body.rows);
  const file = fileArg(body.file);
  const res = await db.rpc<{ count: number }>('app_work_schedule_set', { p_actor: actor, p_city: city, p_rows: rows, p_file: file?.name ?? null });
  if (!file) return { ...res, drive: 'none' };
  try {
    const { name: cityName } = await db.rpc<{ name: string }>('app_city_name', { p_actor: actor, p_city: city });
    const dir = await storage.ensurePath([...boundaryDir(cityName), SCHEDULE_DIR]);
    const id = await storage.createPlaceholder(dir, `${stamp(now)}_${file.name}`, file.bytes.length);
    const url = await storage.startUpload(id, file.bytes.length);
    const put = await storage.putChunk(url, 0, file.bytes, file.bytes.length);
    if (!('done' in put)) throw new Error('incomplete');
    for (const f of await storage.listFiles(dir)) if (f.id !== id) await storage.trash(f.id);
    return { ...res, drive: 'ok' };
  } catch (e) {
    log('work_schedule drive', e instanceof Error ? e.message : String(e));
    return { ...res, drive: 'failed' };
  }
}
