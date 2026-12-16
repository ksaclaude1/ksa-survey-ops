import test from 'node:test';
import assert from 'node:assert/strict';
import { mercX, mercY, xfFrom, linkGroups, linkWidth, traceLinks, DENSE } from './linkdraw.js';

// packLinks 모양을 직접 만든다: links = [[ [x,y], ... ] (파트 하나)]
function pack(links, roadK) {
  const n = links.length;
  const nPts = links.reduce((s, l) => s + l.length, 0);
  const p = { n, roadK: Uint8Array.from(roadK), bbox: new Float64Array(n * 4), ends: new Float64Array(n * 4), coords: new Float64Array(nPts * 2), partOff: new Uint32Array(n + 1), linkPart: new Uint32Array(n + 1) };
  let base = 0;
  links.forEach((l, k) => {
    p.linkPart[k] = k;
    p.partOff[k] = base;
    l.forEach(([x, y], j) => p.coords.set([x, y], (base + j) * 2));
    const xs = l.map((v) => v[0]);
    const ys = l.map((v) => v[1]);
    p.bbox.set([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], k * 4);
    p.ends.set([...l[0], ...l.at(-1)], k * 4);
    base += l.length;
  });
  p.linkPart[n] = n;
  p.partOff[n] = base;
  return p;
}

const recorder = () => {
  const ops = [];
  return { ops, moveTo: (x, y) => ops.push(['M', x, y]), lineTo: (x, y) => ops.push(['L', x, y]) };
};

test('mercY: 적도 0.5, 북쪽일수록 작다(화면 위)', () => {
  assert.equal(mercY(0), 0.5);
  assert.equal(mercX(0), 0.5);
  assert.ok(mercY(24.7) < 0.5 && mercY(25) < mercY(24.7));
  assert.ok(Number.isFinite(mercY(90)));
});

test('xfFrom: 두 기준점은 그대로 그 픽셀로', () => {
  const a = { lon: 46.5, lat: 24.9, x: 10, y: 20 };
  const b = { lon: 46.9, lat: 24.5, x: 1010, y: 820 };
  const xf = xfFrom(a, b);
  for (const r of [a, b]) {
    assert.ok(Math.abs(mercX(r.lon) * xf.kx - xf.ox - r.x) < 1e-6);
    assert.ok(Math.abs(mercY(r.lat) * xf.ky - xf.oy - r.y) < 1e-6);
  }
});

test('linkGroups: 화면과 겹치고 체크한 종별만, (메인 × 완료) 네 묶음', () => {
  const p = pack(
    [[[0, 0], [1, 1]], [[5, 5], [6, 6]], [[0.5, 0.5], [0.6, 0.6]], [[-3, -3], [0.1, 0.1]], [[0, 0], [1, 0]]],
    [2, 5, 7, 5, 9],
  );
  const done = Uint8Array.from([1, 0, 0, 1, 0]);
  const { count, groups } = linkGroups(p, [0, 0, 2, 2], new Set([2, 5, 7]), new Set([1, 2, 3]), done);
  assert.equal(count, 3); // 1 = 화면 밖, 4 = RK9 꺼짐
  assert.deepEqual(groups, [[2], [3], [], [0]]); // 골목 2, 골목 완료 3, 메인 0(완료)
  assert.equal(linkGroups(p, [0, 0, 2, 2], new Set([2]), new Set(), null).groups[0][0], 0); // doneMask 없음 = 완료 아님
});

test('linkWidth: 화면 안 링크가 많으면 가늘게, 그래도 1px 이상', () => {
  assert.equal(linkWidth(3, DENSE), 3);
  assert.equal(linkWidth(3, DENSE + 1), 1.5);
  assert.equal(linkWidth(1.2, 100_000), 1);
});

test('traceLinks: 작은 링크는 두 끝 직선 하나, 큰 링크는 전체 모양', () => {
  const p = pack([[[0, 0], [0.001, 0.0005], [0.002, 0]], [[0, 0], [0.5, 0.2], [1, 0]]], [5, 5]);
  const xf = xfFrom({ lon: 0, lat: 0, x: 0, y: 0 }, { lon: 1, lat: -1, x: 1000, y: 1000 }); // 1도 ≈ 1000px
  const r = recorder();
  assert.equal(traceLinks(r, p, [0, 1], xf), 1);
  assert.deepEqual(r.ops.map((o) => o[0]).join(''), 'ML' + 'MLL'); // 링크 0(2px) = 직선, 링크 1 = 점 3개
  assert.ok(Math.abs(r.ops[1][1] - 2) < 0.01); // 0.002도 → 2px
  assert.ok(Math.abs(r.ops.at(-1)[1] - 1000) < 1e-6);
  const near = recorder();
  traceLinks(near, p, [0], xfFrom({ lon: 0, lat: 0, x: 0, y: 0 }, { lon: 0.01, lat: -0.01, x: 1000, y: 1000 })); // 확대
  assert.equal(near.ops.length, 3);
});

