// 홈페이지 action 표: action 이름 → (인자 검증 → RPC 호출). 인자 모양(숫자·문자열·날짜·길이)은 여기서,
// 권한은 SQL에서 본다. 이후 작업(Task 3~)이 이 표에 줄을 더한다.
import { orOld, type Db } from '../db.ts';
import type { Storage } from '../drive.ts';
import { makePinEntry, sha256Hex, type Env } from '../auth.ts';
import { HttpError } from '../errors.ts';
import { asObject, riyadhToday, uploadRules, validSegment, validateDownloadDay } from '../validate.ts';
import { boundaryDir, networkDir, networkKsaDir } from '../paths.ts';
import { assetGet, assetSessions, importFiles, importTrashOld, keepArg, linkOverwrite, overwriteOldFiles, installerGet, installerInfo, linkCompactStatus, linkFiles, mainFiles, networkKsaFinish, networkKsaStatus, NOTICE_RE, noticeFileGet, txtFiles, txtTexts } from './assets.ts';
import { downloadList, shpList } from './download.ts';
import { driveFolders, driveFoldersMakeSystem } from './drive_folders.ts';
import type { FetchFn, Logger } from '../google_token.ts';
import { afterSubmission, dispatchGithub, githubConfigured, sendRun } from '../compute.ts';
import { sheetUpload } from './sheet_upload.ts';
import { sheetIdArg, sheetTabs, sheetValues, tabArg } from './sheets.ts';
import { assignInstruct } from './assign_ai.ts';
import { workScheduleSet } from './work_schedule.ts';
import { syncVideoSheet } from '../video_sheet.ts';
import { isIwizardEnd, saveIwizardLog } from '../iwizard_log.ts';

// origin = 허용된 CORS Origin(handler.ts의 allowedOrigin 결과) — asset_sessions가 startUpload에 넘긴다.
// fetchFn·log = 계산 요청 dispatch(compute.ts)용.
// defer = 응답 뒤에 할 일(handler — Edge waitUntil). 없으면(직접 부르는 시험) 기다리지 않고 흘려보낸다.
export type AppCtx = { db: Db; name: string; now: Date; storage: Storage; env: Env; origin: string | null; fetchFn: FetchFn; log: Logger;
  defer?: (p: Promise<unknown>) => void };

function cityIdArg(x: unknown): number | null {
  if (x === undefined) return null;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1) throw new HttpError(400, 'bad_request');
  return x;
}

function requiredCityId(x: unknown): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1) throw new HttpError(400, 'bad_request');
  return x;
}

// boundaries.bid의 길이 제약(1~60)과 같다.
function bidArg(x: unknown): string {
  if (typeof x !== 'string' || x.length < 1 || x.length > 60) throw new HttpError(400, 'bad_request');
  return x;
}

// users.name의 길이 제약(1~20)과 같다. null = 미배정.
function nameOrNullArg(x: unknown): string | null {
  if (x === null) return null;
  if (typeof x !== 'string' || x.length < 1 || x.length > 20) throw new HttpError(400, 'bad_request');
  return x;
}

function boolArg(x: unknown): boolean {
  if (typeof x !== 'boolean') throw new HttpError(400, 'bad_request');
  return x;
}

function statusArg(x: unknown): '진행예정' | '진행중' | '완료' {
  if (x !== '진행예정' && x !== '진행중' && x !== '완료') throw new HttpError(400, 'bad_request');
  return x;
}

function whichArg(x: unknown): 'start' | 'end' {
  if (x !== 'start' && x !== 'end') throw new HttpError(400, 'bad_request');
  return x;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// null = 자동으로 되돌리기. 모양(YYYY-MM-DD)만으로는 2026-02-30 같은 실재하지 않는 날짜를 걸러내지 못하므로
// (그러면 Postgres의 date 캐스트 오류가 그대로 500으로 샌다) Date.UTC로 왕복시켜 되짚어 비교한다 — validate.ts의
// validateDay와 같은 방식.
function dateOrNullArg(x: unknown): string | null {
  if (x === null) return null;
  const m = typeof x === 'string' ? DATE_RE.exec(x) : null;
  if (!m) throw new HttpError(400, 'bad_request');
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(ms).toISOString().slice(0, 10) !== x) throw new HttpError(400, 'bad_request');
  return x;
}

// dateOrNullArg와 같은 달력 검사지만 null은 받지 않는다 — sheet_import의 daily.day(항상 있어야 함)에 쓴다.
export function requiredDateArg(x: unknown): string {
  const d = dateOrNullArg(x);
  if (d === null) throw new HttpError(400, 'bad_request');
  return d;
}

// users.name의 길이 제약(1~20)과 같고, 추가로 validSegment(Drive 폴더 이름으로 안전해야) — 새 이름을 만들 때 쓴다.
// NFC로 맞춰 저장·조회한다 — 같은 한글 이름이 NFD로 들어와 다른 사람으로 갈리지 않게(5차 A 리뷰 M-7).
function userNameArg(x: unknown): string {
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  const name = x.normalize('NFC');
  if (name.length < 1 || name.length > 20 || !validSegment(name)) throw new HttpError(400, 'bad_request');
  return name;
}

const PIN_RE = /^\d{1,6}$/;

function pinArg(x: unknown): string {
  if (typeof x !== 'string' || !PIN_RE.test(x)) throw new HttpError(400, 'bad_request');
  return x;
}

// user_save의 pin은 선택(기존 사용자는 안 바꿔도 됨) — 없으면 SQL에 null로 넘긴다(새 사용자면 SQL이 bad_request).
function pinOrNullArg(x: unknown): string | null {
  if (x === undefined || x === null) return null;
  return pinArg(x);
}

function settingsKeyArg(x: unknown): 'deadline' | 'map_style' | 'maps_api_key' | 'holidays' {
  if (x !== 'deadline' && x !== 'map_style' && x !== 'maps_api_key' && x !== 'holidays') throw new HttpError(400, 'bad_request');
  return x;
}

// 43차 휴무일 {weekly: [0~6 요일, 중복 없음, 7개 다는 안 됨], dates: [{day: 'YYYY-MM-DD', note: ≤ 40자}] ≤ 200개, 같은 날 두 번 안 됨}.
// 화면 web/js/lib/holidays.js validHolidays와 같은 규칙(정적 배포라 그 파일을 못 불러와 따로 둔다). 다른 키가 있으면 400.
const exactKeys = (o: object, keys: string[]) => { const k = Object.keys(o); return k.length === keys.length && keys.every((x) => Object.hasOwn(o, x)); };
export function holidaysArg(x: unknown): { weekly: number[]; dates: { day: string; note: string }[] } {
  const bad = () => new HttpError(400, 'bad_request');
  if (typeof x !== 'object' || x === null || Array.isArray(x) || !exactKeys(x, ['weekly', 'dates'])) throw bad();
  const { weekly, dates } = x as Record<string, unknown>;
  if (!Array.isArray(weekly) || weekly.length > 6 || new Set(weekly).size !== weekly.length
      || !weekly.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw bad();
  if (!Array.isArray(dates) || dates.length > 200) throw bad();
  const seen = new Set<string>();
  for (const d of dates) {
    if (typeof d !== 'object' || d === null || Array.isArray(d) || !exactKeys(d, ['day', 'note'])) throw bad();
    const { day, note } = d as Record<string, unknown>;
    if (typeof note !== 'string' || note.length > 40 || typeof day !== 'string' || seen.has(day)) throw bad();
    dateOrNullArg(day); // null은 위에서 걸렀다(typeof string) — 달력 검사만
    seen.add(day);
  }
  return x as { weekly: number[]; dates: { day: string; note: string }[] };
}

// 6차 B 지도 스타일(web/js/lib/mapstyle.js DEFAULT_MAP_STYLE와 같은 모양 — 웹은 정적 배포라 그 파일을 여기서 못 불러와
// 모양표만 따로 둔다). 키가 하나라도 빠지거나 더 있으면, 색이 #rrggbb가 아니면, 굵기 0.5~12·채움 0~1 밖이면 400.
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
type Leaf = 'color' | 'width' | 'unit' | 'size';
type Spec = { [k: string]: Leaf | Spec };
const AREA: Spec = { color: 'color', width: 'width', fill: 'unit' };
const LINE: Spec = { color: 'color', width: 'width' };
const KIND: Spec = { planned: AREA, doing: AREA, done: AREA };
export const MAP_STYLE_SPEC: Spec = { alley: KIND, main: KIND, link: { main: LINE, alley: LINE, done: { color: 'color' } }, label: { color: 'color', size: 'size' } };
// 27차 label.size(이름 px, 0 = 숨김 또는 10~20 정수)는 없어도 된다 — 옛 화면이 보내는 값(색만)도 받는다.
const OPTIONAL: ReadonlySet<Leaf> = new Set(['size']);

function leafOk(kind: Leaf, v: unknown): boolean {
  if (kind === 'color') return typeof v === 'string' && COLOR_RE.test(v);
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  if (kind === 'size') return Number.isInteger(v) && (v === 0 || (v >= 10 && v <= 20));
  return kind === 'width' ? v >= 0.5 && v <= 12 : v >= 0 && v <= 1;
}

function specOk(spec: Spec, v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  // hasOwn — in은 프로토타입 이름(constructor·__proto__ 등)도 통과시킨다(리뷰 M3)
  if (Object.keys(o).some((k) => !Object.hasOwn(spec, k))) return false;
  return Object.keys(spec).every((k) => {
    const s = spec[k];
    if (!Object.hasOwn(o, k)) return typeof s === 'string' && OPTIONAL.has(s);
    return typeof s === 'string' ? leafOk(s, o[k]) : specOk(s, o[k]);
  });
}

export function mapStyleArg(x: unknown): Record<string, unknown> {
  if (!specOk(MAP_STYLE_SPEC, x)) throw new HttpError(400, 'bad_request');
  return x as Record<string, unknown>;
}

// 구글 브라우저 키(AIza… 39자). '' = 지우기(Leaflet으로).
function mapsKeyArg(x: unknown): string {
  if (typeof x !== 'string' || !/^[A-Za-z0-9_-]{0,100}$/.test(x)) throw new HttpError(400, 'bad_request');
  return x;
}

// 45차 도시 기본 지도 위치 {lat −90~90, lon −180~180, zoom 3~19 정수} — 다른 키 없음. null = 지우기(undefined는 400).
export function mapCenterArg(x: unknown): { lat: number; lon: number; zoom: number } | null {
  if (x === null) return null;
  const bad = () => new HttpError(400, 'bad_request');
  if (typeof x !== 'object' || Array.isArray(x) || !exactKeys(x, ['lat', 'lon', 'zoom'])) throw bad();
  const { lat, lon, zoom } = x as Record<string, unknown>;
  const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!num(lat, -90, 90) || !num(lon, -180, 180) || !num(zoom, 3, 19) || !Number.isInteger(zoom)) throw bad();
  return { lat: lat as number, lon: lon as number, zoom: zoom as number };
}

