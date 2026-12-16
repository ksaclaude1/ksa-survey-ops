import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readLinkShp, matchLength, meshTotal, regionTotal, kindFilter, gradeMask, alleyFlags, insideLength, ringEdges, shapeTrust, shapeStop, geoLen, SURVEY_ROAD_K, ALLEY_INSIDE_RATIO } from './linkmatch.js';
import { readPolygons } from './shp.js';
import { buf, expected } from './fixtures.helper.js';

const links = readLinkShp(buf('link.shp'), buf('link.dbf'));
const bnd = readPolygons(buf('bnd.shp'), buf('bnd.dbf')).rows;

test('match_rule_alley_length_and_road_k', () => {
  // 47차: A 안 1(RK7)·4(RK8). 0은 RK3(골목 아님), 2는 길이 반만 안, 3 RK2 → 빠짐. 51차: 5 LINK_K4·6 LINK_K5(둘 다 RK4)도 셈
  assert.deepEqual(matchLength(bnd[0].rings, links), { length_m: 57 + 300 + 45 + 79, count: 4 });
  // B(ring 2개): 7 ring1 안. 8은 RK3, 9는 ring 사이(밖) → 빠짐
  assert.deepEqual(matchLength(bnd[1].rings, links), { length_m: 1500, count: 1 });
  assert.deepEqual(matchLength(bnd[1].rings, links, new Set([3, 5]), { endpoints: true }), { length_m: 8001, count: 1 });
  assert.deepEqual([...links.ok], [0, 1, 1, 0, 1, 1, 1, 1, 0, 1]);
  assert.deepEqual([...links.off], [0, 3, 5, 7, 9, 11, 13, 15, 17, 20, 22]); // 링크 0·8은 점 3개
  assert.deepEqual([...links.bb.slice(0, 2)], [39.01, 21.01]);
  // 47차 I5: fixture 링크 모양 길이 = LINK_LEN → 전부 믿음
  assert.deepEqual([links.shapeChecked, links.shapeBad, [...links.shapeOk].every(Boolean)], [10, 0, true]); // 51차: LINK_K 4·5도 검사
});

/** 공유 골든 fixture의 링크 목록 → readLinkShp 모양. */
function goldenLinks(list) {
  const off = new Uint32Array(list.length + 1);
  list.forEach((l, i) => (off[i + 1] = off[i] + l.pts.length));
  const pts = list.map((l) => l.pts.map(([x, y]) => [Number(x), Number(y)])); // "NaN" → NaN
  const xy = new Float64Array(pts.flatMap((p) => p.flat()));
  const fin = pts.map((p) => p.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)));
  const bb = new Float64Array(pts.flatMap((p, i) => (fin[i] ? [Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))] : [Infinity, Infinity, -Infinity, -Infinity])));
  const links = {
    xy, off, bb, len: Float64Array.from(list, (l) => l.len ?? 0),
    usable: Uint8Array.from(list, (l, i) => (fin[i] ? 1 : 0)), roadK: Uint8Array.from(list, (l) => l.road_k ?? 6),
  };
  return list[0]?.len == null ? links : Object.assign(links, shapeTrust(links)); // len이 없으면(자르기 단위 테스트) 모양을 그대로 믿는다
}

test('alley_golden_same_as_engine', () => {
  // tests/fixtures/alley_parity.json — pytest test_alley_parity.py가 엔진 assign_links로 같은 기대값을 확인한다
  const g = JSON.parse(readFileSync(new URL('../../../tests/fixtures/alley_parity.json', import.meta.url), 'utf8'));
  const gl = goldenLinks(g.links);
  for (const sc of g.scenarios) {
    const ok = gradeMask(gl, kindFilter(sc.main_road_k).alley);
    const got = {};
    for (const p of [...g.polygons].sort((a, b) => (a.bid < b.bid ? -1 : 1))) {
      const flags = alleyFlags(p.rings, gl, ok);
      got[p.bid] = [...flags.keys()].filter((i) => flags[i]);
      for (const i of got[p.bid]) ok[i] = 0; // 같은 종류는 bid 정렬상 첫 바운더리만(엔진 taken)
    }
    assert.deepEqual(got, sc.expected, `main_road_k ${sc.main_road_k}`);
  }
});

