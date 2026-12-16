// 입력 검증 (허용목록, S5). 중개 함수는 exe가 보내는 모든 요청을 신뢰하지 않는다.
import rules from '../_shared/upload_rules.json' with { type: 'json' };
import { HttpError } from './errors.ts';

export type Rules = {
  // patterns = exe의 glob(collect.py), rel_patterns = 중개 함수의 정규식. 둘 다 {day}를 그날로 바꿔 쓴다.
  kinds: Record<string, { patterns: string[]; ext: string[]; rel_patterns: string[] }>;
  max_file_bytes: number;
  max_files_per_day: number;
  max_bytes_per_day: number;
  max_issued_bytes_per_day: number;
  max_gpslog_dirs_per_day: number;
  max_replacements_per_file: number;
  reserved: string[];
};

// 업로드 규칙 — exe(PyInstaller)와 같은 파일을 읽어 화이트리스트를 공유한다. 다른 액션은 이걸 가져다 쓴다.
export const uploadRules = rules as Rules;

export const DAY_RE = /^\d{8}$/;
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000; // UTC+3, DST 없음
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAYS_BACK = 14; // 43차: 업로더가 날짜를 골라 지난 자료를 다시 올림(14일 전까지)
const MAX_DAYS_AHEAD = 1;

const SEGMENT_RE = /^[^/\\:*?"<>|\x00-\x1f]{1,120}$/u; // u: 길이를 코드포인트로 센다 (Python new_pin.py와 같게)
const DEVICE_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const FORMAT_CHAR_RE = /\p{Cf}/u; // 방향 바꿈(U+202E) 같은 보이지 않는 글자 — 화면에 다른 이름으로 보이게 만든다
const MAX_DEPTH = 3;

export const MD5_RE = /^[0-9a-f]{32}$/;

function badRequest(): never {
  throw new HttpError(400, 'bad_request');
}

// 요청 본문 최상위 모양 검사(object/non-null/non-array). sessions·complete 둘 다 이것부터 거친다.
export function asObject(x: unknown): Record<string, unknown> {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) badRequest();
  return x as Record<string, unknown>;
}

function dayUtcMs(day: string): number {
  return Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8)));
}