// 58차 바운더리 선 색·굵기 · 59차 상태마다: {done, doing, planned, main?: '#RRGGBB' | 'status'(상태 색), width: null | 1~4 정수} — 다른 키 없음.
// 58차 옛 모양 {boundary_stroke, boundary_stroke_w}도 받아 새 모양으로(모든 칸 그 색). 늘 새 모양(main 포함)을 돌려준다. null = 지우기.
// web/js/lib/mapstyle.js okStroke·SQL app_map_stroke_set(20261110000300)과 같은 규칙.
export type MapStroke = { done: string; doing: string; planned: string; main: string; width: number | null };
export function mapStrokeArg(x: unknown): MapStroke | null {
  if (x === null) return null;
  const bad = () => new HttpError(400, 'bad_request');
  if (typeof x !== 'object' || Array.isArray(x)) throw bad();
  const o = x as Record<string, unknown>;
  const okC = (c: unknown): c is string => typeof c === 'string' && (c === 'status' || /^#[0-9A-Fa-f]{6}$/.test(c));
  const okW = (w: unknown) => w === null || (typeof w === 'number' && Number.isInteger(w) && w >= 1 && w <= 4);
  let v: Record<string, unknown>;
  if (exactKeys(o, ['boundary_stroke', 'boundary_stroke_w'])) {
    const c = o.boundary_stroke;
    v = { done: c, doing: c, planned: c, main: c, width: o.boundary_stroke_w };
  } else if (exactKeys(o, ['done', 'doing', 'planned', 'main', 'width']) || exactKeys(o, ['done', 'doing', 'planned', 'width'])) {
    v = { done: o.done, doing: o.doing, planned: o.planned, main: Object.hasOwn(o, 'main') ? o.main : 'status', width: o.width };
  } else throw bad();
  if (![v.done, v.doing, v.planned, v.main].every(okC) || !okW(v.width)) throw bad();
  return v as MapStroke;
}

// 45차 지도 [일일 현황] 날짜 — 실제 있는 날, 리야드 오늘까지(미래 400).
function pastDayArg(x: unknown, now: Date): string {
  const d = dateOrNullArg(x);
  if (d === null || d > riyadhToday(now)) throw new HttpError(400, 'bad_request');
  return d;
}

// 오름차순 번호 → 첫 값 + 앞 값과의 차이(응답 크기 — 리야드급 수만 개)
const deltas = (a: number[]) => a.map((v, i) => (i ? v - a[i - 1] : v));

const SETTINGS_VALUE = { deadline: deadlineValueArg, map_style: mapStyleArg, maps_api_key: mapsKeyArg, holidays: holidaysArg };

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function deadlineValueArg(x: unknown): string {
  if (typeof x !== 'string' || !HHMM_RE.test(x)) throw new HttpError(400, 'bad_request');
  return x;
}

// cities.name의 길이 제약(1~30)과 같고, Drive 폴더 이름이 되므로 validSegment도. NFC로 맞춘 뒤 검사 —
// 자모로 풀린(NFD) 같은 이름이 다른 도시·다른 Drive 폴더가 되지 않게.
function cityNameArg(x: unknown): string {
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  const name = x.normalize('NFC');
  if (name.length < 1 || name.length > 30 || !validSegment(name)) throw new HttpError(400, 'bad_request');
  return name;
}

// city_rename의 old_name은 선택 — [다시 시도]가 처음 이름을 실어 보낸다(아래 cityRename).
function cityNameOrNullArg(x: unknown): string | null {
  return x === undefined || x === null ? null : cityNameArg(x);
}

// city_delete의 확인 이름 — 모양은 안 따지고(틀리면 어차피 400) NFC로만 맞춘다.
function confirmNameArg(x: unknown): string {
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  return x.normalize('NFC');
}

// 도시 이름이 들어간 Drive 폴더 — 이름 바꾸기·휴지통의 대상은 이 둘뿐(조사DB·ETC·계산용은 도시별이 아니라 안 건드린다).
const CITY_DIRS = [boundaryDir, networkDir];

type CityName = { name: string };
type CityRenamed = { id: number; name: string; old_name: string };

// 순서: Drive 충돌 확인 → SQL → Drive 이름 바꾸기. SQL이 바뀐 뒤 Drive가 실패하면 500 drive_rename_failed —
// 화면의 [다시 시도]가 같은 name + old_name(처음 이름)으로 다시 부른다. 그땐 SQL이 이미 새 이름이라(no-op)
// old_name 밑에 아직 남은 폴더만 마저 바꾼다.
async function cityRename(ctx: AppCtx, body: Record<string, unknown>): Promise<CityRenamed> {
  const city = requiredCityId(body.city_id);
  const name = cityNameArg(body.name);
  const retryFrom = cityNameOrNullArg(body.old_name);
  const { name: current } = await ctx.db.rpc<CityName>('app_city_name', { p_actor: ctx.name, p_city: city });

  if (current !== name) {
    // 지운 도시가 남긴 폴더 등 — 새 이름 폴더가 이미 있으면 섞이지 않게 SQL을 바꾸기 전에 409.
    for (const dir of CITY_DIRS) {
      if (await ctx.storage.findPath(dir(name))) throw new HttpError(409, 'conflict');
    }
  }
  const result = await ctx.db.rpc<CityRenamed>('app_city_rename', { p_actor: ctx.name, p_city: city, p_name: name });
  let from: string | null = result.old_name;
  if (from === name) {
    // SQL은 이미 새 이름(재시도) — 화면이 보낸 old_name은 지금 그 이름의 도시가 없을 때만 믿는다. 있으면 그건
    // 그 도시의 폴더라 가져오면 안 된다(그 경우 Drive 쪽은 사람이 정리).
    from = retryFrom;
    if (from === null || from === name) return result;
    const owner = await ctx.db.rpc<{ id: number | null }>('app_city_id_by_name', { p_actor: ctx.name, p_name: from });
    if (owner.id !== null) return result;
  }

  try {
    for (const dir of CITY_DIRS) {
      const src = await ctx.storage.findPath(dir(from));
      if (!src) continue; // 없거나 이미 바뀜
      if (await ctx.storage.findPath(dir(name))) continue; // 양쪽 다 있으면 손대지 않는다(사람이 Drive에서 정리)
      await ctx.storage.rename(src, name);
    }
  } catch {
    throw new HttpError(500, 'drive_rename_failed');
  }
  return result;
}

// 순서: SQL 삭제(확인 이름 대조도 SQL 안, 행 잠금 아래) → (골랐으면) Drive 휴지통. 휴지통 실패는 도시 삭제를
// 되돌리지 않고 drive_trashed:false로 알린다(화면이 "Drive에서 직접 지워 주세요"). 옮길 폴더를 하나도 못 찾으면
// drive_trashed:false + trashed:0(화면이 "찾지 못했습니다"). 영구 삭제(files.delete)는 쓰지 않는다.
async function cityDelete(ctx: AppCtx, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const city = requiredCityId(body.city_id);
  const confirm = confirmNameArg(body.confirm_name);
  const trashDrive = boolArg(body.trash_drive);

  const result = await ctx.db.rpc<{ deleted: true; name: string }>('app_city_delete', {
    p_actor: ctx.name,
    p_city: city,
    p_confirm: confirm,
  });
  if (!trashDrive) return result;
  let trashed = 0;
  try {
    for (const dir of CITY_DIRS) {
      const id = await ctx.storage.findPath(dir(result.name));
      if (!id) continue;
      await ctx.storage.trash(id);
      trashed++;
    }
  } catch {
    return { ...result, drive_trashed: false };
  }
  return { ...result, drive_trashed: trashed > 0, trashed };
}

function nonNegativeFinite(x: unknown): number {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) throw new HttpError(400, 'bad_request');
  return x;
}

function nonNegativeInt(x: unknown): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 0) throw new HttpError(400, 'bad_request');
  return x;
}

// polygon = [[[lon,lat],…(ring, 최소 4점)],…(최소 1개 ring)].
function lonLatArg(x: unknown): [number, number] {
  if (!Array.isArray(x) || x.length !== 2) throw new HttpError(400, 'bad_request');
  const [lon, lat] = x;
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) throw new HttpError(400, 'bad_request');
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) throw new HttpError(400, 'bad_request');
  return [lon, lat];
}

function ringArg(x: unknown): [number, number][] {
  if (!Array.isArray(x) || x.length < 4) throw new HttpError(400, 'bad_request');
  return x.map(lonLatArg);
}

function polygonArg(x: unknown): [number, number][][] {
  if (!Array.isArray(x) || x.length < 1) throw new HttpError(400, 'bad_request');
  return x.map(ringArg);
}

const MAX_BOUNDARY_ROWS = 200;

type Kind = 'alley' | 'main';
type LengthSrc = 'attr' | 'txt' | 'geom' | 'sumlen_legacy' | 'links';
type BoundaryRow = {
  bid: string; polygon: [number, number][][]; link_count: number; length_m: number; kind?: Kind; rk4_length_m?: number | null;
  alley_length_m?: number | null; length_src?: LengthSrc | null; link_idx?: number[] | null; link_box?: number[] | null;
};
const LENGTH_SRC: readonly string[] = ['attr', 'txt', 'geom', 'sumlen_legacy', 'links'];
const MAX_LINK_IDX = 500_000; // 63차: 한 메인 링크 묶음의 링크 수 상한(리야드 전체 링크 ≈ 44만) — 본문 크기는 화면이 바이트로 나눈다

// 63차: link_idx = 0 이상 정수(엔진 레코드 번호) 배열, link_box = [x0, y0, x1, y1] 경위도. 없으면 undefined(SQL이 null).
function linkIdxArg(x: unknown): number[] {
  if (!Array.isArray(x) || x.length > MAX_LINK_IDX) throw new HttpError(400, 'bad_request');
  return x.map((v) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 2147483647) throw new HttpError(400, 'bad_request');
    return v;
  });
}

function linkBoxArg(x: unknown): number[] {
  if (!Array.isArray(x) || x.length !== 4) throw new HttpError(400, 'bad_request');
  const [x0, y0, x1, y1] = x.map((v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new HttpError(400, 'bad_request');
    return v;
  });
  if (x0 < -180 || x1 > 180 || y0 < -90 || y1 > 90 || x0 > x1 || y0 > y1) throw new HttpError(400, 'bad_request');
  return [x0, y0, x1, y1];
}

// kind는 선택 — 없으면 SQL이 기존 행의 kind(새 행은 alley)를 쓴다. bid 접두어('M-' ⇔ main) 대조도 SQL이(기존 kind를 알아야 해서).
// 51차 rk4_length_m(선택) = 연장과 같은 출처의 RK4 길이 — 0 이상 숫자 또는 null. 없으면 SQL이 null로 쓴다.
// 63차: 메인 링크 묶음(link_idx 있음)은 폴리곤이 없다 — polygon = [](빈 배열)만, kind는 main이어야 한다.
function boundaryRowArg(x: unknown): BoundaryRow {
  const o = asObject(x);
  const links = o.link_idx !== undefined && o.link_idx !== null;
  if (links && (o.kind !== 'main' || !Array.isArray(o.polygon) || o.polygon.length !== 0)) throw new HttpError(400, 'bad_request');
  const row: BoundaryRow = { bid: bidArg(o.bid), polygon: links ? [] : polygonArg(o.polygon), link_count: nonNegativeInt(o.link_count), length_m: nonNegativeFinite(o.length_m) };
  if (links) row.link_idx = linkIdxArg(o.link_idx);
  if (o.link_box !== undefined) row.link_box = o.link_box === null ? null : linkBoxArg(o.link_box);
  if (o.kind !== undefined) {
    if (o.kind !== 'alley' && o.kind !== 'main') throw new HttpError(400, 'bad_request');
    row.kind = o.kind;
  }
  if (o.rk4_length_m !== undefined) row.rk4_length_m = o.rk4_length_m === null ? null : nonNegativeFinite(o.rk4_length_m);
  // 56차: alley_length_m(SHP 속성 골목길 연장, 선택) = 0 이상 숫자 또는 null, length_src(선택) = 연장 출처 또는 null. 없으면 SQL이 null로 쓴다.
  if (o.alley_length_m !== undefined) row.alley_length_m = o.alley_length_m === null ? null : nonNegativeFinite(o.alley_length_m);
  if (o.length_src !== undefined) {
    if (o.length_src !== null && (typeof o.length_src !== 'string' || !LENGTH_SRC.includes(o.length_src))) throw new HttpError(400, 'bad_request');
    row.length_src = o.length_src as LengthSrc | null;
  }
  return row;
}

// 행 개수 상한은 413(too_large)으로 — db.ts의 CODES에 'too_large'가 없어 SQL에서 raise하면 500으로 새므로 여기서 막는다.
function boundaryRowsArg(x: unknown): BoundaryRow[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_BOUNDARY_ROWS) throw new HttpError(413, 'too_large');
  const rows = x.map(boundaryRowArg);
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.bid)) throw new HttpError(400, 'bad_request');
    seen.add(r.bid);
  }
  return rows;
}

