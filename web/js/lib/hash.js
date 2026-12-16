// 주소 해시 '#city=12' / '#city=12&view=map'(9차 조사구역 지도 전체 보기) / '#city=all'(11차 [전체] 탭) — 순수 함수, DOM 없음.
// 다른 모양(깨진 값)은 도시 없음(main.js가 첫 도시로).

export const ALL = 'all'; // [전체] 탭의 cityId

const RE = /^#city=(\d+|all)(&view=map)?$/;

/** '#city=12&view=map' → {cityId: 12, map: true}, '#city=all' → {cityId: 'all', …}. 모르는 모양 → {cityId: null, map: false}. */
export function parseHash(h) {
  const m = RE.exec(h ?? '');
  if (!m) return { cityId: null, map: false };
  return { cityId: m[1] === ALL ? ALL : Number(m[1]), map: !!m[2] };
}

/** {cityId, map} → '#city=12' 또는 '#city=12&view=map'('all'도 같은 모양). 도시가 없으면 ''(해시 없음). */
export function cityHash(cityId, map) {
  return cityId == null ? '' : `#city=${cityId}${map ? '&view=map' : ''}`;
}
