// 11차 B [시트 업로드](관리자): 앱의 지금 값을 도시의 기존 시트 탭에 덮어쓴다 — 새 탭을 만들지 않는다.
// 칸 계획은 sheet_write.ts planCity(= 매일 계산의 ci/sheet.py write_city와 같은 규칙). apply 없으면 미리 보기(바뀌는 칸 수만),
// apply: true면 바뀌는 칸만 values.batchUpdate 한 번(USER_ENTERED). 값은 app_dashboard가 주는 보이는 값:
// 골목길 바운더리(M- 메인도로 제외)의 상태·조사자·연장(length_m/1000)·시작일·완료일, 일일 표 = daily_km 전부(일×이름 주행 km).
// 탭: body.tab(대화상자에서 고른 것) 또는 cities.sheet_tab. 둘 다 없으면 409 sheet_tab_missing — 화면이 고르게 한다.
// 고른 탭으로 업로드하면 그 탭을 도시에 저장한다.
import { HttpError } from '../errors.ts';
import { orOld } from '../db.ts';
import { getAccessToken } from '../google_token.ts';
import { a1Tab, call, sheetUrl } from '../sheets.ts';
import { dailyHeader, dateIso, NAME_ALIASES, planCity, type PlanRow, type Put, type Val } from '../sheet_write.ts';
import { listTabs, readTab, sheetIdArg, tabArg } from './sheets.ts';
import type { AppCtx } from './app.ts';

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

type Dash = {
  me: { is_admin: boolean }; city_id: number | null; sheet_id?: string | null; surveyors: string[];
  boundaries: {
    bid: string; kind: string; assignee: string | null; length_m: number | null; status: string; start_date: string | null; end_date: string | null;
    field_done?: boolean; assignee_field?: boolean;
  }[];
  daily: { day: string; name: string; km: number }[];
};

export type UploadPlan = {
  tab: string; cells: number; boundary_rows: number; daily_cells: number; new_rows: number; new_cols: number; warnings: string[];
};

/** 시트에 지금 보이는 값과 같으면 안 쓴다. 숫자는 숫자로(시트 '12.0' = 앱 12), 날짜는 ISO로('2026-10-01' = '2026. 10. 1'). */
export function same(cur: string, v: Val): boolean {
  if (typeof v === 'number') return cur !== '' && Number(cur.replace(/,/g, '')) === v;
  const a = dateIso(cur);
  const b = dateIso(String(v));
  if (a && b) return a === b;
  return cur === String(v).trim();
}

/** planCity 결과에서 실제로 바뀌는 칸만 + 미리 보기 숫자. 지우지 않을 칸(사람 메모)은 planCity가 이미 뺐다. */
export function changedCells(grid: unknown[][], data: Put[]): { puts: Put[]; counts: Omit<UploadPlan, 'tab' | 'warnings'> } {
  const cur = (i: number, j: number) => (i < grid.length && j < grid[i].length ? String(grid[i][j] ?? '').trim() : '');
  const puts = data.filter((p) => !same(cur(p.i, p.j), p.v));
  const rowsOf = (kinds: Put['kind'][]) => new Set(puts.filter((p) => kinds.includes(p.kind)).map((p) => p.i)).size;
  const count = (kind: Put['kind']) => puts.filter((p) => p.kind === kind).length;
  return {
    puts,
    counts: {
      cells: puts.length,
      boundary_rows: rowsOf(['bnd', 'bnd_new']),
      daily_cells: count('daily'),
      new_rows: rowsOf(['bnd_new']) + count('day_new'),
      new_cols: count('name_new'),
    },
  };
}

