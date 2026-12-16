// 인접 묶음 배분 — 한쪽 끝(서쪽, 같은 경도면 북쪽)부터 붙은 단위를 BFS로 붙여 목표량을 채운다. 순수 함수.

const GAP = 0.002; // bbox 간 거리 ≤ 0.002° = 이웃 (맞닿은 폴리곤은 bbox 거리 0이라 여기 포함)

export function geom(u) { // 61차: reassign.js도 중심(cx·cy)을 쓴다
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const ring of u.polygon) {
    for (const [x, y] of ring) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return { u, x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
}

const byBid = (a, b) => (a.u.bid < b.u.bid ? -1 : a.u.bid > b.u.bid ? 1 : 0);
// 서쪽 끝 먼저(중심 경도 작은), 같으면 북쪽(위도 큰), 같으면 bid
const westFirst = (a, b) => a.cx - b.cx || b.cy - a.cy || byBid(a, b);

/**
 * units [{bid, polygon, length_m}]를 targets [{key, target_m}] 순서대로 인접 덩어리로 나눈다.
 * 덩어리마다: 남은 단위 중 서쪽 끝(남은 구역을 안 끊는 것 중)에서 시작 → 덩어리에 붙은(이웃) 남은 단위 중 덩어리 중심에 가장 가까운 것을 붙인다
 * (이웃이 없으면 남은 것 중 중심이 가장 가까운 것). 단, 붙이면 남은 단위가 둘로 끊기는 후보는 건너뛴다(다른 후보가
 * 있을 때만) — 중심 기준으로만 키우면 구석 칸이 고립돼 다음 덩어리가 흩어진다(6x4 격자에서 실제로 났음). 다음 것을 붙이면 목표 초과분 > 모자란 분이 될 때 멈춘다.
 * 마지막 target은 남은 단위를 전부 받는다(설계의 "남은 조각은 가장 가까운 구역에" 대신 — 더 단순하고 대부분 붙어 있음,
 * 리뷰 판정으로 채택). 목표 합이 단위 합과 같게 주면 마지막은 반올림 몫만 받는다. 결정적, 단위마다 정확히 한 번. 대상이 있는데 targets가 비면 Error('no_targets').
 * @returns [{key, bids: [], total_m}]
 */
/** 이웃 표 — g[i]와 bbox 거리 ≤ GAP인 j들. 107차: reassign.js(재분배가 덩어리를 끊지 않게)도 같은 기준으로 쓴다.
 * ponytail: O(n²) — 도시당 단위 수백~천 개면 충분. 수만 개면 격자 색인으로. */
export function neighborTable(g) {
  const nb = g.map(() => []);
  for (let i = 0; i < g.length; i++) {
    for (let j = i + 1; j < g.length; j++) {
      const dx = Math.max(0, g[j].x0 - g[i].x1, g[i].x0 - g[j].x1);
      const dy = Math.max(0, g[j].y0 - g[i].y1, g[i].y0 - g[j].y1);
      if (Math.hypot(dx, dy) <= GAP) {
        nb[i].push(j);
        nb[j].push(i);
      }
    }
  }
  return nb;
}

export function clusterSweep(units, targets) {
  if (units.length && !targets.length) throw new Error('no_targets');
  const g = units.map(geom);
  const nb = neighborTable(g); // 고를 때마다 BFS(O(n)) 더함
  const left = new Set(g.map((_, i) => i));
  // i를 빼도 i의 남은 이웃끼리 (남은 단위로) 이어져 있나 — 남은 구역이 쪼개지지 않게
  function keepsLeftConnected(i) {
    const ns = nb[i].filter((j) => left.has(j));
    if (ns.length <= 1) return true;
    const want = new Set(ns);
    const seen = new Set([i, ns[0]]);
    const q = [ns[0]];
    want.delete(ns[0]);
    while (q.length && want.size) {
      for (const j of nb[q.pop()]) {
        if (left.has(j) && !seen.has(j)) {
          seen.add(j);
          want.delete(j);
          q.push(j);
        }
      }
    }
    return want.size === 0;
  }
  return targets.map((t, ti) => {
    const last = ti === targets.length - 1;
    const bids = [];
    let total_m = 0;
    let sx = 0, sy = 0;
    const frontier = new Set();
    while (left.size) {
      let pick;
      if (!bids.length) {
        const pool = [...left].sort((i, j) => westFirst(g[i], g[j]));
        pick = pool.find(keepsLeftConnected) ?? pool[0];
      } else {
        const cx = sx / bids.length, cy = sy / bids.length;
        const dist = (i) => Math.hypot(g[i].cx - cx, g[i].cy - cy);
        const pool = [...(frontier.size ? frontier : left)].sort((i, j) => dist(i) - dist(j) || westFirst(g[i], g[j]));
        // 남은 단위를 둘로 끊지 않는 것 중 가장 가까운 것(없으면 그냥 가장 가까운 것) — 구석에 고립된 조각이 안 남게
        pick = pool.find(keepsLeftConnected) ?? pool[0];
      }
      const len = g[pick].u.length_m;
      if (!last && total_m + len - t.target_m > t.target_m - total_m) break;
      left.delete(pick);
      frontier.delete(pick);
      for (const j of nb[pick]) if (left.has(j)) frontier.add(j);
      bids.push(g[pick].u.bid);
      total_m += len;
      sx += g[pick].cx;
      sy += g[pick].cy;
    }
    return { key: t.key, bids, total_m };
  });
}

/** 씨앗 = 단위들 중심 평균(폴리곤 없는 건 뺌). 없으면 null. */
export function seedOf(units) {
  const gs = units.filter((u) => u.polygon?.some((r) => r?.length)).map(geom);
  if (!gs.length) return null;
  return { x: gs.reduce((s, x) => s + x.cx, 0) / gs.length, y: gs.reduce((s, x) => s + x.cy, 0) / gs.length };
}
