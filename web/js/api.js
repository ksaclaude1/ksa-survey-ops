// 함수 호출 하나: POST {action, ...body}, Bearer 토큰. 오류는 ApiError {code, status} 하나로 모은다
// (네트워크 실패 = 'offline', 시간 초과 = 'timeout', 둘 다 status 0). 재시도는 하지 않는다 — 쓰기가 두 번 들어가지 않게.
import { API_URL } from './config.js';

const TOKEN_KEY = 'ksa_token';
const TIMEOUT_MS = 15_000;
// Drive를 여러 번 부르거나 본문이 큰 액션 — 15초면 운영에서 끊겼다(asset_sessions가 15.02초에 canceled, 2026-11-04).
// 게이트웨이(약 150초)보다는 짧게. call의 opts.timeout이 있으면 그게 먼저다.
const SLOW_MS = 90_000;
const SLOW_ACTIONS = new Set([
  'asset_sessions', 'boundaries_upsert', 'boundaries_add_only', 'boundaries_stage', 'boundaries_overwrite', 'import_trash_old', 'boundaries_delete', 'city_create', 'city_rename', 'city_delete',
  'sheet_import', 'city_set_total', 'download_list', 'sheet_upload', 'sheet_tabs', 'sheet_values', 'sheet_city_boundaries', 'sheet_city_users', 'sheet_city_inactive', 'work_schedule_set',
]);
export const timeoutFor = (action, opts = {}) => opts.timeout ?? (SLOW_ACTIONS.has(action) ? SLOW_MS : TIMEOUT_MS);

export class ApiError extends Error {
  constructor(code, status, detail) {
    super(code);
    this.code = code;
    this.status = status;
    if (detail) this.detail = detail;
  }
}

// localStorage가 막힌 브라우저(사생활 보호 모드 등)에선 메모리에만 둔다 — 새로고침하면 다시 로그인.
let memToken = null;
export const token = {
  get() {
    try {
      return globalThis.localStorage.getItem(TOKEN_KEY);
    } catch {
      return memToken;
    }
  },
  set(v) {
    memToken = v;
    try {
      globalThis.localStorage.setItem(TOKEN_KEY, v);
    } catch {}
  },
  clear() {
    memToken = null;
    try {
      globalThis.localStorage.removeItem(TOKEN_KEY);
    } catch {}
  },
};

let unauthorized = () => {};
export function onUnauthorized(cb) {
  unauthorized = cb;
}

