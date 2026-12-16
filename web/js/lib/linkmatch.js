// 바운더리 폴리곤 ↔ 링크 SHP 매칭으로 연장 구하기 (txt가 없는 바운더리용). 순수 함수.
// 골목길 규칙(47차, 2026-11-08 사용자): ROAD_K 4~9(− 메인 등급) + 링크 길이의 2/3 이상이 폴리곤(아무 ring) 안
// (51차 보정 3, 사용자 2026-11-09 "Link_k 기준에 넣을 필요 없어": LINK_K는 어디서도 기준이 아니다 — 예전 LINK_K 4·5 제외 없앰)
// → 그 링크들의 round(LINK_LEN) 합. 메인도로(칸·SHP)는 예전 그대로 처음·끝 점이 둘 다 안(endpoints).
// 엔진 engine/compute_city.py assign_links와 같은 식 — 공유 골든 테스트 tests/fixtures/alley_parity.json.
import { openDbf, eachShpRecord, readPolygons } from './shp.js';

const LINE_TYPES = new Set([3, 13, 23]); // PolyLine, Z, M

/** 골목길 ROAD_K — 등급 집합은 여기 한 곳(2026-11-04 8·9 추가, 47차 3 뺌: 골목길 = 4~9). */
export const SURVEY_ROAD_K = new Set([4, 5, 6, 7, 8, 9]);
/** 골목길: 링크 길이 중 폴리곤 안 비율이 이 값 이상(≥)이면 그 바운더리 것(47차). 엔진 ALLEY_INSIDE_RATIO와 같게. */
export const ALLEY_INSIDE_RATIO = 2 / 3;

/** 메인도로로 고른 ROAD_K → {main, alley}. alley = 골목 등급(4~9) − main. */
export function kindFilter(mainRoadK) {
  const main = new Set(mainRoadK);
  return { main, alley: new Set([...SURVEY_ROAD_K].filter((k) => !main.has(k))) };
}

/**
 * 링크 SHP+DBF → 링크마다 처음·끝 점, 모든 점(xy, off: 링크 i = xy[off[i]*2 .. off[i+1]*2), 여러 part면 이어 붙임 — _vertex.dat처럼),
 * bbox(bb: x0,y0,x1,y1), 반올림 길이, ROAD_K, 필터 통과 여부(ok = 골목 등급 4~9, usable = 등급 무관). 행 번호 = DBF 행 = _link.dat 레코드.
 * 삭제 표시 행·빈 도형은 자리만 남고 len 0·ok 0·usable 0. usable = 도형 있음 + 삭제 아님(51차: LINK_K는 안 봄 — 열은 엔진과 같게 여전히 있어야 함). 선(PolyLine) SHP가 아니면 Error('not_line_shp').
 */
