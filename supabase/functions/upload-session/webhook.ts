// 10차 웹훅 보내기(Edge 쪽). ci/webhook.py와 같은 규칙 — 둘 다 test vector로 서명이 같은지 확인한다.
//   X-KSA-Timestamp: 유닉스 초, X-KSA-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + 본문)>
//   실패(네트워크·시간 초과·408·429·5xx)면 5초·30초 뒤 다시(처음 포함 최대 3번, 리뷰 I1 — EdgeRuntime.waitUntil 벽시계 안에).
//   다른 4xx는 받는 쪽이 거절한 것 — 다시 안 보낸다. 시도가 실패할 때마다 결과를 기록한다(작업이 잘려도 '실패'가 남게).
//   웹훅은 알림일 뿐 — 놓친 것은 조회 API(updated_since)로 맞춘다(docs/external-api.md). 러너(ci/webhook.py)는 10·30초.
//   재시도마다 timestamp·서명을 새로 만든다(받는 쪽이 5분 넘은 요청을 거절하니까). 본문(delivery_id)은 같다.
// 비밀값·URL·응답 본문은 로그에 남기지 않는다(S7). 결과는 api_webhooks.last_status·last_error로 [외부 API] 화면에.
import type { Db } from './db.ts';
import type { FetchFn, Logger } from './google_token.ts';

export type Hook = { id: number; url: string; secret: string };
export type Sleep = (ms: number) => Promise<void>;
export type Defer = (p: Promise<unknown>) => void;
export type HookOpts = { now: () => Date; sleep: Sleep; delaysS?: number[]; onFail?: (d: Delivery) => Promise<unknown> };

export const RETRY_DELAYS_S = [5, 30];
const TIMEOUT_MS = 10_000;

export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Supabase Edge는 응답 뒤에도 EdgeRuntime.waitUntil에 넘긴 일을 끝까지 돌린다. 없으면(Node 테스트·dev) 그냥 흘려보낸다 —
// 넘기는 promise는 절대 reject하지 않는다(emit이 다 잡는다).
// waitUntil에도 벽시계 한도(Free 약 150초)가 있다 — 재시도 합계 약 65초로 그 안에 끝낸다.
export const edgeDefer: Defer = (p) => {
  const rt = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p);
};

const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