// 56차: {total, rk4, alley, unit} — 칸 이름 1~32자 또는 null, unit km|m, 다른 키 없음, 메인은 전체만(SQL app_len_map_set과 같은 규칙).
function lenMapArg(x: unknown, kind: Kind): { total: string | null; rk4: string | null; alley: string | null; unit: 'km' | 'm' } {
  const o = asObject(x);
  if (Object.keys(o).some((k) => !['total', 'rk4', 'alley', 'unit'].includes(k))) throw new HttpError(400, 'bad_request');
  if (o.unit !== 'km' && o.unit !== 'm') throw new HttpError(400, 'bad_request');
  const name = (v: unknown) => {
    if (v === undefined || v === null) return null;
    if (typeof v !== 'string' || v.length < 1 || v.length > 32) throw new HttpError(400, 'bad_request');
    return v;
  };
  const out = { total: name(o.total), rk4: name(o.rk4), alley: name(o.alley), unit: o.unit as 'km' | 'm' };
  if (kind === 'main' && (out.rk4 !== null || out.alley !== null)) throw new HttpError(400, 'bad_request');
  return out;
}

// 56차: [{bid, length_m(> 0), rk4_length_m?, alley_length_m?}] — 200개까지, bid 중복 없음(SQL app_boundaries_attr_length와 같은 규칙).
// 63차: 메인 링크 묶음은 link_idx·link_box·link_count도(같은 ID의 링크·연장만 바꿈, 진행 그대로).
type AttrLengthRow = {
  bid: string; length_m: number; rk4_length_m: number | null; alley_length_m: number | null;
  link_idx?: number[]; link_box?: number[] | null; link_count?: number;
};
function attrLengthRowsArg(x: unknown): AttrLengthRow[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_BOUNDARY_ROWS) throw new HttpError(413, 'too_large');
  const opt = (v: unknown) => (v === undefined || v === null ? null : nonNegativeFinite(v));
  const rows = x.map((r) => {
    const o = asObject(r);
    const length_m = nonNegativeFinite(o.length_m);
    if (length_m <= 0) throw new HttpError(400, 'bad_request');
    const row: AttrLengthRow = { bid: bidArg(o.bid), length_m, rk4_length_m: opt(o.rk4_length_m), alley_length_m: opt(o.alley_length_m) };
    if (o.link_idx !== undefined && o.link_idx !== null) {
      row.link_idx = linkIdxArg(o.link_idx);
      row.link_box = o.link_box === undefined || o.link_box === null ? null : linkBoxArg(o.link_box);
      if (o.link_count !== undefined) row.link_count = nonNegativeInt(o.link_count);
    }
    return row;
  });
  if (new Set(rows.map((r) => r.bid)).size !== rows.length) throw new HttpError(400, 'bad_request');
  return rows;
}

function overwriteKindArg(x: unknown): Kind {
  if (x !== 'alley' && x !== 'main') throw new HttpError(400, 'bad_request');
  return x;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function tokenArg(x: unknown): string {
  if (typeof x !== 'string' || !UUID_RE.test(x)) throw new HttpError(400, 'bad_request');
  return x;
}

// 묶음 번호(0부터)·묶음 수(1부터) — SQL 상한 9999와 같다.
function partArg(x: unknown, min: number): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < min || x > 9999) throw new HttpError(400, 'bad_request');
  return x;
}

function bidsArg(x: unknown): string[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  return x.map(bidArg);
}

// null = 해제. 0 이상(SQL도 다시 본다 — app_settings_set과 같은 이중 방어).
function totalMOrNullArg(x: unknown): number | null {
  if (x === null) return null;
  return nonNegativeFinite(x);
}

function citySrcArg(x: unknown): '메시' | '시트' {
  if (x !== '메시' && x !== '시트') throw new HttpError(400, 'bad_request');
  return x;
}

// 도시 가져오기에서 고른 지역 이름들(Task 26 B). 친 그대로 저장하지만 화면이 trim·NFC를 마쳤어야 한다 — 다르면 400
// (SQL에서 같은 이름이 두 모양으로 남지 않게). undefined = 지역은 그대로(옛 화면·[해제]).
function localsArg(x: unknown): string[] | null {
  if (x === undefined) return null;
  if (!Array.isArray(x) || x.length > 50) throw new HttpError(400, 'bad_request');
  for (const v of x) {
    if (typeof v !== 'string' || v.length < 1 || v.length > 60 || v !== v.trim().normalize('NFC')) throw new HttpError(400, 'bad_request');
  }
  if (new Set(x).size !== x.length) throw new HttpError(400, 'bad_request');
  return x as string[];
}

// 메인도로로 볼 ROAD_K — 1~9 정수, 1개 이상, 중복 없음(SQL도 다시 본다).
function roadKArg(x: unknown): number[] {
  if (!Array.isArray(x) || x.length < 1) throw new HttpError(400, 'bad_request');
  for (const k of x) {
    if (typeof k !== 'number' || !Number.isInteger(k) || k < 1 || k > 9) throw new HttpError(400, 'bad_request');
  }
  if (new Set(x).size !== x.length) throw new HttpError(400, 'bad_request');
  return x as number[];
}

type SheetCityRow = { bid: string; length_m: number };

// 6차 D: 시트로만 만드는 도시의 바운더리 — 폴리곤 없이 bid·연장만. 상한·중복은 boundaryRowsArg와 같다.
function sheetCityRowsArg(x: unknown): SheetCityRow[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_BOUNDARY_ROWS) throw new HttpError(413, 'too_large');
  const rows = x.map((r) => {
    const o = asObject(r);
    return { bid: bidArg(o.bid), length_m: nonNegativeFinite(o.length_m) };
  });
  if (new Set(rows.map((r) => r.bid)).size !== rows.length) throw new HttpError(400, 'bad_request');
  return rows;
}

const MAX_SHEET_ROWS = 200; // boundaries.rows와 daily 둘 다 — 화면이 200개씩 나눠 보낸다(brief).

// 23차: 시트에만 있는 이름은 계정이 아니라 이름표(users.placeholder — 숨김·비활성 고정, 로그인·명단에 안 나온다)로 둔다.
// 이름은 시트 글자 그대로(NFC로도 바꾸지 않는다 — 화면이 같은 글자로 배정·일일 거리를 보낸다). 폴더 이름이 되지 않아
// validSegment는 안 본다. 보이지 않는 방향 바꿈 글자(\p{Cf})는 다른 이름처럼 보이게 하므로 skipped(제어 문자·길이는 SQL).
const FORMAT_CHAR_RE = /\p{Cf}/u;

async function sheetCityUsers(ctx: AppCtx, body: Record<string, unknown>) {
  if (!Array.isArray(body.names) || body.names.length > MAX_SHEET_ROWS) throw new HttpError(400, 'bad_request');
  if (!body.names.every((n) => typeof n === 'string')) throw new HttpError(400, 'bad_request'); // 'null'·'123' 이름표를 만들지 않게
  const names = body.names as string[];
  const bad = names.filter((n) => FORMAT_CHAR_RE.test(n));
  const r = await ctx.db.rpc<{ created: string[]; existed: string[]; skipped: string[] }>('app_sheet_city_names', {
    p_actor: ctx.name, p_names: names.filter((n) => !FORMAT_CHAR_RE.test(n)),
  });
  return { ...r, skipped: [...bad, ...r.skipped] };
}

function inactiveRowsArg(x: unknown): { bid: string; assignee: string }[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_SHEET_ROWS) throw new HttpError(413, 'too_large');
  return x.map((r) => {
    const o = asObject(r);
    return { bid: bidArg(o.bid), assignee: sheetNameArg(o.assignee) };
  });
}

function sheetStatusArg(x: unknown): '진행예정' | '진행중' | '완료' {
  if (x !== '진행예정' && x !== '진행중' && x !== '완료') throw new HttpError(400, 'bad_request');
  return x;
}

// boundaries.note의 상한(500)과 같다. 항상 있어야 하고(덮어쓰는 값이라 null 없음), 빈 문자열은 허용.
function noteArg(x: unknown): string {
  if (typeof x !== 'string' || x.length > 500) throw new HttpError(400, 'bad_request');
  return x;
}

// assignee·daily.name은 users.name 같은 길이 상한 없이 "문자열인지"만 본다 — 실존 여부(활성 조사자인지)는
// SQL의 is_surveyor가 가리고, 없거나 비활성이면 unknown_names에 모아 돌려준다(그 상태를 400으로 끊지 않는다).
function sheetAssigneeArg(x: unknown): string | null {
  if (x === null) return null;
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  return x;
}

function sheetNameArg(x: unknown): string {
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  return x;
}

type SheetRow = { bid: string; assignee: string | null; status: '진행예정' | '진행중' | '완료'; start: string | null; end: string | null; note: string };

function sheetRowArg(x: unknown): SheetRow {
  const o = asObject(x);
  return {
    bid: bidArg(o.bid),
    assignee: sheetAssigneeArg(o.assignee),
    status: sheetStatusArg(o.status),
    start: dateOrNullArg(o.start),
    end: dateOrNullArg(o.end),
    note: noteArg(o.note),
  };
}

// 행 개수 상한은 413(too_large)으로 — boundaryRowsArg와 같은 이유(db.ts의 CODES에 'too_large'가 없다).
function sheetRowsArg(x: unknown): SheetRow[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_SHEET_ROWS) throw new HttpError(413, 'too_large');
  return x.map(sheetRowArg);
}

type DailyEntry = { day: string; name: string; km: number };

function dailyEntryArg(x: unknown): DailyEntry {
  const o = asObject(x);
  return { day: requiredDateArg(o.day), name: sheetNameArg(o.name), km: nonNegativeFinite(o.km) };
}

function dailyEntriesArg(x: unknown): DailyEntry[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_SHEET_ROWS) throw new HttpError(413, 'too_large');
  return x.map(dailyEntryArg);
}

// users.name 길이 제약(1~20)과 같고, null 없음 — 자동 배분 확정은 항상 누군가를 배정한다(미배정은 없음).
function requiredNameArg(x: unknown): string {
  if (typeof x !== 'string' || x.length < 1 || x.length > 20) throw new HttpError(400, 'bad_request');
  return x;
}

type AssignItem = { bid: string; name: string; week?: number };

// week = 자동 배분 주차(선택, 1~999 — int 캐스트 오류가 500으로 새지 않게 상한을 둔다).
function assignItemArg(x: unknown): AssignItem {
  const o = asObject(x);
  const item: AssignItem = { bid: bidArg(o.bid), name: requiredNameArg(o.name) };
  if (o.week !== undefined) {
    if (typeof o.week !== 'number' || !Number.isInteger(o.week) || o.week < 1 || o.week > 999) throw new HttpError(400, 'bad_request');
    item.week = o.week;
  }
  return item;
}

const MAX_ASSIGN_ITEMS = 2000;

// 0개는 bad_request(배분할 게 없음), 2000개 넘으면 413(too_large) — boundaryRowsArg·sheetRowsArg와 같은
// 이유(db.ts의 CODES에 'too_large'가 없다).
function assignItemsArg(x: unknown): AssignItem[] {
  if (!Array.isArray(x) || x.length < 1) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_ASSIGN_ITEMS) throw new HttpError(413, 'too_large');
  const items = x.map(assignItemArg);
  const seen = new Set<string>();
  for (const it of items) {
    if (seen.has(it.bid)) throw new HttpError(400, 'bad_request');
    seen.add(it.bid);
  }
  return items;
}

// 'YYYYMMDD' — download_list(Task 22a)는 과거 날짜를 폭넓게 허용한다(validateDownloadDay, validateDay보다 넓음).
function downloadDayArg(x: unknown, now: Date): string {
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  validateDownloadDay(x, now);
  return x;
}

function weekdayArg(x: unknown): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 6) throw new HttpError(400, 'bad_request');
  return x;
}

function excludeWeekdaysArg(x: unknown): number[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  const days = x.map(weekdayArg);
  if (new Set(days).size !== days.length) throw new HttpError(400, 'bad_request');
  return days;
}

type AssignRange = { from: string; to: string };
type AssignPerson = { name: string; from: string; to: string; exclude_weekdays: number[]; ranges?: AssignRange[]; main_days?: string[]; pins?: string[] };

// 64차: 관리자가 지도·목록에서 그 사람에게 고정한 bid — 다음에 열 때 미리 채운다. 모양만(그 도시에 있는지는 화면이 본다), 중복 금지,
// items 상한(2000)을 넘으면 too_large. 사람끼리 겹치는지는 assignParamsArg가 본다.
function pinsArg(x: unknown): string[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_ASSIGN_ITEMS) throw new HttpError(413, 'too_large');
  const bids = x.map(bidArg);
  if (new Set(bids).size !== bids.length) throw new HttpError(400, 'bad_request');
  return bids;
}