export function readLinkShp(shp, dbf) {
  if (shp.byteLength < 100 || !LINE_TYPES.has(new DataView(shp).getInt32(32, true))) throw new Error('not_line_shp');
  const d = openDbf(dbf);
  const lenF = d.field('LINK_LEN');
  const roadF = d.field('ROAD_K');
  const kindF = d.field('LINK_K');
  if (!lenF || !roadF || !kindF) throw new Error('no_field');
  const n = d.count;
  const ends = new Float64Array(n * 4);
  const len = new Float64Array(n);
  const usable = new Uint8Array(n);
  const roadK = new Uint8Array(n); // 0~255 밖(이상값)은 0 — 어떤 집합에도 안 든다
  const hasGeom = new Uint8Array(n);
  const ptAt = new Float64Array(n); // 점 시작 바이트·점 수(둘째 단계에서 xy로 복사)
  const ptN = new Uint32Array(n);
  const dv0 = new DataView(shp);
  const count = eachShpRecord(shp, (type, start, dv, i, end) => {
    if (i >= n || !LINE_TYPES.has(type)) return;
    if (start + 44 > end) throw new Error('bad_shp');
    const numParts = dv.getInt32(start + 36, true);
    const numPoints = dv.getInt32(start + 40, true);
    const pts = start + 44 + numParts * 4;
    if (numParts < 0 || numPoints < 0 || pts + numPoints * 16 > end) throw new Error('bad_shp');
    if (numPoints < 1) return;
    const last = pts + (numPoints - 1) * 16;
    ends[i * 4] = dv.getFloat64(pts, true);
    ends[i * 4 + 1] = dv.getFloat64(pts + 8, true);
    ends[i * 4 + 2] = dv.getFloat64(last, true);
    ends[i * 4 + 3] = dv.getFloat64(last + 8, true);
    hasGeom[i] = 1;
    ptAt[i] = pts;
    ptN[i] = numPoints;
  });
  if (count !== n) throw new Error('shp_dbf_mismatch');
  const off = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) off[i + 1] = off[i] + ptN[i];
  const xy = new Float64Array(off[n] * 2);
  const bb = new Float64Array(n * 4);
  for (let i = 0; i < n; i++) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    let finite = true;
    for (let k = 0, p = ptAt[i], o = off[i] * 2; k < ptN[i]; k++, p += 16, o += 2) {
      const x = (xy[o] = dv0.getFloat64(p, true));
      const y = (xy[o + 1] = dv0.getFloat64(p + 8, true));
      if (!Number.isFinite(x) || !Number.isFinite(y)) finite = false;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    if (finite) bb.set([x0, y0, x1, y1], i * 4);
    else {
      bb.set([Infinity, Infinity, -Infinity, -Infinity], i * 4); // 리뷰 I3: NaN·Infinity 점이 하나라도 있으면 그 링크만 뺀다(엔진 _link_geom과 같게)
      hasGeom[i] = 0;
    }
  }
  for (let i = 0; i < n; i++) {
    if (d.deleted(i)) continue;
    len[i] = Math.round(d.num(i, lenF));
    const road = d.num(i, roadF);
    roadK[i] = Number.isInteger(road) && road > 0 && road < 256 ? road : 0;
    usable[i] = hasGeom[i]; // 51차 보정 3: LINK_K 4·5도 쓴다(엔진 assign_links rule v3와 같게)
  }
  const links = { ends, xy, off, bb, len, usable, roadK };
  Object.assign(links, shapeTrust(links));
  links.ok = gradeMask(links); // 정수 ROAD_K 4~9만 (4.5 같은 값은 roadK 0 → 빠짐)
  return links;
}

/** 56차 보정 1(사용자 2026-11-10 "좌표계 4326으로 해서 계산해야 돼"): 길이는 EPSG:4326 경위도 그대로 WGS84 평균 반지름 haversine(m).
 * 엔진 compute_city.geo_len과 같은 식·같은 순서. 예전 cos(첫 점 위도) 근사(M_PER_DEG)는 없앰. */
export const R_WGS84 = 6371008.8;
const RAD = Math.PI / 180;
export function geoLen(x1, y1, x2, y2) {
  const sy = Math.sin((y2 - y1) * RAD * 0.5);
  const sx = Math.sin((x2 - x1) * RAD * 0.5);
  const a = sy * sy + Math.cos(y1 * RAD) * Math.cos(y2 * RAD) * sx * sx;
  return 2 * R_WGS84 * Math.asin(Math.sqrt(Math.min(1, a)));
}

/** 링크 i 모양 길이(m) — insideLength의 total과 같은 식·같은 순서. */
export function shapeLen(xy, a, b) {
  let total = 0;
  for (let p = a; p + 2 < b; p += 2) total += geoLen(xy[p], xy[p + 1], xy[p + 2], xy[p + 3]);
  return total;
}

/**
 * 리뷰 I5: 모양 점을 믿을지 — 모양 길이(m)와 LINK_LEN 차이 ≤ max(5 m, 5 %). 못 믿는 링크는 골목에서 끝점 규칙(엔진 _link_geom.trust와 같게).
 * 재리뷰 N3: 점이 255개를 넘어도 그대로 믿는다 — 엔진도 _vertex.dat vertexStart 간격으로 진짜 점 수를 되찾는다(8비트 nPoint 잘림 없음).
 * → {shapeOk, shapeChecked, shapeBad} (셈 = usable·ROAD_K > 0 링크). 1 %를 넘게 못 믿으면 shapeStop(links)가 문구를 준다.
 */
