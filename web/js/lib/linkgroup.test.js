import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sanitizeValue, matchLinks, coverMatch, linkGroups, linkUnit, convexHull, linkPoints, sharedIdField, fieldStats, groupValues, filePattern,
  readLineShp, boxCenter, isLinkGroup, overlapCount, shapeOf, linkStaleText } from './linkgroup.js';
import { clusterSweep } from './cluster.js';
import { readLinkShp, assignMainLists, geoLen } from './linkmatch.js';
import { openDbf } from './shp.js';
import { buf } from './fixtures.helper.js';

// 경위도 선 [[x, y], …] 목록 → readLinkShp·readLineShp 모양(len = 반올림 길이, 없으면 모양 길이)
function lines(list, { len = null, roadK = null } = {}) {
  const n = list.length;
  const off = new Uint32Array(n + 1);
  list.forEach((l, i) => (off[i + 1] = off[i] + l.length));
  const xy = new Float64Array(off[n] * 2);
  const ends = new Float64Array(n * 4);
  const bb = new Float64Array(n * 4);
  const shape = new Float64Array(n);
  list.forEach((l, i) => {
    l.forEach(([x, y], k) => xy.set([x, y], (off[i] + k) * 2));
    ends.set([...l[0], ...l.at(-1)], i * 4);
    bb.set([Math.min(...l.map((p) => p[0])), Math.min(...l.map((p) => p[1])), Math.max(...l.map((p) => p[0])), Math.max(...l.map((p) => p[1]))], i * 4);
    for (let k = 1; k < l.length; k++) shape[i] += geoLen(...l[k - 1], ...l[k]);
  });
  return { n, off, xy, ends, bb, has: new Uint8Array(n).fill(1), len: len ? Float64Array.from(len) : Float64Array.from(shape, Math.round),
    roadK: Uint8Array.from(roadK ?? list.map(() => 1)) };
}
const up = (list) => {
  const l = lines(list);
  return { ...l, len: Float64Array.from(list.map((p) => { let s = 0; for (let k = 1; k < p.length; k++) s += geoLen(...p[k - 1], ...p[k]); return s; })) };
};
const D = 1e-3; // ≈ 100 m
const NET = lines([
  [[46.0, 24.0], [46.0 + D, 24.0]], // 0
  [[46.0, 24.01], [46.0 + D, 24.01]], // 1
  [[46.0, 24.02], [46.0 + D, 24.02]], // 2
  [[46.0, 24.03], [46.0 + D, 24.03]], // 3
], { roadK: [1, 1, 2, 2] });

test('sanitizeValue: 빈칸·못 쓰는 글자 → _, 앞뒤 _ 뺌, 50자', () => {
  assert.equal(sanitizeValue(' 1번 / 도로 '), '1번_도로');
  assert.equal(sanitizeValue('A:B*C'), 'A_B_C');
  assert.equal(sanitizeValue('  '), '');
  assert.equal(sanitizeValue(null), '');
  assert.equal(sanitizeValue(12), '12');
  assert.equal(sanitizeValue('x'.repeat(80)).length, 50);
});

test('matchLinks: ID 열 — 같은 ID만, 도로망에 두 번 있는 ID는 못 맞춤 · 100차: 같은 ID라도 위치가 다르면 못 맞춤', () => {
  const u = up([[[46.0, 24.01], [46.0 + D, 24.01]], [[0, 1], [1, 1]], [[0, 2], [1, 2]], [[0, 3], [1, 3]]]);
  const r = matchLinks(u, null, NET, { up: ['b', 'zz', 'd', 'a'], net: ['a', 'b', 'd', 'd'] });
  assert.equal(r.how, 'id');
  assert.deepEqual([...r.map], [1, -1, -1, -1]); // 'a'는 ID는 같지만 위치가 딴 데(다른 ID 체계)
});

test('coverMatch: 못 맞춘 올린 링크 → 위치로(도로망 링크 길이 80 %가 5 m 안), 나뉜 링크도 · 10 m 떨어지면 아님', () => {
  const dy3 = 3 / 111320, dy10 = 10 / 111320;
  const u = up([[[46.0 - D / 2, 24.0 + dy3], [46.0 + 1.5 * D, 24.0 + dy3]], [[46.0, 24.01 + dy10], [46.0 + D, 24.01 + dy10]]]);
  const map = Int32Array.from([-1, -1]);
  const c = coverMatch(u, NET, map);
  assert.deepEqual([...c.entries()], [[0, [0]]]);
  const g = linkGroups([{ label: 'f', tag: '', values: ['1', '2'], map, cover: c, up: u }], NET);
  assert.deepEqual(g.units.map((x) => [x.bid, x.link_idx]), [['M-1', [0]]]);
  assert.equal(g.files[0].covered, 1);
  assert.equal(g.files[0].unmatched, 1);
});