// 48차: 사람마다 근무 구간 여러 개(중간에 비는 사람). 없으면 키도 없다(from~to 한 구간 = 옛 모양). 구간마다 from ≤ to,
// 그 사람 from~to 안. 50개 넘으면 too_large.
function rangesArg(x: unknown, from: string, to: string): AssignRange[] {
  if (!Array.isArray(x) || x.length < 1) throw new HttpError(400, 'bad_request');
  if (x.length > 50) throw new HttpError(413, 'too_large');
  return x.map((g) => {
    const o = asObject(g);
    const r = { from: requiredDateArg(o.from), to: requiredDateArg(o.to) };
    if (r.from > r.to || r.from < from || r.to > to) throw new HttpError(400, 'bad_request');
    return r;
  });
}

// 48차: 확정한 주차 계획([계획 보기] 주차별·일일). 주차마다 start·end, 사람마다 이월(m)·근무일·bid(clusterSweep 순서).
// 모양만 본다(bid가 그 도시에 있는지는 안 본다 — 화면이 없는 bid는 건너뛴다). 총 bid 수는 items 상한과 같은 2000.
type PlanWeek = { week: number; start: string; end: string; people: { name: string; carry_m: number; dates: string[]; bids: string[] }[] };
function weeksArg(x: unknown): PlanWeek[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > 200) throw new HttpError(413, 'too_large');
  let bids = 0;
  const out = x.map((w) => {
    const o = asObject(w);
    if (typeof o.week !== 'number' || !Number.isInteger(o.week) || o.week < 1 || o.week > 999 || !Array.isArray(o.people)) throw new HttpError(400, 'bad_request');
    const start = requiredDateArg(o.start);
    const end = requiredDateArg(o.end);
    if (start > end) throw new HttpError(400, 'bad_request');
    if (o.people.length > 200) throw new HttpError(413, 'too_large');
    const people = o.people.map((p) => {
      const q = asObject(p);
      if (typeof q.carry_m !== 'number' || !Number.isFinite(q.carry_m) || q.carry_m < 0 || !Array.isArray(q.dates) || !Array.isArray(q.bids)) {
        throw new HttpError(400, 'bad_request');
      }
      if (q.dates.length > 7) throw new HttpError(400, 'bad_request');
      bids += q.bids.length;
      if (bids > MAX_ASSIGN_ITEMS) throw new HttpError(413, 'too_large');
      const dates = q.dates.map(requiredDateArg);
      if (dates.some((d) => d < start || d > end)) throw new HttpError(400, 'bad_request'); // 리뷰 M9: 그 주 안의 날만
      return { name: requiredNameArg(q.name), carry_m: q.carry_m, dates, bids: q.bids.map(bidArg) };
    });
    if (new Set(people.map((p) => p.name)).size !== people.length) throw new HttpError(400, 'bad_request'); // 한 주에 같은 이름 두 번 금지
    return { week: o.week, start, end, people };
  });
  return out;
}

// 19차: 함께 배분에서 관리자가 고른 그 사람의 메인도로 날(다음에 열 때 미리 채움 · 골목길만 배분 때 그 날만 막음).
// 없으면 키 자체를 안 남긴다. 날짜 형식·중복·그 사람 from~to 안(리뷰 M1)을 보고, 366개 넘으면 too_large.
function mainDaysArg(x: unknown, from: string, to: string): string[] {
  if (!Array.isArray(x)) throw new HttpError(400, 'bad_request');
  if (x.length > 366) throw new HttpError(413, 'too_large');
  const days = x.map(requiredDateArg);
  if (new Set(days).size !== days.length || days.some((d) => d < from || d > to)) throw new HttpError(400, 'bad_request');
  return days;
}

function assignPersonArg(x: unknown): AssignPerson {
  const o = asObject(x);
  const from = requiredDateArg(o.from);
  const to = requiredDateArg(o.to);
  if (from > to) throw new HttpError(400, 'bad_request'); // 'YYYY-MM-DD' 문자열 비교 = 날짜 비교
  return {
    name: requiredNameArg(o.name), from, to, exclude_weekdays: excludeWeekdaysArg(o.exclude_weekdays),
    ...(o.ranges === undefined ? {} : { ranges: rangesArg(o.ranges, from, to) }),
    ...(o.main_days === undefined ? {} : { main_days: mainDaysArg(o.main_days, from, to) }),
    ...(o.pins === undefined ? {} : { pins: pinsArg(o.pins) }),
  };
}

// 다음 배분 화면의 기본값으로 그대로 저장될 값 — SQL은 object인지만 다시 본다(app_boundaries_upsert 등과
// 같은 이중 방어).
// mode: 'weeks'(주차별 자동 배분, 메인도로 4단계)면 그대로 저장 — 그 외 값은 버린다(옛 화면은 안 보냄).
function assignParamsArg(x: unknown): { mode?: 'weeks'; people: AssignPerson[]; weeks?: PlanWeek[]; schedule?: true; schedule_rev?: string } {
  const o = asObject(x);
  if (!Array.isArray(o.people)) throw new HttpError(400, 'bad_request');
  const people = o.people.map(assignPersonArg);
  const pinned = people.flatMap((p) => p.pins ?? []);
  if (pinned.length > MAX_ASSIGN_ITEMS) throw new HttpError(413, 'too_large');
  if (new Set(pinned).size !== pinned.length) throw new HttpError(400, 'bad_request'); // 64차: 한 bid는 한 사람에게만 고정
  return {
    ...(o.mode === 'weeks' ? { mode: 'weeks' as const } : {}), people,
    ...(o.weeks === undefined ? {} : { weeks: weeksArg(o.weeks) }), // 48차
    // 76차: 투입 계획표 기준으로 짠 배분 — 그 계획표 판(lib/workplan.js scheduleRev, CRC32 16진수 8자리)
    ...(o.schedule === undefined ? {} : scheduleParamArg(o.schedule, o.schedule_rev)),
  };
}

function scheduleParamArg(on: unknown, rev: unknown): { schedule: true; schedule_rev: string } {
  if (on !== true || typeof rev !== 'string' || !/^[0-9a-f]{8}$/.test(rev)) throw new HttpError(400, 'bad_request');
  return { schedule: true, schedule_rev: rev };
}

// 48차 리뷰 M1: 확정 계획(params.weeks)은 [계획 보기]만 쓴다 — 대시보드 응답(새로고침마다, 조사자 포함)에서는 빼고 has_plan만 남긴다.
// 원본은 assign_plan(관리자)이 같은 대시보드 함수로 다시 읽어 준다.
function stripPlans(out: unknown): unknown {
  if (!out || typeof out !== 'object') return out;
  const o = out as Record<string, unknown>;
  const strip = (p: unknown) => {
    if (!p || typeof p !== 'object' || !('weeks' in p)) return p;
    const { weeks: _w, ...rest } = p as Record<string, unknown>;
    return { ...rest, has_plan: true };
  };
  if ('assign_defaults' in o) o.assign_defaults = strip(o.assign_defaults);
  const la = o.last_assign as Record<string, unknown> | null | undefined;
  if (la && typeof la === 'object') o.last_assign = { ...la, main: strip(la.main), alley: strip(la.alley) };
  return o;
}

// 관리자 확인 — app_users는 관리자 전용(아니면 forbidden). 숨은 계정은 명단에 없다.
async function adminUsers(ctx: AppCtx): Promise<{ name: string; is_surveyor: boolean; active: boolean }[]> {
  return (await ctx.db.rpc<{ users: { name: string; is_surveyor: boolean; active: boolean }[] }>('app_users', { p_actor: ctx.name })).users;
}

// 149차 공지 게시판: 글 칸 검사(DB도 같은 한도로 다시 본다).
function noticeText(x: unknown, max: number, required: boolean): string {
  if (typeof x !== 'string' || x.length > max || (required && !x.trim())) throw new HttpError(400, 'bad_request');
  return x;
}
function noticeIdArg(x: unknown, allowNull: boolean): number | null {
  if (allowNull && (x === undefined || x === null)) return null;
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 1) throw new HttpError(400, 'bad_request');
  return x;
}
/** 155차: 그날 영상조사DB를 올린 이름들(제출 줄 「영상 완료」) — 마이그레이션 전이거나 실패하면 []. */
async function withVideo<T>(ctx: AppCtx, day: string, p: Promise<T>): Promise<T> {
  const [res, names] = await Promise.all([p, ctx.db.rpc<string[]>('video_uploads_on', { p_day: day }).catch(() => [])]);
  return res && typeof res === 'object' ? ({ ...(res as object), video_done: Array.isArray(names) ? names : [] } as T) : res;
}

/** 12-13: 응답 holidays = 이 도시 휴무(따로 정한 게 없으면 기본) + holidays_default·holidays_city(관리자 설정 칸용).
 * 마이그레이션 20261213000100 전이거나 실패하면 응답 그대로(기본 휴무). */
async function withCityHolidays(ctx: AppCtx, res: unknown): Promise<unknown> {
  const r = res as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof r.city_id !== 'number') return res;
  const h = await ctx.db.rpc<{ default: unknown; city: unknown }>('city_holidays', { p_city_id: r.city_id }).catch(() => null);
  if (!h || typeof h !== 'object') return res;
  return { ...r, holidays: h.city ?? h.default, holidays_default: h.default, holidays_city: h.city ?? null };
}

/** 12-17 도시별 투입 조사자(20261217001400): members = [{id, name, kind}], surveyors_all = 전원(예전 surveyors). 마이그레이션 전이면 그대로. */
async function withMembers(ctx: AppCtx, res: unknown): Promise<unknown> {
  const r = res as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof r.city_id !== 'number') return res;
  const members = await ctx.db.rpc<{ id: number; name: string; kind: string }[]>('city_members_of', { p_city_id: r.city_id }).catch(() => null);
  if (!Array.isArray(members)) return res;
  return { ...r, members, surveyors_all: r.surveyors ?? [] };
}

/** 12-17 「class="today" 이 요소도 도시별로」(20261217001500 city_day): 제출 줄 사람·제출·영상 완료를 그 도시 그 날 것만.
 * 사람 = 그날 이 도시에 올린 사람(GPSLog·rst로 정한 upload_city) + 현장 명단(없으면 마지막으로 이 도시에서 일한 사람·어디서도 안 한 사람).
 * 함수가 없으면(마이그레이션 전) 그대로. */
async function withCityDay(ctx: AppCtx, cityId: unknown, day: string, res: unknown): Promise<unknown> {
  const r = res as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof cityId !== 'number') return res;
  const cd = await ctx.db.rpc<{ surveyors: string[]; video_done: string[]; last_upload?: string | null }>('city_day', { p_city: cityId, p_day: day }).catch(() => null);
  if (!cd || !Array.isArray(cd.surveyors)) return res;
  const shown = new Set(cd.surveyors);
  const subs = Array.isArray(r.submissions) ? (r.submissions as { name: string }[]).filter((s) => shown.has(s.name)) : r.submissions;
  // 12-20: last_upload = 이 도시에 DB가 올라온 마지막 날(20261220000200 전이면 null) — 100% 도시 제출 줄이 그 날까지 보이게
  return { ...r, surveyors: cd.surveyors, submissions: subs, video_done: cd.video_done, last_upload: typeof cd.last_upload === 'string' ? cd.last_upload : null };
}

function memberKindArg(x: unknown): 'field' | 'video' {
  if (x !== 'field' && x !== 'video') throw new HttpError(400, 'bad_request');
  return x;
}

/** 대시보드·전체 응답에 붙이는 최신 공지 한 줄(새 글 표시) — 마이그레이션 전이거나 실패해도 화면은 그대로(null). */
async function withNotice<T>(ctx: AppCtx, p: Promise<T>): Promise<T> {
  const [res, latest] = await Promise.all([p, ctx.db.rpc('app_notice_latest', { p_actor: ctx.name }).catch(() => null)]);
  return res && typeof res === 'object' ? ({ ...(res as object), notice_latest: latest ?? null } as T) : res;
}

