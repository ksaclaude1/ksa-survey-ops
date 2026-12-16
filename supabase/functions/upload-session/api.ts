// 10차 외부 조회 API: GET …/upload-session/api/v1/{cities|boundaries|daily|daily_totals|summary}. 회사 내부 관리 사이트가 서버끼리 부른다.
// 인증 = Authorization: Bearer ksa_<40자> — DB엔 sha256만(api_keys). 읽기 전용(쓰는 경로 없음). 키마다 분당 60회.
// 오류 = {"error": code, "message": 설명}, 401 키 틀림 · 404 없는 도시/주소 · 400 잘못된 값 · 429 너무 잦음. 문서: docs/external-api.md.
import { sha256Hex } from './auth.ts';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';

export const API_PATH_RE = /\/api\/v1\/([a-z_]+)\/?$/;
export const KEY_RE = /^ksa_[a-z2-7]{40}$/;
const BEARER_RE = /^Bearer (\S+)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const RATE_PER_MIN = 60;
const MAX_DAYS = 92;

const MESSAGES: Record<string, string> = {
  unauthorized: 'API 키가 없거나 맞지 않습니다 (Authorization: Bearer ksa_…)',
  not_found: '없는 주소이거나 없는 도시입니다',
  bad_request: '요청 값을 확인해 주세요',
  rate_limited: `키마다 1분에 ${RATE_PER_MIN}번까지입니다 — 잠시 뒤 다시`,
  method_not_allowed: 'GET만 됩니다',
  internal: '서버 오류 — 잠시 뒤 다시',
};

class ApiErr extends HttpError {
  detail: string;
  constructor(status: number, code: string, detail?: string) {
    super(status, code);
    this.detail = detail ?? MESSAGES[code] ?? code;
  }
}

// 키마다 분 단위 칸. ponytail: 인스턴스 메모리라 Edge 인스턴스가 여럿이면 그 수만큼 더 받는다 — 엄격해야 하면 DB 카운터로.
export function makeLimiter(limit = RATE_PER_MIN): (id: number, nowMs: number) => boolean {
  const slots = new Map<number, { min: number; n: number }>();
  return (id, nowMs) => {
    const min = Math.floor(nowMs / 60_000);
    const s = slots.get(id);
    if (!s || s.min !== min) {
      slots.set(id, { min, n: 1 });
      return true;
    }
    return ++s.n <= limit;
  };
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}

