// 6차 B: 지도 색·굵기(관리자가 정하고 모두에게 적용 — settings 'map_style'). 기본값 = 5차까지의 모양 그대로
// (예전 app.css 토큰 --muted·--wait·--ok와 map.js 상수). 모양이 바뀌면 app.ts MAP_STYLE_SPEC도 같이.
// 완료 링크는 색만 — 굵기는 그 링크 종류(메인/골목) 굵기를 그대로 쓴다(예전 모양).
const AREA = (color, width, fill) => ({ color, width, fill });

export const DEFAULT_MAP_STYLE = Object.freeze({
  alley: { planned: AREA('#6B7684', 1.5, 0.06), doing: AREA('#8A5300', 2, 0.3), done: AREA('#1E7445', 2.5, 0.45) },
  // 메인 칸: 선은 굵게, 채움은 골목의 절반(안에 겹친 골목길 바운더리가 가려지지 않게)
  main: { planned: AREA('#6B7684', 3.5, 0.03), doing: AREA('#8A5300', 3.5, 0.15), done: AREA('#1E7445', 3.5, 0.225) },
  link: { main: { color: '#1B2430', width: 3 }, alley: { color: '#5B6B7F', width: 1.2 }, done: { color: '#1E7445' } },
  label: { color: '#1B2430', size: 11 }, // 27차 size = 이름 글자 px(모두의 기본 — 0 = 숨김, 사람마다 지도의 [이름] 고르기로 바꾼다)
});

// 27차: 바운더리 이름 크기(px, 0 = 숨김). 관리자 기본값(label.size) 위에 사람마다 고른 값(이 브라우저 localStorage, 이름별).
// 메인 칸 이름은 1px 작게(예전 11/10 모양). 이름은 누를 수 없어(클릭은 밑 폴리곤) 숨겨도 선택·툴팁·[전체] 안내는 그대로.
export const LABEL_SIZE = Object.freeze({ min: 10, max: 20 });
export const LABEL_CHOICES = Object.freeze([[0, '숨김'], [10, '작게'], [11, '보통'], [14, '크게'], [18, '아주 크게']]);
/** 0(숨김) 또는 10~20 정수로. 숫자가 아니면 fallback. */
export const clampLabelSize = (v, fallback = null) =>
  typeof v !== 'number' || !Number.isFinite(v) ? fallback : v <= 0 ? 0 : Math.min(LABEL_SIZE.max, Math.max(LABEL_SIZE.min, Math.round(v)));
const SIZE_KEY = 'ksa_label_size';
const readSizes = () => {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(SIZE_KEY));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};
/** name이 고른 이름 크기(px, 0 = 숨김) 또는 null(안 고름 → 관리자 기본값). */
export const savedLabelSize = (name) => clampLabelSize(readSizes()[name ?? '']);
export function saveLabelSize(name, px) {
  const all = readSizes();
  all[name ?? ''] = clampLabelSize(px, LABEL_CHOICES[2][0]);
  try {
    globalThis.localStorage.setItem(SIZE_KEY, JSON.stringify(all));
  } catch {} // 사생활 보호 모드 등 — 이번 화면에서만
}

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const okLeaf = (key, v) =>
  key === 'color' ? typeof v === 'string' && COLOR_RE.test(v)
    : typeof v === 'number' && Number.isFinite(v) &&
      (key === 'width' ? v >= 0.5 && v <= 12 : key === 'size' ? Number.isInteger(v) && (v === 0 || (v >= LABEL_SIZE.min && v <= LABEL_SIZE.max)) : v >= 0 && v <= 1);

/** 저장된 값(null·일부·옛 모양 가능)을 기본값 위에 얹는다 — 모르는 키·틀린 값은 버리고 기본값. 늘 새 객체. */
export function mergeMapStyle(saved, base = DEFAULT_MAP_STYLE) {
  const out = {};
  for (const [k, def] of Object.entries(base)) {
    const v = saved && typeof saved === 'object' ? saved[k] : undefined;
    out[k] = typeof def === 'object' ? mergeMapStyle(v, def) : okLeaf(k, v) ? v : def;
  }
  return out;
}

// 49차 B: 지도에서 위에 그릴 것 — 'boundary'(기본, 바운더리가 링크 위) | 'link'. 관리자가 도시마다 저장(map_settings map_order),
// 조사자는 이 브라우저에서만 바꿔 본다(localStorage, 도시별 — 저장 안 됨). [전체](city ALL)는 도시별 저장값이 없어 누구나 이 브라우저 값.
export const MAP_ORDERS = Object.freeze(['boundary', 'link']);
const ORDER_KEY = 'ksa_map_order';
const okOrder = (v) => (MAP_ORDERS.includes(v) ? v : null);
const readOrders = () => {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(ORDER_KEY));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};
/** 이 브라우저에서 고른 값(없으면 null). */
export const localMapOrder = (city) => okOrder(readOrders()[String(city)]);
export function saveLocalMapOrder(city, top) {
  const all = readOrders();
  all[String(city)] = okOrder(top) ?? 'boundary';
  try {
    globalThis.localStorage.setItem(ORDER_KEY, JSON.stringify(all));
  } catch {} // 사생활 보호 모드 등 — 이번 화면에서만
}
/** 지금 쓸 값. shared = 관리자가 저장하는 자리인가(관리자 + 도시 하나) — 그러면 서버 값만, 아니면 이 브라우저 값 → 서버 값 → 기본. */
export function mapOrderFor({ shared, city, server, local }) {
  const saved = okOrder(server && typeof server === 'object' ? server[String(city)] : null);
  return (shared ? saved : okOrder(local) ?? saved) ?? 'boundary';
}

