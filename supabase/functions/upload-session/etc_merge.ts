// 30차 ETC 병합(사용자 요청 2026-11-06): 그날 전원 제출(또는 다시 올림·[다시 병합]) → etc_merges '대기' → GitHub repository_dispatch
// 'etc_merge'(.github/workflows/etc-merge.yml, Windows 러너가 ci/etc_merge.py로 병합해 ETC/ETC_병합/{날짜}_ETC/etc.db로 올린다).
// 화면: etc_merge_status(오늘 상태) → '완료'면 [ETC 내려받기] = etc_merge_get(Drive에서 그대로 흘려보냄). 토큰·URL은 로그에 안 남긴다.
import type { Env } from './auth.ts';
import type { Db } from './db.ts';
import type { FetchFn, Logger } from './google_token.ts';
import type { AppCtx } from './actions/app.ts';
import { HttpError } from './errors.ts';
import { isCalendarDay, riyadhToday } from './validate.ts';
import { ETC_BASE_NAME, ETC_IMPORT_RE, ETC_MERGED_NAME, etcBaseDir, etcDir, etcMergedDayDir, roadControlDir, ROAD_CONTROL_ZIP_RE, roadControlOldZipName, roadControlZipName } from './paths.ts';
import { dispatchGithub, githubConfigured, reportDispatch } from './compute.ts';

// 병합본 상한(리뷰 m5) — Edge 실행 시간 제한(150~400 s)이 스트림에도 걸린다. 화면은 100 MB를 넘으면 {offset, length} 조각으로 받는다.
export const MAX_ETC_BYTES = 300 * 1024 * 1024;
export const MAX_ETC_CHUNK = 32 * 1024 * 1024;
// 90차 공사정보 GeoJSON 상한 — 하루 수백 건이면 수백 KB. 넘으면 413(조각 받기는 필요해지면).
export const MAX_ROAD_BYTES = 50 * 1024 * 1024;


const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD'(실제 날짜) · 오늘 이하. 없으면 오늘(리야드). */
export function dayArg(x: unknown, now: Date): string {
  const today = riyadhToday(now);
  if (x === undefined || x === null) return today;
  if (typeof x !== 'string' || !ISO_RE.test(x) || !isCalendarDay(x.replaceAll('-', '')) || x > today) {
    throw new HttpError(400, 'bad_request');
  }
  return x;
}

// 32차 이전 ETC 들여오기 — 한 번에 다루는 날짜 수 상한(화면이 이보다 많으면 나눠 보낸다). 러너는 범위를 시간 안에서 차례로 돌고
// 넘치면 남은 범위를 스스로 다시 보낸다(ci/etc_merge.py merge_range).
export const MAX_IMPORT_DAYS = 120;

/** 날짜 목록(1~MAX_IMPORT_DAYS개, 겹침 없음, 각각 dayArg) → 오름차순. */
function daysArg(x: unknown, now: Date): string[] {
  if (!Array.isArray(x) || x.length === 0 || x.length > MAX_IMPORT_DAYS || x.some((d) => d === null || d === undefined)) {
    throw new HttpError(400, 'bad_request');
  }
  const days = x.map((d) => dayArg(d, now));
  if (new Set(days).size !== days.length) throw new HttpError(400, 'bad_request');
  return days.sort();
}

async function requireAdmin(ctx: AppCtx): Promise<void> {
  const me = await ctx.db.rpc<{ is_admin?: boolean }>('app_me', { p_actor: ctx.name });
  if (me?.is_admin !== true) throw new HttpError(403, 'forbidden');
}

async function send(db: Db, env: Env, fetchFn: FetchFn, day: string, seq: number): Promise<void> {
  try {
    await dispatchGithub(env, fetchFn, 'etc_merge', { day });
  } catch (err) {
    // 대기로 남겨 두면 화면이 "대기 중"으로 속는다 — 실패로 닫는다(seq가 같을 때만).
    await db.rpc('etc_merge_finish', {
      p_day: day, p_seq: seq, p_status: '실패', p_files: null, p_size: null, p_file_name: null, p_error: 'dispatch_failed',
    }).catch(() => {});
    throw err;
  }
}

// compute.ts afterSubmission 끝에서(day = 'YYYY-MM-DD'). 절대 던지지 않는다 — 업로드 응답을 실패로 만들면 안 된다(cron이 받친다).
// 152차 always = 영상조사DB의 지난 날: 전원 검사 없이 대기로(etc_merge_queue — 30분 안 대기면 null, 그 대기가 이 파일도 집는다).
export async function afterSubmissionEtc(db: Db, env: Env, fetchFn: FetchFn, log: Logger, day: string, always = false): Promise<void> {
  if (!githubConfigured(env)) return; // compute 쪽이 이미 github_not_configured를 남겼다
  try {
    const seq = always
      ? await db.rpc<number | null>('etc_merge_queue', { p_day: day, p_force: false })
      : await db.rpc<number | null>('etc_merge_request', { p_day: day });
    if (seq != null) await send(db, env, fetchFn, day, seq);
  } catch (err) {
    log('etc_merge', err instanceof HttpError ? err.code : 'unknown');
    if (err instanceof HttpError && err.code === 'dispatch_failed') await reportDispatch(db, `ETC 병합 ${day}`, err); // 12-17 점검
  }
}