export async function signature(secret: string, timestamp: number, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `sha256=${hex(await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${body}`)))}`;
}

export type Delivery = { status: number | null; error: string | null };

export async function deliver(fetchFn: FetchFn, hook: Hook, event: string, deliveryId: string, body: string, opts: HookOpts): Promise<Delivery> {
  const delays = opts.delaysS ?? RETRY_DELAYS_S;
  let last: Delivery = { status: null, error: 'network' };
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await opts.sleep(delays[attempt - 1] * 1000);
    const ts = Math.floor(opts.now().getTime() / 1000);
    try {
      const res = await fetchFn(hook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'User-Agent': 'ksa-survey-ops-webhook',
          'X-KSA-Event': event,
          'X-KSA-Delivery': deliveryId,
          'X-KSA-Timestamp': String(ts),
          'X-KSA-Signature': await signature(hook.secret, ts, body),
        },
        body,
        redirect: 'manual', // 다른 주소로 넘기면 따라가지 않는다(본문·서명을 엉뚱한 곳에 안 보내게)
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (res.status >= 200 && res.status < 300) return { status: res.status, error: null };
      last = { status: res.status, error: `HTTP ${res.status}` };
      await opts.onFail?.(last);
      if (res.status < 500 && res.status !== 408 && res.status !== 429) return last;
    } catch (err) {
      last = { status: null, error: err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'network' };
      await opts.onFail?.(last);
    }
  }
  return last;
}

export function envelope(event: string, now: Date, data: Record<string, unknown>): { id: string; body: string } {
  const id = crypto.randomUUID();
  return { id, body: JSON.stringify({ event, delivery_id: id, sent_at: now.toISOString(), ...data }) };
}

// 그 이벤트를 받는 웹훅마다 보낸다. 받는 웹훅이 없으면 본문(data())을 만들지도 않는다. 절대 던지지 않는다.
export async function emit(db: Db, fetchFn: FetchFn, log: Logger, event: string, data: () => Promise<Record<string, unknown>>, opts: HookOpts): Promise<void> {
  try {
    const hooks = (await db.rpc<Hook[]>('api_webhooks_for', { p_event: event })) ?? [];
    if (hooks.length === 0) return;
    const { id, body } = envelope(event, opts.now(), await data());
    await Promise.all(hooks.map(async (h) => {
      const record = (r: Delivery) => db.rpc('api_webhook_result', { p_id: h.id, p_event: event, p_status: r.status, p_error: r.error }).catch(() => {});
      const r = await deliver(fetchFn, h, event, id, body, { ...opts, onFail: record });
      if (r.error) log('webhook', event, h.id, r.error);
      else await record(r); // 103차 Codex: 실패 시도는 onFail이 시도마다 이미 기록 — 마지막 실패를 또 남기지 않는다
    }));
  } catch (err) {
    log('webhook', event, err instanceof Error ? err.name : 'unknown');
  }
}

// 사람이 바운더리 하나를 바꾼 액션(성공한 뒤) → boundary.changed(그 행), 여러 행을 한꺼번에 바꾼 액션 → boundaries.changed
// (그 도시에서 이 요청 즈음 바뀐 행 전부 — 1분 여유라 직전 다른 변경이 섞일 수 있다), 시트 일일 거리 → daily.updated.
// 사용자 응답을 늦추지 않게 defer로 넘긴다.
const BOUNDARY_ACTIONS = new Set(['set_status', 'set_dates', 'set_manual_done', 'set_assignee', 'complete_on', 'uploader_take']); // 37차 complete_on · 178차 uploader_take
const BULK_ACTIONS = new Set(['assign_apply', 'assign_undo', 'sheet_import', 'sheet_city_boundaries', 'boundaries_finish']); // 37차 업로더 창 바운더리 완료
const DAILY_ACTIONS = new Set(['sheet_import', 'sheet_city_inactive']);
const BULK_SLACK_MS = 60_000;

// 16차 바운더리 편집: 이름 바꾸기 → boundary.changed(새 이름 행 + renamed_from), 지우기 → boundaries.changed
// (boundaries 빈 배열 + deleted = 지운 bid들 — 행이 없어 조회 API updated_since로는 안 보인다). out = 액션 응답.
export function afterAction(db: Db, fetchFn: FetchFn, log: Logger, defer: Defer, opts: HookOpts, action: string, body: Record<string, unknown>,
  out?: unknown): void {
  const city = body.city_id as number; // 액션이 성공했으니 검사를 통과한 값
  if (action === 'boundary_rename') {
    const renamed = out as { bid?: string; renamed_from?: string } | undefined;
    if (renamed?.bid && renamed.bid !== renamed.renamed_from) {
      defer(emit(db, fetchFn, log, 'boundary.changed', async () => {
        const rows = await db.rpc<unknown[]>('api_boundary_rows', { p_city: city, p_kind: null, p_status: null, p_since: null, p_bid: renamed.bid });
        return { boundary: rows?.[0] ?? null, renamed_from: renamed.renamed_from };
      }, opts));
    }
  }
  // 44차 [덮어쓰기]: 지운 것·새로 넣은 것을 한 번에 — boundaries = 그 종류 새 행 전부, deleted = 새 묶음에 없는 옛 bid
  // (delete_kind와 같은 이유: 지운 행은 조회 API updated_since에 안 보인다). 같은 token 재확정(replay)은 안 보낸다.
  if (action === 'boundaries_overwrite') {
    const r = out as { replay?: boolean; bids?: string[] } | undefined;
    if (r?.replay === false) {
      defer(emit(db, fetchFn, log, 'boundaries.changed', async () => {
        const rows = (await db.rpc<{ bid: string }[]>('api_boundary_rows', { p_city: city, p_kind: body.kind, p_status: null, p_since: null, p_bid: null })) ?? [];
        const now = new Set(rows.map((b) => b.bid));
        return { city_id: city, action, boundaries: rows, deleted: (r.bids ?? []).filter((b) => !now.has(b)) };
      }, opts));
    }
  }
  if (action === 'boundary_delete' || action === 'boundary_delete_kind') {
    const deleted = (out as { bids?: string[] } | undefined)?.bids ?? [];
    if (deleted.length > 0) {
      defer(emit(db, fetchFn, log, 'boundaries.changed', async () => ({ city_id: city, action, boundaries: [], deleted }), opts));
    }
  }
  if (BOUNDARY_ACTIONS.has(action)) {
    defer(emit(db, fetchFn, log, 'boundary.changed', async () => {
      const rows = await db.rpc<unknown[]>('api_boundary_rows', { p_city: city, p_kind: null, p_status: null, p_since: null, p_bid: body.bid });
      return { boundary: rows?.[0] ?? null };
    }, opts));
  }
  if (BULK_ACTIONS.has(action)) {
    const since = new Date(opts.now().getTime() - BULK_SLACK_MS).toISOString();
    defer(emit(db, fetchFn, log, 'boundaries.changed', async () => {
      const rows = (await db.rpc<unknown[]>('api_boundary_rows', { p_city: city, p_kind: null, p_status: null, p_since: since, p_bid: null })) ?? [];
      return { city_id: city, action, boundaries: rows };
    }, opts));
  }
  if (DAILY_ACTIONS.has(action) && Array.isArray(body.daily) && body.daily.length > 0) {
    const days = [...new Set(body.daily.map((d) => (d as { day: string }).day))].sort();
    defer(emit(db, fetchFn, log, 'daily.updated', async () => {
      const rows = (await db.rpc<{ day: string }[]>('api_daily_rows', { p_city: city, p_from: days[0], p_to: days.at(-1) })) ?? [];
      return { city_id: city, days, daily: rows.filter((r) => days.includes(r.day)) };
    }, opts));
  }
}
