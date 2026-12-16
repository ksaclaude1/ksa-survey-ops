// 12차: 바운더리 폴리곤을 브라우저에 보관(Cache Storage 'ksa-polys-v1', 도시마다 한 판). 서버가 주는 poly_rev(그 도시
// bid→폴리곤 해시)가 보관본과 같을 때만 다시 붙인다 — 다르면 늘 다시 받는다(옛 모양을 그리지 않게).
// 보관이 안 되는 브라우저(사생활 보호 모드·용량 초과)는 이 탭 메모리에만 — 그것도 없으면 예전처럼 폴리곤까지 받는다.
const CACHE = 'ksa-polys-v1';
const mem = new Map(); // scope → {rev, polys: Map(key → polygon)}
const path = (scope) => `/__ksa_polys/${encodeURIComponent(scope)}`;

export async function getPolys(scope, rev) {
  const m = mem.get(scope);
  if (m?.rev === rev) return m.polys;
  try {
    const hit = await (await globalThis.caches.open(CACHE)).match(`${path(scope)}?rev=${rev}`);
    if (hit) {
      const polys = new Map(await hit.json());
      mem.set(scope, { rev, polys });
      return polys;
    }
  } catch {}
  return null;
}

export async function putPolys(scope, rev, polys) {
  mem.set(scope, { rev, polys });
  try {
    const cache = await globalThis.caches.open(CACHE);
    for (const old of await cache.keys()) if (new URL(old.url).pathname === path(scope)) await cache.delete(old); // 그 도시 옛 판
    await cache.put(`${path(scope)}?rev=${rev}`, new Response(JSON.stringify([...polys])));
  } catch {}
}

/** 테스트용 — 메모리 판을 비운다(새로고침한 것처럼). */
export function forgetMem() {
  mem.clear();
}

/**
 * 폴리곤 없이 먼저 받고(light), 보관본 rev가 같으면 폴리곤을 붙여 그 응답을, 아니면 폴리곤까지 받아(full) 보관하고 그 응답을 준다.
 * scope(res) = 보관 칸 이름(도시마다 따로), entries(res) = [[key, boundary], …](boundary.polygon을 붙이고 읽는다).
 */
export async function loadWithPolys({ light, full, scope, entries }) {
  const lite = await light();
  // rev를 모르는 서버(Edge 배포 전): polygons:false를 몰라 폴리곤까지 줬으면 그대로, 아니면(11차 overview light) 전체로
  if (lite.poly_rev == null) return entries(lite).every(([, b]) => 'polygon' in b) ? lite : full();
  const polys = await getPolys(scope(lite), lite.poly_rev);
  const rows = entries(lite);
  if (polys && rows.every(([k]) => polys.has(k))) {
    for (const [k, b] of rows) b.polygon = polys.get(k);
    return lite;
  }
  const res = await full();
  if (res.poly_rev != null) void putPolys(scope(res), res.poly_rev, new Map(entries(res).map(([k, b]) => [k, b.polygon ?? null])));
  return res;
}
