// 174차 영상조사 관리시트 연동(docs/superpowers/specs/2026-11-29-video-sheet-sync-design.md): 영상조사DB 업로드가 끝날 때마다
// 주소가 저장된 도시마다 시트 탭을 읽어 줄 전부(완료 여부 포함, 175차) → app_video_sheet_apply. 업로드는 이 결과와 상관없이 성공 — 절대 throw 안 함,
// 실패는 video_sheet_runs → [실패 로그]. 줄 고르기(videoSheetRows)는 시트 호출 없는 순수 함수.
import type { AppCtx } from './actions/app.ts';
import { listTabs, readTab } from './actions/sheets.ts';
import { dateIso } from './sheet_write.ts';
import { riyadhToday } from './validate.ts';

/** ok = 작업상태 `완료`(175차: 완료 아닌 줄도 보낸다 — 바운더리 기간 안에 하나라도 있으면 그 바운더리는 아직). */
export type VideoSheetRow = { p: string; d: string; ok: boolean; c: string | null; w: string | null };

const norm = (s: unknown) => String(s ?? '').trim();

/** 달력에 있는 날짜만 ISO(리뷰: '2026-11-31' 한 칸이 SQL ::date에서 도시 전체 반영을 막았다). */
function realDay(s: string): string | null {
  const iso = dateIso(s);
  if (!iso) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? iso : null;
}

/** 탭 표시값 → 줄마다 (조사자 p, 조사일 d, 완료 여부 ok, 완료일 c, 담당 작업자 w). 머리 줄 = 조사일·조사자·작업상태가 다 있는
 *  첫 줄(순서 무관). 같은 (p, d)가 여러 줄(폴더 둘)이면 하나로 — 전부 완료여야 ok, 완료일은 이른 날, 작업자는 먼저 나온 값. */
export function videoSheetRows(grid: unknown[][]): VideoSheetRow[] {
  const h = grid.findIndex((r) => ['조사일', '조사자', '작업상태'].every((n) => r.some((c) => norm(c) === n)));
  if (h === -1) throw new Error('video_sheet_header');
  const at = (n: string) => grid[h].findIndex((c) => norm(c) === n);
  const [dJ, pJ, sJ, cJ, wJ] = ['조사일', '조사자', '작업상태', '완료일', '담당 작업자'].map(at);
  const byKey = new Map<string, VideoSheetRow>();
  for (const r of grid.slice(h + 1)) {
    const cell = (j: number) => (j === -1 ? '' : norm(r[j]));
    const p = cell(pJ);
    const d = realDay(cell(dJ));
    if (!p || !d) continue;
    const ok = cell(sJ) === '완료';
    const c = ok ? realDay(cell(cJ)) : null;
    const w = cell(wJ) || null;
    const key = `${p}\u0000${d}`;
    const old = byKey.get(key);
    if (!old) byKey.set(key, { p, d, ok, c, w });
    else byKey.set(key, { p, d, ok: old.ok && ok, c: old.c && c ? (old.c < c ? old.c : c) : old.c ?? c, w: old.w ?? w });
  }
  return [...byKey.values()];
}

type Target = { city_id: number; sheet_id: string; gid: number };

// [실패 로그]에 보일 이유
const WHY: Record<string, string> = {
  sheet_forbidden: '시트 권한 없음 — 회사 Gmail 계정과 공유했는지 확인',
  sheet_api_disabled: '구글 시트 API가 꺼져 있음',
  sheet_not_found: '시트를 찾지 못함',
  sheet_tab_not_found: '시트에 저장된 탭(gid)이 없음 — [도시 설정]에서 주소를 다시 넣어 주세요',
  video_sheet_header: '머리 줄(조사일·조사자·작업상태)을 찾지 못함',
  too_large: '시트 탭이 너무 큼',
  '22008': '시트에 없는 날짜가 있음',
};

/** 업로드 끝(video_complete)에서 부른다. 도시 하나가 실패해도 나머지는 한다. */
export async function syncVideoSheets(ctx: AppCtx): Promise<void> {
  let targets: Target[] = [];
  try {
    targets = await ctx.db.rpc<Target[]>('video_sheet_targets', {});
  } catch {
    ctx.log('video_sheet_targets', 'failed'); // 마이그레이션 전이면 함수가 없다
    return;
  }
  for (const t of Array.isArray(targets) ? targets : []) await syncVideoSheet(ctx, t);
}

/** 도시 하나 — 업로드 끝과 [시트에서 다시 읽기](182차) 둘 다. 절대 throw 안 함. → {applied 수, error 문구|null} */
export async function syncVideoSheet(ctx: AppCtx, t: Target): Promise<{ applied: number; error: string | null }> {
  let applied = 0;
  let error: string | null = null;
  try {
    const tab = (await listTabs(ctx, t.sheet_id)).find((x) => x.gid === Number(t.gid))?.title;
    if (!tab) throw new Error('sheet_tab_not_found');
    const rows = videoSheetRows(await readTab(ctx, t.sheet_id, tab));
    const res = await ctx.db.rpc<{ applied: string[] }>('app_video_sheet_apply', { p_city: t.city_id, p_rows: rows, p_today: riyadhToday(ctx.now) });
    applied = res?.applied?.length ?? 0;
  } catch (e) {
    const code = (e as { code?: string })?.code ?? (e instanceof Error ? e.message : String(e));
    error = WHY[code] ?? code;
  }
  await ctx.db.rpc('video_sheet_record', { p_city: t.city_id, p_applied: applied, p_error: error }).catch(() => ctx.log('video_sheet_record', 'failed'));
  return { applied, error };
}
