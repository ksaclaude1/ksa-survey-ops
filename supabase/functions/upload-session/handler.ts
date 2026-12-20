// 라우팅·진입점. `--no-verify-jwt`로 배포하므로 이 파일이 Drive 앞의 유일한 문이다 (S11) — 메서드·토큰·본문 크기를
// action 분기보다 먼저 확인하고(토큰 없이 되는 건 names·login뿐), 모든 오류를 `{"error": code}`로만 내보낸다
// (S7 — 구글 원문·스택 금지).
// 요청마다 감사 로그 한 줄(이름·액션·날짜·상태)을 남긴다. 토큰·PIN·헤더·본문·URL은 남기지 않는다.
import { pinRoster, surveyorFor, type Env } from './auth.ts';
import { makeDb, RpcMissing } from './db.ts';
import { HttpError } from './errors.ts';
import { asObject, uploadRules, DAY_RE, riyadhToday, validateDay } from './validate.ts';
import { makeDriveStorage } from './drive.ts';
import type { FetchFn, Logger } from './google_token.ts';
import { makeLockout } from './lockout.ts';
import { names } from './actions/names.ts';
import { login } from './actions/login.ts';
import { whoami } from './actions/whoami.ts';
import { sessions, dayState, dayUnskip } from './actions/session.ts';
import { complete, onCompleted } from './actions/complete.ts';
import { detectCity } from './city_detect.ts';
import { APP_ACTIONS } from './actions/app.ts';
import { assetChunk, chunkHeaders, installerInfo, MAX_CHUNK_BYTES } from './actions/assets.ts';
import type { Storage } from './drive.ts';
import { afterSubmission } from './compute.ts';
import { API_ADMIN_ACTIONS } from './actions/api_admin.ts';
import { BOUNDARY_EDIT_ACTIONS } from './actions/boundary_edit.ts';
import { ETC_MERGE_ACTIONS } from './etc_merge.ts';
import { CONTROL_INFO_ACTIONS } from './control_info.ts';
import { FIELD_ACTIONS } from './actions/field.ts';
import { SURVEY_DB_ACTIONS } from './actions/survey_db.ts';
import { USER_ADMIN_ACTIONS } from './actions/user_admin.ts';
import { VIDEO_DB_ACTIONS } from './actions/video_db.ts';
import { N1_ACTIONS } from './actions/n1.ts';
import { API_PATH_RE, apiGet, logQuery, makeLimiter } from './api.ts';
import { afterAction, edgeDefer, realSleep, type Defer, type Sleep } from './webhook.ts';
import { BOT_FLUSH, flushBot } from './bot_notify.ts';
import { cause, report } from './report.ts';

// 12-17 저장소 이전 1단계: 내려받기를 내주는 액션과 그 크기(목록 = 파일 크기 합, 바이트 응답 = Content-Length, 파일 하나 = size)
const EGRESS = new Set(['download_list', 'shp_list', 'etc_merged_file', 'control_info_get', 'asset_get', 'notice_file_get']);
function egressBytes(out: unknown): number {
  if (out instanceof Response) return Number(out.headers.get('Content-Length') ?? 0) || 0;
  const o = out as { files?: { size?: unknown }[]; size?: unknown } | null;
  if (o && Array.isArray(o.files)) return o.files.reduce((s, f) => s + (Number(f?.size) || 0), 0);
  return Number(o?.size) || 0;
}