function todayUtcMs(now: Date): number {
  const shifted = new Date(now.getTime() + RIYADH_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
}

// 사우디(Asia/Riyadh, UTC+3) 기준 오늘 날짜. 홈페이지 대시보드가 SQL에 넘길 p_today를 여기서 만든다.
export function riyadhToday(now: Date): string {
  return new Date(todayUtcMs(now)).toISOString().slice(0, 10);
}

// 'YYYYMMDD' 모양이고 실제 있는 날짜인가. Date.UTC는 13월·2/30 같은 범위 밖 값을 다음 달/연으로 흡수(normalize)한다
// — 되짚어 비교해 걸러낸다.
export function isCalendarDay(day: unknown): day is string {
  return typeof day === 'string' && DAY_RE.test(day) && new Date(dayUtcMs(day)).toISOString().slice(0, 10).replaceAll('-', '') === day;
}

export function validateDay(day: string, now: Date): void {
  if (!isCalendarDay(day)) badRequest();
  const dayUtc = dayUtcMs(day);

  const driftDays = Math.round((dayUtc - todayUtcMs(now)) / DAY_MS);
  if (driftDays < -MAX_DAYS_BACK || driftDays > MAX_DAYS_AHEAD) badRequest();
}

const MAX_DOWNLOAD_DAYS_BACK = 400;

// download_list(Task 22a)용 — 관리자가 지난 날짜 조사DB·ETC를 다시 받을 수 있게 validateDay보다 과거를
// 훨씬 넓게 허용한다(업로드의 하루 상한 우회 걱정이 없는, 읽기 전용 경로라 validateDay 자체는 바꾸지 않는다).
export function validateDownloadDay(day: string, now: Date): void {
  if (!isCalendarDay(day)) badRequest();
  const driftDays = Math.round((dayUtcMs(day) - todayUtcMs(now)) / DAY_MS);
  if (driftDays < -MAX_DOWNLOAD_DAYS_BACK || driftDays > MAX_DAYS_AHEAD) badRequest();
}

// 오늘(UTC+3)보다 앞선 날인가. validateDay를 거친 day에만 쓴다.
export function isPastDay(day: string, now: Date): boolean {
  return dayUtcMs(day) < todayUtcMs(now);
}

// 경로 한 칸(Drive 폴더/파일 이름, Plan 4에선 Windows 디스크 이름)으로 안전한가. 조사자 이름도 이걸로 검사한다.
export function validSegment(seg: string): boolean {
  // 끝 점·끝 공백 금지: Win32가 경로 구성요소의 끝 점·공백을 잘라내므로('.. ' → '..') 그대로 두면
  // 디스크에 쓸 때(Plan 4) 다른 이름이 된다. 앞 공백·장치 이름(CON 등)도 같은 이유로 미리 막는다.
  return (
    seg !== '.' &&
    seg !== '..' &&
    SEGMENT_RE.test(seg) &&
    !seg.endsWith('.') &&
    !seg.endsWith(' ') &&
    !/^\s/.test(seg) &&
    !DEVICE_RE.test(seg) &&
    !FORMAT_CHAR_RE.test(seg)
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// anyDay: 12-13 영상조사DB — 고른 지난 날 파일도 한 날 폴더로 올린다({day} = 아무 8자리 날짜).
export function validateRel(rel: string, rules: Rules, day: string, anyDay = false): void {
  if (typeof rel !== 'string') badRequest();
  const segments = rel.split('/');
  if (segments.length > MAX_DEPTH || !segments.every(validSegment)) badRequest();

  const kind = segments[0];
  // `in`은 프로토타입 체인까지 본다('constructor', '__proto__' 등이 통과함) — 자기 소유 키만 인정한다.
  if (!Object.hasOwn(rules.kinds, kind)) badRequest();

  const last = segments[segments.length - 1];
  if (rules.reserved.includes(last)) badRequest();

  const dot = last.lastIndexOf('.');
  const ext = dot === -1 ? '' : last.slice(dot).toLowerCase();
  const spec = rules.kinds[kind];
  if (!spec.ext.includes(ext)) badRequest();

  // 종류마다 ROMIO가 실제로 만드는 모양(그날 날짜가 든 이름 등)만 받는다 — 하루 상한을 남의 날짜로 우회하지 못하게.
  // 대소문자는 가리지 않는다(i) — Windows 디스크에선 같은 파일이고, exe(collect.py)도 그렇게 모은다.
  const dayPattern = anyDay ? '\\d{8}' : escapeRegExp(day);
  if (!spec.rel_patterns.some((p) => new RegExp(p.replaceAll('{day}', dayPattern), 'iu').test(rel))) badRequest();
}

export type UploadFile = { rel: string; size: number; md5: string };

export function validateFile(f: UploadFile, rules: Rules): void {
  if (!Number.isInteger(f.size) || f.size < 1) badRequest();
  if (f.size > rules.max_file_bytes) throw new HttpError(413, 'too_large');
  // RegExp#test는 문자열이 아닌 값을 String()으로 바꿔서 검사한다(배열 등으로 허용목록을 우회할 수 있음) —
  // 먼저 타입을 확인한다.
  if (typeof f.md5 !== 'string' || !MD5_RE.test(f.md5)) badRequest();
}

export function validateFileCount(n: number, rules: Rules): void {
  if (!Number.isInteger(n) || n < 0 || n > rules.max_files_per_day) badRequest();
}

// 요청의 files 배열(sessions·complete 공용): 개수 상한, 파일마다 rel·크기·md5, 중복 rel.
export function validateFiles(raw: unknown, rules: Rules, day: string, anyDay = false): UploadFile[] {
  if (!Array.isArray(raw)) badRequest();
  validateFileCount(raw.length, rules);
  const seenRels = new Set<string>();
  return raw.map((item) => {
    const f = asObject(item);
    const file = { rel: f.rel as string, size: f.size as number, md5: f.md5 as string };
    validateRel(file.rel, rules, day, anyDay);
    validateFile(file, rules);
    // 중복 rel — 조작 또는 exe 버그. 대소문자만 다른 것도 Windows 디스크(Plan 4)에선 같은 파일이라 중복으로 본다.
    const key = file.rel.toLowerCase();
    if (seenRels.has(key)) badRequest();
    seenRels.add(key);
    return file;
  });
}
