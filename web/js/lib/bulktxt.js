// 62차: 바운더리 txt 일괄 내려받기 — 순수 함수(무엇을·zip 안 어디에·이름·권한). 받기·zip·대화상자는 ui/bulktxt.js.
// 한 바운더리의 txt = ID 클릭(53차)과 같은 것: 올린 txt가 있으면 그것(이름 그대로), 없으면 폴리곤으로 만든 txt(txtName).
// zip 안 경로: 골목길 = 이름 그대로(조사자별이면 {조사자}/이름), 메인도로 = 메인도로/ 아래(조사자별이면 메인도로/{조사자}/이름) —
// 메인 txt 이름은 'M-'를 떼서 골목길 이름과 겹칠 수 있어 늘 따로 둔다. 배정 없음 = 미배정/.
import { dlTxtFor, txtName } from './txtfile.js';
import { txtFailText } from './txtfetch.js';
import { isLinkGroup } from './linkgroup.js';
import { mainShpFailText } from './mainshp.js';
import { riyadhToday } from './days.js';

export const UNASSIGNED = '미배정';
export const MAIN_DIR = '메인도로';
const PENDING = '진행예정';
const kindOf = (b) => b.kind ?? 'alley';

/** 폴더·파일 이름 한 칸 — Windows에서 못 쓰는 글자는 '_', 끝 점·빈칸 떼기, 예약 이름(CON 등) 앞에 '_'. 비면 fallback. */
export function safeSeg(s, fallback = UNASSIGNED) {
  let t = String(s ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().replace(/[. ]+$/, '');
  if (!t) return fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(t)) t = `_${t}`;
  return t;
}

export function bulkPath(b, fileName, byAssignee) {
  const parts = [...(kindOf(b) === 'main' ? [MAIN_DIR] : []), ...(byAssignee ? [safeSeg(b.assignee)] : []), safeSeg(fileName, `${b.bid}.txt`)];
  return parts.join('/');
}

/** mode: 'selected'(누구나 — ID 클릭과 같다) · 'pending'(관리자, 또는 조사자 자기 것) · 'pending_all'·'all'(관리자만). */
export function canBulk(me, mode, who) {
  if (mode === 'selected') return true;
  if (me?.is_admin || me?.is_viewer) return true; // 171차 열람자도 전부 받기
  return mode === 'pending' && !!me?.is_surveyor && who === me.name;
}

/** 'pending' = 그 조사자의 진행예정 · 'pending_all' = 배정된 진행예정 전부(미배정 빼고) · 'all' = 전부. */
export function bulkScope(boundaries, mode, who) {
  if (mode === 'pending') return boundaries.filter((b) => b.status === PENDING && b.assignee === who);
  if (mode === 'pending_all') return boundaries.filter((b) => b.status === PENDING && b.assignee);
  return boundaries;
}

/** 조사자별 진행예정 개수 [{name, count}](이름 순, 0개는 없음). */
export function pendingCounts(boundaries) {
  const m = new Map();
  for (const b of bulkScope(boundaries, 'pending_all')) m.set(b.assignee, (m.get(b.assignee) ?? 0) + 1);
  return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
}

/**
 * → [{b, file, path, shp}] — file = 올린 txt({kind, name}) | 88차 엔진 링크 txt({kind: '…_auto', name, auto}) | null(만든다). 같은 경로(대소문자 무시 — Windows)는 ' (2)'.
 * 81차: 링크 묶음 메인(63차, link_idx)은 txt 대신 링크 SHP — shp: true, path = 폴더 '{메인도로/}{조사자/}{bid}'(그 안에 bid.shp 등 다섯).
 */
export function bulkItems(boundaries, lists, byAssignee) {
  const seen = new Set();
  return boundaries.map((b) => {
    const shp = isLinkGroup(b);
    const file = shp ? null : dlTxtFor(b, lists); // 88차: 올린 txt → 엔진 링크 txt(auto) → 없으면 만든다
    const base = bulkPath(b, shp ? b.bid : file ? file.name : txtName(b), byAssignee);
    let path = base;
    for (let n = 2; seen.has(path.toLowerCase()); n++) path = base.replace(/(\.[^./]*)?$/, (ext) => ` (${n})${ext}`);
    seen.add(path.toLowerCase());
    return shp ? { b, file, path, shp } : { b, file, path };
  });
}

/** 그 도시 날(리야드 dash.today), 없으면 리야드 오늘 — YYYY-MM-DD(사용자 11-14 "모든 기준 시간은 사우디 시간"). */
export function ymd(dash) {
  return dash?.today ?? riyadhToday();
}

/** 77차: [선택 내려받기] zip 이름 가운데 — 그 표가 조사자로 걸러져 있으면 '{조사자}_txt'(미배정 = '__none__'), 아니면 '바운더리_선택'. */
export const selectLabel = (assignee) => (assignee ? `${safeSeg(assignee === '__none__' ? UNASSIGNED : assignee)}_txt` : '바운더리_선택');
export const bulkZipName = (city, label, day) => `${safeSeg(city, '도시')}_${label}_${String(day).replaceAll('-', '')}.zip`;

/**
 * txt_texts가 돌려준 글(서버가 decodeTxt로 푼 것)을 원래 바이트로 되살린다 — meta(54차 {encoding, bytes})의 인코딩으로 다시 쓰고
 * 크기가 원래와 같을 때만. 못 하면 null(→ 그 파일만 asset_get으로 원래 바이트를 받는다). ID 클릭이 받는 파일과 같게.
 */
export function encodeLike(text, meta) {
  if (!meta) return null;
  const utf16 = (be) => {
    const u = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      u[2 * i + (be ? 1 : 0)] = c & 0xff;
      u[2 * i + (be ? 0 : 1)] = c >> 8;
    }
    return u;
  };
  const cat = (bom, u) => {
    const out = new Uint8Array(bom.length + u.length);
    out.set(bom);
    out.set(u, bom.length);
    return out;
  };
  let u;
  if (meta.encoding === 'utf-8') u = new TextEncoder().encode(text);
  else if (meta.encoding === 'utf-8-bom') u = cat([0xef, 0xbb, 0xbf], new TextEncoder().encode(text));
  else if (meta.encoding === 'utf-16le' || meta.encoding === 'utf-16be') {
    const be = meta.encoding === 'utf-16be';
    u = utf16(be);
    if (u.length + 2 === meta.bytes) u = cat(be ? [0xfe, 0xff] : [0xff, 0xfe], u);
  } else return null;
  return u.length === meta.bytes ? u : null;
}

const FAIL_TEXT = {
  no_polygon: '올린 txt도 바운더리 폴리곤도 없음',
  not_found: 'Drive txt 폴더에 없음 — 화면을 새로 고친 뒤 다시 시도하세요',
};
export const bulkFailText = (reason) => FAIL_TEXT[reason] ?? mainShpFailText(reason) ?? txtFailText(reason);

/** 81차: zip 항목 — 링크 SHP(파일 배열)는 '{경로}/{이름}' 다섯 개, txt는 하나. */
export const zipEntries = (path, data) => (Array.isArray(data) ? data.map((f) => ({ name: `${path}/${f.name}`, data: f.data })) : [{ name: path, data }]);