test('inside_length_clipping_edges', () => {
  const sq = [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]];
  const gl = goldenLinks([
    { pts: [[0.2, 0.5], [0.8, 0.5]] }, // 전부 안
    { pts: [[-1, 0.5], [2, 0.5]] }, // 점 둘 다 밖, 가운데 1/3
    { pts: [[0.5, 0.5]] }, // 점 하나(안)
    { pts: [[3, 3], [3, 3]] }, // 같은 점(밖)
    { pts: [[0.5, -1], [0.5, 0.5], [2, 0.5]] }, // 선분 두 개
    { pts: [[0, 0.5], [3, 0.5]] }, // 변 위에서 시작 — 1/3
  ]);
  const e = ringEdges(sq);
  const r = [0, 1, 2, 3, 4, 5].map((i) => insideLength(gl, i, e));
  const near = (a, b) => Math.abs(a - b) < 1e-3 * Math.max(1, Math.abs(b));
  // 56차: 길이 = m(haversine). d = 위도 0.5°에서 경도 1°, n = 경도 0.5에서 위도 1°
  const d = geoLen(0, 0.5, 1, 0.5);
  const n = geoLen(0.5, -1, 0.5, 0);
  assert.ok(Math.abs(d - 111190.85) < 0.1, String(d));
  const want = [[0.6 * d, 0.6 * d], [d, 3 * d], [1, 1], [0, 0], [0.5 * n + 0.5 * d, 1.5 * n + 1.5 * d], [d, 3 * d]];
  for (const [[ins, tot], [wi, wt]] of r.map((v, i) => [v, want[i]])) assert.ok(near(ins, wi) && near(tot, wt), `${ins}/${tot} ≠ ${wi}/${wt}`);
  assert.equal(ALLEY_INSIDE_RATIO, 2 / 3);
  // 빈 ring·ring 없음 → 아무것도 안 듦
  assert.deepEqual([...alleyFlags([], gl, new Uint8Array(6).fill(1))], [0, 0, 0, 0, 0, 0]);
  assert.deepEqual([...alleyFlags([[]], gl, new Uint8Array(6).fill(1))], [0, 0, 0, 0, 0, 0]);
});

test('match_equals_engine_fixture', () => {
  for (const b of bnd) {
    const e = expected.match[b.id];
    assert.deepEqual(matchLength(b.rings, links), { length_m: e.length_m, count: e.count });
  }
});

test('deleted_link_row_not_matched', () => {
  const l = readLinkShp(buf('link.shp'), buf('link_deleted.dbf'));
  assert.equal(l.ok[3], 0);
  assert.equal(l.len[3], 0);
  assert.equal(l.len[4], 300);
});

const mesh = (locals, rings) => meshTotal(buf('mesh.shp'), buf('mesh.dbf'), locals, links, undefined, rings);

test('mesh_total_counts_shared_link_once', () => {
  // 두 Jeddah 칸이 겹치고 링크 1은 겹친 곳 → 한 번만
  for (const local of ['Jeddah', 'Riyadh']) {
    const e = expected.mesh[local];
    assert.deepEqual(mesh([local]), { length_m: e.length_m, cells: e.cells, missing: [], fallback: false });
  }
  // 47차: 링크 0은 RK3이라 빠지고, 2는 끝점 하나가 밖이어도 길이 0.7이 칸 합집합 안 → 포함
  assert.deepEqual(mesh(['Jeddah']), { length_m: 57 + 999 + 300 + 45 + 79, cells: 2, missing: [], fallback: false }); // 51차: LINK_K 4·5인 5·6도
});

test('mesh_total_multi_local_union', () => {
  // Jeddah(링크 1·2·4·5·6) ∪ Riyadh(링크 8은 RK3 → 0) — 링크 1은 Jeddah 두 칸에 겹쳐도 한 번
  assert.deepEqual(mesh(['Jeddah', 'Riyadh']), { length_m: 57 + 999 + 300 + 45 + 79, cells: 3, missing: [], fallback: false });
});

test('mesh_total_new_name_uses_boundaries', () => {
  // 새 이름(메시 칸 0개) → 이번 바운더리 폴리곤이 그 지역. 칸만 있으면 바운더리는 안 쓴다.
  const rings = bnd.map((b) => b.rings); // 폴리곤 목록
  const bndOnly = regionTotal(rings, links).length_m;
  assert.deepEqual(mesh(['Makkah'], rings), { length_m: bndOnly, cells: 0, missing: ['Makkah'], fallback: true });
  assert.deepEqual(mesh(['Dammam'], []), { length_m: 0, cells: 0, missing: ['Dammam'], fallback: true });
  // 섞으면 칸 ∪ 바운더리 — 링크 1·4는 Jeddah 칸과 바운더리 A 둘 다 안이지만 한 번만
  const mixed = mesh(['Jeddah', 'Makkah'], rings);
  assert.deepEqual(mixed, { length_m: regionTotal([...rings, ...readPolygons(buf('mesh.shp'), buf('mesh.dbf'), 'local').rows.filter((c) => c.id === 'Jeddah').map((c) => c.rings)], links).length_m, cells: 2, missing: ['Makkah'], fallback: false });
  assert.ok(mixed.length_m < bndOnly + 1480);
});