function validDate(s: string | null): s is string {
  const m = s === null ? null : DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

// 알려진 파라미터만 받는다 — 오타(stauts 등)를 조용히 무시하면 다른 사이트가 틀린 결과를 믿는다.
function params(url: URL, allowed: string[]): URLSearchParams {
  url.searchParams.forEach((_, k) => {
    if (!allowed.includes(k)) throw new ApiErr(400, 'bad_request', `모르는 파라미터: ${k.slice(0, 40)}`);
  });
  return url.searchParams;
}

function cityParam(q: URLSearchParams): string {
  const c = q.get('city')?.trim().normalize('NFC'); // 도시 이름은 NFC로 저장(cityNameArg) — macOS NFD 복사본도 찾게
  if (!c || c.length > 60) throw new ApiErr(400, 'bad_request', 'city(도시 id 또는 이름)가 필요합니다');
  return c;
}

function rangeArgs(url: URL): { p_city: string; p_from: string; p_to: string } {
  const q = params(url, ['city', 'from', 'to']);
  const city = cityParam(q);
  const from = q.get('from');
  const to = q.get('to');
  if (!validDate(from) || !validDate(to)) throw new ApiErr(400, 'bad_request', 'from·to는 YYYY-MM-DD');
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  if (days < 1 || days > MAX_DAYS) throw new ApiErr(400, 'bad_request', `from ≤ to, 최대 ${MAX_DAYS}일`);
  return { p_city: city, p_from: from, p_to: to };
}

const ENDPOINTS: Record<string, (db: Db, url: URL) => Promise<unknown>> = {
  // 13차: 조사기간은 메인도로·골목길 하나(period_*) — main_period_*는 호환용으로 같은 값을 돌려준다(SQL은 그대로).
  async cities(db, url) {
    params(url, []);
    const rows = await db.rpc<Record<string, unknown>[]>('api_cities', {});
    return rows.map((c) => ({ ...c, main_period_from: c.period_from, main_period_to: c.period_to }));
  },
  boundaries(db, url) {
    const q = params(url, ['city', 'kind', 'status', 'updated_since']);
    const kind = q.get('kind');
    if (kind !== null && kind !== 'alley' && kind !== 'main') throw new ApiErr(400, 'bad_request', 'kind는 alley 또는 main');
    const status = q.get('status');
    if (status !== null && !['진행예정', '진행중', '완료'].includes(status)) throw new ApiErr(400, 'bad_request', 'status는 진행예정·진행중·완료');
    const since = q.get('updated_since');
    const sinceMs = since === null ? null : Date.parse(since);
    if (sinceMs !== null && !Number.isFinite(sinceMs)) throw new ApiErr(400, 'bad_request', 'updated_since는 ISO 8601 시각');
    return db.rpc('api_boundaries', {
      p_city: cityParam(q), p_kind: kind, p_status: status, p_since: sinceMs === null ? null : new Date(sinceMs).toISOString(),
    });
  },
  daily(db, url) {
    return db.rpc('api_daily', rangeArgs(url));
  },
  // 95차: 날마다 한 줄 — 계획·실적(메인도로/골목길) km, 누적, 진척률(홈 '계획 대비 누적' 그래프와 같은 규칙).
  daily_totals(db, url) {
    return db.rpc('api_daily_totals', rangeArgs(url));
  },
  summary(db, url) {
    return db.rpc('api_summary', { p_city: cityParam(params(url, ['city'])) });
  },
};

// 103차 요청 기록용 조건(Codex): 아는 조회 파라미터만, 값은 40자까지 — 키·비밀값 모양(ksa_…·whsec_…)이면 [가림]. 원문 쿼리는 안 남긴다.
const LOG_PARAMS = ['city', 'kind', 'status', 'updated_since', 'from', 'to'];
export function logQuery(url: URL): string {
  const out = new URLSearchParams();
  for (const k of LOG_PARAMS) {
    const v = url.searchParams.get(k);
    if (v !== null) out.set(k, /ksa_|whsec_/i.test(v) ? '[가림]' : v.slice(0, 40));
  }
  return out.toString();
}

// audit.name·action을 채운다(키 id·엔드포인트만 — 키 원문은 남기지 않는다).
export async function apiGet(req: Request, db: Db, limiter: ReturnType<typeof makeLimiter>, now: Date, audit: { name?: string; action?: string }, log: (...a: unknown[]) => void): Promise<Response> {
  try {
    if (req.method !== 'GET') throw new ApiErr(405, 'method_not_allowed');
    const key = (req.headers.get('Authorization') ?? '').match(BEARER_RE)?.[1] ?? '';
    const id = KEY_RE.test(key) ? await db.rpc<number | null>('api_key_use', { p_hash: await sha256Hex(key) }) : null;
    if (id == null) throw new ApiErr(401, 'unauthorized');
    audit.name = `api_key#${id}`;
    if (!limiter(id, now.getTime())) {
      return json(429, { error: 'rate_limited', message: MESSAGES.rate_limited }, { 'Retry-After': String(60 - now.getUTCSeconds()) });
    }
    const url = new URL(req.url);
    const name = API_PATH_RE.exec(url.pathname)![1];
    const endpoint = Object.hasOwn(ENDPOINTS, name) ? ENDPOINTS[name] : undefined;
    if (!endpoint) throw new ApiErr(404, 'not_found');
    audit.action = `api_${name}`;
    return json(200, await endpoint(db, url));
  } catch (err) {
    if (err instanceof ApiErr) return json(err.status, { error: err.code, message: err.detail });
    if (err instanceof HttpError) return json(err.status, { error: err.code, message: MESSAGES[err.code] ?? err.code });
    log('api', err instanceof Error ? err.name : 'unknown'); // 메시지·스택은 남기지 않는다(S7)
    return json(500, { error: 'internal', message: MESSAGES.internal });
  }
}
