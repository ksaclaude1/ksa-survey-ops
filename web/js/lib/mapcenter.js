// 45차(사용자 "각 지역 탭에 바운더리가 없어도 지도 자동으로 그 지역으로"): 지도를 어디에 둘지 — 순수 함수, DOM 없음.
// 순서: ① 바운더리 범위(지금처럼 맞추기) → ② 그 도시 링크 범위(이미 받은 링크만 — 이것 때문에 받지 않는다) → ③ 관리자가 저장한
// 도시 기본 위치(map_settings map_centers) → ④ 아래 표(도시 이름에 든 한글 이름) → ⑤ 사우디 전체.

export const KSA_VIEW = Object.freeze({ center: [23.9, 45.1], zoom: 5 });
const ZOOM = 12;

// [이름들, 위도, 경도] — 이름 중 하나가 도시 이름에 들어 있으면 그 도시(긴 이름부터 본다).
const CITIES = [
  [['리야드'], 24.7136, 46.6753],
  [['제다'], 21.4858, 39.1925],
  [['메카'], 21.3891, 39.8579],
  [['메디나'], 24.5247, 39.5692],
  [['담맘'], 26.4207, 50.0888],
  [['코바르'], 26.2172, 50.1971],
  [['다란'], 26.2361, 50.0393],
  [['타이프'], 21.2703, 40.4158],
  [['부라이다', '카심'], 26.326, 43.975],
  [['하일'], 27.5114, 41.7208],
  [['아브하', '아시르'], 18.2164, 42.5053],
  [['지잔'], 16.8892, 42.5511],
  [['나지란'], 17.5656, 44.2289],
  [['타북'], 28.3835, 36.5662],
  [['아라르', '북부 국경'], 30.9753, 41.0381],
  [['알아흐사', '아흐사', '호푸프'], 25.3833, 49.5863],
  [['하프르 알바틴', '하프르'], 28.4328, 45.9708],
  [['사카카', '알자우프', '자우프'], 29.9697, 40.2064],
  [['알바하', '바하'], 20.0129, 41.4677],
  [['얀부'], 24.0895, 38.0618],
  [['카티프'], 26.5196, 50.0115],
  [['주바일'], 27.0046, 49.646],
  [['우나이자'], 26.0843, 43.9935],
];
const BY_LEN = CITIES.flatMap(([names, lat, lon]) => names.map((n) => [n, lat, lon])).sort((a, b) => b[0].length - a[0].length);

/** 도시 이름('리야드 1차') → {center: [lat, lon], zoom} | null */
export function cityCenter(name) {
  if (!name) return null;
  const hit = BY_LEN.find(([n]) => name.includes(n));
  return hit ? { center: [hit[1], hit[2]], zoom: ZOOM } : null;
}

/** packLinks 결과의 전체 범위 [x0, y0, x1, y1](경도·위도) — 링크 없으면 null */
export function linkBox(pk) {
  if (!pk?.n) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const b = pk.bbox;
  for (let j = 0; j < pk.n * 4; j += 4) {
    if (b[j] < x0) x0 = b[j];
    if (b[j + 1] < y0) y0 = b[j + 1];
    if (b[j + 2] > x1) x1 = b[j + 2];
    if (b[j + 3] > y1) y1 = b[j + 3];
  }
  return [x0, y0, x1, y1];
}

/** → {kind: 'fit'}(바운더리에 맞추기) | {kind: 'box', box} | {kind: 'center', center, zoom, src: 'saved'|'table'|'ksa'} */
export function mapTarget({ hasBoundaries, linkBox: box = null, saved = null, name = null, overview = false }) {
  if (hasBoundaries) return { kind: 'fit' };
  if (overview) return { kind: 'center', ...KSA_VIEW, src: 'ksa' };
  if (box) return { kind: 'box', box };
  if (saved) return { kind: 'center', center: [saved.lat, saved.lon], zoom: saved.zoom, src: 'saved' };
  const t = cityCenter(name);
  return t ? { kind: 'center', ...t, src: 'table' } : { kind: 'center', ...KSA_VIEW, src: 'ksa' };
}
