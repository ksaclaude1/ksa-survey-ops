// 16차: 바운더리 현황 [편집] — boundary_delete {city_id, bids[]} · boundary_delete_kind {city_id, kind, confirm_name} ·
// boundary_rename {city_id, bid, new_bid}. 권한(관리자)·지우는/바꾸는 범위는 SQL(20261105001800_boundary_edit.sql) 한 트랜잭션.
// Drive: 바운더리 txt({bid}.txt — 현황 [내려받기], web/js/lib/txtfile.js 규칙)는 SQL 뒤에 맞춘다(이름 바꾸기만).
// 실패해도 SQL은 되돌리지 않고 drive_ok:false(화면이 "Drive txt 이름은 직접 바꿔 주세요"). 지우기는 Drive를 안 건드린다 —
// 남은 txt는 어느 바운더리에도 안 맞아 안 쓰이고, 나중에 그 이름으로 바꾸는 바운더리가 생기면 그때 휴지통으로 옮긴다(아래).
import { HttpError } from '../errors.ts';
import { asObject, validSegment } from '../validate.ts';
import { boundaryDir, mainBoundaryDir } from '../paths.ts';
import type { AppCtx } from './app.ts';

type Kind = 'alley' | 'main';
const kindOfBid = (bid: string): Kind => (bid.startsWith('M-') ? 'main' : 'alley');

function cityArg(x: unknown): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1) throw new HttpError(400, 'bad_request');
  return x;
}

function bidArg(x: unknown): string {
  if (typeof x !== 'string' || x.length < 1 || x.length > 60) throw new HttpError(400, 'bad_request');
  return x;
}

// 새 이름: 1~60자, 앞뒤 공백 없음·NFC(화면이 맞춰 보낸다 — 다르면 400), txt 파일 이름이 되므로 validSegment.
// 'M-' ⇔ 메인도로·도시 안 유일(대소문자 무시)은 SQL이 본다. 계산 중이면 SQL이 409 compute_running.
export function newBidArg(x: unknown): string {
  if (typeof x !== 'string' || x !== x.trim().normalize('NFC') || x.length < 1 || x.length > 60 || !validSegment(`${x}.txt`)
      || x === 'M-' || x.startsWith('M-M-')) { // 메인은 'M-' 뒤에 이름이 있어야(리뷰 M4)
    throw new HttpError(400, 'bad_request');
  }
  return x;
}

const MAX_DELETE = 2000;

function bidsArg(x: unknown): string[] {
  if (!Array.isArray(x) || x.length < 1) throw new HttpError(400, 'bad_request');
  if (x.length > MAX_DELETE) throw new HttpError(413, 'too_large');
  return [...new Set(x.map(bidArg))];
}

const txtDir = (city: string, kind: Kind) => [...(kind === 'main' ? mainBoundaryDir(city) : boundaryDir(city)), 'txt'];
const stemOf = (name: string) => (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name);
// txtfile.js txtFor와 같은 대조: 메인은 파일 이름 앞에 'M-'가 없으면 붙여서, 대소문자 무시.
const fileBid = (name: string, kind: Kind) => (kind === 'main' && !stemOf(name).startsWith('M-') ? `M-${stemOf(name)}` : stemOf(name)).toLowerCase();
// txtfile.js txtName과 같은 이름(메인은 'M-'를 뗀다).
const txtName = (bid: string, kind: Kind) => `${kind === 'main' ? bid.replace(/^M-/, '') : bid}.txt`;

// 옛 이름 txt → 새 이름. 새 이름에 이미 맞는 다른 txt(지운 바운더리가 남긴 것)는 먼저 휴지통으로 — 안 그러면 [내려받기]가
// 엉뚱한 txt를 준다. 폴더·파일이 없으면 할 일 없음(true).
async function renameTxt(ctx: AppCtx, city: string, kind: Kind, from: string, to: string): Promise<boolean> {
  try {
    const folder = await ctx.storage.findPath(txtDir(city, kind));
    if (!folder) return true;
    const files = [...(await ctx.storage.listTree(folder))].filter(([rel]) => !rel.includes('/') && rel.toLowerCase().endsWith('.txt'));
    const mine = files.filter(([rel]) => fileBid(rel, kind) === from.toLowerCase());
    if (from.toLowerCase() !== to.toLowerCase()) {
      for (const [, f] of files.filter(([rel]) => fileBid(rel, kind) === to.toLowerCase())) await ctx.storage.trash(f.id);
    }
    for (const [, f] of mine.slice(0, 1)) await ctx.storage.rename(f.id, txtName(to, kind));
    return true;
  } catch {
    return false;
  }
}

async function boundaryRename(ctx: AppCtx, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const city = cityArg(body.city_id);
  const bid = bidArg(body.bid);
  const newBid = body.new_bid === bid ? bid : newBidArg(body.new_bid); // 같은 이름 = no-op, 규칙 검사 안 함(리뷰 N2)
  const row = await ctx.db.rpc<Record<string, unknown>>('app_boundary_rename', { p_actor: ctx.name, p_city: city, p_bid: bid, p_new_bid: newBid });
  if (newBid === bid) return { ...row, renamed_from: bid, drive_ok: true };
  const { name } = await ctx.db.rpc<{ name: string }>('app_city_name', { p_actor: ctx.name, p_city: city });
  return { ...row, renamed_from: bid, drive_ok: await renameTxt(ctx, name, kindOfBid(newBid), bid, newBid) };
}

function kindArg(x: unknown): Kind {
  if (x !== 'alley' && x !== 'main') throw new HttpError(400, 'bad_request');
  return x;
}

export const BOUNDARY_EDIT_ACTIONS: Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown>> = {
  boundary_delete(ctx, body) {
    return ctx.db.rpc('app_boundary_delete', { p_actor: ctx.name, p_city: cityArg(body.city_id), p_bids: bidsArg(body.bids) });
  },
  boundary_delete_kind(ctx, body) {
    const o = asObject(body);
    if (typeof o.confirm_name !== 'string') throw new HttpError(400, 'bad_request');
    return ctx.db.rpc('app_boundary_delete_kind', {
      p_actor: ctx.name, p_city: cityArg(o.city_id), p_kind: kindArg(o.kind), p_confirm: o.confirm_name.normalize('NFC'),
    });
  },
  boundary_rename: boundaryRename,
};