async function send(action, body, timeoutMs, bytes = false, signal = null) {
  const tok = token.get();
  const headers = { 'Content-Type': 'application/json' };
  if (tok) headers.Authorization = `Bearer ${tok}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  signal?.addEventListener('abort', () => ctrl.abort(), { once: true }); // 45차: 부른 쪽이 늦은 요청을 끊는다(cancelled)
  let res;
  try {
    res = await fetch(API_URL, { method: 'POST', headers, body: JSON.stringify({ ...body, action }), signal: ctrl.signal });
  } catch {
    throw new ApiError(signal?.aborted ? 'cancelled' : ctrl.signal.aborted ? 'timeout' : 'offline', 0);
  } finally {
    if (!(bytes && res?.ok)) clearTimeout(timer); // 바이트는 본문을 다 받을 때까지 시간 제한을 둔다(멈춘 스트림)
  }

  if (res.ok && bytes) {
    let buf;
    try {
      buf = await res.arrayBuffer();
    } catch {
      throw new ApiError(ctrl.signal.aborted ? 'timeout' : 'offline', 0);
    } finally {
      clearTimeout(timer);
    }
    // 잘린 응답(회선 끊김) — 받은 길이가 Content-Length보다 짧으면 끊긴 것(길면 압축 해제된 것이라 정상).
    const want = Number(res.headers.get('Content-Length'));
    if (want > 0 && buf.byteLength < want) throw new ApiError('offline', 0);
    return buf;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (res.ok) return data;

  // 토큰을 붙여 보냈는데 401 = 토큰 만료·폐기 → 로그인 화면. 토큰 없는 401(PIN 틀림)은 그 화면이 직접 처리한다.
  if (res.status === 401 && tok) {
    token.clear();
    unauthorized();
  }
  throw new ApiError(typeof data?.error === 'string' ? data.error : 'internal', res.status, typeof data?.detail === 'string' ? data.detail : undefined);
}

const inflight = new Map();

// 67차(사용자 "완료 처리하고 새로고침을 해야 다른 요소에 업데이트가 되거든 바로바로 반영되게"): 화면 값(대시보드·[전체])을 바꾸는
// 쓰기 액션 — 성공하면 changed()가 main.js에 강제 새로고침을 한 번 부탁한다. 읽기 액션은 넣지 않는다(넣으면 폴링마다 다시 부른다).
// ponytail: 손으로 적은 목록 — 화면을 바꾸는 새 쓰기 액션을 만들면 여기에도(빠지면 그 길만 60초 폴링까지 옛 값).
export const WRITE_ACTIONS = new Set([
  'set_status', 'set_dates', 'set_assignee', 'set_field_done', 'set_manual_done', 'complete_on', 'set_video_done', 'set_video_note',
  'skip_today', 'skip_today_for', 'day_unskip_for', 'assign_apply', 'assign_undo',
  'boundaries_upsert', 'boundaries_add_only', 'boundaries_overwrite', 'boundaries_delete', 'boundaries_attr_length', 'import_trash_old',
  'boundary_delete', 'boundary_delete_kind', 'boundary_rename', 'link_overwrite', 'len_map_set',
  'city_create', 'city_rename', 'city_delete', 'city_set_total', 'city_set_period', 'city_set_main_calc', 'city_set_main_road_k', 'city_set_sheet_tab', 'city_set_video_sheet', 'city_video_sheet_sync',
  'sheet_id_set', 'sheet_import', 'sheet_city_boundaries', 'sheet_city_users', 'sheet_city_inactive',
  'compute_request', 'network_ksa_finish', 'etc_import_merge', 'etc_merge_request',
  'control_info_par_set', 'control_info_set_ammana', 'control_info_request',
  'map_center_set', 'map_order_set', 'map_stroke_set', 'settings_set', 'user_save', 'user_set_pin', 'user_rename', 'user_delete', 'upload_rename', 'plan_set', 'work_schedule_set',
]);
export const isWrite = (action, body) => WRITE_ACTIONS.has(action) || (action === 'sheet_upload' && !!body?.apply); // 미리 보기는 읽기

// 쓰기가 연달아 오면(일괄 편집·두 번 빠른 수정) 한 번만: 진행 중인 쓰기가 없고 마지막 성공에서 CHANGED_MS가 지나면 부른다.
export const CHANGED_MS = 150;
let onChangedCb = () => {};
let writing = 0;
let dirty = false;
let changedTimer = null;
export function onChanged(cb) {
  onChangedCb = cb;
}
function schedule() {
  clearTimeout(changedTimer);
  if (!dirty || writing > 0) return;
  changedTimer = setTimeout(() => {
    if (!dirty || writing > 0) return;
    dirty = false;
    onChangedCb();
  }, CHANGED_MS);
}
/** 화면 값이 바뀌었다(쓰기 성공·REFRESH_EVENT) — 잠깐 모아서 강제 새로고침 한 번. */
export function changed() {
  dirty = true;
  schedule();
}

// 같은 opts.key로 아직 끝나지 않은 호출이 있으면 그 Promise를 그대로 돌려준다(버튼 연타 방지).
export function call(action, body = {}, opts = {}) {
  const { key } = opts;
  if (key && inflight.has(key)) return inflight.get(key);
  const p = send(action, body, timeoutFor(action, opts), false, opts.signal);
  if (key) {
    inflight.set(key, p);
    p.finally(() => inflight.delete(key)).catch(() => {});
  }
  if (isWrite(action, body)) {
    writing++;
    clearTimeout(changedTimer);
    p.then(() => (dirty = true), () => {}).finally(() => {
      writing--;
      schedule();
    });
  }
  return p;
}

/** 파일 바이트를 받는 액션(asset_get, 5차 B) — 성공이면 ArrayBuffer, 실패는 call과 같은 ApiError. 수십 MB라 넉넉히 5분. */
export function callBytes(action, body = {}, opts = {}) {
  return send(action, body, opts.timeout ?? 300_000, true);
}

// 큰 파일 받기(30차 ETC 병합본·34차 통제정보 zip): 이보다 크면 {offset, length, size} 조각으로 받아 이어 붙인다(Edge 실행 시간 제한).
// 조각 하나 = 서버 상한(MAX_ETC_CHUNK)과 같게.
export const RANGE_OVER = 100 * 1024 * 1024;
export const RANGE_BYTES = 32 * 1024 * 1024;

/** 조각 받기 범위 [{offset, length}] — size가 over 이하면 null(한 번에). */
export function byteRanges(size, over = RANGE_OVER, chunk = RANGE_BYTES) {
  if (!(size > over)) return null;
  const out = [];
  for (let offset = 0; offset < size; offset += chunk) out.push({ offset, length: Math.min(chunk, size - offset) });
  return out;
}

/** size(상태 응답이 준 전체 크기)가 RANGE_OVER를 넘으면 조각마다 {...body, offset, length, size}로 받아 Blob으로 — 크기가 바뀌었으면
 * 서버가 409 changed. 아니면 한 번에(ArrayBuffer). */
export async function callBytesRanged(action, body, size, get = callBytes) {
  const chunks = byteRanges(size);
  if (!chunks) return get(action, body, { timeout: 600_000 });
  const parts = [];
  for (const c of chunks) {
    const part = await get(action, { ...body, ...c, size }, { timeout: 300_000 });
    if (part.byteLength !== c.length) throw new ApiError('offline', 0); // 끊김
    parts.push(part);
  }
  return new Blob(parts);
}

const CHUNK_TIMEOUT_MS = 120_000; // 4 MiB 한 조각 — 느린 현장 회선도 견디게

/**
 * 업로드 조각 하나(asset_chunk, Task 26): 브라우저가 Drive로 직접 못 가서(CORS) 함수가 대신 PUT한다. 본문 = 조각 바이트,
 * 값은 헤더로. start = -1이면 빈 본문 상태 질의. 성공 → {next} 또는 {done, md5}. 실패는 send와 같은 ApiError
 * (네트워크·타임아웃 = offline). XHR인 까닭: 조각 안 진행률(onProgress 0~1)을 보여 주려고.
 */
export function sendChunk({ url, start, total }, blob, onProgress = () => {}) {
  const tok = token.get();
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', API_URL);
    if (tok) x.setRequestHeader('Authorization', `Bearer ${tok}`);
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.setRequestHeader('X-Action', 'asset_chunk');
    x.setRequestHeader('X-Upload-Url', url);
    x.setRequestHeader('X-Chunk-Start', String(start));
    x.setRequestHeader('X-Total-Size', String(total));
    x.timeout = CHUNK_TIMEOUT_MS;
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => {
      let data = null;
      try {
        data = JSON.parse(x.responseText);
      } catch {}
      if (x.status >= 200 && x.status < 300 && data) return resolve(data);
      if (x.status === 401 && tok) {
        token.clear();
        unauthorized();
      }
      reject(new ApiError(typeof data?.error === 'string' ? data.error : 'internal', x.status, typeof data?.detail === 'string' ? data.detail : undefined));
    };
    x.onerror = x.onabort = () => reject(new ApiError('offline', 0));
    x.ontimeout = () => reject(new ApiError('timeout', 0));
    x.send(blob ?? null);
  });
}