export function shapeTrust(links) {
  const { xy, off, len, usable, roadK } = links;
  const n = len.length;
  const shapeOk = new Uint8Array(n);
  let shapeChecked = 0;
  let shapeBad = 0;
  for (let i = 0; i < n; i++) {
    const m = shapeLen(xy, off[i] * 2, off[i + 1] * 2);
    shapeOk[i] = Math.abs(m - len[i]) <= Math.max(5, 0.05 * len[i]) ? 1 : 0;
    if (usable[i] && roadK[i] > 0) {
      shapeChecked++;
      if (!shapeOk[i]) shapeBad++;
    }
  }
  return { shapeOk, shapeChecked, shapeBad };
}

/** 못 믿는 모양이 1 %를 넘으면 멈출 문구(엔진 compute_city와 같은 기준), 아니면 null. */
export function shapeStop({ shapeChecked = 0, shapeBad = 0 }) {
  return shapeChecked && shapeBad > 0.01 * shapeChecked
    ? `도로망 모양 점이 LINK 길이와 맞지 않습니다 — 도로망 파일 확인 필요 (${shapeChecked}개 중 ${shapeBad}개)`
    : null;
}

// 엔진 shp_lib.point_in_ring과 같은 식 (ring = [[x, y], ...])
export function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** links.usable && ROAD_K ∈ roadKSet → 1. */
export function gradeMask(links, roadKSet = SURVEY_ROAD_K) {
  const { usable, roadK } = links;
  const ok = new Uint8Array(usable.length);
  for (let i = 0; i < ok.length; i++) ok[i] = usable[i] && roadKSet.has(roadK[i]) ? 1 : 0;
  return ok;
}

/** 필터(ok 마스크) 통과 링크마다 처음 점(1)·끝 점(2)이 rings 중 하나라도 안이면 비트를 켠다. bbox로 먼저 거른다. */
export function endFlags(rings, links, ok) {
  const { ends } = links;
  const flags = new Uint8Array(ok.length);
  for (const ring of rings) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of ring) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    for (let i = 0; i < ok.length; i++) {
      if (!ok[i] || flags[i] === 3) continue;
      for (let e = 0; e < 2; e++) {
        const bit = 1 << e;
        if (flags[i] & bit) continue;
        const x = ends[i * 4 + e * 2];
        const y = ends[i * 4 + e * 2 + 1];
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && pointInRing(x, y, ring)) flags[i] |= bit;
      }
    }
  }
  return flags;
}

/**
 * 상자 n개(box = [x0, y0, x1, y1]×n) 균일 격자 → query(x0, y0, x1, y1, cb): 그 범위와 같은 칸에 걸친 상자 번호를 한 번씩 cb에.
 * 걸러내기만 한다(겹침 판정은 부르는 쪽) — 결과는 안 바뀐다. ponytail: 균일 격자, 상자가 한쪽에 몰리면 느려짐 → 그땐 쿼드트리.
 */
function boxGrid(box) {
  const n = box.length / 4;
  let gx0 = Infinity, gy0 = Infinity, gx1 = -Infinity, gy1 = -Infinity;
  const good = (i) => Number.isFinite(box[i * 4]) && Number.isFinite(box[i * 4 + 1]) && Number.isFinite(box[i * 4 + 2]) && Number.isFinite(box[i * 4 + 3]);
  for (let i = 0; i < n; i++) {
    if (!good(i)) continue; // 리뷰 I3: 빈 상자·NaN 상자는 격자 범위를 망치지 않게 뺀다(그 상자는 어떤 조회에도 안 나온다)
    gx0 = Math.min(gx0, box[i * 4]);
    gy0 = Math.min(gy0, box[i * 4 + 1]);
    gx1 = Math.max(gx1, box[i * 4 + 2]);
    gy1 = Math.max(gy1, box[i * 4 + 3]);
  }
  const side = Math.max(1, Math.min(512, Math.ceil(Math.sqrt(n))));
  const cw = (gx1 - gx0) / side || 1;
  const ch = (gy1 - gy0) / side || 1;
  const cx = (x) => Math.min(side - 1, Math.max(0, Math.floor((x - gx0) / cw)));
  const cy = (y) => Math.min(side - 1, Math.max(0, Math.floor((y - gy0) / ch)));
  const start = new Uint32Array(side * side + 1);
  const span = (i, f) => {
    if (!good(i)) return;
    for (let r = cy(box[i * 4 + 1]), r1 = cy(box[i * 4 + 3]); r <= r1; r++)
      for (let c = cx(box[i * 4]), c1 = cx(box[i * 4 + 2]); c <= c1; c++) f(r * side + c);
  };
  for (let i = 0; i < n; i++) span(i, (c) => start[c + 1]++);
  for (let c = 0; c < side * side; c++) start[c + 1] += start[c];
  const fill = start.slice(0, -1);
  const order = new Uint32Array(start[side * side]);
  for (let i = 0; i < n; i++) span(i, (c) => (order[fill[c]++] = i));
  const stamp = new Uint32Array(n);
  let q = 0;
  return (x0, y0, x1, y1, cb) => {
    if (!n || x1 < gx0 || x0 > gx1 || y1 < gy0 || y0 > gy1) return;
    q++;
    for (let r = cy(y0), r1 = cy(y1); r <= r1; r++)
      for (let c = cx(x0), c1 = cx(x1); c <= c1; c++)
        for (let k = start[r * side + c], e = start[r * side + c + 1]; k < e; k++) {
          const i = order[k];
          if (stamp[i] !== q) {
            stamp[i] = q;
            cb(i);
          }
        }
  };
}