// 96차: 납품 = 그날 새 건만(네이버 회신) — 화면이 고른 날의 N1_road_control_v{YYYYMMDD}_all.zip.
async function roadControlFile(ctx: AppCtx, day: string) {
  const folder = await ctx.storage.findPath(roadControlDir());
  if (!folder) return null;
  const files = (await ctx.storage.listFiles(folder)).filter((f) => ROAD_CONTROL_ZIP_RE.test(f.name) && f.md5 !== '');
  // 121차: 새 이름 먼저, 그 전에 올라간 날은 옛 이름(v{그날}_all)
  return [roadControlZipName(day), roadControlOldZipName(day)].map((n) => files.find((f) => f.name === n)).find(Boolean) ?? null;
}

export const ETC_MERGE_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  // 활성 사용자 누구나 — {day?} → {day, status|null, files, size, file_name, finished_at, requested_at, error(관리자만)}
  etc_merge_status(ctx, body) {
    return ctx.db.rpc('app_etc_merge_status', { p_actor: ctx.name, p_day: dayArg(body.day, ctx.now) });
  },
  // 관리자 [다시 병합] — 권한은 SQL. GitHub 설정 전이면 503(compute_request와 같음).
  async etc_merge_request(ctx, body) {
    const day = dayArg(body.day, ctx.now);
    if (!githubConfigured(ctx.env)) throw new HttpError(503, 'github_not_configured');
    const seq = await ctx.db.rpc<number>('app_etc_merge_request', { p_actor: ctx.name, p_day: day });
    await send(ctx.db, ctx.env, ctx.fetchFn, day, seq);
    return { ok: true };
  },
  // 32차 — 날짜 여러 개의 상태를 한 번에(들여오기 대화상자의 병합 진행). [{day, status, …}] — etc_merge_status와 같은 모양.
  async etc_merge_statuses(ctx, body) {
    const days = daysArg(body.days, ctx.now);
    const out = [];
    for (const d of days) out.push(await ctx.db.rpc('app_etc_merge_status', { p_actor: ctx.name, p_day: d }));
    return out;
  },
  // 32차 관리자 — 들여오기 미리보기: 날짜마다 그날 ETC 폴더에 앱이 올린 *_etc.db({name, md5, size}, md5 '' = 덜 올라간 자리) + 병합 상태.
  // 사람이 Drive 웹에서 넣은 파일은 앱 권한(drive.file)으로 안 보인다 — 그래서 들여오기가 필요하다.
  async etc_import_check(ctx, body) {
    const days = daysArg(body.days, ctx.now);
    await requireAdmin(ctx);
    const out: Record<string, unknown> = {};
    for (const d of days) {
      const folder = await ctx.storage.findPath(etcDir(d.replaceAll('-', '')));
      const files = folder ? await ctx.storage.listFiles(folder) : [];
      out[d] = {
        files: files.filter((f) => ETC_IMPORT_RE.test(f.name)).map((f) => ({ name: f.name, md5: f.md5, size: f.size })),
        merge: await ctx.db.rpc('app_etc_merge_status', { p_actor: ctx.name, p_day: d }),
      };
    }
    return out;
  },
  // 32차 관리자 — 들여온 날짜들을 '대기'로(날마다 새 seq) + dispatch 한 번 {from, to}: 러너가 from부터 오름차순으로 사슬을 다시 만든다
  // (뒤 날짜의 기존 병합본까지, 7일 상한 없이 — 시간이 넘치면 러너가 남은 범위를 다시 보낸다). 보내기 실패면 그 날들을 실패로 닫는다.
  async etc_import_merge(ctx, body) {
    const days = daysArg(body.days, ctx.now);
    if (!githubConfigured(ctx.env)) throw new HttpError(503, 'github_not_configured');
    const seqs: number[] = [];
    for (const d of days) seqs.push(await ctx.db.rpc<number>('app_etc_merge_request', { p_actor: ctx.name, p_day: d }));
    const range = { from: days[0], to: days[days.length - 1] };
    try {
      await dispatchGithub(ctx.env, ctx.fetchFn, 'etc_merge', range);
    } catch (err) {
      for (const [i, d] of days.entries()) {
        await ctx.db.rpc('etc_merge_finish', {
          p_day: d, p_seq: seqs[i], p_status: '실패', p_files: null, p_size: null, p_file_name: null, p_error: 'dispatch_failed',
        }).catch(() => {});
      }
      throw err;
    }
    return { ok: true, ...range };
  },
  // 관리자 — [설정]의 시작 기준 DB 한 줄({size, modified} | null).
  async etc_base_info(ctx) {
    await requireAdmin(ctx);
    const folder = await ctx.storage.findPath(etcBaseDir());
    const f = folder ? await ctx.storage.findFile(folder, ETC_BASE_NAME) : null;
    return f && f.md5 !== '' ? { name: ETC_BASE_NAME, size: f.size, modified: f.modified ?? null } : null;
  },
  // 활성 사용자 누구나 — {day?} 그날 공사정보 묶음 {name, size} | null (96차: N1_road_control_v{그날}_all.zip = 그날 새 건 json + SHP).
  async road_control_info(ctx, body) {
    await ctx.db.rpc('app_me', { p_actor: ctx.name }); // 활성 사용자가 아니면 not_found
    const f = await roadControlFile(ctx, dayArg(body.day, ctx.now));
    return f ? { name: f.name, size: f.size } : null;
  },
  // 활성 사용자 누구나 — {day?} 그날 묶음 zip 바이트. 없으면 404.
  async road_control_get(ctx, body) {
    await ctx.db.rpc('app_me', { p_actor: ctx.name });
    const file = await roadControlFile(ctx, dayArg(body.day, ctx.now));
    if (!file) throw new HttpError(404, 'not_found');
    if (file.size > MAX_ROAD_BYTES) throw new HttpError(413, 'too_large');
    const stream = await ctx.storage.getBytes(file.id);
    if (!stream) throw new HttpError(500, 'internal');
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'application/zip', 'Cache-Control': 'no-store', 'Content-Length': String(file.size) },
    });
  },
  // 136차 업로더 [ETC 내려받기](사용자 「업로더에도 etc 내려받기 버튼」): 활성 사용자 누구나 — 그날 병합본 Drive 파일 {id, size, md5} + 토큰.
  // exe가 Drive에서 바로 받는다(Edge로 흘려보내면 30 MB × 사람 수만큼 Supabase 나가는 양이 늘어 11-20 같은 제한에 걸린다). 없으면 null.
  // ponytail: 토큰은 drive.file 범위(앱이 만든 파일 전부) 1시간짜리 — 관리자 download_list와 같은 수준을 조사자 exe에도 준다. 범위를 좁히려면 파일별 서명 URL(Edge 프록시)로.
  async etc_merged_file(ctx, body) {
    const day = dayArg(body.day, ctx.now);
    await ctx.db.rpc('app_me', { p_actor: ctx.name }); // 활성 사용자가 아니면 not_found
    const folder = await ctx.storage.findPath(etcMergedDayDir(day.replaceAll('-', '')));
    const file = folder ? await ctx.storage.findFile(folder, ETC_MERGED_NAME) : null;
    if (!file || file.md5 === '') return null;
    const { token, expiresIn } = await ctx.storage.accessToken();
    return { day, id: file.id, size: file.size, md5: file.md5, access_token: token, expires_in: expiresIn };
  },
  // 활성 사용자 누구나 — 병합본 바이트(스트림). 없으면 404. {offset, length, size}면 그 조각만(206 아님 — 화면이 이어 붙인다). size = 화면이
  // 아는 전체 크기 — 다르면(받는 사이 다시 병합돼 파일이 바뀜) 409 changed: 옛 앞부분과 새 뒷부분이 섞인 파일을 만들지 않게(재리뷰 n4).
  async etc_merge_get(ctx, body) {
    const day = dayArg(body.day, ctx.now);
    const ranged = body.offset !== undefined || body.length !== undefined;
    const offset = body.offset, length = body.length, size = body.size;
    if (ranged && !(Number.isInteger(offset) && (offset as number) >= 0 && Number.isInteger(length)
      && (length as number) >= 1 && (length as number) <= MAX_ETC_CHUNK && Number.isInteger(size))) throw new HttpError(400, 'bad_request');
    await ctx.db.rpc('app_me', { p_actor: ctx.name }); // 활성 사용자가 아니면 not_found
    const folder = await ctx.storage.findPath(etcMergedDayDir(day.replaceAll('-', '')));
    const file = folder ? await ctx.storage.findFile(folder, ETC_MERGED_NAME) : null;
    if (!file || file.md5 === '') throw new HttpError(404, 'not_found');
    if (file.size > MAX_ETC_BYTES) throw new HttpError(413, 'too_large');
    let range: [number, number] | undefined;
    let len = file.size;
    if (ranged) {
      if (size !== file.size) throw new HttpError(409, 'changed');
      if ((offset as number) >= file.size) throw new HttpError(400, 'bad_request');
      range = [offset as number, Math.min(file.size, (offset as number) + (length as number)) - 1];
      len = range[1] - range[0] + 1;
    }
    const stream = await ctx.storage.getBytes(file.id, range);
    if (!stream) throw new HttpError(500, 'internal');
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': String(len),
        'X-Total-Size': String(file.size), // 조각 받기: 화면이 전체 크기를 맞춰 본다
      },
    });
  },
};