test('matchLinks: 레코드 수·길이가 다 같으면 레코드 번호, 하나라도 다르면 모양', () => {
  const same = up([[[46.0, 24.0], [46.0 + D, 24.0]], [[46.0, 24.01], [46.0 + D, 24.01]], [[46.0, 24.02], [46.0 + D, 24.02]], [[46.0, 24.03], [46.0 + D, 24.03]]]);
  assert.equal(matchLinks(same, Float64Array.from(NET.len), NET).how, 'record');
  assert.equal(matchLinks(same, null, NET).how, 'record'); // LINK_LEN 열 없음 — 모양 길이 2 m 안
  const r = matchLinks(same, Float64Array.from([...NET.len].map((v, i) => (i === 2 ? v + 1 : v))), NET);
  assert.equal(r.how, 'geom');
  assert.deepEqual([...r.map], [0, 1, 2, 3]); // 모양으로도 다 맞음
});

test('matchLinks: 모양 — 거꾸로도, 끝점 1 m 넘게 떨어지면·길이 2 m 넘게 다르면 못 맞춤', () => {
  const m = 1 / 111_320; // 위도 1 m
  const u = up([
    [[46.0 + D, 24.01], [46.0, 24.01]], // 1 거꾸로
    [[46.0, 24.02 + 0.5 * m], [46.0 + D, 24.02]], // 2 (0.5 m)
    [[46.0, 24.03 + 3 * m], [46.0 + D, 24.03]], // 3에서 3 m — 못 맞춤
    [[46.0, 24.0], [46.0 + D / 2, 24.0 + D], [46.0 + D, 24.0]], // 0과 끝점은 같지만 길이가 훨씬 김 — 못 맞춤
  ]);
  const r = matchLinks(u, null, NET);
  assert.equal(r.how, 'geom');
  assert.deepEqual([...r.map], [1, 2, -1, -1]);
});

test('linkGroups: 파일 여러 개 — 같은 값은 M-값_태그, 속성 없음 건너뜀, 링크는 bid 순 앞 묶음에만(중복 알림)', () => {
  const f1 = { label: 'RK1.shp', tag: 'RK1', how: 'record', values: ['A', 'A', 'B', ''], map: Int32Array.from([0, 1, 2, 3]), up: up([[[0, 0], [0, 1]], [[0, 0], [0, 1]], [[0, 0], [0, 1]], [[0, 0], [0, 1]]]) };
  const f2 = { label: 'RK2.shp', tag: 'RK2', how: 'geom', values: ['A', 'C', 'C'], map: Int32Array.from([3, 2, -1]), up: up([[[0, 0], [0, 1]], [[0, 0], [0, 1]], [[0, 0], [0, 0.001]]]) };
  const g = linkGroups([f1, f2], NET);
  assert.deepEqual(g.mapping, [
    { file: 'RK1.shp', value: 'A', bid: 'M-A_RK1' }, { file: 'RK2.shp', value: 'A', bid: 'M-A_RK2' },
    { file: 'RK1.shp', value: 'B', bid: 'M-B' }, { file: 'RK2.shp', value: 'C', bid: 'M-C' }]);
  assert.deepEqual(g.units.map((u) => [u.bid, u.link_idx, u.length_m]), [['M-A_RK1', [0, 1], NET.len[0] + NET.len[1]], ['M-A_RK2', [3], NET.len[3]], ['M-B', [2], NET.len[2]]]);
  assert.deepEqual(g.problems, [{ kind: 'no_links', id: 'M-C', detail: 'C' }]); // 링크 2는 M-B가 먼저 가져감, 남은 하나는 못 맞춤
  assert.deepEqual(g.dups, { n: 1, m: NET.len[2] });
  assert.equal(g.files[0].no_value_links, 1);
  assert.deepEqual([g.files[1].matched, g.files[1].unmatched], [2, 1]);
  assert.ok(Math.abs(g.files[1].unmatched_m - geoLen(0, 0, 0, 0.001)) < 1e-6);
  const u = g.units[0];
  assert.deepEqual([u.kind, u.polygon, u.rk4_length_m, u.alley_length_m, u.length_src, u.link_count], ['main', [], 0, null, 'links', 2]);
  assert.deepEqual(u.link_box, [46.0, 24.0, 46.0 + D, 24.01]);
});

test('linkGroups: 바꾼 몸통이 겹치면(대소문자·글자 바꿈) _2, 등급 거르기(기본 끔)', () => {
  const f = { label: 'a', tag: 'a', how: 'id', values: ['X Y', 'X/Y', 'x_y', 'Z'], map: Int32Array.from([0, 1, 2, 3]), up: up([[[0, 0], [0, 1]], [[0, 0], [0, 1]], [[0, 0], [0, 1]], [[0, 0], [0, 1]]]) };
  const g = linkGroups([f], NET);
  assert.deepEqual(g.mapping.map((m) => m.bid), ['M-X_Y', 'M-Z', 'M-x_y_2']); // 'X Y'·'X/Y'는 같은 몸통 → 한 묶음, 'x_y'는 대소문자만 다름 → _2
  assert.deepEqual(g.units.find((u) => u.bid === 'M-X_Y').link_idx, [0, 1]);
  const only1 = linkGroups([f], NET, new Set([1]));
  assert.deepEqual(only1.units.map((u) => u.bid), ['M-X_Y']); // RK2인 링크 2·3은 빠져 M-x_y_2·M-Z는 링크 없음
  assert.equal(only1.files[0].off_grade, 2);
});