/**
 * 폴리곤들(polys = [폴리곤 = [ring, ...], ...]) → 변 e [ax, ay, bx, by, ...](ring마다 마지막 → 처음 변 포함 — pointInRing과 같게),
 * ring bbox rbox, ring의 폴리곤 번호 group, 변·ring 격자. 빈 ring은 뺀다. 점 판정(inPoly) = 폴리곤마다 ring 전부에 짝홀(안쪽 ring = 구멍),
 * 폴리곤끼리는 합집합(구역·메시 칸이 겹쳐도 한 번).
 */
export function polyEdges(polys) {
  const rs = [];
  const group = [];
  polys.forEach((rings, g) => {
    for (const r of rings) if (r.length) (rs.push(r), group.push(g));
  });
  let m = 0;
  for (const r of rs) m += r.length;
  const e = new Float64Array(m * 4);
  const ebox = new Float64Array(m * 4);
  const rbox = new Float64Array(rs.length * 4);
  const egroup = new Uint32Array(m);
  const rowsOf = [];
  let k = 0;
  rs.forEach((r, ri) => {
    const k0 = k;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++, k++) {
      const [ax, ay] = r[j];
      const [bx, by] = r[i];
      egroup[k] = group[ri];
      e.set([ax, ay, bx, by], k * 4);
      ebox.set([Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)], k * 4);
      x0 = Math.min(x0, bx);
      y0 = Math.min(y0, by);
      x1 = Math.max(x1, bx);
      y1 = Math.max(y1, by);
    }
    rbox.set([x0, y0, x1, y1], ri * 4);
    rowsOf.push(rowIndex(ebox.subarray(k0 * 4, k * 4), k0));
  });
  return { e, rings: rs, group, egroup, par: new Uint8Array(polys.length), rbox, rowsOf, edgeQ: boxGrid(ebox), ringQ: boxGrid(rbox) };
}

/** ring 하나의 변(번호 base부터)을 y 띠(행)에 나눠 담는다 — 점 판정은 그 점 행의 변만 본다(행이 다른 변은 그 점의 수평선과 못 만난다). */
function rowIndex(ebox, base) {
  const n = ebox.length / 4;
  let y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(ebox[i * 4 + 1]) && Number.isFinite(ebox[i * 4 + 3])) {
      y0 = Math.min(y0, ebox[i * 4 + 1]);
      y1 = Math.max(y1, ebox[i * 4 + 3]);
    }
  }
  const side = Math.max(1, Math.min(4096, Math.ceil(Math.sqrt(n) * 2)));
  const ch = (y1 - y0) / side || 1;
  const row = (y) => Math.min(side - 1, Math.max(0, Math.floor((y - y0) / ch)));
  const start = new Uint32Array(side + 1);
  const good = (i) => Number.isFinite(ebox[i * 4 + 1]) && Number.isFinite(ebox[i * 4 + 3]);
  for (let i = 0; i < n; i++) if (good(i)) for (let r = row(ebox[i * 4 + 1]), r1 = row(ebox[i * 4 + 3]); r <= r1; r++) start[r + 1]++;
  for (let r = 0; r < side; r++) start[r + 1] += start[r];
  const fill = start.slice(0, -1);
  const items = new Uint32Array(start[side]);
  for (let i = 0; i < n; i++) if (good(i)) for (let r = row(ebox[i * 4 + 1]), r1 = row(ebox[i * 4 + 3]); r <= r1; r++) items[fill[r]++] = base + i;
  return { start, items, row, ok: Number.isFinite(y0) };
}

