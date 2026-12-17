// 12-16 N1 업로드 요청·기록(20261216000100_n1_requests.sql) — 관리자만(SQL이 본다). 왓츠앱 비서도 이 함수들을 그대로 부른다.
import { HttpError } from '../errors.ts';
import { riyadhToday } from '../validate.ts';
import { requiredDateArg, type AppCtx } from './app.ts';

function idArg(x: unknown): number {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 1) throw new HttpError(400, 'bad_request');
  return x;
}

function workerArg(x: unknown): string {
  if (typeof x !== 'string' || !x.trim() || x.length > 100) throw new HttpError(400, 'bad_request');
  return x.trim();
}

function pastDay(ctx: AppCtx, x: unknown): string {
  const day = requiredDateArg(x);
  if (day > riyadhToday(ctx.now)) throw new HttpError(400, 'bad_request');
  return day;
}

function optText(x: unknown, max: number): string | null {
  if (x == null) return null;
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  return x.slice(0, max);
}

const ERROR_SOURCES = new Set(['업로더', '실행기', '웹']);

export const N1_ACTIONS:Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  // 12-16 텔레그램 받기 요청(20261217000100_pc_jobs.sql) — 업로더(그 사람 이름으로 로그인)가 30초마다 가져가 자기 PC에 받는다.
  // 요청은 텔레그램 함수가 rpc로 바로(app_pc_job_request). 여기는 업로더 쪽만 — 누구 것인지는 SQL이 이름으로 본다.
  async pc_job_claim(ctx, body) {
    return { job: await ctx.db.rpc('app_pc_job_claim', { p_actor: ctx.name, p_worker: workerArg(body.worker_id) }) };
  },
  pc_job_update(ctx, body) {
    const status = body.status;
    if (typeof status !== 'string' || !['running', 'done', 'failed'].includes(status)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_pc_job_update', { p_actor: ctx.name, p_id: idArg(body.id), p_status: status,
      p_result: optText(body.result, 2000), p_error: optText(body.error, 2000) });
  },
  pc_job_files(ctx, body) {
    return ctx.db.rpc('app_pc_job_files', { p_actor: ctx.name, p_id: idArg(body.id) });
  },
  n1_request(ctx, body) {
    const useR = body.use_r ?? true;
    if (typeof useR !== 'boolean') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_n1_request', { p_actor: ctx.name, p_day: pastDay(ctx, body.day), p_use_r: useR });
  },
  n1_claim(ctx, body) {
    return ctx.db.rpc('app_n1_claim', { p_actor: ctx.name, p_worker: workerArg(body.worker_id) });
  },
  n1_manual(ctx, body) {
    return ctx.db.rpc('app_n1_manual', { p_actor: ctx.name, p_worker: workerArg(body.worker_id), p_day: pastDay(ctx, body.day) });
  },
  n1_update(ctx, body) {
    const status = body.status;
    if (typeof status !== 'string' || !['running', 'done', 'failed'].includes(status)) throw new HttpError(400, 'bad_request');
    if (body.partial != null && typeof body.partial !== 'boolean') throw new HttpError(400, 'bad_request');
    if (body.wizard != null && typeof body.wizard !== 'boolean') throw new HttpError(400, 'bad_request');
    const log = optText(body.log, Infinity);
    return ctx.db.rpc('app_n1_update', {
      p_actor: ctx.name, p_id: idArg(body.id), p_status: status, p_name: optText(body.name, 100), p_error: optText(body.error, 2000),
      p_partial: body.partial ?? null, p_log: log === null ? null : log.slice(-20000), // 꼬리만(최근 로그)
      ...(body.wizard === true ? { p_wizard: true } : {}), // 12-16 업로더 v73: iWizard 켜기 직전(이 뒤로는 취소 안 됨)
    });
  },
  n1_cancel(ctx, body) {
    return ctx.db.rpc('app_n1_cancel', { p_actor: ctx.name, p_id: idArg(body.id) });
  },
  n1_live(ctx) {
    return ctx.db.rpc('app_n1_live', { p_actor: ctx.name });
  },
  n1_log(ctx, body) {
    return ctx.db.rpc('app_n1_log', { p_actor: ctx.name, p_id: idArg(body.id) });
  },
  // 12-17 문제 기록(20261217000500_app_errors.sql): 업로더·실행기·웹이 스스로 못 푼 일을 남기면 관리자 텔레그램으로(BOT_FLUSH).
  // 누가 = 로그인한 이름(보내는 쪽이 못 바꾼다). 글 길이는 SQL이 자른다.
  error_report(ctx, body) {
    const src = body.source;
    if (typeof src !== 'string' || !ERROR_SOURCES.has(src)) throw new HttpError(400, 'bad_request');
    const text = (x: unknown, max: number) => (typeof x === 'string' ? x.slice(0, max) : '');
    const place = text(body.place, 120), message = text(body.message, 1000);
    if (!place.trim() || !message.trim()) throw new HttpError(400, 'bad_request');
    const pc = text(body.pc, 60).trim();
    return ctx.db.rpc('app_error_report', { p_source: src, p_who: pc ? `${ctx.name} · ${pc}` : ctx.name, p_place: place,
      p_message: message, p_detail: text(body.detail, 2000) });
  },
  errors_get(ctx) {
    return ctx.db.rpc('app_errors_get', { p_actor: ctx.name });
  },
  errors_resolve(ctx, body) {
    return ctx.db.rpc('app_errors_resolve', { p_actor: ctx.name, p_id: idArg(body.id) });
  },
  // 12-16 텔레그램 비서 쓸 사람(20261216000200_assistant.sql) — 웹 [설정] 「텔레그램 비서」. 관리자만(SQL).
  // 12-16 허가한 단톡방(20261217000400_bot_groups.sql) — 관리자만(SQL)
  bot_groups_get(ctx) {
    return ctx.db.rpc('app_bot_groups_get', { p_actor: ctx.name });
  },
  bot_groups_set(ctx, body) {
    const ids = body.enabled;
    if (!Array.isArray(ids) || ids.length > 100 || ids.some((x) => typeof x !== 'number' || !Number.isSafeInteger(x))) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_bot_groups_set', { p_actor: ctx.name, p_enabled: ids });
  },
  // 12-17 사용자 「최대한 텔레그램 인증 최소한으로」: 웹에 로그인한 사람 누구나 — 한 번 쓰는 연결 링크(10분). 텔레그램에서 [시작]만 누르면 연결.
  async bot_link(ctx) {
    const bot = String((ctx.env as unknown as { TG_BOT_USERNAME?: string }).TG_BOT_USERNAME ?? '').replace(/^@/, '');
    if (!/^\w{3,64}$/.test(bot)) throw new HttpError(503, 'bot_not_configured');
    const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, '-').replace(/\//g, '_');
    await ctx.db.rpc('app_bot_link', { p_actor: ctx.name, p_token: token });
    return { url: `https://t.me/${bot}?start=${token}`, bot };
  },
  bot_users_get(ctx) {
    return ctx.db.rpc('app_bot_users_get', { p_actor: ctx.name });
  },
  bot_users_set(ctx, body) {
    const rows = body.rows;
    if (!Array.isArray(rows) || rows.length > 200) throw new HttpError(400, 'bad_request');
    const clean = rows.map((r) => {
      if (!r || typeof r !== 'object' || typeof r.name !== 'string' || typeof r.tg_id !== 'string') throw new HttpError(400, 'bad_request');
      if ((r.enabled != null && typeof r.enabled !== 'boolean') || (r.can_command != null && typeof r.can_command !== 'boolean')) {
        throw new HttpError(400, 'bad_request');
      }
      const tg_id = r.tg_id.trim();
      if (!/^[0-9]{3,20}$/.test(tg_id)) throw new HttpError(400, 'bad_request');
      return { name: r.name, tg_id, enabled: r.enabled ?? true, can_command: r.can_command ?? false };
    });
    return ctx.db.rpc('app_bot_users_set', { p_actor: ctx.name, p_rows: clean });
  },
};
