// 34차 통제정보(사용자 요청 2026-11-07): SDI 굴착(공사구간) — 러너(ci/digging.py, .github/workflows/digging.yml)가 매일 도시별 SHP zip을
// Drive 시스템/통제정보/{YYYYMMDD}/ 에 올리고 control_info에 file_id를 남긴다. 화면: control_info_status(도시 버튼) → control_info_get(zip 바이트,
// 크면 조각). 관리자 [설정]: PAR(OCI 링크) 저장(돌려주지 않음)·상태·[지금 받기](repository_dispatch 'digging'). PAR·토큰은 로그에 안 남긴다.
import type { AppCtx } from './actions/app.ts';
import { HttpError } from './errors.ts';
import { isCalendarDay } from './validate.ts';
import { dispatchGithub, githubConfigured } from './compute.ts';
import { MAX_ETC_BYTES, MAX_ETC_CHUNK } from './etc_merge.ts';

// ci/digging.py PAR_RE·SQL control_info_par_ok와 같다(RIPC_daily fetch_ripc.py와 같은 버킷). 끝 '/'는 없으면 붙인다.
export const PAR_RE = /^https:\/\/[A-Za-z0-9.-]+\.oci\.customer-oci\.com\/p\/[^/\s<>|]+\/n\/[^/\s<>|]+\/b\/prod_partner_common\/o\/$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

function cityArg(x: unknown): number {
  if (!Number.isSafeInteger(x) || (x as number) < 1) throw new HttpError(400, 'bad_request');
  return x as number;
}

function parArg(x: unknown): string {
  if (typeof x !== 'string') throw new HttpError(400, 'bad_request');
  const v = x.trim();
  const url = v.endsWith('/') ? v : `${v}/`;
  if (url.length > 1000 || !PAR_RE.test(url)) throw new HttpError(400, 'bad_request');
  return url;
}

export const CONTROL_INFO_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  // 활성 사용자 누구나 — {city_id} → {latest:{day,status,count,file_name,size}|null, days:[…], run:{day,status,error,finished_at}|null}
  control_info_status(ctx, body) {
    return ctx.db.rpc('app_control_info_status', { p_actor: ctx.name, p_city: cityArg(body.city_id) });
  },
  // 176차 업로더(도시를 모른다) — 내 도시(배정 바운더리가 가장 많은 도시)의 control_info_status + city 이름, 도시가 없으면 null
  control_info_mine(ctx) {
    return ctx.db.rpc('app_control_info_mine', { p_actor: ctx.name });
  },
  // 활성 사용자 누구나 — 그 도시 zip 바이트(day 없으면 가장 최근 '완료'). {offset, length, size}면 그 조각만(etc_merge_get과 같은 규칙:
  // size = 화면이 아는 전체 크기, 다르면 409 changed — 같은 날 다시 받아 파일이 바뀐 경우).
  async control_info_get(ctx, body) {
    const city = cityArg(body.city_id);
    const day = body.day;
    if (day !== undefined && day !== null && (typeof day !== 'string' || !ISO_RE.test(day) || !isCalendarDay(day.replaceAll('-', '')))) {
      throw new HttpError(400, 'bad_request');
    }
    const ranged = body.offset !== undefined || body.length !== undefined;
    const offset = body.offset, length = body.length, size = body.size;
    if (ranged && !(Number.isInteger(offset) && (offset as number) >= 0 && Number.isInteger(length)
      && (length as number) >= 1 && (length as number) <= MAX_ETC_CHUNK && Number.isInteger(size))) throw new HttpError(400, 'bad_request');
    const f = await ctx.db.rpc<{ file_id: string; size: number | null }>('app_control_info_file', { p_actor: ctx.name, p_city: city, p_day: day ?? null });
    const total = Number(f.size ?? 0);
    if (!f.file_id || !(total > 0)) throw new HttpError(404, 'not_found');
    if (total > MAX_ETC_BYTES) throw new HttpError(413, 'too_large');
    let range: [number, number] | undefined;
    let len = total;
    if (ranged) {
      if (size !== total) throw new HttpError(409, 'changed');
      if ((offset as number) >= total) throw new HttpError(400, 'bad_request');
      range = [offset as number, Math.min(total, (offset as number) + (length as number)) - 1];
      len = range[1] - range[0] + 1;
    }
    const stream = await ctx.storage.getBytes(f.file_id, range);
    if (!stream) throw new HttpError(500, 'internal');
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'application/zip', 'Cache-Control': 'no-store', 'Content-Length': String(len), 'X-Total-Size': String(total) },
    });
  },
  // 관리자 — [설정] 칸: {par_set, par_saved_at, run} (PAR 원문은 없음)
  control_info_admin(ctx) {
    return ctx.db.rpc('app_control_info_admin', { p_actor: ctx.name });
  },
  // 관리자 — PAR 저장(덮어씀). 모양 검사는 여기와 SQL 두 번. 돌려주는 것은 저장 뒤 상태(control_info_admin과 같은 모양).
  async control_info_par_set(ctx, body) {
    const url = parArg(body.url);
    await ctx.db.rpc('app_control_info_par_set', { p_actor: ctx.name, p_url: url });
    return ctx.db.rpc('app_control_info_admin', { p_actor: ctx.name });
  },
  // 39차 관리자 [도시 설정] "통제정보 아마나" — {city_id} → {choice(null = 자동), values:[{value,count}], day}
  control_info_ammana(ctx, body) {
    return ctx.db.rpc('app_control_info_ammana', { p_actor: ctx.name, p_city: cityArg(body.city_id) });
  },
  // 39차 관리자 — {city_id, value(null·'' = 자동)} → 같은 모양. 다음 받기부터 적용.
  control_info_set_ammana(ctx, body) {
    const v = body.value;
    if (v !== null && v !== undefined && (typeof v !== 'string' || v.length > 255)) throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_control_info_set_ammana', { p_actor: ctx.name, p_city: cityArg(body.city_id), p_value: v ?? null });
  },
  // 관리자 [지금 받기] — 오늘 실행을 '대기'로 + dispatch 'digging'. 보내기 실패면 '실패'(dispatch_failed)로 닫는다.
  async control_info_request(ctx) {
    if (!githubConfigured(ctx.env)) throw new HttpError(503, 'github_not_configured');
    const day = await ctx.db.rpc<string>('app_control_info_request', { p_actor: ctx.name });
    try {
      await dispatchGithub(ctx.env, ctx.fetchFn, 'digging', {});
    } catch (err) {
      await ctx.db.rpc('control_info_abort', { p_day: day, p_error: 'dispatch_failed' }).catch(() => {}); // 그 날만(리뷰 m6)
      throw err;
    }
    return { ok: true, day };
  },
};