/** 한 폴리곤(ring 목록)의 polyEdges. */
export const ringEdges = (rings) => polyEdges([rings]);

/**
 * 점이 어느 폴리곤 안 — 폴리곤마다 ring 전부의 변에 짝홀(shp_lib.point_in_ring·pointInRing과 같은 변 식, 엔진 _Edges.inside와 같은 판정).
 * bbox가 점을 담은 ring만, 그 ring에서도 점의 y 행에 걸친 변만 본다(나머지 변은 그 점의 수평선과 못 만나 짝홀에 영향이 없다).
 */
function inPoly(x, y, edges) {
  const { e, egroup, par, rbox: b, rowsOf } = edges;
  const hit = [];
  edges.ringQ(x, y, x, y, (ri) => {
    const rows = rowsOf[ri];
    if (!rows.ok || x < b[ri * 4] || x > b[ri * 4 + 2] || y < b[ri * 4 + 1] || y > b[ri * 4 + 3]) return;
    const r = rows.row(y);
    for (let k = rows.start[r], z = rows.start[r + 1]; k < z; k++) {
      const q = rows.items[k];
      const xj = e[q * 4], yj = e[q * 4 + 1], xi = e[q * 4 + 2], yi = e[q * 4 + 3];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
        par[egroup[q]] ^= 1;
        hit.push(egroup[q]);
      }
    }
  });
  let inside = false;
  for (const g of hit) {
    if (par[g]) inside = true;
    par[g] = 0;
  }
  return inside;
}

/**
 * 링크 i(점 xy[off[i]..off[i+1]))가 폴리곤(edges = polyEdges) 안에 든 길이·전체 길이 → [inside, total]. 길이 = 선분마다 geoLen(m, 56차 — EPSG:4326 haversine),
 * 조각은 선분 위 t 비율로.
 * 선분마다 변과 만나는 t(0<t<1)로 자르고, 조각 가운데 점이 안(inPoly)이면 그 조각을 센다. 엔진 _inside_lengths와 같은 식·같은 순서.
 * 길이 0(점 하나·같은 점 둘)이면 처음 점이 안일 때 [1, 1], 아니면 [0, 0].
 */
export function insideLength(links, i, edges) {
  const { xy, off } = links;
  const { e, edgeQ } = edges;
  const a = off[i] * 2;
  const b = off[i + 1] * 2;
  let inside = 0;
  let total = 0;
  const ts = [];
  for (let p = a; p + 2 < b; p += 2) {
    const px = xy[p], py = xy[p + 1];
    const dx = xy[p + 2] - px, dy = xy[p + 3] - py;
    const len = geoLen(px, py, xy[p + 2], xy[p + 3]);
    total += len;
    ts.length = 0;
    ts.push(0, 1);
    const qx = xy[p + 2], qy = xy[p + 3];
    edgeQ(Math.min(px, qx), Math.min(py, qy), Math.max(px, qx), Math.max(py, qy), (q) => {
      const ax = e[q * 4], ay = e[q * 4 + 1];
      const ex = e[q * 4 + 2] - ax, ey = e[q * 4 + 3] - ay;
      const den = dx * ey - dy * ex;
      if (den === 0) return;
      const wx = ax - px, wy = ay - py;
      const t = (wx * ey - wy * ex) / den;
      const u = (wx * dy - wy * dx) / den;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
    });
    ts.sort((u, v) => u - v);
    for (let j = 1; j < ts.length; j++) {
      const ta = ts[j - 1], tb = ts[j];
      const h = (ta + tb) * 0.5;
      if (inPoly(px + dx * h, py + dy * h, edges)) inside += (tb - ta) * len;
    }
  }
  if (total === 0) return b > a && inPoly(xy[a], xy[a + 1], edges) ? [1, 1] : [0, 0];
  return [inside, total];
}

/** inside ≥ 2/3·total (부동소수 꼬리 1e-9·total 허용 — 엔진과 같은 식). */
export const insideEnough = (inside, total) => total > 0 && inside >= ALLEY_INSIDE_RATIO * total - 1e-9 * total;

