// 63차 메인 링크 묶음 — 링크 SHP(여러 파일, 예: RK1·RK2·RK3 따로)를 고른 속성 값마다 메인 바운더리 하나로 나눈다. 순수 함수.
// 사용자 2026-11-10: "메인도로 바운더리는 링크로 분배할 수도 있어야 돼. 링크 shp을 올리면 선택한 속성별로 나눌 수 있게" ·
// 보정 1 "메인도로 RK1,2,3 다 따로 링크 파일을 올릴 수도 있어 … 메인도로는 바운더리가 없어. 링크 파일만 있으면 그걸로만 계산해야 돼".
// 메인도로엔 폴리곤이 없다(polygon []) — 바운더리 = 링크 목록(link_idx = 도시 KSA 도로망 레코드 번호, 엔진 assign_links와 같은 번호).
// 올린 링크 → 도로망 링크 맞추기(파일마다): ① 둘 다 있는 ID 열(LINK_ID·LINKID·ID, 관리자가 고름) ② 레코드 수·길이가 다 같으면 레코드 번호
// ③ 모양(처음·끝 점 둘 다 1 m 안, 방향 무관 → 길이 차 2 m 안, 가장 가까운 길이). 못 맞춘 링크는 빼고 알린다.
import { openDbf, eachShpRecord } from './shp.js';
import { geoLen, shapeLen } from './linkmatch.js';

const LINE_TYPES = new Set([3, 13, 23]);
export const ID_FIELDS = ['LINK_ID', 'LINKID', 'ID'];
export const END_TOL_M = 1;
export const LEN_TOL_M = 2;
const MAX_BID = 60;

/** 선 SHP → {n, ends: Float64Array(n*4), xy, off, len: 모양 길이(m), has: 도형 있음}. 선 SHP가 아니면 Error('not_line_shp'). */
export function readLineShp(shp) {
  if (shp.byteLength < 100 || !LINE_TYPES.has(new DataView(shp).getInt32(32, true))) throw new Error('not_line_shp');
  const recs = [];
  eachShpRecord(shp, (type, start, dv, i, end) => {
    if (!LINE_TYPES.has(type) || start + 44 > end) return (recs[i] = null);
    const numParts = dv.getInt32(start + 36, true);
    const numPoints = dv.getInt32(start + 40, true);
    const pts = start + 44 + numParts * 4;
    if (numParts < 0 || numPoints < 1 || pts + numPoints * 16 > end) return (recs[i] = null);
    const p = new Float64Array(numPoints * 2);
    for (let k = 0; k < numPoints * 2; k++) p[k] = dv.getFloat64(pts + k * 8, true);
    recs[i] = p.every(Number.isFinite) ? p : null;
  });
  const n = recs.length;
  const off = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) off[i + 1] = off[i] + (recs[i] ? recs[i].length / 2 : 0);
  const xy = new Float64Array(off[n] * 2);
  const ends = new Float64Array(n * 4).fill(NaN);
  const has = new Uint8Array(n);
  const len = new Float64Array(n);
  recs.forEach((p, i) => {
    if (!p) return;
    xy.set(p, off[i] * 2);
    ends.set([p[0], p[1], p[p.length - 2], p[p.length - 1]], i * 4);
    has[i] = 1;
    len[i] = shapeLen(xy, off[i] * 2, off[i + 1] * 2);
  });
  return { n, ends, xy, off, len, has };
}

/** 칸 값(글) — 숫자 칸은 숫자 그대로 글로(12.000 → '12', 빈칸 → ''), 글 칸은 앞뒤 빈칸 뺀 NFC. 삭제 표시 행은 ''. */
export function cellText(d, i, f) {
  if (!f || d.deleted(i)) return '';
  if (f.type === 'N' || f.type === 'F') {
    const v = d.numOrNull(i, f);
    return v == null ? '' : String(v);
  }
  return d.str(i, f).trim().normalize('NFC');
}

