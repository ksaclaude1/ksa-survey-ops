// 지도 보조 계산(5차 B) — 바운더리 이름 자리, 완료 바운더리 안 링크, 링크 종별 기본값. 순수 함수. 좌표는 [x(lon), y(lat)].
import { pointInRing, kindFilter, readLinkShp } from './linkmatch.js';
import { eachShpRecord } from './shp.js';
import { writeKsaTxt } from './ksatxt.js';
import { md5Hex } from './md5.js';

const LINE_TYPES = new Set([3, 13, 23]);

function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  return Math.abs(a / 2);
}

function bboxOf(ring) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of ring) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
}

/**
 * 27차 [전체] [링크 보기]: 점 [x, y]가 든 바운더리의 city_id — 안 든 데가 없으면 bbox 가운데가 가장 가까운 바운더리의 것.
 * boundaries = [{city_id, polygon: rings}]. 하나도 없으면 null.
 */
export function cityAt(boundaries, x, y) {
  let best = null;
  let bestD = Infinity;
  for (const b of boundaries) {
    for (const ring of b.polygon ?? []) {
      if (!ring?.length) continue;
      const [x0, y0, x1, y1] = bboxOf(ring);
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && pointInRing(x, y, ring)) return b.city_id;
      const d = ((x0 + x1) / 2 - x) ** 2 + ((y0 + y1) / 2 - y) ** 2;
      if (d < bestD) [bestD, best] = [d, b.city_id];
    }
  }
  return best;
}

/**
 * 이름을 놓을 점 [x, y] — 가장 큰 ring 안. 무게중심이 안이면 그것, 아니면(ㄷ자 등 오목) 가로 줄 몇 개를 그어 ring 안에
 * 드는 가장 긴 구간의 가운데. ponytail: polylabel(안쪽 가장 먼 점)이 아니라 근사 — 이름이 경계 가까이 붙을 수는 있다.
 */
export function labelPoint(rings) {
  const ring = rings.reduce((best, r) => (r.length > 2 && (!best || ringArea(r) > ringArea(best)) ? r : best), null);
  if (!ring) return null;
  let cx = 0, cy = 0, a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    cx += (ring[j][0] + ring[i][0]) * f;
    cy += (ring[j][1] + ring[i][1]) * f;
    a += f;
  }
  if (a !== 0) {
    const c = [cx / (3 * a), cy / (3 * a)];
    if (pointInRing(c[0], c[1], ring)) return c;
  }
  const [, y0, , y1] = bboxOf(ring);
  let best = null;
  for (let k = 1; k < 10; k++) {
    const y = y0 + ((y1 - y0) * k) / 10;
    const xs = [];
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y) xs.push(((xj - xi) * (y - yi)) / (yj - yi) + xi);
    }
    xs.sort((p, q) => p - q);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const w = xs[i + 1] - xs[i];
      if (!best || w > best.w) best = { w, pt: [(xs[i] + xs[i + 1]) / 2, y] };
    }
  }
  return best ? best.pt : ring[0];
}

/**
 * 링크 SHP+DBF → 지도용 압축 표현(리뷰 1차: 링크마다 JS 배열을 만들면 리야드급에서 도시당 수백 MB). 쓸 수 있는 링크
 * (도형 있음, 삭제 아님 — 51차부터 LINK_K 4·5도)만, 등급 무관. 좌표는 평면 Float64Array 하나(지도는 lib/linkdraw.js가 바로 캔버스에 그린다).
 * {n, roadK: Uint8Array(n), bbox/ends: Float64Array(n*4) [x0,y0,x1,y1], coords: Float64Array(점*2) [x,y…],
 *  partOff: Uint32Array(파트+1) 파트 시작 점, linkPart: Uint32Array(n+1) 링크 시작 파트}
 */