// 링크 bbox 격자는 링크 데이터(bb 배열)마다 한 번만 — withGrades가 links를 새로 펼쳐도 bb는 같은 배열이다.
const linkGrids = new WeakMap();
function linkGrid(bb) {
  let g = linkGrids.get(bb);
  if (!g) linkGrids.set(bb, (g = boxGrid(bb)));
  return g;
}

/** 골목길 규칙: 필터(ok) 통과 링크 중 길이 2/3 이상이 폴리곤(rings, 짝홀) 안 → 1. */
export function alleyFlags(rings, links, ok) {
  const flags = new Uint8Array(ok.length);
  alleyEach([rings], links, ok, (i) => (flags[i] = 1));
  return flags;
}

/**
 * alleyFlags의 속 — polys(폴리곤 목록, 합집합) 안에 든 링크 번호마다 cb(i)(한 번씩). 후보 = 링크 bbox ∩ ring bbox(링크 격자, 전체를 돌지 않는다).
 * 모양을 못 믿는 링크(links.shapeOk 0 — 리뷰 I5)는 처음·끝 점이 둘 다 안이면 든다(엔진 alley_decide와 같게).
 */
function alleyEach(polys, links, ok, cb) {
  const edges = polyEdges(polys);
  const done = edges.rings.length > 1 ? new Set() : null; // ring 여러 개면 같은 링크가 또 나온다
  const { bb, xy, off, shapeOk } = links;
  const r = edges.rbox;
  const q = linkGrid(bb);
  for (let ri = 0; ri < edges.rings.length; ri++) {
    const rx0 = r[ri * 4], ry0 = r[ri * 4 + 1], rx1 = r[ri * 4 + 2], ry1 = r[ri * 4 + 3];
    q(rx0, ry0, rx1, ry1, (i) => {
      if (!ok[i] || bb[i * 4] > rx1 || bb[i * 4 + 2] < rx0 || bb[i * 4 + 1] > ry1 || bb[i * 4 + 3] < ry0) return;
      if (done) {
        if (done.has(i)) return;
        done.add(i);
      }
      if (shapeOk && !shapeOk[i]) {
        const a = off[i] * 2, z = off[i + 1] * 2 - 2;
        if (inPoly(xy[a], xy[a + 1], edges) && inPoly(xy[z], xy[z + 1], edges)) cb(i);
        return;
      }
      const [inside, total] = insideLength(links, i, edges);
      if (insideEnough(inside, total)) cb(i);
    });
  }
}

// gradeMask는 링크 수만큼 돈다 — 가져오기는 바운더리마다 같은 links·같은 등급 Set으로 부르므로 한 번만 만든다(고치지 않는 값).
const masks = new WeakMap();
function cachedMask(links, set) {
  let m = masks.get(links);
  if (!m) masks.set(links, (m = new Map()));
  if (!m.has(set)) m.set(set, gradeMask(links, set));
  return m.get(set);
}

function sumMatched(flags, len) {
  let length_m = 0;
  let count = 0;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === 3) {
      length_m += len[i];
      count++;
    }
  }
  return { length_m, count };
}

/**
 * 한 폴리곤(rings — ring 전부에 짝홀, 안쪽 ring = 구멍) 안 매칭 링크(ROAD_K ∈ roadKSet)의 길이 합·개수. 기본 = 골목길 규칙(길이 2/3 이상 안),
 * endpoints: true = 메인도로 규칙(처음·끝 점 둘 다 아무 ring 안 — 예전 그대로).
 */
export function matchLength(rings, links, roadKSet = SURVEY_ROAD_K, { endpoints = false } = {}) {
  if (endpoints) return sumMatched(endFlags(rings, links, cachedMask(links, roadKSet)), links.len);
  const { length_m, count } = matchPolys([rings], links, roadKSet);
  return { length_m, count };
}

function matchPolys(polys, links, roadKSet, taken = null) {
  const hit = [];
  alleyEach(polys, links, cachedMask(links, roadKSet), (i) => (taken?.has(i) ? 0 : hit.push(i)));
  hit.sort((a, b) => a - b); // 더하는 순서 = 링크 번호 순(예전 sumMatched와 같게)
  let length_m = 0;
  const by_k = {};
  for (const i of hit) {
    length_m += links.len[i];
    by_k[links.roadK[i]] = (by_k[links.roadK[i]] ?? 0) + links.len[i];
    taken?.add(i);
  }
  return { length_m, count: hit.length, by_k };
}