/** DBF 열마다 {name, distinct: 빈칸 아닌 서로 다른 값 수, empty: 빈칸 행 수, samples: 앞 값 3개} — 속성 고르기 화면용. */
export function fieldStats(d) {
  return d.fields.map((f) => {
    const seen = new Set();
    let empty = 0;
    for (let i = 0; i < d.count; i++) {
      const v = cellText(d, i, f);
      if (v) seen.add(v);
      else empty++;
    }
    return { name: f.name, distinct: seen.size, empty, samples: [...seen].slice(0, 3) };
  });
}

/** 올린 SHP와 도로망 DBF 둘 다 있는 ID 열(대소문자 무시) — LINK_ID → LINKID → ID 순으로 처음 것, 없으면 null. */
export function sharedIdField(upNames, netNames) {
  const up = new Map(upNames.map((n) => [n.toUpperCase(), n]));
  const net = new Map(netNames.map((n) => [n.toUpperCase(), n]));
  const k = ID_FIELDS.find((x) => up.has(x) && net.has(x));
  return k ? { up: up.get(k), net: net.get(k) } : null;
}

/** 묶음 값 → bid 몸통: 앞뒤 빈칸 뺀 NFC, 파일 이름에 못 쓰는 글자·빈칸은 '_'(이어지면 하나), 앞뒤 '_' 뺌, 50자까지. 빈 값이면 ''. */
export function sanitizeValue(v) {
  return String(v ?? '').normalize('NFC').trim().replace(/[/\\:*?"<>|\x00-\x1f\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50);
}

/** 묶음 bid 첫 모양 — 'M-값', 두 파일 이상에 같은 값이면 'M-값_태그'(60자까지). 81차 내려받기가 같은 규칙으로 되짚는다. */
export const firstBid = (base, tag = '') => `M-${tag ? `${base}_${tag}` : base}`.slice(0, MAX_BID);
/** 대소문자 무시로 겹칠 때 k번째(2, 3, …) 모양 — 60자를 넘지 않게 앞을 자른다. */
export const nthBid = (first, k) => `${first.slice(0, MAX_BID - String(k).length - 1)}_${k}`;

/**
 * 올린 링크 i → 도로망 레코드 번호(Int32Array, 못 맞춤 -1)와 쓴 방법 how('id' | 'record' | 'geom').
 * up = readLineShp, upLen = 올린 DBF LINK_LEN(반올림, 없으면 null), net = readLinkShp(도시 도로망), ids = {up: string[], net: string[]}(ID 열을 골랐을 때).
 * record = 레코드 수가 같고 모든 레코드 길이가 같다(LINK_LEN이 있으면 반올림 값이 같음, 없으면 모양 길이 차 2 m 안 — 도형 없는 레코드는 안 봄).
 */
export function matchLinks(up, upLen, net, ids = null) {
  const map = new Int32Array(up.n).fill(-1);
  if (ids) {
    const at = new Map();
    const dup = new Set();
    ids.net.forEach((id, j) => {
      if (!id) return;
      if (at.has(id)) dup.add(id);
      else at.set(id, j);
    });
    // 100차 기준: 같은 ID라도 처음·끝 점이 COVER_BUF_M 안(방향 무관)일 때만 — ID 체계가 다르면 엉뚱한 링크와 짝지어진다(못 맞춘 것은 위치로)
    const spot = (i, j) => {
      const u = up.ends.subarray(i * 4, i * 4 + 4), e = net.ends.subarray(j * 4, j * 4 + 4);
      const d = (a, b, c, d2) => geoLen(u[a], u[b], e[c], e[d2]) <= COVER_BUF_M;
      return (d(0, 1, 0, 1) && d(2, 3, 2, 3)) || (d(0, 1, 2, 3) && d(2, 3, 0, 1));
    };
    ids.up.forEach((id, i) => {
      if (id && at.has(id) && !dup.has(id) && spot(i, at.get(id))) map[i] = at.get(id);
    });
    return { map, how: 'id' };
  }
  const n = net.len.length;
  if (up.n === n && up.n > 0) {
    let same = true;
    for (let i = 0; i < n && same; i++) {
      if (!up.has[i]) continue;
      same = upLen ? upLen[i] === net.len[i] : Math.abs(up.len[i] - shapeLen(net.xy, net.off[i] * 2, net.off[i + 1] * 2)) <= LEN_TOL_M;
    }
    if (same) {
      for (let i = 0; i < n; i++) if (up.has[i]) map[i] = i;
      return { map, how: 'record' };
    }
  }
  // 모양: 도로망 처음 점 격자(약 11 m 칸) — 올린 링크의 처음·끝 점 둘레 3×3 칸의 도로망 링크만 본다(같은 방향·거꾸로 둘 다)
  const C = 1e-4;
  const key = (x, y) => `${Math.floor(x / C)},${Math.floor(y / C)}`;
  const grid = new Map();
  for (let j = 0; j < n; j++) {
    const x = net.ends[j * 4], y = net.ends[j * 4 + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(net.off[j + 1] > net.off[j])) continue;
    const k = key(x, y);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(j);
  }
  const netLen = new Float64Array(n);
  for (let j = 0; j < n; j++) netLen[j] = shapeLen(net.xy, net.off[j] * 2, net.off[j + 1] * 2);
  const near = (x, y, cb) => {
    const cx = Math.floor(x / C), cy = Math.floor(y / C);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const j of grid.get(`${cx + a},${cy + b}`) ?? []) cb(j);
  };
  const close = (x1, y1, x2, y2) => geoLen(x1, y1, x2, y2) <= END_TOL_M;
  for (let i = 0; i < up.n; i++) {
    if (!up.has[i]) continue;
    const [ax, ay, bx, by] = up.ends.subarray(i * 4, i * 4 + 4);
    let best = -1;
    let bestD = Infinity;
    const tryJ = (j, sx, sy, ex, ey) => {
      const e = net.ends;
      if (!close(e[j * 4], e[j * 4 + 1], sx, sy) || !close(e[j * 4 + 2], e[j * 4 + 3], ex, ey)) return;
      const d = Math.abs(netLen[j] - up.len[i]);
      if (d <= LEN_TOL_M && (d < bestD || (d === bestD && j < best))) [best, bestD] = [j, d];
    };
    near(ax, ay, (j) => tryJ(j, ax, ay, bx, by));
    near(bx, by, (j) => tryJ(j, bx, by, ax, ay));
    map[i] = best;
  }
  return { map, how: 'geom' };
}

export const COVER_BUF_M = 5;
export const COVER_MIN = 0.8;
const COVER_STEP_M = 2;

/**
 * 100차 기준(사용자 11-15 「KSA 기준 … 싹 고쳐」): ID·레코드 번호·모양(끝점 1 m)으로 못 맞춘 올린 링크 → 위치로 도로망 링크에 옮긴다.
 * 도로망 링크 길이의 COVER_MIN 이상이 못 맞춘 올린 링크 선에서 COVER_BUF_M 안이면 그 링크 = 가장 많이 덮은 올린 링크 것(올린 파일이
 * 다른 판 도로망에서 잘라 만든 것이어도 — 링크가 나뉘거나 길이가 조금 바뀐 것). → Map(올린 레코드 → [도로망 링크…]).
 */
export function coverMatch(up, net, map) {
  const out = new Map();
  const todo = [];
  for (let i = 0; i < up.n; i++) if (up.has[i] && map[i] < 0) todo.push(i);
  if (!todo.length) return out;
  let ys = 0, yn = 0;
  for (const i of todo) for (let p = up.off[i] * 2; p < up.off[i + 1] * 2; p += 2) (ys += up.xy[p + 1]), yn++;
  const ky = 111320, kx = 111320 * Math.cos(((ys / yn) * Math.PI) / 180);
  const C = COVER_BUF_M;
  const grid = new Map();
  const cell = (x, y) => `${Math.floor((x * kx) / C)},${Math.floor((y * ky) / C)}`;
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const i of todo) {
    const a = up.off[i] * 2, b = up.off[i + 1] * 2;
    for (let p = a; p < b; p += 2) {
      const x0 = up.xy[p], y0 = up.xy[p + 1];
      bx0 = Math.min(bx0, x0), by0 = Math.min(by0, y0), bx1 = Math.max(bx1, x0), by1 = Math.max(by1, y0);
      const last = p + 2 >= b;
      const x1 = last ? x0 : up.xy[p + 2], y1 = last ? y0 : up.xy[p + 3];
      const k = Math.max(1, Math.ceil(Math.hypot((x1 - x0) * kx, (y1 - y0) * ky) / COVER_STEP_M));
      for (let t = 0; t < (last ? 1 : k); t++) {
        const x = x0 + ((x1 - x0) * t) / k, y = y0 + ((y1 - y0) * t) / k;
        const key = cell(x, y);
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(x * kx, y * ky, i);
      }
    }
  }
  const pad = (2 * C) / ky;
  const near = (x, y) => {
    const mx = x * kx, my = y * ky, cx = Math.floor(mx / C), cy = Math.floor(my / C);
    let best = -1, bd = C * C;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const g = grid.get(`${cx + a},${cy + b}`);
      if (!g) continue;
      for (let q = 0; q < g.length; q += 3) {
        const d = (g[q] - mx) ** 2 + (g[q + 1] - my) ** 2;
        if (d <= bd) (bd = d), (best = g[q + 2]);
      }
    }
    return best;
  };
  const n = net.len.length;
  for (let j = 0; j < n; j++) {
    if (net.bb[j * 4] > bx1 + pad || net.bb[j * 4 + 2] < bx0 - pad || net.bb[j * 4 + 1] > by1 + pad || net.bb[j * 4 + 3] < by0 - pad) continue;
    const a = net.off[j] * 2, b = net.off[j + 1] * 2;
    if (b - a < 4) continue;
    const m = a + 2 * Math.floor((b - a) / 4); // 가운데 점이 가깝지 않으면 80 %를 덮을 수 없다 — 빨리 건너뛴다
    if (near(net.xy[a], net.xy[a + 1]) < 0 && near(net.xy[m], net.xy[m + 1]) < 0 && near(net.xy[b - 2], net.xy[b - 1]) < 0) continue;
    let total = 0;
    const got = new Map();
    for (let p = a; p + 2 < b; p += 2) {
      const x0 = net.xy[p], y0 = net.xy[p + 1], x1 = net.xy[p + 2], y1 = net.xy[p + 3];
      const d = Math.hypot((x1 - x0) * kx, (y1 - y0) * ky);
      const k = Math.max(1, Math.ceil(d / COVER_STEP_M));
      for (let t = 0; t < k; t++) {
        total += d / k;
        const i = near(x0 + ((x1 - x0) * (t + 0.5)) / k, y0 + ((y1 - y0) * (t + 0.5)) / k);
        if (i >= 0) got.set(i, (got.get(i) ?? 0) + d / k);
      }
    }
    let sum = 0, bi = -1, bw = -1;
    for (const [i, w] of got) (sum += w), w > bw && ((bw = w), (bi = i));
    if (total > 0 && sum >= COVER_MIN * total - 1e-9) {
      if (!out.has(bi)) out.set(bi, []);
      out.get(bi).push(j);
    }
  }
  return out;
}