export function packLinks(shp, dbf) {
  const { usable, roadK: rk } = readLinkShp(shp, dbf); // 모양 검사(bad_shp 등)도 여기서 끝난다
  const take = (type, i, dv, start) => LINE_TYPES.has(type) && i < usable.length && usable[i] && dv.getInt32(start + 36, true) > 0 && dv.getInt32(start + 40, true) > 0;
  let n = 0, nParts = 0, nPts = 0;
  eachShpRecord(shp, (type, start, dv, i) => {
    if (!take(type, i, dv, start)) return;
    n++;
    nParts += dv.getInt32(start + 36, true);
    nPts += dv.getInt32(start + 40, true);
  });
  const out = {
    n, roadK: new Uint8Array(n), bbox: new Float64Array(n * 4), ends: new Float64Array(n * 4),
    coords: new Float64Array(nPts * 2), partOff: new Uint32Array(nParts + 1), linkPart: new Uint32Array(n + 1),
    // 45차: 링크 번호표 — 지도 번호 k → LINK 레코드 번호(계산 엔진 link_idx). 지운 행·빈 모양은 지도에 없어 번호가 당겨진다(51차 전 경량 파일은 LINK_K 4·5도 빠져 있다 — 다시 만들면 들어옴).
    rec: new Uint32Array(n), nRec: usable.length,
  };
  let k = 0, q = 0, base = 0;
  eachShpRecord(shp, (type, start, dv, i) => {
    if (!take(type, i, dv, start)) return;
    const np = dv.getInt32(start + 36, true);
    const npts = dv.getInt32(start + 40, true);
    const pts = start + 44 + np * 4;
    out.linkPart[k] = q;
    for (let p = 0; p < np; p++) {
      const a = dv.getInt32(start + 44 + p * 4, true);
      if (a < 0 || a > npts) throw new Error('bad_shp');
      out.partOff[q++] = base + a;
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let j = 0; j < npts; j++) {
      const x = dv.getFloat64(pts + j * 16, true);
      const y = dv.getFloat64(pts + j * 16 + 8, true);
      out.coords[(base + j) * 2] = x;
      out.coords[(base + j) * 2 + 1] = y;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    out.bbox.set([x0, y0, x1, y1], k * 4);
    const last = base + npts - 1;
    out.ends.set([out.coords[base * 2], out.coords[base * 2 + 1], out.coords[last * 2], out.coords[last * 2 + 1]], k * 4);
    out.roadK[k] = rk[i];
    out.rec[k] = i;
    base += npts;
    k++;
  });
  out.partOff[q] = base;
  out.linkPart[k] = q;
  return out;
}


/** 20차: 받은 바이트의 md5 확인(md5s[k]가 있을 때만 — 보관본은 null) 뒤 packLinks. 다르면 Error('md5', code offline = 받다 깨짐).
 * linkworker.js가 화면 스레드 밖에서 부른다(리야드급 63 MB md5가 브라우저에서 1초 넘게 걸린다). */
export function packChecked(shp, dbf, md5s = []) {
  [shp, dbf].forEach((b, k) => {
    if (md5s[k] && md5Hex(new Uint8Array(b)) !== md5s[k]) throw Object.assign(new Error('md5'), { code: 'offline' });
  });
  return packLinks(shp, dbf);
}

/**
 * 링크마다 처음·끝 점이 둘 다 polygons 중 한 바운더리(그 바운더리의 아무 ring) 안이면 1 — 가져오기 매칭과 같은 규칙.
 * ends = Float64Array(링크*4) [x0, y0, x1, y1](packLinks), polygons = [rings, ...].
 * 20차: 처음 점 격자 색인(pointGrid) — 바운더리마다 자기 bbox 칸의 링크만 본다(예전엔 링크 전체 × 완료 바운더리:
 * 30만 × 300 = 2.2초 → 수십 ms).
 */
export function linksInPolygons(ends, polygons) {
  const n = ends.length / 4;
  const mask = new Uint8Array(n);
  if (!n || !polygons.length) return mask;
  const g = pointGrid(ends, 4);
  for (const rings of polygons) {
    const boxes = rings.map(bboxOf);
    const inside = (x, y) => {
      for (let k = 0; k < rings.length; k++) {
        const [x0, y0, x1, y1] = boxes[k];
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && pointInRing(x, y, rings[k])) return true;
      }
      return false;
    };
    for (const [x0, y0, x1, y1] of boxes) {
      g.each(x0, y0, x1, y1, (i) => {
        if (!mask[i] && inside(ends[i * 4], ends[i * 4 + 1]) && inside(ends[i * 4 + 2], ends[i * 4 + 3])) mask[i] = 1;
      });
    }
  }
  return mask;
}

/**
 * 점 격자 색인: pts[i*stride], pts[i*stride+1] = 점 i의 [x, y]. 칸 약 (n/4)개(한 칸 평균 점 4개쯤, 한 변 최대 1024).
 * each(x0, y0, x1, y1, cb) = 그 bbox와 겹치는 칸의 점 번호를 cb(i)로(칸 단위라 bbox 밖 점도 섞인다 — 부르는 쪽이 다시 본다).
 */