test('kind_filter_sets', () => {
  const { main, alley } = kindFilter([1, 2, 3]);
  assert.deepEqual([...main], [1, 2, 3]);
  assert.deepEqual([...alley].sort(), [4, 5, 6, 7, 8, 9]);
  assert.deepEqual([...kindFilter([3, 5]).alley].sort(), [4, 6, 7, 8, 9]);
  assert.deepEqual([...kindFilter([]).alley].sort(), [4, 5, 6, 7, 8, 9]); // 47차: 3은 골목 아님
  assert.deepEqual([...kindFilter([1, 2, 3, 8]).alley].sort(), [4, 5, 6, 7, 9]);
});

test('match_length_road_k_set', () => {
  assert.deepEqual([...links.roadK], [3, 7, 5, 2, 8, 4, 4, 6, 3, 5]);
  // 기본 = 골목 등급 4~9
  assert.deepEqual(matchLength(bnd[0].rings, links, SURVEY_ROAD_K), matchLength(bnd[0].rings, links));
  // A 안: 0(RK3)·1(RK7)·3(RK2)·4(RK8)·5·6(RK4, LINK_K 4·5 — 51차부터 셈). 메인 {2,3} → 0·3, 골목 {4..9} → 1·4·5·6
  const { main, alley } = kindFilter([2, 3]);
  assert.deepEqual(matchLength(bnd[0].rings, links, main), { length_m: 123 + 13, count: 2 });
  assert.deepEqual(matchLength(bnd[0].rings, links, alley), { length_m: 57 + 300 + 45 + 79, count: 4 });
  assert.deepEqual(matchLength(bnd[0].rings, links, new Set([4])), { length_m: 45 + 79, count: 2 });
  assert.deepEqual(regionTotal([bnd[1].rings], links, new Set([6])), { length_m: 1500, count: 1 });
});

test('link_shp_dbf_mismatch', () => {
  const dbf = buf('link.dbf');
  new DataView(dbf).setUint32(4, 9, true); // DBF 레코드 수 9 vs SHP 10
  assert.throws(() => readLinkShp(buf('link.shp'), dbf), { message: 'shp_dbf_mismatch' });
});

test('not_line_shp', () => {
  assert.throws(() => readLinkShp(buf('bnd.shp'), buf('link.dbf')), { message: 'not_line_shp' });
});

test('bad_link_shp_record_length', () => {
  const shp = buf('link.shp');
  new DataView(shp).setInt32(100 + 4, -2, false);
  assert.throws(() => readLinkShp(shp, buf('link.dbf')), { message: 'bad_shp' });
});

test('nan_link_skipped_others_still_match', () => {
  // 리뷰 I3: 점 하나가 NaN인 링크가 있어도 다른 링크 매칭은 그대로(예전엔 격자 범위가 NaN이 돼 전부 0)
  const sq = [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]];
  const len = (m) => Math.round(m * 111319.49079327357 * Math.cos(0.5 * Math.PI / 180));
  const gl = goldenLinks([
    { pts: [[0.2, 0.5], [0.8, 0.5]], len: len(0.6), road_k: 6, link_k: 1 },
    { pts: [[5, 5], ['NaN', 5]], len: 100, road_k: 6, link_k: 1 },
  ]);
  assert.deepEqual([...gl.usable], [1, 0]);
  assert.deepEqual([...alleyFlags(sq, gl, gradeMask(gl))], [1, 0]);
});

test('hole_ring_is_not_inside', () => {
  // 짝홀: 안쪽 ring은 구멍. 구역 합계(regionTotal)는 폴리곤끼리 합집합
  const outer = [[0, 0], [0, 3], [3, 3], [3, 0], [0, 0]];
  const hole = [[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]];
  const gl = goldenLinks([{ pts: [[1.2, 1.5], [1.8, 1.5]] }, { pts: [[0.2, 0.5], [2.8, 0.5]] }]);
  assert.deepEqual([...alleyFlags([outer, hole], gl, new Uint8Array(2).fill(1))], [0, 1]);
  assert.deepEqual([...alleyFlags([outer], gl, new Uint8Array(2).fill(1))], [1, 1]);
});

test('shape_stop_over_one_percent', () => {
  assert.equal(shapeStop({ shapeChecked: 200, shapeBad: 2 }), null);
  assert.equal(shapeStop({ shapeChecked: 200, shapeBad: 3 }), '도로망 모양 점이 LINK 길이와 맞지 않습니다 — 도로망 파일 확인 필요 (200개 중 3개)');
  assert.equal(shapeStop({ shapeChecked: 0, shapeBad: 0 }), null);
});