test('assignMainLists = 엔진 assign_links(link_idx) — 공유 골든 main_link_parity.json', () => {
  const g = JSON.parse(readFileSync(new URL('../../../tests/fixtures/main_link_parity.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.fromEntries(assignMainLists(g.boundaries, g.n)), g.expected);
});

test('convexHull·linkPoints: 링크 점들의 볼록 껍질(닫힌 ring), 점 2개면 그대로', () => {
  const ring = convexHull([0, 0, 2, 0, 1, 1, 2, 2, 0, 2, 1, 0]);
  assert.deepEqual(ring, [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]);
  assert.deepEqual(convexHull([0, 0, 1, 1, 0, 0]), [[0, 0], [1, 1]]);
  assert.deepEqual(linkPoints(NET, [1]), [46.0, 24.01, 46.0 + D, 24.01]);
});

test('sharedIdField·fieldStats·groupValues·filePattern', () => {
  assert.deepEqual(sharedIdField(['ROUTE', 'link_id'], ['LINK_ID', 'ROAD_K']), { up: 'link_id', net: 'LINK_ID' });
  assert.equal(sharedIdField(['ROUTE'], ['LINK_ID']), null);
  const d = openDbf(buf('bnd.dbf'), 'UTF-8');
  const st = fieldStats(d);
  const src = st.find((s) => s.name === 'SRC_FILE');
  assert.ok(src.distinct >= 1 && src.samples.length >= 1);
  const v1 = groupValues(d, 'SRC_FILE');
  assert.equal(v1.length, d.count);
  const v2 = groupValues(d, 'SRC_FILE', 'SRC_FILE');
  assert.equal(v2[0], `${v1[0]} ${v1[0]}`);
  assert.equal(filePattern('RK1_Link'), filePattern('rk3_link'));
});

test('readLineShp: 도로망 링크 SHP와 같은 레코드 수·처음 점', () => {
  const l = readLineShp(buf('link.shp'));
  const net = readLinkShp(buf('link.shp'), buf('link.dbf'));
  assert.equal(l.n, net.len.length);
  for (let i = 0; i < l.n; i++) if (l.has[i]) assert.deepEqual([...l.ends.subarray(i * 4, i * 4 + 4)], [...net.ends.subarray(i * 4, i * 4 + 4)]);
  assert.throws(() => readLineShp(buf('bnd.shp')), /not_line_shp/);
  assert.equal(matchLinks(l, Float64Array.from(net.len), net).how, 'record'); // 도로망 SHP 그대로 + 속성만 더한 파일 = 레코드 번호
});

test('boxCenter·isLinkGroup·overlapCount·linkUnit', () => {
  assert.deepEqual(boxCenter({ link_box: [0, 0, 2, 4] }), [1, 2]);
  assert.equal(boxCenter({ polygon: [] }), null);
  assert.equal(isLinkGroup({ link_idx: [] }), true);
  assert.equal(isLinkGroup({ link_idx: null }), false);
  assert.equal(overlapCount([{ link_idx: [0, 2] }, { link_idx: [3] }], Uint8Array.from([1, 0, 1, 0])), 2);
  assert.equal(linkUnit('M-1', [], NET).link_box, null);
});

test('shapeOf: 폴리곤 → 그대로, 링크 묶음 → link_box 네모(배분 무게중심 = 범위 가운데), 둘 다 없으면 []', () => {
  const poly = [[[0, 0], [1, 0], [1, 1], [0, 0]]];
  assert.equal(shapeOf({ polygon: poly, link_box: [5, 5, 6, 6] }), poly);
  assert.deepEqual(shapeOf({ polygon: [], link_box: [0, 0, 2, 4] }), [[[0, 0], [2, 0], [2, 4], [0, 4], [0, 0]]]);
  assert.deepEqual(shapeOf({ polygon: [] }), []);
  // 배분(clusterSweep)이 폴리곤 없는 링크 묶음도 받는다 — 서쪽 것부터
  const units = [{ bid: 'M-E', polygon: shapeOf({ link_box: [10, 0, 11, 1] }), length_m: 5 }, { bid: 'M-W', polygon: shapeOf({ link_box: [0, 0, 1, 1] }), length_m: 5 }];
  assert.deepEqual(clusterSweep(units, [{ key: 'a', target_m: 5 }, { key: 'b', target_m: 5 }]).map((c) => c.bids), [['M-W'], ['M-E']]);
});

test('linkStaleText: 63차 리뷰 — 옛 링크 기준 묶음 안내, 0개면 없음', () => {
  assert.equal(linkStaleText(3), '메인도로 링크 묶음 3개는 옛 링크 기준이라 계산에서 빠집니다 — 메인도로 링크 파일을 [덮어쓰기]로 다시 올려 주세요');
  assert.equal(linkStaleText(0), null);
});