export function pointGrid(pts, stride = 2) {
  const n = Math.floor(pts.length / stride);
  let gx0 = Infinity, gy0 = Infinity, gx1 = -Infinity, gy1 = -Infinity;
  const ok = (i) => Number.isFinite(pts[i * stride]) && Number.isFinite(pts[i * stride + 1]); // NaN·Infinity 점은 색인에서 뺀다(어떤 bbox에도 안 든다)
  for (let i = 0; i < n; i++) {
    if (!ok(i)) continue;
    const x = pts[i * stride], y = pts[i * stride + 1];
    if (x < gx0) gx0 = x;
    if (x > gx1) gx1 = x;
    if (y < gy0) gy0 = y;
    if (y > gy1) gy1 = y;
  }
  const side = Math.max(1, Math.min(1024, Math.ceil(Math.sqrt(n / 4))));
  const sx = side / (gx1 - gx0 || 1);
  const sy = side / (gy1 - gy0 || 1);
  const cx = (x) => Math.min(side - 1, Math.max(0, Math.floor((x - gx0) * sx)));
  const cy = (y) => Math.min(side - 1, Math.max(0, Math.floor((y - gy0) * sy)));
  const cell = new Uint32Array(n);
  const start = new Uint32Array(side * side + 1);
  const SKIP = 0xffffffff;
  for (let i = 0; i < n; i++) {
    if (!ok(i)) cell[i] = SKIP;
    else start[(cell[i] = cy(pts[i * stride + 1]) * side + cx(pts[i * stride])) + 1]++;
  }
  for (let c = 0; c < side * side; c++) start[c + 1] += start[c];
  const fill = start.slice(0, -1);
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) if (cell[i] !== SKIP) order[fill[cell[i]]++] = i;
  return {
    each(x0, y0, x1, y1, cb) {
      if (!n || x1 < gx0 || x0 > gx1 || y1 < gy0 || y0 > gy1) return;
      const a = cx(x0), b = cx(x1);
      for (let r = cy(y0), r1 = cy(y1); r <= r1; r++) {
        for (let k = start[r * side + a], e = start[r * side + b + 1]; k < e; k++) cb(order[k]);
      }
    },
  };
}

/** 링크 종별 체크박스 기본값 = 데이터에 있는 ROAD_K ∩ (도시 메인 등급 ∪ 골목 등급). */
export function defaultLinkClasses(present, mainRoadK) {
  const { main, alley } = kindFilter(mainRoadK);
  return new Set([...present].filter((k) => main.has(k) || alley.has(k)));
}

/** 바운더리 폴리곤 → KSA txt(폴리곤만). [Polygon]엔 ring 하나만 들어가므로 여러 ring이면 가장 넓은 ring. 쓸 ring이 없으면 Error('no_polygon'). */
export function boundaryTxt(rings) {
  const ring = rings.reduce((best, r) => (r && r.length > 2 && (!best || ringArea(r) > ringArea(best)) ? r : best), null);
  if (!ring) throw new Error('no_polygon');
  return writeKsaTxt(ring);
}

/**
 * 88차: 엔진이 만든 링크 txt(auto — Drive txt_auto/, 못 받았으면 null)가 지금 폴리곤으로 만든 것(앞부분 = boundaryTxt + 오프셋 머리줄)이면
 * 그대로, 아니면(폴리곤이 그 뒤에 바뀜·링크 0개·못 받음) 폴리곤만. → {text, links(오프셋 줄 수)}. 쓸 ring이 없으면 Error('no_polygon').
 */
export function boundaryTxtAuto(rings, auto) {
  const text = boundaryTxt(rings);
  const head = `${text}[SelectedLinkOffsets]\r\n`;
  if (typeof auto !== 'string' || !auto.startsWith(head)) return { text, links: 0 };
  const links = auto.slice(head.length).split('\r\n').filter(Boolean).length;
  return links ? { text: auto, links } : { text, links: 0 };
}

/**
 * 35차: 겹치는 바운더리 이름 건너뛰기. boxes = [{x, y, w, h}](화면 px, x·y = 가운데) — 앞이 우선.
 * → 같은 길이의 boolean[](true = 그린다). 앞에서부터 이미 놓인 상자와 겹치면 뺀다(욕심쟁이).
 * ponytail: O(n²) — 화면 안 이름만 오고(줌 14 미만은 200개 상한) 충분. 수천 개면 격자 버킷으로.
 */
export function placeLabels(boxes) {
  const placed = [];
  return boxes.map((b) => {
    const r = [b.x - b.w / 2, b.y - b.h / 2, b.x + b.w / 2, b.y + b.h / 2];
    if (placed.some((p) => r[0] < p[2] && r[2] > p[0] && r[1] < p[3] && r[3] > p[1])) return false;
    placed.push(r);
    return true;
  });
}

/** 경위도 → 화면 px(view = [서, 남, 동, 북], 크기 w×h) — 웹 메르카토르(Leaflet·구글 둘 다). */
export function toScreen([lat, lon], view, w, h) {
  const my = (d) => Math.log(Math.tan(Math.PI / 4 + (d * Math.PI) / 360));
  const x = ((lon - view[0]) / (view[2] - view[0])) * w;
  const y = ((my(view[3]) - my(lat)) / (my(view[3]) - my(view[1]))) * h;
  return [x, y];
}