// 176차 egress: 브라우저가 etag(문자열, 처음엔 '')를 보내면 최종 응답 전체의 sha256을 붙이고, 같으면 내용 없이 {unchanged, etag}만.
// 지문은 공지·영상까지 붙인 최종 응답으로 — 응답 안의 어떤 값이 바뀌어도 다시 보낸다. etag를 안 보내면(옛 화면·다른 호출) 예전 그대로.
async function withEtag(res: unknown, etag: unknown): Promise<unknown> {
  if (typeof etag !== 'string') return res;
  const tag = await sha256Hex(JSON.stringify(res));
  return etag === tag ? { unchanged: true, etag: tag } : { ...(res as Record<string, unknown>), etag: tag };
}

function polygonsArg(x: unknown): boolean {
  return x === undefined ? true : boolArg(x);
}

/** 12-16 공지 첨부 목록 [{name(Drive 이름 n…_), label(원래 이름), size}] — 10개까지. 올리기는 asset_sessions(kind notice)가 먼저. */
function noticeFilesArg(x: unknown): { name: string; label: string; size: number }[] {
  if (!Array.isArray(x) || x.length > 10) throw new HttpError(400, 'bad_request');
  return x.map((f) => {
    const { name, label, size } = (f ?? {}) as Record<string, unknown>;
    if (typeof name !== 'string' || !NOTICE_RE.test(name) || typeof label !== 'string' || !label || label.length > 120
        || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new HttpError(400, 'bad_request');
    return { name, label, size };
  });
}

export const APP_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  iwizard_request(ctx, body) {
    const day = requiredDateArg(body.day);
    const videos = body.videos ?? []; // 177차: 영상조사DB 이름(그날 video_uploads)
    if (day > riyadhToday(ctx.now) || !Array.isArray(body.names) || !Array.isArray(videos)) throw new HttpError(400, 'bad_request');
    // 12-09 여러 날 한 번에(20261209000400): more = 앞선 날들 [{day, names, videos}] — day(가장 최근 날)가 차수, 한 폴더로 올린다
    const more = body.more ?? [];
    if (!Array.isArray(more) || more.length > 6) throw new HttpError(400, 'bad_request');
    const moreArg = more.map((m) => {
      if (!m || typeof m !== 'object' || !Array.isArray(m.names) || !Array.isArray(m.videos ?? [])) throw new HttpError(400, 'bad_request');
      const d = requiredDateArg(m.day);
      if (d >= day) throw new HttpError(400, 'bad_request');
      return { day: d, names: m.names.map(userNameArg), videos: (m.videos ?? []).map(userNameArg) };
    });
    const n = body.names.length + videos.length + moreArg.reduce((s, m) => s + m.names.length + m.videos.length, 0);
    if (n < 1 || n > 50) throw new HttpError(400, 'bad_request');
    const args: Record<string, unknown> = { p_actor: ctx.name, p_day: day, p_names: body.names.map(userNameArg), p_videos: videos.map(userNameArg) };
    if (moreArg.length) args.p_more = moreArg; // 없으면 안 보낸다(마이그레이션 전 DB와도 맞게)
    return ctx.db.rpc('app_iwizard_request', args);
  },
  // 169차 iWizard 작업 대기열(20261128000100_iwizard_jobs.sql): 회사 랩탑 실행기가 선점·단계 기록, 페이지가 그날 상태를 본다. 모두 관리자만(SQL이 본다).
  async iwizard_claim(ctx, body) {
    const w = body.worker_id;
    if (typeof w !== 'string' || !w.trim() || w.length > 100) throw new HttpError(400, 'bad_request');
    return { job: await ctx.db.rpc('app_iwizard_claim', { p_actor: ctx.name, p_worker: w.trim() }) };
  },
  async iwizard_update(ctx, body) {
    const { id, claim_token: token, stage, error, detail, log } = body;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'bad_request');
    if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(token)) throw new HttpError(400, 'bad_request');
    if (typeof stage !== 'string' || !['downloading', 'uploading', 'extracting', 'publishing', 'done', 'needs_review', 'failed'].includes(stage)) throw new HttpError(400, 'bad_request');
    if (error != null && typeof error !== 'string') throw new HttpError(400, 'bad_request');
    if (detail != null && typeof detail !== 'string') throw new HttpError(400, 'bad_request');
    if (log != null && typeof log !== 'string') throw new HttpError(400, 'bad_request');
    const full = body.full_log; // 12-16 실행기 v19: 끝날 때 iWizard 로그 창 전체(20261216000800)
    if (full != null && typeof full !== 'string') throw new HttpError(400, 'bad_request');
    // 170차: detail = 실패 때 iWizard 오류 창 글·로그 창 끝부분(설정 [실패 로그]). 없으면 안 보낸다(옛 함수와도 맞게).
    const args: Record<string, unknown> = { p_actor: ctx.name, p_id: id, p_token: token, p_stage: stage, p_error: error ?? null };
    if (detail != null) args.p_detail = detail.slice(0, 20000);
    if (log != null) args.p_log = log.slice(0, 20000); // 12-15 실행기 v14: 작업 중 로그(업로더 [iWizard 실시간 로그])
    if (full != null) args.p_full = full.slice(0, 500000); // 없으면 안 보낸다(옛 실행기·마이그레이션 전 DB와도 맞게)
    const end = await ctx.db.rpc<unknown>('app_iwizard_update', args);
    // 12-20: 끝난 단계면(20261220000300 — 전이면 {}) 로그를 Drive iWizard_로그에 응답 뒤 저장. 실행기에는 {}만(로그를 되돌려 보내지 않게)
    if (isIwizardEnd(end)) (ctx.defer ?? (() => {}))(saveIwizardLog(ctx.storage, ctx.db, end, ctx.now));
    return {};
  },
  // 12-15 실행기 v14: 살아 있음(요청을 기다리는 동안에도 — 지금 하는 일 state). 관리자만(SQL).
  iwizard_ping(ctx, body) {
    const { worker_id: w, state, version } = body;
    if (typeof w !== 'string' || !w.trim() || w.length > 100) throw new HttpError(400, 'bad_request');
    if (typeof state !== 'string' || state.length > 500) throw new HttpError(400, 'bad_request');
    if (typeof version !== 'number' || !Number.isSafeInteger(version)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_iwizard_ping', { p_actor: ctx.name, p_worker: w.trim(), p_state: state, p_version: version });
  },
  // 12-15 업로더 관리자 현황 카드: 그날 조사자별 제출·영상·계산·ETC 병합·iWizard 한 번에(관리자만 — SQL)
  admin_day(ctx, body) {
    const day = requiredDateArg(body.day);
    if (day > riyadhToday(ctx.now)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_admin_day', { p_actor: ctx.name, p_day: day });
  },
  // 12-15 업로더 [iWizard 실시간 로그]: 가장 최근 실행기 + 가장 최근 요청(작업 중 로그·실패 로그)
  iwizard_live(ctx) {
    return ctx.db.rpc('app_iwizard_live', { p_actor: ctx.name });
  },
  // 178차: 같은 날 조사DB·영상조사DB에 둘 다 있는 이름의 etc.db 병합을 러너(iwizard-etc.yml)에 맡긴다. 선점한 실행기만(SQL).
  // nonce = 실행기가 고른 uuid — 결과 자리(조사DB/iwizard_etc/{id}/{nonce})가 다시 선점한 같은 작업의 옛 결과와 섞이지 않게.
  async iwizard_etc_merge(ctx, body) {
    const { id, claim_token: token, nonce } = body;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'bad_request');
    for (const u of [token, nonce]) if (typeof u !== 'string' || !/^[0-9a-f-]{36}$/i.test(u)) throw new HttpError(400, 'bad_request');
    const r = await ctx.db.rpc<{ day: string; names: string[] }>('app_iwizard_overlap', { p_actor: ctx.name, p_id: id, p_token: token });
    if (!r.names.length) throw new HttpError(400, 'bad_request');
    if (!githubConfigured(ctx.env)) throw new HttpError(503, 'github_not_configured');
    await dispatchGithub(ctx.env, ctx.fetchFn, 'iwizard_etc', { job: id, day: r.day, names: r.names, nonce: (nonce as string).toLowerCase() });
    return { names: r.names };
  },
  // 170차 설정 [실패 로그]: 최근 days일(기본 30) 실패 — iWizard·계산·ETC 병합·통제정보·API 웹훅(관리자만)
  failure_log(ctx, body) {
    const days = body.days ?? 30;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_failure_log', { p_actor: ctx.name, p_days: days });
  },
  iwizard_jobs(ctx, body) {
    return ctx.db.rpc('app_iwizard_jobs', { p_actor: ctx.name, p_day: requiredDateArg(body.day) });
  },
  // 12-09 [N1 업로드] PAR(20261209000600) — 모두 관리자만(SQL). set = 저장, info = 설정 여부·시각, get = 원문(관리자 업로더가 iWizard에 넣는다)
  n1_par_set(ctx, body) {
    const url = body.url;
    if (typeof url !== 'string' || !url.trim() || url.length > 1000) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_n1_par_set', { p_actor: ctx.name, p_url: url.trim() });
  },
  n1_par_info(ctx) {
    return ctx.db.rpc('app_n1_par_info', { p_actor: ctx.name });
  },
  async n1_par_get(ctx) {
    return { url: await ctx.db.rpc('app_n1_par_get', { p_actor: ctx.name }) };
  },
  // 12-09 여러 날 한 번에: 그날 요청할 수 있는 이름 {day, names, videos} (20261209000300)
  iwizard_candidates(ctx, body) {
    const day = requiredDateArg(body.day);
    if (day > riyadhToday(ctx.now)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_iwizard_candidates', { p_actor: ctx.name, p_day: day });
  },
  // 180차: 대기·받는 중만 취소(20261203000100_iwizard_cancel.sql) — 업로드 시작 뒤면 409
  iwizard_cancel(ctx, body) {
    const id = body.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_iwizard_cancel', { p_actor: ctx.name, p_id: id });
  },
  async iwizard_preview(ctx, body) {
    const id = body.id;
    if (id != null && (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)) throw new HttpError(400, 'bad_request');
    return { job: await ctx.db.rpc('app_iwizard_preview', { p_actor: ctx.name, p_id: id ?? null }) };
  },
  me(ctx) {
    return ctx.db.rpc('app_me', { p_actor: ctx.name });
  },
  // 12차: polygons: false = 폴리곤 빼고(기본 true). 둘 다 poly_rev(그 도시 폴리곤 판 번호)를 같이 준다 — 브라우저는 이 값이
  // 보관본과 같으면 폴리곤 없이 받아 보관본을 붙이고, 다르면 폴리곤까지 다시 받는다(web/js/lib/polystore.js).
  // 17차: 판 번호는 DB가 들고 있다(20261106000100_poly_rev.sql — 폴리곤·bid가 바뀌면 트리거가 올림). 가벼운 호출은 폴리곤을 안 읽는다.
  // 마이그레이션(20261106000100)보다 Edge가 먼저 배포되면 새 함수가 없다 — 그때만 옛 함수로(폴리곤 포함, poly_rev 없음:
  // 브라우저 polystore는 rev 없는 응답을 폴리곤째 그대로 쓴다). 다른 오류는 그대로 낸다.
  async dashboard(ctx, body) {
    const args = { p_actor: ctx.name, p_city_id: cityIdArg(body.city_id), p_today: riyadhToday(ctx.now) };
    const polygons = polygonsArg(body.polygons);
    const res = await withVideo(ctx, args.p_today, withNotice(ctx, (async () => stripPlans(await orOld(ctx.db.rpc('app_dashboard_rev', { ...args, p_polygons: polygons }), () => ctx.db.rpc('app_dashboard', args))))()));
    const full = await withMembers(ctx, await withCityHolidays(ctx, res));
    return withEtag(await withCityDay(ctx, (full as { city_id?: unknown })?.city_id, args.p_today, full), body.etag);
  },
  // 12-17 [도시 설정] 「조사자 현황」(관리자 — SQL). id 없으면 추가. 돌려주는 값 = 그 도시 명단 전체.
  city_member_save(ctx, body) {
    const id = body.id ?? null;
    if (id !== null && (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)) throw new HttpError(400, 'bad_request');
    if (typeof body.name !== 'string') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_city_member_save', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_id: id, p_name: body.name, p_kind: memberKindArg(body.kind) });
  },
  city_member_delete(ctx, body) {
    const id = body.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_city_member_delete', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_id: id });
  },
  // 12-13 관리자: 도시 휴무 저장(value null = 기본 따르기). 모양 규칙은 settings_set 'holidays'와 같다.
  city_holidays_set(ctx, body) {
    const value = body.value === null ? null : holidaysArg(body.value);
    const cityId = cityIdArg(body.city_id);
    if (cityId === null) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_city_holidays_set', { p_actor: ctx.name, p_city_id: cityId, p_value: value });
  },
  // 48차 리뷰 M1: [계획 보기]가 열 때 받는다 — 그 도시 종류마다 마지막 미취소 run의 params.weeks(없으면 null). 관리자만.
  // SQL을 새로 두지 않고 대시보드 함수(폴리곤 없이)의 last_assign을 그대로 쓴다. kind를 주면 그 종류만.
  async assign_plan(ctx, body) {
    // 172차: 보기만 — 열람자도(관리자 포함)
    const me = await ctx.db.rpc<{ is_admin?: boolean; is_viewer?: boolean }>('app_me', { p_actor: ctx.name });
    if (me?.is_admin !== true && me?.is_viewer !== true) throw new HttpError(403, 'forbidden');
    const kind = body.kind === undefined ? null : body.kind;
    if (kind !== null && kind !== 'main' && kind !== 'alley') throw new HttpError(400, 'bad_request');
    const args = { p_actor: ctx.name, p_city_id: requiredCityId(body.city_id), p_today: riyadhToday(ctx.now) };
    const dash = await orOld(ctx.db.rpc<Record<string, unknown>>('app_dashboard_rev', { ...args, p_polygons: false }), () =>
      ctx.db.rpc<Record<string, unknown>>('app_dashboard', args));
    const la = (dash.last_assign ?? {}) as Record<string, { weeks?: unknown } | null>;
    const weeksOf = (k: 'main' | 'alley') => (Array.isArray(la[k]?.weeks) ? la[k]!.weeks : null);
    return kind ? { [kind]: weeksOf(kind) } : { main: weeksOf('main'), alley: weeksOf('alley') };
  },
  // 11차 A: [전체] 탭 — 모든 도시 KPI·바운더리(지도용) 한 번에. 활성 사용자 누구나(SQL이 app_me로 본다).
  // polygons: false = 폴리곤 빼고(60초 새로고침용, 기본 true). poly_rev = 모든 도시 판 번호를 묶은 값(17차: DB가 냄).
  async overview(ctx, body) {
    const polygons = polygonsArg(body.polygons);
    return await withNotice(ctx, orOld(ctx.db.rpc('app_overview_rev', { p_actor: ctx.name, p_polygons: polygons }), () =>
      ctx.db.rpc('app_overview', { p_actor: ctx.name, p_polygons: true }),
    ));
  },
  set_assignee(ctx, body) {
    return ctx.db.rpc('app_set_assignee', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_bid: bidArg(body.bid),
      p_name: nameOrNullArg(body.name),
    });
  },
  set_manual_done(ctx, body) {
    return ctx.db.rpc('app_set_manual_done', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_bid: bidArg(body.bid),
      p_done: boolArg(body.done),
      p_today: riyadhToday(ctx.now),
    });
  },
  set_status(ctx, body) {
    return ctx.db.rpc('app_set_status', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_bid: bidArg(body.bid),
      p_status: statusArg(body.status),
      p_today: riyadhToday(ctx.now),
    });
  },
  set_dates(ctx, body) {
    return ctx.db.rpc('app_set_dates', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_bid: bidArg(body.bid),
      p_which: whichArg(body.which),
      p_date: dateOrNullArg(body.date),
      // 178차: 완료일 칸을 비움(clear: true) = 자동 완료일도 숨김·완료면 진행중으로. ↺(되돌리기)는 clear 없이 = 자동 값으로.
      ...(body.clear === true ? { p_clear: true } : {}),
    });
  },
  users(ctx) {
    return ctx.db.rpc('app_users', { p_actor: ctx.name });
  },
  async user_save(ctx, body) {
    const pin = pinOrNullArg(body.pin);
    const name = userNameArg(body.name);
    return ctx.db.rpc('app_user_save', {
      p_actor: ctx.name,
      p_name: name,
      // 요청 필드명은 'admin' — Cloudflare WAF가 요청 바디에 "is_admin":false가 있으면 403으로 막는다(함수에
      // 닿기 전에 차단, CORS 헤더도 없음). 응답/SQL 쪽 is_admin은 그대로 — WAF는 요청 바디만 본다.
      p_is_admin: boolArg(body.admin),
      p_is_surveyor: boolArg(body.is_surveyor),
      p_active: boolArg(body.active),
      p_pin_entry: pin === null ? null : await makePinEntry(pin),
      // create: true = [추가] — 이미 있는 이름이면 덮어쓰지 않고 409 conflict(20261104000400_owner.sql).
      p_create_only: body.create === true,
      // 37차: field = 현장 조사자(조사자여야 함 — SQL이 본다). 없으면 null = 그대로(새 사람은 아님).
      p_is_field: body.field === undefined ? null : boolArg(body.field),
      // 171차: viewer = 열람자(관리자면 SQL이 끈다). 없으면 null = 그대로 — 안 보낼 땐 키도 빼서 옛 SQL과도 맞게.
      ...(body.viewer === undefined ? {} : { p_is_viewer: boolArg(body.viewer) }),
    }).catch(async (e) => {
      // 23차: [추가]가 숨은 계정 규칙(bad_request)에 걸렸는데 그 이름이 시트 이름표면 그렇게 알려 준다(숨은 진짜 계정은 그대로 400).
      if (e instanceof HttpError && e.code === 'bad_request' && body.create === true
          && await ctx.db.rpc<boolean>('app_is_placeholder', { p_actor: ctx.name, p_name: name })) {
        throw new HttpError(409, 'placeholder_name');
      }
      throw e;
    });
  },
  async user_set_pin(ctx, body) {
    return ctx.db.rpc('app_user_set_pin', {
      p_actor: ctx.name,
      p_name: userNameArg(body.name),
      p_pin_entry: await makePinEntry(pinArg(body.pin)),
    });
  },
  settings_set(ctx, body) {
    const key = settingsKeyArg(body.key);
    return ctx.db.rpc('app_settings_set', { p_actor: ctx.name, p_key: key, p_value: SETTINGS_VALUE[key](body.value) });
  },
  // 6차 B: 지도 스타일·구글 키 — 로그인한 사용자 누구나(SQL app_me).
  map_settings(ctx) {
    return ctx.db.rpc('app_map_settings', { p_actor: ctx.name });
  },
  // 45차: 관리자 — 지금 화면을 이 도시 기본 위치로(한 도시 키만 바꾼다). 돌려주는 값 = 모든 도시 map_centers.
  map_center_set(ctx, body) {
    return ctx.db.rpc('app_map_center_set', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_value: mapCenterArg(body.center) });
  },
  // 56차: 관리자 — 가져오기의 연장 칸 고르기(전체·RK4·골목길·단위)를 도시마다 기억. len_map = 그 도시 {alley?, main?}.
  len_map(ctx, body) {
    return ctx.db.rpc('app_len_map', { p_actor: ctx.name, p_city: requiredCityId(body.city_id) });
  },
  len_map_set(ctx, body) {
    if (body.kind !== 'alley' && body.kind !== 'main') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_len_map_set', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_kind: body.kind, p_map: lenMapArg(body.map, body.kind) });
  },
  // 49차: 관리자 — 이 도시 지도에서 위에 그릴 것('boundary' | 'link'). 돌려주는 값 = 모든 도시 map_order.
  map_order_set(ctx, body) {
    if (body.top !== 'boundary' && body.top !== 'link') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_map_order_set', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_top: body.top });
  },
  // 58차: 관리자 — 이 도시 바운더리 선 색·굵기(null = 지우기). 돌려주는 값 = 모든 도시 map_stroke.
  map_stroke_set(ctx, body) {
    return ctx.db.rpc('app_map_stroke_set', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_value: mapStrokeArg(body.stroke) });
  },
  // 45차 지도 [일일 현황]: 그날까지 센 링크(done)·그날 센 링크(on) — 누구나, 도시마다. 둘 다 차이 압축(deltas).
  // 58차: only_on: true면 on만(화면은 그날 끝난 링크만 그린다 — 응답 크기). 없으면 예전 그대로(옛 화면 호환).
  async map_daily_links(ctx, body) {
    const city = requiredCityId(body.city_id);
    const day = pastDayArg(body.day, ctx.now);
    if (body.only_on !== undefined && typeof body.only_on !== 'boolean') throw new HttpError(400, 'bad_request');
    const r = await ctx.db.rpc<{ done: number[]; on: number[] }>('app_map_daily_links', { p_actor: ctx.name, p_city: city, p_day: day });
    return body.only_on ? { day, on: deltas(r.on) } : { day, done: deltas(r.done), on: deltas(r.on) };
  },
  async city_create(ctx, body) {
    const name = cityNameArg(body.name);
    const result = await ctx.db.rpc('app_city_create', { p_actor: ctx.name, p_name: name });
    // SQL 뒤 Drive 폴더 넷 — 이미 있으면 그대로(ensurePath). 실패하면 500, [이어서 하기]가 같은 이름으로 재시도.
    // 바운더리 폴더를 먼저 — 그 밑 txt와 링크 폴더는 그 뒤 같이(공유하는 상위는 이미 있어 동명 폴더가 안 생긴다).
    // KSA 도로망 폴더는 링크 폴더 밑이라 그 뒤에.
    await ctx.storage.ensurePath(boundaryDir(name));
    await Promise.all([
      ctx.storage.ensurePath([...boundaryDir(name), 'txt']),
      ctx.storage.ensurePath(networkDir(name)).then(() => ctx.storage.ensurePath(networkKsaDir(name))),
    ]);
    return result;
  },
  city_rename: cityRename,
  city_delete: cityDelete,
  async boundaries_upsert(ctx, body) {
    const city = requiredCityId(body.city_id);
    let rows = boundaryRowsArg(body.rows);
    if (body.keep_sheet_length !== undefined && typeof body.keep_sheet_length !== 'boolean') throw new HttpError(400, 'bad_request');
    // 7차: 시트로 만든 도시(sheet_only = 계산 제외)에도 나중에 폴리곤을 넣는다. 이미 있는 bid는 시트 연장이 이긴다 —
    // keep_sheet_length: false일 때만 SHP 연장으로 덮는다. 상태·조사자·날짜·비고는 app_boundaries_upsert가 원래 안 건드린다.
    // ponytail: 읽기 뒤 저장 사이 경쟁은 막지 않음(관리자 한 명, 내부용). SQL에서 막으려면 app_boundaries_upsert 재정의.
    if (body.keep_sheet_length !== false) {
      const so = await ctx.db.rpc<number[]>('sheet_only_city_ids', {});
      if ((so ?? []).includes(city)) {
        // 폴리곤 없이 bid·연장만 주는 함수(러너용) — app_dashboard는 폴리곤까지 실어 무겁다.
        const stored = await ctx.db.rpc<{ bid: string; length_m: number }[]>('compute_city_boundaries', { p_city: city });
        const len = new Map((stored ?? []).map((b) => [b.bid, b.length_m]));
        // 51차: 연장이 시트 값이면 SHP에서 나눈 RK4는 출처가 달라 버린다(null — 화면은 엔진 값으로). 56차: 골목·출처도 같은 이유로 null.
        rows = rows.map((r) => (len.has(r.bid) ? { ...r, length_m: len.get(r.bid)!, rk4_length_m: null, alley_length_m: null, length_src: null } : r));
      }
    }
    return ctx.db.rpc('app_boundaries_upsert', { p_actor: ctx.name, p_city: city, p_rows: rows });
  },
  // 24차 "새 바운더리만 추가": 이미 있는 bid(대소문자 무시)는 안 건드리고 없는 것만 넣는다(시트 연장 덮기도 해당 없음 — 새 행뿐).
  // boundaries_upsert의 플래그가 아니라 따로 이름인 이유: 옛 Edge는 모르는 플래그를 무시하고 고치기 경로로 가지만, 모르는
  // action은 400이라 화면이 아무것도 안 바꾸고 "서버를 먼저 배포" 안내를 띄운다. 빈 rows = 화면이 올리기 전에 부르는 확인용.
  boundaries_add_only(ctx, body) {
    return ctx.db.rpc('app_boundaries_insert_new', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_rows: boundaryRowsArg(body.rows) });
  },
  // 56차 수정 1(I2): [추가]에서 같은 ID 기존 바운더리의 연장만 SHP 속성 값으로(폴리곤·진행 그대로). 빈 rows = 화면의 서버 판 확인용.
  boundaries_attr_length(ctx, body) {
    return ctx.db.rpc('app_boundaries_attr_length', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_rows: attrLengthRowsArg(body.rows) });
  },
  // 44차 [덮어쓰기]: 새 묶음을 쌓고(boundaries_stage, 묶음마다) 한 번에 확정(boundaries_overwrite — 그 도시·그 종류 바운더리와
  // 진행 기록을 지우고 새 묶음을 넣는 한 트랜잭션, 20261108000200_import_overwrite.sql). 빈 rows = 화면의 서버 판 확인용.
  boundaries_stage(ctx, body) {
    return ctx.db.rpc('app_boundaries_stage', {
      p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_kind: overwriteKindArg(body.kind), p_token: tokenArg(body.token),
      p_part: partArg(body.part, 0), p_rows: boundaryRowsArg(body.rows),
    });
  },
  // keep = 이번에 올린 그 종류 새 파일 이름. 확정 전에 새 .shp가 Drive에 다 있는지 보고(409 new_missing) 그때의 옛 파일 id를 재,
  // SQL 확정 뒤 그 기록에 남긴다(app_overwrite_set_old — 휴지통은 그 id만, 리뷰 I1). 같은 token 다시 = 처음 결과(replay, 목록도 그대로).
  async boundaries_overwrite(ctx, body) {
    if (typeof body.confirm !== 'string') throw new HttpError(400, 'bad_request');
    const city = requiredCityId(body.city_id);
    const kind = overwriteKindArg(body.kind);
    const token = tokenArg(body.token);
    const parts = partArg(body.parts, 1);
    const keep = keepArg(body.keep);
    const { name } = await ctx.db.rpc<{ name: string }>('app_city_name', { p_actor: ctx.name, p_city: city });
    // 리뷰 m-R3: 이미 확정(목록까지)한 token이면 Drive를 보지 않고 첫 결과 그대로
    const done = await ctx.db.rpc<Record<string, unknown> | null>('app_overwrite_done', { p_actor: ctx.name, p_city: city, p_kind: kind, p_token: token });
    if (done?.old_set === true) {
      const { old_set: _done, ...replay } = done;
      return replay;
    }
    const old = await overwriteOldFiles(ctx.storage, name, kind, keep);
    const out = await ctx.db.rpc<Record<string, unknown>>('app_boundaries_overwrite', {
      p_actor: ctx.name, p_city: city, p_kind: kind, p_token: token, p_parts: parts, p_confirm: body.confirm.normalize('NFC'),
    });
    if (out.old_set !== true) await ctx.db.rpc('app_overwrite_set_old', { p_actor: ctx.name, p_city: city, p_kind: kind, p_token: token, p_files: old });
    const { old_set: _set, ...result } = out;
    return result;
  },
  // 44차 링크 [덮어쓰기] 확정(새 링크 SHP를 다 올린 뒤) — 옛 파일 목록을 남긴다. 휴지통은 import_trash_old kind 'link' + 이 token.
  link_overwrite(ctx, body) {
    return linkOverwrite(ctx.storage, ctx.db, ctx.name, body, tokenArg(body.token));
  },
  // 63차 리뷰: 옛 링크 기준(링크망이 바뀐 뒤) 메인 링크 묶음 수 → {link_stale} — 가져오기가 끝날 때 결과 안내용(관리자).
  link_stale(ctx, body) {
    return ctx.db.rpc('app_link_stale', { p_actor: ctx.name, p_city: requiredCityId(body.city_id) });
  },
  // 44차: 확정한 덮어쓰기의 옛 Drive 파일 → 휴지통(그 token이 최신 확정일 때만, 아니면 409 superseded)
  import_trash_old(ctx, body) {
    return importTrashOld(ctx.storage, ctx.db, ctx.name, body, tokenArg(body.token));
  },
  boundaries_delete(ctx, body) {
    return ctx.db.rpc('app_boundaries_delete', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_bids: bidsArg(body.bids),
    });
  },
  city_set_total(ctx, body) {
    const totalM = totalMOrNullArg(body.total_m);
    return ctx.db.rpc('app_city_set_total', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_total_m: totalM,
      p_src: totalM === null ? null : citySrcArg(body.src),
      p_locals: localsArg(body.locals),
    });
  },
  city_set_main_road_k(ctx, body) {
    return ctx.db.rpc('app_city_set_main_road_k', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_road_k: roadKArg(body.road_k),
    });
  },
  asset_sessions(ctx, body) {
    return assetSessions(ctx.storage, ctx.db, uploadRules, ctx.name, body, ctx.origin, riyadhToday(ctx.now));
  },
  network_ksa_finish(ctx, body) {
    return networkKsaFinish(ctx.storage, ctx.db, ctx.name, body);
  },
  network_ksa_status(ctx, body) {
    return networkKsaStatus(ctx.db, ctx.name, body);
  },
  link_files(ctx, body) {
    return linkFiles(ctx.storage, ctx.db, ctx.name, body);
  },
  // 29차: [도시 설정] 링크 경량 파일 있음/낡음/없음(관리자만)
  link_compact_status(ctx, body) {
    return linkCompactStatus(ctx.storage, ctx.db, ctx.name, body);
  },
  // 33차: 가져오기 대화상자의 항목별 "지금 Drive에 있음"(관리자만, 읽기만)
  import_files(ctx, body) {
    return importFiles(ctx.storage, ctx.db, ctx.name, body);
  },
  txt_files(ctx, body) {
    return txtFiles(ctx.storage, ctx.db, ctx.name, body);
  },
  // 81차: 메인도로 폴더 SHP 묶음 목록(링크 묶음 [내려받기] = 링크 SHP)
  main_files(ctx, body) {
    return mainFiles(ctx.storage, ctx.db, ctx.name, body);
  },
  asset_get(ctx, body) {
    return assetGet(ctx.storage, ctx.db, ctx.name, body);
  },
  // 52차: 다시 계산이 txt 여러 개를 한 번에(txt_files와 같은 목록의 id로 읽는다)
  txt_texts(ctx, body) {
    return txtTexts(ctx.storage, ctx.db, ctx.name, body);
  },
  // 9차: 업로더 exe — 정보·내려받기는 로그인한 누구나(올리기는 asset_sessions kind 'installer', 관리자만).
  installer_info(ctx) {
    return installerInfo(ctx.storage);
  },
  installer_get(ctx) {
    return installerGet(ctx.storage);
  },
  // 14차: [설정] → Drive 폴더(관리자만) — 다섯 폴더의 자리 + [시스템 폴더 만들기].
  drive_folders(ctx) {
    return driveFolders(ctx.storage, ctx.db, ctx.name);
  },
  drive_folders_make_system(ctx) {
    return driveFoldersMakeSystem(ctx.storage, ctx.db, ctx.name);
  },
  // 6차 D: [시트에서 도시 만들기] — 시트 읽기(관리자만, TS에서 확인)와 폴리곤 없는 바운더리 저장(SQL이 sheet_only로).
  sheet_tabs: sheetTabs,
  sheet_values: sheetValues,
  assign_instruct: assignInstruct, // 12-18 배분 지시 글 → 조건(Claude, 관리자만)
  // 시트로만 만든 도시 id들 — 로그인한 사람 누구나(화면의 지도 카드 문구). app_dashboard는 다른 브랜치가 다시 정의해 따로 둔다.
  sheet_only_cities(ctx) {
    return ctx.db.rpc('sheet_only_city_ids', {});
  },
  sheet_city_users: sheetCityUsers,
  sheet_city_inactive(ctx, body) {
    return ctx.db.rpc('app_sheet_city_inactive', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_rows: inactiveRowsArg(body.rows),
      p_daily: dailyEntriesArg(body.daily),
    });
  },
  sheet_city_boundaries(ctx, body) {
    return ctx.db.rpc('app_sheet_city_boundaries', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_rows: sheetCityRowsArg(body.rows),
    });
  },
  sheet_import(ctx, body) {
    return ctx.db.rpc('app_sheet_import', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_rows: sheetRowsArg(body.rows),
      p_daily: dailyEntriesArg(body.daily),
    });
  },
  assign_apply(ctx, body) {
    return ctx.db.rpc('app_assign_apply', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_items: assignItemsArg(body.items),
      p_params: assignParamsArg(body.params),
    });
  },
  // 97차: 도시 탭 [조사DB 올리기] — 그 조사자가 오늘(리야드) 이 도시로 올린다고 적는다(complete가 이 도시 _link.dat md5를 쓴다).
  // name = 관리자가 대신 고른 조사자(없으면 본인). 권한·대상 검사는 SQL(app_upload_city).
  async upload_city(ctx, body) {
    const name = body.name === undefined ? ctx.name : (nameOrNullArg(body.name) ?? ctx.name);
    await ctx.db.rpc('app_upload_city', { p_actor: ctx.name, p_name: name, p_city: requiredCityId(body.city_id), p_day: riyadhToday(ctx.now) });
    return { ok: true };
  },
  // 기록 뒤 전원 제출이면 계산 요청 — afterSubmission은 던지지 않는다(응답은 기록 결과 그대로).
  async skip_today(ctx) {
    const today = riyadhToday(ctx.now);
    const out = await ctx.db.rpc('app_skip_today', { p_actor: ctx.name, p_today: today });
    await afterSubmission(ctx.db, ctx.env, ctx.fetchFn, ctx.log, today);
    return out;
  },
  // 26차: 관리자가 고른 조사자 대신 [오늘 조사 없음]. 관리자·대상(숨지 않은 활성 조사자) 검사는 여기, 그날 완료면 conflict는
  // 조사자 본인 경로와 같은 app_skip_today가 본다 — 대상이 아니면 403. 'req' 감사 줄 + 대상 이름 한 줄.
  async skip_today_for(ctx, body) {
    const name = nameOrNullArg(body.name);
    if (name === null) throw new HttpError(400, 'bad_request');
    // app_users = 관리자 전용(아니면 forbidden) + 숨은 계정 뺀 명단 — 숨은 활성 조사자도 대신 못 하게(리뷰 I1).
    const { users } = await ctx.db.rpc<{ users: { name: string; is_surveyor: boolean; active: boolean }[] }>('app_users', { p_actor: ctx.name });
    if (!users.some((u) => u.name === name && u.active && u.is_surveyor)) throw new HttpError(403, 'forbidden');
    const today = riyadhToday(ctx.now);
    const out = await ctx.db.rpc('app_skip_today', { p_actor: name, p_today: today });
    ctx.log('admin', 'skip_today_for', name);
    await afterSubmission(ctx.db, ctx.env, ctx.fetchFn, ctx.log, today);
    return out;
  },
  // 48차 리뷰 I3: 관리자가 대신 '없음'을 지운다(skip_today_for를 잘못 눌렀을 때). 대상 검사는 skip_today_for와 같고, '없음' 행만 지운다
  // ('완료'는 그대로 — removed 0). day = 'YYYY-MM-DD'(화면은 오늘). 감사 줄 + 대상 이름.
  async day_unskip_for(ctx, body) {
    const name = nameOrNullArg(body.name);
    if (name === null) throw new HttpError(400, 'bad_request');
    const day = requiredDateArg(body.day);
    const users = await adminUsers(ctx);
    if (!users.some((u) => u.name === name && u.active && u.is_surveyor)) throw new HttpError(403, 'forbidden');
    const removed = await ctx.db.rpc<number>('upload_unskip', { p_name: name, p_day: day });
    ctx.log('admin', 'day_unskip_for', name);
    return { removed };
  },
  // 관리자 [다시 계산]. 권한·7일 창은 SQL. 보내기 실패면 run은 failed로 닫히고 502. GitHub 설정 전이면 run을
  // 만들지 않고 503(화면: "GitHub 연결 전이라 계산을 요청할 수 없습니다") — 권한 검사보다 앞이라 조사자도 503(내부용).
  async compute_request(ctx, body) {
    const day = requiredDateArg(body.day);
    if (!githubConfigured(ctx.env)) {
      ctx.log('compute', 'github_not_configured');
      throw new HttpError(503, 'github_not_configured');
    }
    const { run_id } = await ctx.db.rpc<{ run_id: number }>('app_compute_request', { p_actor: ctx.name, p_day: day });
    await sendRun(ctx.db, ctx.env, ctx.fetchFn, { day, reason: 'manual', run_id });
    return { run_id };
  },
  city_set_main_calc(ctx, body) {
    if (body.mode !== 'rst' && body.mode !== 'gps') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_city_set_main_calc', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_mode: body.mode });
  },
  assign_undo(ctx, body) {
    return ctx.db.rpc('app_assign_undo', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_run: body.run_id == null ? null : requiredCityId(body.run_id), // 양의 정수 검사 재사용
    });
  },
  // kind 'main'이면 메인도로 조사기간, 없거나 'alley'면 도시(골목길) 조사기간.
  city_set_period(ctx, body) {
    if (body.kind !== undefined && body.kind !== 'alley' && body.kind !== 'main') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc(body.kind === 'main' ? 'app_city_set_main_period' : 'app_city_set_period', {
      p_actor: ctx.name,
      p_city: requiredCityId(body.city_id),
      p_from: dateOrNullArg(body.from),
      p_to: dateOrNullArg(body.to),
    });
  },
  // 11차 B: [시트 업로드] — 앱 값을 도시의 기존 시트 탭에 덮어쓰기(관리자). apply 없으면 미리 보기.
  sheet_upload(ctx, body) {
    return sheetUpload(ctx, requiredCityId(body.city_id), body, riyadhToday(ctx.now));
  },
  city_sheet_tab(ctx, body) {
    return ctx.db.rpc('app_city_sheet_tab', { p_actor: ctx.name, p_city: requiredCityId(body.city_id) });
  },
  // tab null = 연결 해제
  city_set_sheet_tab(ctx, body) {
    return ctx.db.rpc('app_city_set_sheet_tab', {
      p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_tab: body.tab === null ? null : tabArg(body.tab),
    });
  },
  // 174차 영상조사 관리시트 주소(관리자) — sheet_id·gid 둘 다 null = 끊기
  city_video_sheet(ctx, body) {
    return ctx.db.rpc('app_city_video_sheet', { p_actor: ctx.name, p_city: requiredCityId(body.city_id) });
  },
  city_set_video_sheet(ctx, body) {
    const off = body.sheet_id === null && body.gid === null;
    if (!off && !(typeof body.sheet_id === 'string' && Number.isInteger(body.gid) && (body.gid as number) >= 0)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_city_set_video_sheet', {
      p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_sheet_id: off ? null : sheetIdArg(body.sheet_id), p_gid: off ? null : body.gid,
    });
  },
  // 182차 [시트에서 다시 읽기](관리자) — 영상조사DB 업로드를 기다리지 않고 그 도시 시트를 지금 반영. 주소 읽기 RPC가 관리자 확인도 한다.
  async city_video_sheet_sync(ctx, body) {
    const city = requiredCityId(body.city_id);
    const cur = await ctx.db.rpc<{ sheet_id: string | null; gid: number | null }>('app_city_video_sheet', { p_actor: ctx.name, p_city: city });
    if (!cur?.sheet_id || cur.gid == null) throw new HttpError(409, 'no_video_sheet');
    return syncVideoSheet(ctx, { city_id: city, sheet_id: cur.sheet_id, gid: cur.gid });
  },
  sheet_id_set(ctx, body) {
    if (typeof body.sheet_id !== 'string') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_sheet_id_set', { p_actor: ctx.name, p_value: body.sheet_id.trim() });
  },
  // 대시보드의 14일 밖 지난 날 일일 완료 현황(활성 사용자 누구나). 미래 날은 400.
  daily_done_for(ctx, body) {
    const day = requiredDateArg(body.day);
    if (day > riyadhToday(ctx.now)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_daily_done_for', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_day: day });
  },
  // 101차: 조사자별 진행 현황 표 — 그 날 기준 바운더리별 누적 완료 연장(활성 사용자 누구나). 미래 날은 400.
  progress_as_of(ctx, body) {
    const day = requiredDateArg(body.day);
    if (day > riyadhToday(ctx.now)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_progress_as_of', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_day: day });
  },
  // 101차: 오늘 제출 줄 날짜 바꾸기 — 그 날 제출·계획 없음(활성 사용자 누구나). 미래 날은 400.
  submissions_for(ctx, body) {
    const day = requiredDateArg(body.day);
    if (day > riyadhToday(ctx.now)) throw new HttpError(400, 'bad_request');
    const res = withVideo(ctx, day, ctx.db.rpc('app_submissions_for', { p_actor: ctx.name, p_day: day }));
    // 12-17: city_id를 주면 그 도시 그 날 사람(surveyors)·제출·영상만(대시보드 제출 줄과 같은 규칙)
    return body.city_id == null ? res : res.then(async (r) => withCityDay(ctx, requiredCityId(body.city_id), day, r));
  },
  // 12-17 업로더 영상조사DB [도시] 고르기 — 활성 사용자 누구나
  async cities(ctx) {
    await ctx.db.rpc('app_me', { p_actor: ctx.name });
    return { cities: await ctx.db.rpc('city_list', {}) };
  },
  // 65차: 일일 조사 연장 그래프 — from..to(≤ 366일) 날마다 조사자 합. city_id 하나 또는 all:true(모든 도시). 활성 사용자 누구나.
  daily_totals(ctx, body) {
    const from = requiredDateArg(body.from);
    const to = requiredDateArg(body.to);
    if (from > to || (Date.parse(to) - Date.parse(from)) / 86_400_000 > 365) throw new HttpError(400, 'bad_request');
    if ((body.all === true) === (body.city_id !== undefined)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_daily_totals', {
      p_actor: ctx.name, p_city: body.all === true ? null : requiredCityId(body.city_id), p_from: from, p_to: to,
    });
  },
  // 71차: 계획 그래프 — 도시 계획표 통째로 바꾸기(관리자). rows = [{day, plan_m}] ≤ 1000줄, 날짜 겹치면 400, [] = 지우기.
  plan_set(ctx, body) {
    if (!Array.isArray(body.rows) || body.rows.length > 1000) throw new HttpError(400, 'bad_request');
    const seen = new Set<string>();
    const rows = body.rows.map((x) => {
      const o = asObject(x);
      const day = requiredDateArg(o.day);
      const m = o.plan_m;
      const ok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e8;
      if (seen.has(day) || !ok(m)) throw new HttpError(400, 'bad_request');
      // 80차: 메인도로·골목길 몫(N1 누적 계획표) — 둘 다 있거나 둘 다 없다
      if ((o.main_m === undefined) !== (o.alley_m === undefined) || (o.main_m !== undefined && (!ok(o.main_m) || !ok(o.alley_m)))) throw new HttpError(400, 'bad_request');
      seen.add(day);
      return o.main_m === undefined ? { day, plan_m: m } : { day, plan_m: m, main_m: o.main_m, alley_m: o.alley_m };
    });
    return ctx.db.rpc('app_plan_set', { p_actor: ctx.name, p_city: requiredCityId(body.city_id), p_rows: rows });
  },
  // 71차: 계획 [{day, plan_m}] — city_id 하나 또는 all:true(날마다 모든 도시 합). 활성 사용자 누구나.
  plan_get(ctx, body) {
    if ((body.all === true) === (body.city_id !== undefined)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_plan_get', { p_actor: ctx.name, p_city: body.all === true ? null : requiredCityId(body.city_id) });
  },
  // 76차: 투입 계획표(사람 × 날 = 메인도로|골목길) — 통째로 바꾸기(관리자, 원본은 Drive에) · 읽기(활성 사용자 누구나).
  work_schedule_set(ctx, body) {
    return workScheduleSet(ctx.storage, ctx.db, ctx.name, body, ctx.now, ctx.log);
  },
  work_schedule_get(ctx, body) {
    return ctx.db.rpc('app_work_schedule_get', { p_actor: ctx.name, p_city: requiredCityId(body.city_id) });
  },
  download_list(ctx, body) {
    return downloadList(ctx.storage, ctx.db, ctx.name, downloadDayArg(body.day, ctx.now), body.video === true);
  },
  // 169차: 그날 iWizard SHP 결과 목록 + Drive 접근 토큰(관리자만) — 관리 페이지 [조사 SHP 내려받기]
  shp_list(ctx, body) {
    return shpList(ctx.storage, ctx.db, ctx.name, downloadDayArg(body.day, ctx.now));
  },
  // 94차: 오늘(리야드) 투입 계획표에 칸이 없는 조사자 이름들 — 오늘 제출 줄이 '계획 없음'(= 조사 없음)으로 보이고 'n명 남음'에서 뺀다.
  no_plan_today(ctx) {
    return ctx.db.rpc('app_no_plan', { p_actor: ctx.name, p_day: riyadhToday(ctx.now) });
  },
  // 149차 공지 게시판: 목록·최신 한 줄(활성 사용자 — 업로더 알림도 이것) · 쓰기·고치기·지우기(관리자, SQL이 본다).
  notices(ctx) {
    return ctx.db.rpc('app_notices', { p_actor: ctx.name });
  },
  notice_latest(ctx) {
    return ctx.db.rpc('app_notice_latest', { p_actor: ctx.name });
  },
  // 12-08 iWizard 완료 알림(20261208000100_iwizard_notify.sql): 받을 사람 지정(관리자) · 업로더가 10분마다 묻기(지정된 사람만 값)
  iwizard_notify_get(ctx) {
    return ctx.db.rpc('app_iwizard_notify_get', { p_actor: ctx.name });
  },
  iwizard_notify_set(ctx, body) {
    if (!Array.isArray(body.names) || body.names.length > 200) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_iwizard_notify_set', { p_actor: ctx.name, p_names: body.names.map(userNameArg) });
  },
  iwizard_done_latest(ctx) {
    return ctx.db.rpc('app_iwizard_done_latest', { p_actor: ctx.name });
  },
  // 12-15 업로더 [현황] 탭 볼 사람(20261215000300_status_tab.sql): 웹 [설정]에서 지정(관리자) · 업로더가 묻기(누구나 — 자기 것만)
  status_tab_get(ctx) {
    return ctx.db.rpc('app_status_tab_get', { p_actor: ctx.name });
  },
  status_tab_set(ctx, body) {
    if (!Array.isArray(body.names) || body.names.length > 200) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_status_tab_set', { p_actor: ctx.name, p_names: body.names.map(userNameArg) });
  },
  status_tab_mine(ctx) {
    return ctx.db.rpc('app_status_tab_mine', { p_actor: ctx.name });
  },
  notice_save(ctx, body) {
    return ctx.db.rpc('app_notice_save', {
      p_actor: ctx.name,
      p_id: noticeIdArg(body.id, true),
      p_category: noticeText(body.category ?? '일반', 30, true),
      p_title: noticeText(body.title, 200, true),
      p_body: noticeText(body.body ?? '', 20000, false),
      p_pinned: body.pinned === undefined ? false : boolArg(body.pinned),
      ...(body.files !== undefined ? { p_files: noticeFilesArg(body.files) } : {}), // 12-16 첨부 — 없으면 그대로 둔다
    });
  },
  // 12-16 공지 첨부 받기(로그인한 누구나) — 사진은 화면에 바로, 나머지는 내려받기
  notice_file_get(ctx, body) {
    return noticeFileGet(ctx.storage, ctx.db, ctx.name, body);
  },
  notice_delete(ctx, body) {
    return ctx.db.rpc('app_notice_delete', { p_actor: ctx.name, p_id: noticeIdArg(body.id, false) });
  },
};
