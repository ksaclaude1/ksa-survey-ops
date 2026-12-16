// 45차 지도 [일일 현황](사용자 "해당 날짜에 해당 하는 완료, 진행중, 진행예정 바운더리랑 링크 보여지게") — 순수 함수, DOM 없음.
import { mmdd, km } from './format.js';
import { geoLen } from './linkmatch.js';

const RANK = { 진행예정: 0, 진행중: 1, 완료: 2 };

/** 그날(day) 기준 상태. start_date·end_date = 보이는 시작일·완료일(v_boundaries eff_start·eff_end — 수동·자동 중 이긴 것).
 * 완료일 ≤ day → 완료, 시작일 ≤ day → 진행중, 그 밖 진행예정. 지금 상태(status)보다 높게는 칠하지 않는다(사람이 내린 상태).
 * day ≥ 오늘이면 지금 상태 그대로. */
export function statusAsOf(b, day, today) {
  if (!day || day >= today || !(b.status in RANK)) return b.status;
  const byDate = b.end_date && b.end_date <= day ? '완료' : b.start_date && b.start_date <= day ? '진행중' : '진행예정';
  return RANK[byDate] < RANK[b.status] ? byDate : b.status;
}

export function dailyCounts(list, day, today) {
  const out = { 완료: 0, 진행중: 0, 진행예정: 0 };
  for (const b of list) {
    const st = statusAsOf(b, day, today);
    out[st in out ? st : '진행예정']++;
  }
  return out;
}

/** 범례 한 줄 — 58차: 그날 끝난 링크 수·길이(m) 먼저(아직 못 받았으면 null → …), 바운더리 개수는 뒤. */
export function dailyLegend(day, c, onCount, meters) {
  const n = onCount == null ? '…' : onCount.toLocaleString('en-US');
  const len = meters == null ? '…' : km(meters);
  return `${mmdd(day)} 그날 끝난 링크 ${n}개 · ${len} km — 바운더리 완료 ${c.완료} · 진행중 ${c.진행중} · 진행예정 ${c.진행예정}`;
}

/** 58차: 링크(지도 번호 idx) 모양 길이 합(m) — 파트마다 geoLen(EPSG:4326 haversine, 56차 엔진과 같은 식). */
export function linksLength(pk, idx) {
  const { coords: c, partOff, linkPart } = pk;
  let m = 0;
  for (const i of idx) {
    for (let q = linkPart[i]; q < linkPart[i + 1]; q++) {
      for (let k = partOff[q]; k + 1 < partOff[q + 1]; k++) m += geoLen(c[k * 2], c[k * 2 + 1], c[k * 2 + 2], c[k * 2 + 3]);
    }
  }
  return m;
}

/** map_daily_links 차이 압축(첫 값 + 앞 값과의 차이) → 번호 */
export function undelta(d) {
  let v = 0;
  return d.map((x, i) => (v = i ? v + x : x));
}

/** 45차 리뷰 C1: 레코드 번호(계산 엔진 counted_links.link_idx) → 지도 번호(packLinks 순서) 표. 번호표 없는 링크(v1 경량 파일)면 null.
 * −1 = 지도에 없는 레코드(지운 행·빈 모양, 51차 전 경량 파일은 LINK_K 4·5도). */
export function recToMap(pk) {
  if (!pk?.rec || !(pk.nRec >= pk.n)) return null;
  const inv = new Int32Array(pk.nRec).fill(-1);
  for (let k = 0; k < pk.n; k++) inv[pk.rec[k]] = k;
  return inv;
}

/** 레코드 번호들 → 지도 번호들(지도에 없거나 범위 밖은 버림) */
export function mapIdx(inv, idx) {
  const out = [];
  for (const i of idx) if (i >= 0 && i < inv.length && inv[i] >= 0) out.push(inv[i]);
  return out;
}

/** 링크 n개 마스크 — 번호가 든 링크 1(지도 linkGroups의 완료 묶음). 링크 수 밖 번호는 버린다(원본 SHP가 바뀐 뒤 옛 계산). */
export function dailyMask(n, idx) {
  const m = new Uint8Array(n);
  for (const i of idx) if (i >= 0 && i < n) m[i] = 1;
  return m;
}

// 켬/끔은 사람마다(날짜는 기억 안 함 — 열 때마다 오늘)
const KEY = 'ksa_map_daily';
function read() {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(KEY));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}
export const dailyPref = (name) => read()[name ?? ''] === true;
export function saveDailyPref(name, on) {
  const v = read();
  v[name ?? ''] = !!on;
  try {
    globalThis.localStorage.setItem(KEY, JSON.stringify(v));
  } catch {}
}

// 61차: 지도 [링크]는 기본 끔 — 고른 값을 이 브라우저에 기억. v52에서 모두 한 번 끔으로 맞춘다(LINKS_FLAG가 없으면 = 처음 또는 v52 전).
export const LINKS_FLAG = 'links_default_v52';
const LINKS_KEY = 'ksa_map_links';
export function linkPref(store = globalThis.localStorage) {
  try {
    if (store.getItem(LINKS_FLAG) !== '1') {
      store.setItem(LINKS_FLAG, '1');
      store.setItem(LINKS_KEY, '0');
      return false;
    }
    return store.getItem(LINKS_KEY) === '1';
  } catch {
    return false;
  }
}
export function saveLinkPref(on, store = globalThis.localStorage) {
  try {
    store.setItem(LINKS_KEY, on ? '1' : '0');
  } catch {}
}