export async function sheetUpload(ctx: AppCtx, city: number, body: Record<string, unknown>, today: string): Promise<UploadPlan & { url?: string }> {
  const picked = body.tab === undefined || body.tab === null ? null : tabArg(body.tab);
  const apply = body.apply === true;
  // 173차: 다른 시트 파일(주소에서 sheet_id·gid) — 그 탭은 도시에 저장하지 않는다.
  // only='boundary' = 있는 골목길 바운더리 행의 조사자·조사관리·조사시작일·조사완료일만(연장·일일 표·새 행 안 씀).
  const otherId = body.sheet_id === undefined || body.sheet_id === null ? null : sheetIdArg(body.sheet_id);
  const gidArg = body.gid === undefined || body.gid === null ? null : body.gid;
  if (gidArg !== null && !(Number.isInteger(gidArg) && (gidArg as number) >= 0)) throw new HttpError(400, 'bad_request');
  const only = body.only === undefined || body.only === null ? null : body.only;
  if (only !== null && only !== 'boundary') throw new HttpError(400, 'bad_request');
  // 17차: 폴리곤은 안 쓴다 — 가벼운 대시보드(마이그레이션 전이면 옛 app_dashboard)
  const args = { p_actor: ctx.name, p_city_id: city, p_today: today };
  const dash = await orOld(ctx.db.rpc<Dash>('app_dashboard_rev', { ...args, p_polygons: false }), () => ctx.db.rpc<Dash>('app_dashboard', args));
  if (!dash.me.is_admin) throw new HttpError(403, 'forbidden');
  const conf = await ctx.db.rpc<{ sheet_tab: string | null; sheet_only: boolean }>('app_city_sheet_tab', { p_actor: ctx.name, p_city: city });
  if (dash.city_id !== city) throw new HttpError(404, 'not_found');
  const sheetId = otherId ?? dash.sheet_id;
  if (!sheetId) throw new HttpError(404, 'sheet_not_found');
  const tabs = otherId || gidArg !== null || picked || conf.sheet_tab ? await listTabs(ctx, sheetId) : [];
  const tab = picked ?? (gidArg !== null ? tabs.find((t) => t.gid === gidArg)?.title : undefined) ?? (otherId ? null : conf.sheet_tab);
  if (!tab) throw new HttpError(gidArg !== null ? 404 : 409, gidArg !== null ? 'sheet_tab_not_found' : 'sheet_tab_missing');

  const gid = tabs.find((t) => t.title === tab)?.gid;
  if (gid === undefined) throw new HttpError(404, 'sheet_tab_not_found');
  const grid = await readTab(ctx, sheetId, tab);

  const rows: PlanRow[] = dash.boundaries.filter((b) => b.kind !== 'main').map((b) => ({
    bid: b.bid, assignee: b.assignee, length_km: b.length_m == null ? null : b.length_m / 1000,
    // 102차: 현장 조사자 바운더리의 현장 완료 = 시트 '완료'(매일 계산의 compute_city_boundaries sheet_status와 같게)
    status: b.field_done && b.assignee_field ? '완료' : b.status, start: b.start_date, end: b.end_date,
  }));
  // 새 이름 열은 시트로 만든 도시가 아니면 지금 활성 조사자만 — 시트에 이미 그 이름(또는 별칭 철자) 열이 있으면 비활성·숨김도 쓴다.
  // daily_km은 users를 참조해 이름은 늘 사용자다.
  const active = new Set(dash.surveyors);
  const onSheet = new Set(dailyHeader(grid).names.map(([n]) => NAME_ALIASES[n.toUpperCase()] ?? n));
  const daily = only ? [] : dash.daily.filter((d) => conf.sheet_only || active.has(d.name) || onSheet.has(d.name))
    .map((d) => [d.day, d.name, d.km] as [string, string, number]);
  const { users } = await ctx.db.rpc<{ users: string[] }>('sheet_write_context', {}); // 관리자 확인 뒤(위)
  const plan = planCity(grid, a1Tab(tab), rows, daily, users);
  let { data, warnings } = plan;
  if (only) {
    const skipped = new Set(data.filter((p) => p.kind === 'bnd_new').map((p) => p.i)).size;
    data = data.filter((p) => p.kind === 'bnd' && p.key !== 'length_km');
    warnings = warnings.filter((w) => !w.startsWith('시트에 없던 바운더리') && !w.includes('연장(km)'));
    if (skipped) warnings.push(`시트에 없는 바운더리 ${skipped}개는 건너뜀(새 행 안 만듦)`);
  }
  const { puts, counts } = changedCells(grid, data);
  const out: UploadPlan = { tab, ...counts, warnings };
  if (!apply) return out;

  if (puts.length) {
    const token = await getAccessToken(ctx.env, ctx.fetchFn, ctx.log);
    await call(ctx.fetchFn, ctx.log, token, `${SHEETS}/${encodeURIComponent(sheetId)}/values:batchUpdate`, 'POST', {
      valueInputOption: 'USER_ENTERED',
      data: puts.map((p) => ({ range: p.range, values: [[p.v]] })),
    });
  }
  if (!otherId && tab !== conf.sheet_tab) await ctx.db.rpc('app_city_set_sheet_tab', { p_actor: ctx.name, p_city: city, p_tab: tab });
  return { ...out, url: sheetUrl(sheetId, gid) };
}