/**
 * 파일 여러 개 → 메인 링크 묶음. files = [{label, tag, values: string[](올린 레코드마다 묶음 값, 빈 값 = 속성 없음), map: Int32Array(matchLinks), up(readLineShp)}].
 * net = readLinkShp(len = 반올림 LINK_LEN, roadK, bb). grades = 등급 거르기(Set, 기본 null = 안 거름 — 63차 보정: 파일이 메인도로를 정한다).
 * bid = 'M-' + 값(sanitizeValue). 같은 값이 두 파일 이상에 있으면 그 파일들 모두 'M-값_태그'. 그래도 대소문자 무시로 겹치면 '_2', '_3'.
 * 링크는 한 묶음에만 — bid 순(코드 포인트, 엔진 sorted와 같게)으로 앞 묶음이 가져가고, 뒤 묶음에 또 나온 것은 dups로 센다.
 * → {units: 저장할 행, mapping: [{file, value, bid}], files: 파일마다 {label, tag, how, total, matched, unmatched, unmatched_m, no_value, no_value_links, off_grade},
 *    dups: {n, m}, problems: [{kind, id, detail}]}
 */
export function linkGroups(files, net, grades = null) {
  const byKey = new Map(); // 값 몸통(소문자) → 그 값을 가진 파일 번호 Set
  const perFile = files.map((f, fi) => {
    const groups = new Map(); // 몸통 → {value, recs}
    let noValueLinks = 0;
    f.values.forEach((v, i) => {
      const base = sanitizeValue(v);
      if (!base) {
        noValueLinks++;
        return;
      }
      if (!groups.has(base)) groups.set(base, { value: String(v).trim().normalize('NFC'), recs: [] });
      groups.get(base).recs.push(i);
    });
    for (const base of groups.keys()) {
      const k = base.toLowerCase();
      if (!byKey.has(k)) byKey.set(k, new Set());
      byKey.get(k).add(fi);
    }
    return { groups, noValueLinks };
  });
  const used = new Set();
  const cand = [];
  perFile.forEach(({ groups }, fi) => {
    for (const [base, g] of groups) {
      const shared = byKey.get(base.toLowerCase()).size > 1;
      const first = firstBid(base, shared ? sanitizeValue(files[fi].tag) || String(fi + 1) : '');
      let bid = first;
      for (let k = 2; used.has(bid.toLowerCase()); k++) bid = nthBid(first, k);
      used.add(bid.toLowerCase());
      cand.push({ fi, bid, value: g.value, recs: g.recs });
    }
  });
  cand.sort((a, b) => (a.bid < b.bid ? -1 : a.bid > b.bid ? 1 : 0));
  const taken = new Set();
  const dups = { n: 0, m: 0 };
  const stats = files.map((f, fi) => ({ label: f.label, tag: f.tag, how: f.how, total: f.values.length, matched: 0, covered: 0, unmatched: 0, unmatched_m: 0,
    no_value_links: perFile[fi].noValueLinks, off_grade: 0 }));
  const units = [];
  const problems = [];
  for (const c of cand) {
    const f = files[c.fi];
    const st = stats[c.fi];
    const links = [];
    const mine = new Set();
    for (const i of c.recs) {
      const js = f.map[i] >= 0 ? [f.map[i]] : (f.cover?.get(i) ?? []); // 100차: 위치로 옮긴 것(여러 링크일 수 있음)
      if (!js.length) {
        st.unmatched++;
        st.unmatched_m += f.up.len[i] || 0;
        continue;
      }
      st.matched++;
      if (f.map[i] < 0) st.covered++;
      for (const j of js) {
        if (grades && !grades.has(net.roadK[j])) {
          st.off_grade++;
          continue;
        }
        if (taken.has(j)) {
          if (!mine.has(j)) {
            dups.n++;
            dups.m += net.len[j];
          }
          continue;
        }
        taken.add(j);
        mine.add(j);
        links.push(j);
      }
    }
    links.sort((a, b) => a - b);
    if (!links.length) {
      problems.push({ kind: 'no_links', id: c.bid, detail: c.value });
      continue;
    }
    units.push(linkUnit(c.bid, links, net));
  }
  const mapping = cand.map((c) => ({ file: files[c.fi].label, value: c.value, bid: c.bid }));
  return { units, mapping, files: stats, dups, problems };
}