// 58차(사용자 "바운더리 선 색깔도 바꿀 수 있게"): 바운더리 선 색·굵기. 범위는 49차 위와 같다:
// 관리자가 도시마다 저장(map_settings map_stroke {"<도시 id>": 값}), 조사자·[전체]는 이 브라우저만.
// 59차(사용자 "선 색도 진행중 진행완료 등 항목별로"): 값 = {done, doing, planned, main, width} — 상태마다(골목길) + 메인도로 칸 하나.
// 각 칸 'status'(STATUS_STROKE, 기본) = 그 상태 색(58차 전 그대로), '#RRGGBB' = 그 색. main = 메인 칸(모든 상태) 선. main 없음 = 'status'.
// 58차 옛 값 {boundary_stroke, boundary_stroke_w} = 그 색을 모든 칸에(읽기만 — 쓰기는 새 모양). width null = 지도 설정(map_style) 굵기.
// 서버 검사 = app.ts mapStrokeArg + SQL app_map_stroke_set(20261110000300).
export const STATUS_STROKE = 'status';
export const BOUNDARY_STROKE = '#1B3A6B';
export const STROKE_PRESETS = Object.freeze([
  ['#1B3A6B', '남색'], ['#000000', '검정'], ['#FFFFFF', '흰색'], ['#E03131', '빨강'],
  ['#F76707', '주황'], ['#D017C8', '자홍'], ['#00B8D9', '하늘'], ['#FFD43B', '노랑'],
]);
export const STROKE_WIDTHS = Object.freeze([1, 2, 3, 4]);
export const STROKE_PARTS = Object.freeze(['done', 'doing', 'planned', 'main']);
const DEFAULT_STROKE = Object.freeze({ done: STATUS_STROKE, doing: STATUS_STROKE, planned: STATUS_STROKE, main: STATUS_STROKE, width: null });
const okC = (c) => typeof c === 'string' && (c === STATUS_STROKE || COLOR_RE.test(c));
const okW = (w) => w === null || STROKE_WIDTHS.includes(w);
const keysAre = (v, ks) => Object.keys(v).sort().join() === [...ks].sort().join();
/** 맞는 값(새 모양 또는 58차 옛 모양)이면 새 모양 새 객체, 아니면 null. */
export function okStroke(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (keysAre(v, ['boundary_stroke', 'boundary_stroke_w'])) { // 58차 옛 값 = 모든 칸 그 색
    const { boundary_stroke: c, boundary_stroke_w: w } = v;
    return okC(c) && okW(w) ? { done: c, doing: c, planned: c, main: c, width: w } : null;
  }
  const full = keysAre(v, ['done', 'doing', 'planned', 'main', 'width']);
  if (!full && !keysAre(v, ['done', 'doing', 'planned', 'width'])) return null;
  const out = { done: v.done, doing: v.doing, planned: v.planned, main: full ? v.main : STATUS_STROKE, width: v.width };
  return STROKE_PARTS.every((k) => okC(out[k])) && okW(out.width) ? out : null;
}
/** 바운더리 하나의 선 색 — null = 그 상태 색(엔진이 채움 색을 쓴다). kind 'main'|'alley', st 'done'|'doing'|'planned'. */
export const strokeColorFor = (v, kind, st) => {
  const c = v[kind === 'main' ? 'main' : st];
  return c === STATUS_STROKE || c == null ? null : c;
};
const STROKE_KEY = 'ksa_map_stroke';
const readStrokes = () => {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(STROKE_KEY));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};
export const localStroke = (city) => okStroke(readStrokes()[String(city)]);
/** v null(또는 틀린 값) = 지우기([기본으로]). */
export function saveLocalStroke(city, v) {
  const all = readStrokes();
  const ok = okStroke(v);
  if (ok) all[String(city)] = ok;
  else delete all[String(city)];
  try {
    globalThis.localStorage.setItem(STROKE_KEY, JSON.stringify(all));
  } catch {} // 사생활 보호 모드 등 — 이번 화면에서만
}
/** 지금 쓸 값 — mapOrderFor와 같은 차례. */
export function strokeFor({ shared, city, server, local }) {
  const saved = okStroke(server && typeof server === 'object' ? server[String(city)] : null);
  return (shared ? saved : okStroke(local) ?? saved) ?? { ...DEFAULT_STROKE };
}

// 108차: 조사자 색 — 배분 미리보기(ui/assign.js [사람별 색])와 메인 지도 [조사자별 색]이 같은 순서를 쓴다(같은 사람 = 같은 색).
export const PERSON_PALETTE = Object.freeze(['#2563EB', '#DC2626', '#16A34A', '#D97706', '#7C3AED', '#0891B2', '#DB2777', '#65A30D', '#9333EA', '#EA580C']);
/** 이름들 → Map(이름 → 색). 이름 순서(ko, 숫자는 수로)로 정해서 화면이 바뀌어도 같은 사람은 같은 색. */
export function personColors(names) {
  const sorted = [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true }));
  return new Map(sorted.map((n, i) => [n, PERSON_PALETTE[i % PERSON_PALETTE.length]]));
}
