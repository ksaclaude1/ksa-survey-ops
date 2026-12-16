// 37차: 현장 조사자·바운더리 완료(app.ts와 따로 — 다른 브랜치가 app.ts를 고친다).
//   set_field_done {city_id, bid, done} — 현황 비고 [현장 완료] 체크. 관리자 또는 담당 조사자, 체크는 담당자가 현장 조사자일 때만(SQL).
//   set_video_note {city_id, bid, note} — 영상 조사 현황 '영상 조사자'(39차 — 예전 메모 칸, 관리자만: 사용자 "입력할 수 있는 사람은 관리자만").
//   video_remove {city_id, bid} — 38차 영상 조사 현황에서 빼기(관리자·담당자).
//   set_video_done {city_id, bid, done, day?} — 영상 조사 완료(관리자·담당자) · complete_on {city_id, bid, day} — 고른 날로 사람 완료.
//   "둘 다 완료"는 화면이 두 액션을 차례로 부른다 — 한쪽이 실패해도 다른 쪽은 남고 화면이 알린다.
//   uploader_boundaries {city_id?} — 업로더 창 [바운더리 완료] 목록(내 담당, 관리자는 그 도시 전부).
//   uploader_take {city_id, bid} — 178차 rst로 알아본 남의 바운더리 담당자를 나로.
//   boundaries_finish {city_id, bids[], day, video?} — 고른 바운더리 완료(현장 조사자 바운더리는 현장 완료). day = 오늘−7 ~ 오늘(리야드).
//   video: true = 영상 조사 목록에 있는 것은 영상 조사도 같은 날 완료.
// 권한·담당 확인은 SQL(20261107000200_rk4_field.sql)이 바운더리마다 다시 한다.
import { HttpError } from '../errors.ts';
import { riyadhToday } from '../validate.ts';
import type { AppCtx } from './app.ts';

const MAX_BIDS = 500;
export const MAX_NOTE = 1000;
// 39차(사용자 "메모 칸 말고 영상 조사자로, 짧은 텍스트"): 앞뒤 다듬은 길이 30자까지 — DB(video_note)는 1000 그대로.
export const MAX_VIDEO_SURVEYOR = 30;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function cityArg(x: unknown): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1) throw new HttpError(400, 'bad_request');
  return x;
}

function bidArg(x: unknown): string {
  if (typeof x !== 'string' || x.length < 1 || x.length > 60) throw new HttpError(400, 'bad_request');
  return x;
}

// 실제 달력 날짜만(2026-02-30 같은 값이 Postgres 캐스트 오류 500으로 새지 않게 — app.ts dateOrNullArg와 같은 방식).
export function dayArg(x: unknown): string {
  const m = typeof x === 'string' ? DATE_RE.exec(x) : null;
  if (!m) throw new HttpError(400, 'bad_request');
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(ms).toISOString().slice(0, 10) !== x) throw new HttpError(400, 'bad_request');
  return x as string;
}

function bidsArg(x: unknown): string[] {
  if (!Array.isArray(x) || x.length < 1) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_BIDS) throw new HttpError(413, 'too_large');
  return [...new Set(x.map(bidArg))];
}

export const FIELD_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  set_field_done(ctx, body) {
    if (typeof body.done !== 'boolean') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_set_field_done', {
      p_actor: ctx.name, p_city: cityArg(body.city_id), p_bid: bidArg(body.bid), p_done: body.done,
      p_day: null, p_today: riyadhToday(ctx.now),
    });
  },
  // 영상 조사 현황 '영상 조사자'(video_note 칸) — 39차: 관리자만(여기서 403, SQL은 활성 사용자 확인 그대로). 다듬어 30자까지, 빈 글 = 지우기.
  async set_video_note(ctx, body) {
    if (typeof body.note !== 'string' || body.note.trim().length > MAX_VIDEO_SURVEYOR) throw new HttpError(400, 'bad_request');
    const me = await ctx.db.rpc<{ is_admin?: boolean }>('app_me', { p_actor: ctx.name });
    if (me?.is_admin !== true) throw new HttpError(403, 'forbidden');
    return ctx.db.rpc('app_set_video_note', { p_actor: ctx.name, p_city: cityArg(body.city_id), p_bid: bidArg(body.bid), p_note: body.note });
  },
  // 영상 조사 완료/되돌리기 — 활성 조사자·관리자 누구나(SQL). day = 고른 날(없으면 오늘, 오늘보다 뒤는 400).
  set_video_done(ctx, body) {
    if (typeof body.done !== 'boolean') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_set_video_done', {
      p_actor: ctx.name, p_city: cityArg(body.city_id), p_bid: bidArg(body.bid), p_done: body.done,
      p_day: body.day === undefined || body.day === null ? null : dayArg(body.day), p_today: riyadhToday(ctx.now),
    });
  },
  // 38차 영상 조사 현황 [삭제] — 관리자·담당자(SQL). 현장 완료·메모·영상 조사 완료를 지우고 자동 체크도 다시 안 함.
  video_remove(ctx, body) {
    return ctx.db.rpc('app_video_remove', { p_actor: ctx.name, p_city: cityArg(body.city_id), p_bid: bidArg(body.bid) });
  },
  // 고른 날로 사람 완료(영상 조사 [둘 다 완료]) — 관리자 또는 담당 조사자(SQL app_set_status). day = 오늘−7 ~ 오늘.
  complete_on(ctx, body) {
    return ctx.db.rpc('app_complete_on', {
      p_actor: ctx.name, p_city: cityArg(body.city_id), p_bid: bidArg(body.bid), p_day: dayArg(body.day),
      p_today: riyadhToday(ctx.now),
    });
  },
  uploader_boundaries(ctx, body) {
    // 113차: bids가 오면(업로더 v26) 이번에 올릴 rst에서 알아본 bid만 — 모든 도시에서, 도시 이름을 붙여
    if (body.bids !== undefined) {
      // 178차: others: true(업로더 v38)면 남의 담당·미배정도(mine = false) — [내 이름으로] 바꿀 수 있게
      return ctx.db.rpc('app_uploader_boundaries_bids', {
        p_actor: ctx.name, p_bids: bidsArg(body.bids), p_today: riyadhToday(ctx.now), p_others: body.others === true,
      });
    }
    return ctx.db.rpc('app_uploader_boundaries', {
      p_actor: ctx.name, p_city_id: body.city_id === undefined || body.city_id === null ? null : cityArg(body.city_id),
      p_today: riyadhToday(ctx.now),
    });
  },
  // 178차: 업로드한 rst의 바운더리 담당자를 나로(활성 조사자만, 끝난 것은 400 — SQL). 현황에도 그대로 보인다.
  uploader_take(ctx, body) {
    return ctx.db.rpc('app_uploader_take', { p_actor: ctx.name, p_city: cityArg(body.city_id), p_bid: bidArg(body.bid) });
  },
  boundaries_finish(ctx, body) {
    return ctx.db.rpc('app_boundaries_finish', {
      p_actor: ctx.name, p_city: cityArg(body.city_id), p_bids: bidsArg(body.bids), p_day: dayArg(body.day),
      p_today: riyadhToday(ctx.now), p_video: body.video === true, // 영상 조사도 같이 완료(화면이 물어 본 답)
    });
  },
};