// 리야드급: 링크 30만(점 4개씩)을 도시 전체가 보이는 배율로 — 고르기 + 경로 만들기 시간(그리기 자체는 브라우저 e2e에서).
test('성능: 30만 링크 도시 축척 고르기+경로 < 150 ms', () => {
  const N = 300_000;
  const n = N;
  const p = { n, roadK: new Uint8Array(n), bbox: new Float64Array(n * 4), ends: new Float64Array(n * 4), coords: new Float64Array(n * 8), partOff: new Uint32Array(n + 1), linkPart: new Uint32Array(n + 1) };
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < n; i++) {
    const x = 46.4 + rnd() * 0.6;
    const y = 24.4 + rnd() * 0.6;
    const dx = (rnd() - 0.5) * 0.002;
    const dy = (rnd() - 0.5) * 0.002;
    for (let k = 0; k < 4; k++) p.coords.set([x + (dx * k) / 3, y + (dy * k) / 3], (i * 4 + k) * 2);
    p.bbox.set([Math.min(x, x + dx), Math.min(y, y + dy), Math.max(x, x + dx), Math.max(y, y + dy)], i * 4);
    p.ends.set([x, y, x + dx, y + dy], i * 4);
    p.roadK[i] = 3 + (i % 7);
    p.partOff[i] = i * 4;
    p.linkPart[i] = i;
  }
  p.partOff[n] = n * 4;
  p.linkPart[n] = n;
  const xf = xfFrom({ lon: 46.4, lat: 25.0, x: 0, y: 0 }, { lon: 47.0, lat: 24.4, x: 1200, y: 1300 });
  const ctx = { moveTo() {}, lineTo() {} };
  const classes = new Set([3, 4, 5, 6, 7, 8, 9]);
  const run = () => {
    const t = performance.now();
    const { count, groups } = linkGroups(p, [46.4, 24.4, 47.0, 25.0], classes, new Set([3]), null);
    let simple = 0;
    for (const g of groups) simple += traceLinks(ctx, p, g, xf);
    return { ms: performance.now() - t, count, simple };
  };
  run(); // 데우기(JIT)
  const r = run();
  console.log(`linkdraw perf: ${r.count} links, ${r.simple} simplified, ${r.ms.toFixed(1)} ms`);
  assert.equal(r.count, N);
  assert.equal(r.simple, N); // 도시 축척에선 다 직선
  // 145차: 시간 재기는 PC가 바쁘면(전체 테스트 동시 실행·CI 러너) 몇 배 느려진다 — 이 파일만 돌릴 때 150 ms, 그 밖엔 크게 빗나갈 때만 실패
  const budget = process.env.CI || process.env.PERF_LOOSE ? 1500 : 150;
  assert.ok(r.ms < budget, `${r.ms} ms (한도 ${budget})`);
});

// ---- 29차: 격자 색인 · 여러 도시 고르기 ----
import { linkIndex, multiGroups } from './linkdraw.js';

function grid(n, x, y, rk = (i) => 1 + (i % 8)) {
  const links = [];
  for (let i = 0; i < n; i++) {
    const a = x + (i % 50) * 0.01, b = y + Math.floor(i / 50) * 0.01;
    links.push([[a, b], [a + 0.004, b + 0.003]]);
  }
  links.push([[x - 0.3, y], [x + 0.6, y + 0.01]]); // 긴 링크 하나(넓힘 확인)
  return pack(links, [...links.keys()].map(rk));
}

test('linkIndex: 색인으로 고른 것 = 전부 훑은 것(같은 묶음, 순서만 다름)', () => {
  const p = grid(2000, 46, 24);
  const idx = linkIndex(p, 16);
  const cls = new Set([1, 2, 3, 4, 5, 6, 7, 8]);
  for (const v of [[46.1, 24.1, 46.12, 24.12], [45.5, 23.9, 46.0, 24.0], [46, 24, 46.5, 24.4], [50, 30, 51, 31]]) {
    const a = linkGroups(p, v, cls, new Set([1, 2, 3]), null);
    const b = linkGroups(p, v, cls, new Set([1, 2, 3]), null, idx);
    assert.equal(b.count, a.count, v.join());
    assert.deepEqual(b.groups.map((g) => [...g].sort((x, y) => x - y)), a.groups);
  }
  assert.equal(linkIndex({ n: 0, bbox: new Float64Array(0) }), null);
});

test('multiGroups: 화면 밖 도시는 건너뛰고, 많으면 메인 등급만, 그래도 많으면 솎는다', () => {
  const mk = (x) => {
    const pk = grid(2000, x, 24);
    return { pk, index: linkIndex(pk), mainSet: new Set([1, 2, 3]), doneMask: null };
  };
  const cities = [mk(46), mk(39), mk(50)];
  const cls = new Set([1, 2, 3, 4, 5, 6, 7, 8]);
  const near = multiGroups(cities, [46, 24, 46.2, 24.2], cls);
  assert.equal(near.mode, 'all');
  assert.equal(near.parts.length, 1); // 39·50 도시는 화면 밖
  const far = multiGroups(cities, [30, 10, 60, 40], cls);
  assert.equal(far.mode, 'all');
  assert.equal(far.count, 3 * 2001);
  const mainOnly = multiGroups(cities, [30, 10, 60, 40], cls, 3000);
  assert.equal(mainOnly.mode, 'main');
  assert.ok(mainOnly.parts.every(({ sel }) => sel.groups[0].length === 0)); // 골목 등급 없음
  assert.ok(mainOnly.count <= 3000 && mainOnly.count > 2000);
  const thin = multiGroups(cities, [30, 10, 60, 40], cls, 1000);
  assert.equal(thin.mode, 'thin');
  assert.ok(thin.count <= 1000 + 12 && thin.count > 500, String(thin.count));
});