/** 링크 목록 → 저장 행(메인, 폴리곤 없음). 연장 = Σ 반올림 LINK_LEN, link_box = 그 링크 bbox 합. */
export function linkUnit(bid, links, net) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  let length_m = 0;
  for (const j of links) {
    length_m += net.len[j];
    x0 = Math.min(x0, net.bb[j * 4]);
    y0 = Math.min(y0, net.bb[j * 4 + 1]);
    x1 = Math.max(x1, net.bb[j * 4 + 2]);
    y1 = Math.max(y1, net.bb[j * 4 + 3]);
  }
  const link_box = Number.isFinite(x0) && Number.isFinite(x1) ? [x0, y0, x1, y1] : null;
  return { bid, kind: 'main', polygon: [], link_idx: links, link_box, link_count: links.length, length_m, rk4_length_m: 0, alley_length_m: null, length_src: 'links' };
}

/** 63차 리뷰: 링크망이 바뀐 뒤 옛 판 링크 묶음 안내(가져오기 결과·현황 표 메인도로 칸 위 한 줄). n = 0이면 null. */
export const linkStaleText = (n) => (n > 0 ? `메인도로 링크 묶음 ${n}개는 옛 링크 기준이라 계산에서 빠집니다 — 메인도로 링크 파일을 [덮어쓰기]로 다시 올려 주세요` : null);

