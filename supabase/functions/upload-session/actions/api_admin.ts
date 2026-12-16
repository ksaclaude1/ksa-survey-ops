// 10차 [설정] → [외부 API] 액션(관리자만 — SQL app_api_*가 확인). 키·웹훅 비밀값은 여기서 만들어 응답에 한 번만 싣는다:
// 키는 sha256만 저장(다시 못 본다), 웹훅 비밀값은 서명에 써야 해서 원문 저장(화면·API로 다시 안 나감).
import { sha256Hex } from '../auth.ts';
import { HttpError } from '../errors.ts';
import { deliver, envelope, realSleep } from '../webhook.ts';
import type { AppCtx } from './app.ts';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const EVENTS = ['compute.finished', 'boundary.changed', 'boundaries.changed', 'daily.updated'];

// ksa_ + base32 40자(25바이트 = 200비트 난수).
export function newApiKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(25));
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return `ksa_${out}`;
}

export function newWebhookSecret(): string {
  return `whsec_${Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function labelArg(x: unknown): string {
  const s = typeof x === 'string' ? x.trim() : '';
  if (s.length < 1 || s.length > 40) throw new HttpError(400, 'bad_request');
  return s;
}

function idArg(x: unknown): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1) throw new HttpError(400, 'bad_request');
  return x;
}

function httpsUrlArg(x: unknown): string {
  if (typeof x !== 'string' || x.length > 500) throw new HttpError(400, 'bad_request');
  let u: URL;
  try {
    u = new URL(x.trim());
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (u.protocol !== 'https:' || u.username || u.password) throw new HttpError(400, 'bad_request');
  return u.toString();
}

function eventsArg(x: unknown): string[] {
  if (!Array.isArray(x) || x.length < 1 || !x.every((e) => EVENTS.includes(e)) || new Set(x).size !== x.length) {
    throw new HttpError(400, 'bad_request');
  }
  return x as string[];
}

export const API_ADMIN_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  api_list(ctx) {
    return ctx.db.rpc('app_api_list', { p_actor: ctx.name });
  },
  api_logs(ctx) { // 103차 [외부 API] → 로그(조회 API 요청·웹훅 시도, 최근 200줄씩)
    return ctx.db.rpc('app_api_logs', { p_actor: ctx.name, p_limit: 200 });
  },
  async api_key_create(ctx, body) {
    const label = labelArg(body.label);
    const key = newApiKey();
    const row = await ctx.db.rpc<Record<string, unknown>>('app_api_key_create', {
      p_actor: ctx.name, p_label: label, p_hash: await sha256Hex(key), p_tail: key.slice(-4),
    });
    return { ...row, key };
  },
  api_key_revoke(ctx, body) {
    return ctx.db.rpc('app_api_key_revoke', { p_actor: ctx.name, p_id: idArg(body.id) });
  },
  async api_webhook_create(ctx, body) {
    const secret = newWebhookSecret();
    const row = await ctx.db.rpc<Record<string, unknown>>('app_api_webhook_create', {
      p_actor: ctx.name, p_label: labelArg(body.label), p_url: httpsUrlArg(body.url), p_events: eventsArg(body.events), p_secret: secret,
    });
    return { ...row, secret };
  },
  api_webhook_set(ctx, body) {
    if (typeof body.active !== 'boolean') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_api_webhook_set', { p_actor: ctx.name, p_id: idArg(body.id), p_active: body.active });
  },
  async api_webhook_delete(ctx, body) {
    await ctx.db.rpc('app_api_webhook_delete', { p_actor: ctx.name, p_id: idArg(body.id) });
    return { ok: true };
  },
  // [테스트 보내기]: ping 한 번(재시도 없음 — 화면이 기다린다). 결과는 화면과 last_status 둘 다.
  async api_webhook_test(ctx, body) {
    const hook = await ctx.db.rpc<{ id: number; url: string; secret: string }>('app_api_webhook_target', { p_actor: ctx.name, p_id: idArg(body.id) });
    const { id, body: text } = envelope('ping', ctx.now, {});
    const r = await deliver(ctx.fetchFn, hook, 'ping', id, text, { now: () => new Date(), sleep: realSleep, delaysS: [] });
    await ctx.db.rpc('api_webhook_result', { p_id: hook.id, p_event: 'ping', p_status: r.status, p_error: r.error });
    return r;
  },
};