// 12-14(사용자 「오차가 있으면 안돼. 그냥 한도를 올려」): 256 KB → 4 MiB. 긴 메인도로 폴리곤 한 행이 200 KB를 넘어
// 도시 추가에서 빠졌다. 로그인한 사람만 이 상한(익명은 4 KB 그대로). 화면 chunk.js MAX_ROW_BYTES(4,000,000)가 이보다 작다.
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ANON_BODY_BYTES = 4_096; // names·login 본문은 몇십 바이트
const BEARER_RE = /^Bearer (\S+)$/;
const CONTENT_LENGTH_RE = /^\d+$/;
// 10차 [외부 API] 관리 액션은 app.ts와 따로 둔다(다른 브랜치가 app.ts를 고친다 — 충돌 줄이기).
// 16차 바운더리 편집도 따로(같은 이유). 30차 ETC 병합도. 34차 통제정보도. 37차 현장 조사자도.
export const ACTION_TABLE = { ...APP_ACTIONS, ...API_ADMIN_ACTIONS, ...BOUNDARY_EDIT_ACTIONS, ...ETC_MERGE_ACTIONS, ...CONTROL_INFO_ACTIONS, ...FIELD_ACTIONS, ...SURVEY_DB_ACTIONS, ...USER_ADMIN_ACTIONS, ...VIDEO_DB_ACTIONS, ...N1_ACTIONS };
const ACTIONS = ['names', 'login', 'whoami', 'sessions', 'complete', 'day_state', 'day_unskip', 'my_day_result', ...Object.keys(ACTION_TABLE)];
// asset_chunk의 값은 본문이 아니라 헤더로 온다(본문 = 조각 바이트) — 브라우저 preflight에 허용해 둬야 한다.
const ALLOW_HEADERS = 'Authorization, Content-Type, X-Action, X-Upload-Url, X-Chunk-Start, X-Total-Size';
// 111차(사용자 "새로운 업로더가 나오면 이전 거는 못 쓰게 막아줘"): 업로더 exe는 X-Uploader-Version을 보낸다. 지금 등록된 업로더
// (설치 폴더 .sha256의 version=)보다 낮으면 426 update_required. 새 판으로 바꾸는 길(names·login·whoami·installer_*)은 늘 연다.
// 헤더가 없으면(홈페이지 또는 v24 이하 exe) exe만 부르는 액션만 막는다 — 홈페이지가 부르는 skip_today 등은 그대로.
const UPDATE_PATH = new Set(['names', 'login', 'whoami', 'installer_info', 'installer_get']);
const EXE_ONLY = new Set(['sessions', 'complete', 'day_state', 'day_unskip', 'download_list', 'uploader_boundaries', 'uploader_take', 'boundaries_finish', 'my_day_result']);
const UPLOADER_VERSION_RE = /^\d{1,6}$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// 사용자 "최대한 supabase 할당량 사용하지마": 인스턴스마다 10분에 많아야 한 번(검사 대상 exe 요청이 왔을 때만) 읽는다. DB RPC 없음.
const MIN_UPLOADER_TTL_MS = 10 * 60_000;

// 홈페이지가 다른 Origin(Cloudflare Pages 등)에서 부른다 — 허용 목록 밖은 헤더를 안 붙여 브라우저가 막게 둔다.
// exe(Origin 헤더 없음)는 이 로직을 타지 않는다 — 그대로 통과.
function allowedOrigin(env: Env, origin: string | null): string | null {
  if (!origin) return null;
  const allowed = (env.APP_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}

function preflight(env: Env, origin: string | null): Response {
  const allowed = allowedOrigin(env, origin);
  if (!allowed) return new Response(null, { status: 204 });
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': allowed,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': ALLOW_HEADERS,
      'Access-Control-Max-Age': '600',
    },
  });
}

// 감사 로그에 남길 값. 본문에서 온 action·day는 허용목록/모양을 통과한 것만 담는다(본문 그대로는 남기지 않는다).
type Audit = { name?: string; action?: string; day?: string };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// 스트림을 직접 읽어 chunk 합이 상한을 넘는 순간 멈춘다 — Content-Length가 없거나 거짓인(청크 전송 등) 요청도
// 본문 전체를 메모리에 올리기 전에 끊어, 익명 사용자의 메모리 고갈 공격을 막는다.
async function readCappedBytes(req: Request, cap: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!req.body) return new Uint8Array();

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new HttpError(413, 'too_large');
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readCappedBody(req: Request, cap: number): Promise<string> {
  const bytes = await readCappedBytes(req, cap);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, 'bad_request');
  }
}