/** 링크 묶음 바운더리인지 — 폴리곤 대신 링크 목록이 있다. */
export const isLinkGroup = (b) => Array.isArray(b?.link_idx);

/**
 * 배분·재분배·미리보기가 쓰는 모양 — 폴리곤이 있으면 그것, 메인 링크 묶음(폴리곤 없음)이면 링크 범위(link_box) 네모 ring 하나, 둘 다 없으면 [].
 * 무게중심 = 그 bbox 가운데(63차 보정: "centroid = midpoint of the member links' extent").
 */
export function shapeOf(b) {
  if (b?.polygon?.some((r) => r?.length)) return b.polygon;
  const x = b?.link_box;
  if (!Array.isArray(x) || x.length !== 4) return [];
  const [x0, y0, x1, y1] = x;
  return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];
}

/** link_box 가운데 [lon, lat](배분 무게중심 — 63차 보정: 메인도로는 폴리곤이 없다), 없으면 null. */
export function boxCenter(b) {
  const x = b?.link_box;
  return Array.isArray(x) && x.length === 4 ? [(x[0] + x[2]) / 2, (x[1] + x[3]) / 2] : null;
}

/** 점들([x, y, x, y, …])의 볼록 껍질 ring [[x, y], …](닫힘, 반시계) — txt [Polygon]용(파일에만, 저장 안 함). 점이 3개 안 되면 그 점들. */
export function convexHull(flat) {
  const pts = [];
  for (let i = 0; i + 1 < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const uniq = pts.filter((p, i) => !i || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
  if (uniq.length < 3) return uniq;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const h = [];
    for (const p of list) {
      while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop();
      h.push(p);
    }
    h.pop();
    return h;
  };
  const ring = [...half(uniq), ...half([...uniq].reverse())];
  return [...ring, ring[0]];
}

/** 링크 묶음의 점 전부(net.xy에서 links만) — convexHull 입력. */
export function linkPoints(net, links) {
  const out = [];
  for (const j of links) for (let p = net.off[j] * 2; p < net.off[j + 1] * 2; p++) out.push(net.xy[p]);
  return out;
}

/** 63차 보정 A4: 링크 묶음과 폴리곤 메인 바운더리가 함께 잡는 링크 수 — flags = 폴리곤 메인 안 링크 마스크(endFlags 3). */
export function overlapCount(units, inPolyMain) {
  let n = 0;
  for (const u of units) for (const j of u.link_idx) if (inPolyMain[j]) n++;
  return n;
}

/** 63차: 같은 파일 이름 모양(숫자 → #, 소문자 — RK1·RK2가 같은 칸 고르기를 쓰게) — 지난번 고른 속성 기억 열쇠. */
export const filePattern = (stem) => stem.toLowerCase().replace(/\d+/g, '#');

/** DBF에서 묶음 값 배열 — 열 하나 또는 둘(둘째가 있으면 '첫째 둘째'로 잇는다, 하나라도 비면 빈 값). */
export function groupValues(d, f1, f2 = null) {
  const a = d.field(f1);
  const b = f2 ? d.field(f2) : null;
  const out = [];
  for (let i = 0; i < d.count; i++) {
    const x = cellText(d, i, a);
    const y = b ? cellText(d, i, b) : '';
    out.push(x && (!b || y) ? (b ? `${x} ${y}` : x) : '');
  }
  return out;
}

export { openDbf };