/**
 * 51차 보정 4(사용자 2026-11-09 "shp이 있으면 그 안에 들어오는 Road_k 4~9 링크들만 중복 없이"): 골목 바운더리 전부를 엔진 assign_links와
 * 같게 한 번에 배정 — bid 정렬(코드 포인트 순, Python sorted와 같음)로 앞 바운더리가 먼저 가져가고 링크는 한 바운더리에만.
 * entries = [{bid, rings}](폴리곤 없는 것은 빈 배정). → Map(bid → {length_m, count, by_k: {ROAD_K: m}})
 */
export function assignAlley(entries, links, roadKSet = SURVEY_ROAD_K) {
  const taken = new Set();
  const out = new Map();
  for (const e of [...entries].sort((a, b) => (a.bid < b.bid ? -1 : a.bid > b.bid ? 1 : 0))) {
    out.set(e.bid, e.rings?.some((r) => r.length) ? matchPolys([e.rings], links, roadKSet, taken) : { length_m: 0, count: 0, by_k: {} });
  }
  return out;
}

/**
 * 한 구역(폴리곤 목록 polys = [[ring, ...], ...]의 합집합 — 폴리곤마다 짝홀)의 골목 매칭 합. 링크는 한 번만 센다 — 겹친 칸·폴리곤 둘 다 안이어도,
 * 서로 다른 폴리곤에 걸쳐 있어도(합집합 안 길이가 2/3 이상이면 포함).
 */
export const regionTotal = (polys, links, roadKSet = SURVEY_ROAD_K) => {
  const { length_m, count } = matchPolys(polys, links, roadKSet);
  return { length_m, count };
};

/**
 * 3x3 메시에서 DBF local 값이 locals 중 하나인 칸들을 한 덩어리로 보고 매칭한 합 = 도시 총 연장 후보.
 * 메시에 칸이 하나도 없는 이름(새 지역, missing)이 있으면 그 지역 = 이번 가져오기의 바운더리 폴리곤들(boundaryPolys = [[ring, ...], ...]) —
 * 구역 = 칸 ∪ 바운더리. fallback = 칸이 0개(총 연장은 저장 안 하고 바운더리 합으로 둔다).
 */
export function meshTotal(meshShp, meshDbf, locals, links, cpg, boundaryPolys = []) {
  // 화면의 지역 이름은 NFC — DBF 값도 NFC로 맞춰 비교한다(자모로 풀린 이름이 칸을 못 찾지 않게).
  const nfc = (v) => v.normalize('NFC');
  const want = new Set(locals);
  const cells = readPolygons(meshShp, meshDbf, 'local', { cpg }).rows.filter((c) => want.has(nfc(c.id)));
  const found = new Set(cells.map((c) => nfc(c.id)));
  const missing = locals.filter((l) => !found.has(l));
  const polys = cells.map((c) => c.rings);
  if (missing.length) polys.push(...boundaryPolys);
  return { length_m: regionTotal(polys, links).length_m, cells: cells.length, missing, fallback: cells.length === 0 };
}

/**
 * 63차 메인 링크 묶음 — 엔진 assign_links(link_idx)와 같은 규칙: bid 정렬(코드 포인트)로 앞 바운더리가 먼저 가져가고, 목록 그대로(도형·등급 안 봄),
 * 범위(0..n-1) 밖·중복 번호는 뺀다. entries = [{bid, link_idx}] → Map(bid → 정렬된 링크 번호[]). 공유 골든 tests/fixtures/main_link_parity.json.
 */
export function assignMainLists(entries, n) {
  const taken = new Uint8Array(n);
  const out = new Map();
  for (const e of [...entries].sort((a, b) => (a.bid < b.bid ? -1 : a.bid > b.bid ? 1 : 0))) {
    const ids = [...new Set(e.link_idx ?? [])].filter((i) => Number.isInteger(i) && i >= 0 && i < n && !taken[i]).sort((a, b) => a - b);
    for (const i of ids) taken[i] = 1;
    out.set(e.bid, ids);
  }
  return out;
}
