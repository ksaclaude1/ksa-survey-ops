// 8차: 링크를 캔버스 한 장에 그리는 계산 — 순수 함수(ctx는 moveTo·lineTo만 쓴다). 좌표는 packLinks 결과 [x(lon), y(lat)].
// 화면 좌표 = 웹 메르카토르(구글·Leaflet 공통, 0~1로 정규화) × 엔진이 알려 준 배율 — 점마다 엔진 투영을 부르면 리야드급
// (링크 수십만 × 점)에서 느리다. 엔진은 화면 두 모서리의 (경위도, 픽셀)만 주고 나머지는 여기서 직선 계산.

const RAD = Math.PI / 180;
export const mercX = (lon) => lon / 360 + 0.5;
export function mercY(lat) {
  const s = Math.min(0.9999, Math.max(-0.9999, Math.sin(lat * RAD)));
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

/** 화면 두 점 a·b {lon, lat, x, y}(보통 왼쪽 위·오른쪽 아래) → 변환 {kx, ky, ox, oy}: 픽셀 = merc × k − o. */
export function xfFrom(a, b) {
  const kx = (b.x - a.x) / (mercX(b.lon) - mercX(a.lon) || 1);
  const ky = (b.y - a.y) / (mercY(b.lat) - mercY(a.lat) || 1);
  return { kx, ky, ox: mercX(a.lon) * kx - a.x, oy: mercY(a.lat) * ky - a.y };
}

// 그리는 순서(뒤가 위): 골목 → 골목 완료 → 메인 → 메인 완료. 번호 = (메인 2) + (완료 1).
export const GROUP_KEYS = ['alley|0', 'alley|1', 'main|0', 'main|1'];

/**
 * 화면 view [x0, y0, x1, y1]와 bbox가 겹치고 ROAD_K가 classes에 든 링크 번호를 네 묶음으로.
 * mainSet = 메인 등급(굵게), doneMask[i] === 1 = 완료 바운더리 안(완료 색). → {count, groups: [번호[] × 4]}
 * index(linkIndex)가 있으면 화면 근처 칸의 링크만 본다(29차 [전체] 여러 도시 — 전부 훑으면 도시마다 약 10 ms).
 * step > 1이면 링크 번호 step개에 하나만(멀리서 솎기).
 */
export function linkGroups(p, view, classes, mainSet, doneMask, index = null, step = 1) {
  const [x0, y0, x1, y1] = view;
  const { bbox, roadK, n } = p;
  const groups = [[], [], [], []];
  let count = 0;
  const take = (i) => {
    if (step > 1 && i % step) return;
    const k = roadK[i];
    if (!classes.has(k)) return;
    const j = i * 4;
    if (bbox[j] > x1 || bbox[j + 2] < x0 || bbox[j + 1] > y1 || bbox[j + 3] < y0) return;
    groups[(mainSet.has(k) ? 2 : 0) + (doneMask?.[i] === 1 ? 1 : 0)].push(i);
    count++;
  };
  if (!index) {
    for (let i = 0; i < n; i++) take(i);
    return { count, groups };
  }
  const { g, ox, oy, cw, ch, hw, hh, start, items } = index;
  const cell = (v, o, c) => Math.min(g - 1, Math.max(0, Math.floor((v - o) / c)));
  // 링크는 bbox 가운데 칸에 든다 — 화면을 가장 큰 링크 반 크기만큼 넓혀 칸을 고른다(그 밖의 링크는 화면과 안 겹친다)
  if (x0 - hw > ox + g * cw || x1 + hw < ox || y0 - hh > oy + g * ch || y1 + hh < oy) return { count, groups };
  const cx0 = cell(x0 - hw, ox, cw), cx1 = cell(x1 + hw, ox, cw);
  const cy0 = cell(y0 - hh, oy, ch), cy1 = cell(y1 + hh, oy, ch);
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let c = cy * g + cx0, e = cy * g + cx1; c <= e; c++) {
      for (let a = start[c]; a < start[c + 1]; a++) take(items[a]);
    }
  }
  return { count, groups };
}

/** 29차: 링크 격자 색인 — g×g 칸, 링크마다 bbox 가운데 칸 하나(CSR: start[칸]~start[칸+1]이 items의 링크 번호).
 * hw·hh = 가장 큰 링크 bbox의 반 폭·반 높이(찾을 때 화면을 이만큼 넓힌다). box = 도시 전체 범위. 링크 0개면 null. */