export function makeHandler(
  env: Env,
  fetchFn: FetchFn,
  now: () => Date = () => new Date(),
  log: Logger = console.error,
  // 10차 웹훅: 응답 뒤에 보내기(defer)와 재시도 대기(sleep) — 테스트가 바꿔 끼운다.
  hooks: { defer?: Defer; sleep?: Sleep } = {},
): (req: Request) => Promise<Response> {
  const db = makeDb(env, fetchFn, log);
  const limiter = makeLimiter();
  const logKeyLimiter = makeLimiter(70); // 103차 Codex: 요청 기록 상한(키마다·키 없음)
  const logAnonLimiter = makeLimiter(10);
  const hookOpts = { now, sleep: hooks.sleep ?? realSleep };
  const defer = hooks.defer ?? edgeDefer;
  let minCache: { at: number; v: number | null; failed: boolean } | null = null; // 인스턴스마다 10분

  /** 등록된 업로더 판. 없거나(.sha256에 version 없음 포함) 못 읽으면 null — 막지 않는다(업로드가 멈추는 것보다 낫다).
   * 못 읽음(Drive 오류)이면 막지 않거나(처음) 마지막으로 읽은 값을 그대로 쓰고, 어느 쪽이든 10분 뒤에야 다시 읽는다
   * (실패해도 요청마다 다시 읽지 않게). 로그는 잘 읽다가 처음 실패할 때 한 번만. */
  let minReading: Promise<number | null> | null = null; // 동시에 온 요청은 같은 읽기를 기다린다(읽기 한 번)

  function minUploader(storage: Storage): Promise<number | null> {
    if (minCache && now().getTime() - minCache.at < MIN_UPLOADER_TTL_MS) return Promise.resolve(minCache.v);
    minReading ??= readMinUploader(storage).finally(() => { minReading = null; });
    return minReading;
  }

  async function readMinUploader(storage: Storage): Promise<number | null> {
    const t = now().getTime();
    let v: number | null = null;
    let failed = false;
    try {
      const s = (await installerInfo(storage))?.version;
      v = s ? Number(s) : null;
    } catch {
      failed = true;
      v = minCache?.v ?? null; // 마지막으로 알던 값
    }
    if (failed && !minCache?.failed) log('min_uploader', 'unreadable');
    minCache = { at: t, v, failed };
    return v;
  }

  async function gateUploader(req: Request, action: string, storage: Storage): Promise<void> {
    if (UPDATE_PATH.has(action)) return;
    // 178차(회사 랩탑 agent.log 「Worker waiting (BrokerError: update (426))」): iWizard 실행기는 업로더가 아니다 — 업로더 판 검사를 안 한다
    // (안 그러면 새 업로더를 올릴 때마다 실행기가 막힌다). 권한은 그대로(관리자 토큰·SQL).
    if (req.headers.get('X-Ksa-Client') === 'iwizard-agent') return;
    const h = req.headers.get('X-Uploader-Version');
    if (h === null && !EXE_ONLY.has(action)) return;
    const min = await minUploader(storage);
    if (min === null) return;
    const mine = h !== null && UPLOADER_VERSION_RE.test(h) ? Number(h) : 0;
    if (mine < min) throw new HttpError(426, 'update_required');
  }

  async function route(req: Request, audit: Audit): Promise<Response> {
    try {
      // 10차 외부 조회 API(GET /api/v1/…) — API 키로 따로 인증한다. 나머지는 예전 그대로 POST action.
      if (API_PATH_RE.test(new URL(req.url).pathname)) return await apiGet(req, db, limiter, now(), audit, log);
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');

      // 토큰은 본문보다 먼저 본다(S2, S11). 없거나 틀리면 익명이다: 본문은 4KB까지, 액션은 names·login만.
      const match = (req.headers.get('Authorization') ?? '').match(BEARER_RE);
      const name = match ? await surveyorFor(env, db, match[1]) : null;
      if (name) audit.name = name;
      const chunked = req.headers.get('X-Action') === 'asset_chunk';
      if (chunked && !name) throw new HttpError(401, 'unauthorized');
      const cap = chunked ? MAX_CHUNK_BYTES : name ? MAX_BODY_BYTES : MAX_ANON_BODY_BYTES;

      // Content-Length가 있으면 본문을 읽기 전에 거절한다(숫자가 아니거나 음수면 거짓 헤더로 보고 400).
      // 없거나 상한 밑이어도 믿지 않는다 — 실제 상한은 readCappedBody의 스트림 누적 검사다.
      const contentLengthHeader = req.headers.get('Content-Length');
      if (contentLengthHeader !== null) {
        if (!CONTENT_LENGTH_RE.test(contentLengthHeader)) throw new HttpError(400, 'bad_request');
        if (Number(contentLengthHeader) > cap) throw new HttpError(413, 'too_large');
      }

      // 업로드 조각(Task 26): JSON 파싱 전에 갈라진다. 헤더 검사 → 권한 → (상한 안에서) 바이트 읽기 → Drive로 PUT.
      if (chunked) {
        audit.action = 'asset_chunk';
        const h = chunkHeaders(req.headers, uploadRules);
        const storage = makeDriveStorage(env, fetchFn, log);
        await gateUploader(req, 'asset_chunk', storage);
        const bytes = await readCappedBytes(req, cap);
        return jsonResponse(200, await assetChunk(storage, db, name!, h, bytes));
      }

      const text = await readCappedBody(req, cap);

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new HttpError(400, 'bad_request');
      }
      const body = asObject(parsed);
      if (typeof body.action === 'string' && ACTIONS.includes(body.action)) audit.action = body.action;
      if (typeof body.day === 'string' && DAY_RE.test(body.day)) audit.day = body.day;

      // 토큰 없이 되는 경로(로그인하려고 부르는 것). login의 감사 로그 이름은 명단에 있는 본문 이름만 남긴다.
      // names도 명단을 먼저 읽는다 — 표가 비어 있으면 첫 exe 실행에서 SURVEYOR_PINS를 옮겨 넣게.
      if (body.action === 'names') {
        await pinRoster(env, db);
        return jsonResponse(200, await names(db));
      }
      if (body.action === 'login') {
        const roster = await pinRoster(env, db);
        audit.name = typeof body.name === 'string' && roster.has(body.name) ? body.name : undefined;
        return jsonResponse(200, await login(env, roster, makeLockout(db, log), body, now()));
      }

      if (!name) throw new HttpError(401, 'unauthorized');

      const storage = makeDriveStorage(env, fetchFn, log);
      if (typeof body.action === 'string') await gateUploader(req, body.action, storage);

      switch (body.action) {
        case 'whoami':
          return jsonResponse(200, whoami(name));
        case 'sessions':
          return jsonResponse(200, await sessions(storage, uploadRules, name, body, now(), log, (day) => dayState(db, name, day),
            env.RST_CLEANUP_OFF === '1'));
        case 'day_state': { // 48차: 업로더 창 — 그날 제출 상태(없음이면 [조사DB 올리기] 대신 [조사DB 수정])
          if (typeof body.day !== 'string') throw new HttpError(400, 'bad_request');
          validateDay(body.day, now());
          return jsonResponse(200, { state: await dayState(db, name, body.day) });
        }
        case 'my_day_result': { // 113차: 업로더 창 "오늘 계산 결과" — 이름은 토큰에서만. day = YYYYMMDD 또는 YYYY-MM-DD, 없으면 오늘(리야드).
          const raw = body.day === undefined ? riyadhToday(now()) : body.day;
          if (typeof raw !== 'string' || !(DAY_RE.test(raw) || ISO_DAY_RE.test(raw))) throw new HttpError(400, 'bad_request');
          const day = raw.replaceAll('-', '');
          validateDay(day, now());
          return jsonResponse(200, await db.rpc('app_my_day_result', { p_name: name, p_day: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}` }));
        }
        case 'day_unskip': { // 48차: [조사DB 수정] → 다시 올리기 — 그날 '없음'을 지운다(그래야 sessions가 받는다)
          if (typeof body.day !== 'string') throw new HttpError(400, 'bad_request');
          validateDay(body.day, now());
          return jsonResponse(200, await dayUnskip(db, name, body.day));
        }
        case 'complete':
          return jsonResponse(200, await complete(storage, uploadRules, name, body, now(), onCompleted(db, (day) => afterSubmission(db, env, fetchFn, log, day, riyadhToday(now()))),
            // 함수가 없으면(마이그레이션 전) 업로드는 막지 않고 exe 값으로.
            (day) => db.rpc<string | null>('upload_city_md5', { p_name: name!, p_day: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}` }).catch((e) => {
              if (!(e instanceof RpcMissing)) throw e; // Codex 2차: DB 오류는 '기록 없음'이 아니다 — 500으로 exe가 다시 complete
              log('upload_city_md5', 'missing');
              return null;
            }),
            // 12-17 GPSLog·rst 좌표로 그날 도시 — 실패는 기록만(업로드는 그대로)
            (day, tree) => detectCity(storage, db, name!, `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`, tree)
              .catch((e) => log('city_detect', e instanceof Error ? e.message.slice(0, 120) : 'error'))));
        default: {
          // 12-09 긴급(사용자 「한 명만 했는데 왜 자동 받기가 되냐」): 업로더 v48·v49는 새 병합 '완료'를 보면 아직 안 올린 사람의
          // ROMIO\DB\etc.db까지 덮어쓴다(12-08 다섯 명 입력 유실). 그 판에는 병합 상태를 비워 보내 자동 받기 신호를 끊는다
          // (최종 날짜 표시는 지난 값 그대로, 아침 받기·[ETC 다운받기]는 etc_merged_file이라 그대로).
          if (body.action === 'etc_merge_statuses' && ['48', '49'].includes(req.headers.get('X-Uploader-Version') ?? '')) {
            return jsonResponse(200, []);
          }
          const action = typeof body.action === 'string' && Object.hasOwn(ACTION_TABLE, body.action) ? ACTION_TABLE[body.action] : undefined;
          if (!action) throw new HttpError(400, 'bad_request');
          // 허용 목록을 통과한 Origin만 넘긴다(assets.ts의 asset_sessions → startUpload) — 목록 밖/없음은 null.
          const origin = allowedOrigin(env, req.headers.get('Origin'));
          const out = await action({ db, name, now: now(), storage, env, origin, fetchFn, log, defer }, body);
          afterAction(db, fetchFn, log, defer, hookOpts, body.action as string, body, out); // 웹훅 — 응답을 기다리게 하지 않는다
          if (BOT_FLUSH.has(body.action as string)) defer(flushBot(db, env, fetchFn, log)); // 12-16 텔레그램 진행·완료 알림
          // 12-17 저장소 이전 1단계: PC·웹에 내준 '받을 양'을 날마다 센다(옮기면 Supabase 전송량이 될 양). 응답·업무에는 영향 없음.
          if (EGRESS.has(body.action as string)) {
            defer(db.rpc('storage_egress_add', { p_kind: body.action, p_bytes: egressBytes(out) }).catch(() => log('egress', 'add_failed')));
          }
          return out instanceof Response ? out : jsonResponse(200, out); // asset_get = 파일 바이트 그대로
        }
      }
    } catch (err) {
      const act = typeof audit.action === 'string' ? audit.action : '?';
      if (err instanceof HttpError) {
        // 12-17 점검: 구글 로그인(새로 고침 토큰)이 끊기면 업로드·계산·병합이 다 멈춘다 — 사람이 고쳐야 하니 관리자에게
        if (err.code === 'google_auth') {
          defer(report(db, 'Google Drive 연결', 'Google Drive 로그인(새로 고침 토큰)이 만료·취소됐습니다 — 업로드·받기가 모두 멈춥니다. GOOGLE_REFRESH_TOKEN을 새로 받아 supabase secrets set으로 넣어 주세요.', act));
        }
        return jsonResponse(err.status, err.detail ? { error: err.code, detail: err.detail } : { error: err.code });
      }
      // 메시지·스택은 절대 로그하지 않는다 — URL 등 민감정보를 담을 수 있다 (S7). 12-17: 어떤 액션인지는 남긴다
      log('handler', act, err instanceof Error ? err.name : 'unknown');
      defer(report(db, `서버 ${act}`, '서버 코드에서 예상 못 한 오류가 났습니다 — 같은 일을 다시 해 보고, 계속되면 함수 로그를 확인해 주세요.', `${act}:${cause(err)}`));
      return jsonResponse(500, { error: 'internal' });
    }
  }

  return async function handle(req: Request): Promise<Response> {
    const origin = req.headers.get('Origin');
    if (req.method === 'OPTIONS') return preflight(env, origin);

    const audit: Audit = {};
    const res = await route(req, audit);
    log('req', audit.name ?? '-', audit.action ?? '-', audit.day ?? '-', res.status);
    // 103차: 조회 API 요청 기록([외부 API] → 로그) — 키 id·엔드포인트·아는 조회 조건·결과만(그 밖 파라미터·값 모양이 키·비밀값이면 버림).
    // 응답을 기다리게 하지 않는다(실패는 무시). Codex: 기록도 분당 상한 — 키 없는 요청 10번, 키마다 70번(인스턴스마다).
    const url = new URL(req.url);
    if (API_PATH_RE.test(url.pathname)) {
      const key = /^api_key#(\d+)$/.exec(audit.name ?? '')?.[1];
      const ok = key ? logKeyLimiter(Number(key), now().getTime()) : logAnonLimiter(0, now().getTime());
      if (ok) {
        defer(db.rpc('api_log_request', {
          p_key: key ? Number(key) : null, p_endpoint: API_PATH_RE.exec(url.pathname)![1], p_query: logQuery(url), p_status: res.status,
        }).catch(() => {}));
      }
    }
    const allowed = allowedOrigin(env, origin);
    const out = gzipJson(req, res);
    if (allowed) {
      out.headers.set('Access-Control-Allow-Origin', allowed);
      out.headers.append('Vary', 'Origin');
    }
    return out;
  };
}

// 105차(전송량): JSON 응답은 받는 쪽이 gzip을 받으면 압축해서 보낸다 — 대시보드처럼 큰 JSON이 1/5~1/10.
// 파일 스트림(octet-stream)·이미 압축된 응답·빈 응답은 그대로. 브라우저 fetch는 알아서 푼다.
export function gzipJson(req: Request, res: Response): Response {
  const type = res.headers.get('Content-Type') ?? '';
  if (!res.body || !type.startsWith('application/json') || res.headers.has('Content-Encoding')) return res;
  if (!/\bgzip\b/i.test(req.headers.get('Accept-Encoding') ?? '')) return res;
  const headers = new Headers(res.headers);
  headers.set('Content-Encoding', 'gzip');
  headers.delete('Content-Length');
  headers.append('Vary', 'Accept-Encoding');
  return new Response(res.body.pipeThrough(new CompressionStream('gzip')), { status: res.status, headers });
}
