import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clusterSweep } from './cluster.js';

const sq = (x, y, s = 0.01) => [[[x, y], [x, y + s], [x + s, y + s], [x + s, y], [x, y]]];
// cols×rows 격자(맞닿은 정사각형), bid = 'c-r', 연장은 칸마다 조금씩 다르게
function grid(cols, rows, len = (c, r) => 100 + ((c * 7 + r * 3) % 5) * 10) {
  const units = [];
  for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) units.push({ bid: `${c}-${r}`, polygon: sq(c * 0.01, r * 0.01), length_m: len(c, r) });
  return units;
}

function connected(bids) {
  if (!bids.length) return true;
  const set = new Set(bids);
  const seen = new Set([bids[0]]);
  const q = [bids[0]];
  while (q.length) {
    const [c, r] = q.pop().split('-').map(Number);
    for (const n of [`${c + 1}-${r}`, `${c - 1}-${r}`, `${c}-${r + 1}`, `${c}-${r - 1}`]) {
      if (set.has(n) && !seen.has(n)) {
        seen.add(n);
        q.push(n);
      }
    }
  }
  return seen.size === set.size;
}

const sum = (us) => us.reduce((s, u) => s + u.length_m, 0);

test('cluster_grid_contiguous_sum_once', () => {
  const units = grid(6, 4);
  const total = sum(units);
  const targets = [{ key: 'A', target_m: total / 2 }, { key: 'B', target_m: total / 3 }, { key: 'C', target_m: total / 6 }];
  const out = clusterSweep(units, targets);
  assert.deepEqual(out.map((g) => g.key), ['A', 'B', 'C']);
  const all = out.flatMap((g) => g.bids);
  assert.equal(all.length, units.length);
  assert.equal(new Set(all).size, units.length);
  assert.equal(out.reduce((s, g) => s + g.total_m, 0), total);
  for (const g of out) assert.ok(connected(g.bids), `${g.key} 끊김: ${g.bids}`);
  // 첫 덩어리는 서쪽 끝, 같은 경도면 북쪽(0-3)부터
  assert.equal(out[0].bids[0], '0-3');
  // 목표 ±1단위
  for (let i = 0; i < 2; i++) assert.ok(Math.abs(out[i].total_m - targets[i].target_m) <= 140, `${out[i].total_m} vs ${targets[i].target_m}`);
});

test('cluster_deterministic_regardless_of_input_order', () => {
  const units = grid(5, 5);
  const targets = [{ key: 1, target_m: 800 }, { key: 2, target_m: 800 }, { key: 3, target_m: 1000 }];
  const a = clusterSweep(units, targets);
  assert.deepEqual(clusterSweep([...units].reverse(), targets), a);
  assert.deepEqual(clusterSweep(units, targets), a);
  for (const g of a) assert.ok(connected(g.bids), `${g.key} 끊김: ${g.bids}`);
});

test('cluster_one_unit_and_more_targets_than_units', () => {
  const one = [{ bid: 'x', polygon: sq(0, 0), length_m: 50 }];
  assert.deepEqual(clusterSweep(one, [{ key: 'A', target_m: 50 }]), [{ key: 'A', bids: ['x'], total_m: 50 }]);
  const units = grid(2, 1, () => 100);
  const out = clusterSweep(units, [1, 2, 3, 4].map((key) => ({ key, target_m: 50 })));
  assert.equal(out.length, 4);
  assert.deepEqual(out.flatMap((g) => g.bids).sort(), ['0-0', '1-0']);
  assert.ok(out.every((g) => g.bids.length <= 1));
  assert.deepEqual(clusterSweep([], []), []);
  assert.throws(() => clusterSweep(one, []), { message: 'no_targets' });
  // 목표 0 → 빈 덩어리, 나머지는 다음으로
  assert.deepEqual(clusterSweep(units, [{ key: 'z', target_m: 0 }, { key: 'y', target_m: 200 }]).map((g) => g.bids.length), [0, 2]);
});

test('cluster_jumps_to_nearest_when_no_neighbour', () => {
  // 떨어진 칸들: a·b 맞닿음, c·d 멀리 — 첫 덩어리는 a·b 뒤 가장 가까운 c로 건너간다
  const units = [
    { bid: 'a', polygon: sq(0, 0), length_m: 100 },
    { bid: 'b', polygon: sq(0.01, 0), length_m: 100 },
    { bid: 'c', polygon: sq(0.5, 0), length_m: 100 },
    { bid: 'd', polygon: sq(0.9, 0), length_m: 100 },
  ];
  const out = clusterSweep(units, [{ key: 1, target_m: 300 }, { key: 2, target_m: 100 }]);
  assert.deepEqual(out.map((g) => g.bids), [['a', 'b', 'c'], ['d']]);
});