export function linkIndex(p, g = 64) {
  const { n, bbox } = p;
  if (!n) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, hw = 0, hh = 0;
  const hist = new Uint32Array(256); // ROAD_K별 개수 — 멀리서 화면 안 개수를 미리 어림한다(multiGroups)
  for (let i = 0; i < n; i++) hist[p.roadK[i]]++;
  for (let j = 0; j < n * 4; j += 4) {
    if (bbox[j] < x0) x0 = bbox[j];
    if (bbox[j + 1] < y0) y0 = bbox[j + 1];
    if (bbox[j + 2] > x1) x1 = bbox[j + 2];
    if (bbox[j + 3] > y1) y1 = bbox[j + 3];
    hw = Math.max(hw, (bbox[j + 2] - bbox[j]) / 2);
    hh = Math.max(hh, (bbox[j + 3] - bbox[j + 1]) / 2);
  }
  const cw = (x1 - x0) / g || 1e-9, ch = (y1 - y0) / g || 1e-9;
  const cellOf = new Uint32Array(n);
  const start = new Uint32Array(g * g + 1);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const cx = Math.min(g - 1, Math.floor(((bbox[j] + bbox[j + 2]) / 2 - x0) / cw));
    const cy = Math.min(g - 1, Math.floor(((bbox[j + 1] + bbox[j + 3]) / 2 - y0) / ch));
    cellOf[i] = cy * g + cx;
    start[cellOf[i] + 1]++;
  }
  for (let c = 0; c < g * g; c++) start[c + 1] += start[c];
  const fill = start.slice(0, g * g);
  const items = new Uint32Array(n);
  for (let i = 0; i < n; i++) items[fill[cellOf[i]]++] = i;
  return { g, ox: x0, oy: y0, cw, ch, hw, hh, start, items, hist, box: [x0, y0, x1, y1] };
}

// 29차: 여러 도시를 한 캔버스에 — 화면 안 링크가 이보다 많으면 메인 등급만, 그래도 많으면 고르게 솎는다(프레임이 느려지지 않게).
export const MULTI_MAX = 200_000;

/**
 * 여러 도시 링크 고르기. cities = [{pk, index, mainSet, doneMask}] → {count, mode: 'all'|'main'|'thin', parts: [{city, sel}]}.
 * 화면과 안 겹치는 도시는 건너뛴다(index.box). 화면 안 개수는 먼저 어림한다(ROAD_K별 개수 × 도시 범위 중 화면에 든 비율 —
 * 다 고른 뒤 버리면 멀리서 0.8초). 어림이 max를 넘으면 'main' = 각 도시 메인 등급만(classes 안에서), 그래도 넘으면 'thin' = 링크
 * step개에 하나.
 */
export function multiGroups(cities, view, classes, max = MULTI_MAX) {
  const [x0, y0, x1, y1] = view;
  const vis = cities.filter((c) => c.index && !(c.index.box[0] > x1 || c.index.box[2] < x0 || c.index.box[1] > y1 || c.index.box[3] < y0));
  const frac = ({ box: [a, b, c, d] }) => {
    const w = c - a, h = d - b;
    const fx = w > 0 ? Math.max(0, Math.min(c, x1) - Math.max(a, x0)) / w : 1;
    const fy = h > 0 ? Math.max(0, Math.min(d, y1) - Math.max(b, y0)) / h : 1;
    return fx * fy;
  };
  const mainOf = (c) => new Set([...classes].filter((k) => c.mainSet.has(k)));
  const est = (only) => vis.reduce((s, c) => s + frac(c.index) * [...only(c)].reduce((t, k) => t + (c.index.hist[k] ?? 0), 0), 0);
  let only = () => classes;
  let mode = 'all';
  let step = 1;
  if (est(only) > max) {
    only = mainOf;
    mode = 'main';
    const e = est(only);
    if (e > max) {
      step = Math.ceil(e / max);
      mode = 'thin';
    }
  }
  const parts = vis.map((city) => ({ city, sel: linkGroups(city.pk, view, only(city), city.mainSet, city.doneMask, city.index, step) }));
  return { count: parts.reduce((s, x) => s + x.sel.count, 0), mode, parts };
}

// 화면 안 링크가 이보다 많으면 선을 가늘게(최소 1px) — 멀리서는 도로망이 밀도 지도처럼 읽히게.
export const DENSE = 4000;
export const linkWidth = (w, count) => (count > DENSE ? Math.max(1, w / 2) : w);

/**
 * idx 링크들을 ctx 경로에 더한다(beginPath·stroke는 부르는 쪽). 화면에서 minPx보다 작은 링크는 두 끝 점 직선 하나로
 * (멀리서 수십만 개를 점마다 그리지 않게), 큰 링크는 파트별 전체 모양. @returns 직선으로 줄인 링크 수
 */
export function traceLinks(ctx, p, idx, xf, minPx = 3) {
  const { bbox, ends, coords, partOff, linkPart } = p;
  const ax = xf.kx / 360;
  const bx = xf.kx / 2 - xf.ox;
  const deg = (minPx * 360) / Math.abs(xf.kx); // ponytail: 위도 방향 늘어남(sec φ)은 무시 — 문턱값일 뿐
  const py = (lat) => mercY(lat) * xf.ky - xf.oy;
  let simple = 0;
  for (const i of idx) {
    const j = i * 4;
    if (bbox[j + 2] - bbox[j] < deg && bbox[j + 3] - bbox[j + 1] < deg) {
      ctx.moveTo(ends[j] * ax + bx, py(ends[j + 1]));
      ctx.lineTo(ends[j + 2] * ax + bx, py(ends[j + 3]));
      simple++;
      continue;
    }
    for (let q = linkPart[i]; q < linkPart[i + 1]; q++) {
      for (let k = partOff[q]; k < partOff[q + 1]; k++) {
        const x = coords[k * 2] * ax + bx;
        const y = py(coords[k * 2 + 1]);
        if (k === partOff[q]) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
    }
  }
  return simple;
}
