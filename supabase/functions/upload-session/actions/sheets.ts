// 6차 D: 구글 시트 읽기(관리자만) — 탭 목록(sheet_tabs)과 탭 하나의 표시값 2차원 배열(sheet_values).
// 화면이 그 표를 lib/sheet.js로 읽어 [시트에서 도시 만들기]를 한다. 토큰은 Drive와 같은 refresh-token(범위에
// spreadsheets 포함). 구글 원문·토큰은 로그·응답에 넣지 않는다(S7).
import { HttpError } from '../errors.ts';
import { getAccessToken } from '../google_token.ts';
import { call } from '../sheets.ts';
import type { AppCtx } from './app.ts';

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
// 화면이 settings.sheet_id(관리자 dashboard의 sheet_id)를 실어 보낸다. 안 오면 마이그레이션 기본값과 같은 이 상수.
export const DEFAULT_SHEET_ID = '11Kv_1MlfTgpPpQ2vJRq_TsHYbaz4ZWA7Aw8Cch2p7kg';
const SHEET_ID_RE = /^[A-Za-z0-9_-]{20,100}$/;
// 리야드 탭 ≈ 350행 × 23열. 넉넉히 두되 함수 메모리·응답이 커지지 않게.
export const MAX_ROWS = 5000;
export const MAX_CELLS = 200_000;

async function requireAdmin(ctx: AppCtx): Promise<void> {
  const me = await ctx.db.rpc<{ is_admin?: boolean }>('app_me', { p_actor: ctx.name });
  if (me?.is_admin !== true) throw new HttpError(403, 'forbidden');
}

export function sheetIdArg(x: unknown): string {
  if (x === undefined || x === null) return DEFAULT_SHEET_ID;
  if (typeof x !== 'string' || !SHEET_ID_RE.test(x)) throw new HttpError(400, 'bad_request');
  return x;
}

// 시트 탭 이름 상한은 100자(구글).
export function tabArg(x: unknown): string {
  if (typeof x !== 'string' || x.length < 1 || x.length > 100) throw new HttpError(400, 'bad_request');
  return x;
}

async function getJson(ctx: AppCtx, url: string): Promise<unknown> {
  const token = await getAccessToken(ctx.env, ctx.fetchFn, ctx.log);
  return call(ctx.fetchFn, ctx.log, token, url, 'GET'); // b6-admin sheets.ts — 오류 코드(sheet_not_found·sheet_api_disabled·sheet_forbidden) 한 벌
}

export async function sheetTabs(ctx: AppCtx, body: Record<string, unknown>): Promise<{ tabs: { title: string; gid: number }[] }> {
  const id = sheetIdArg(body.sheet_id);
  await requireAdmin(ctx);
  return { tabs: await listTabs(ctx, id) };
}

/** 탭 목록(권한 확인은 호출자가). 11차 [시트 업로드]도 이걸로 탭 확인·gid. */
export async function listTabs(ctx: AppCtx, id: string): Promise<{ title: string; gid: number }[]> {
  const data = (await getJson(ctx, `${SHEETS}/${id}?fields=sheets.properties(title,sheetId)`)) as {
    sheets?: { properties?: { title?: unknown; sheetId?: unknown } }[];
  };
  return (data?.sheets ?? [])
    .map((s) => s.properties ?? {})
    .filter((p): p is { title: string; sheetId: number } => typeof p.title === 'string' && typeof p.sheetId === 'number')
    .map((p) => ({ title: p.title, gid: p.sheetId }));
}

// 범위 = 탭 전체('탭 이름' — 홑따옴표는 두 번). 칸은 모두 문자열로 맞춘다(FORMATTED_VALUE라 원래 문자열).
export async function sheetValues(ctx: AppCtx, body: Record<string, unknown>): Promise<{ values: string[][] }> {
  const id = sheetIdArg(body.sheet_id);
  const tab = tabArg(body.tab);
  await requireAdmin(ctx);
  return { values: await readTab(ctx, id, tab) };
}

/** 탭 하나의 표시값(권한 확인은 호출자가). 11차 [시트 업로드]도 이걸로 읽는다. */
export async function readTab(ctx: AppCtx, id: string, tab: string): Promise<string[][]> {
  const range = encodeURIComponent(`'${tab.replace(/'/g, "''")}'`);
  const data = (await getJson(ctx, `${SHEETS}/${id}/values/${range}?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`)) as {
    values?: unknown;
  };
  const raw = Array.isArray(data?.values) ? data.values : [];
  if (raw.length > MAX_ROWS) throw new HttpError(413, 'too_large');
  let cells = 0;
  const values = raw.map((row) => {
    const r = Array.isArray(row) ? row : [];
    cells += r.length;
    return r.map((c) => (c === null || c === undefined ? '' : String(c)));
  });
  if (cells > MAX_CELLS) throw new HttpError(413, 'too_large');
  return values;
}
