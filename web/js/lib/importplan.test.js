import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importPlan, addOnlyPlan, uploadPlan } from './importplan.js';
import { readPolygons } from './shp.js';
import { readLinkLengths } from './links.js';
import { readLinkShp } from './linkmatch.js';
import { buf, text, expected } from './fixtures.helper.js';

const shpRows = readPolygons(buf('bnd.shp'), buf('bnd.dbf')).rows;
// 56차: 속성 연장(전체 = SUM_LEN, km) — 예전 SUM_LEN 마지막 순위 대신 1순위 'attr'
const attrRows = readPolygons(buf('bnd.shp'), buf('bnd.dbf'), 'SRC_FILE', { attrFields: { total: 'SUM_LEN' } }).rows;
const km = (total, rk4 = null, alley = null) => ({ total, rk4, alley });
const linkLengths = readLinkLengths(buf('link.dbf'));
const links = readLinkShp(buf('link.shp'), buf('link.dbf'));
const ring = [[0, 0], [0, 1], [1, 1], [0, 0]];

test('importPlan_reports_every_problem', () => {
  const r = importPlan({
    shpRows: [
      { id: 'A', rings: [ring], attr: km(null) }, // no_length
      { id: 'A', rings: [ring], attr: km(1) }, // dup_id
      { id: 'B', rings: [ring], attr: km(2) }, // bad_txt — 속성이 1순위라 그대로 attr
      { id: 'C', rings: [ring], attr: km(3) }, // bad_offsets — 속성
    ],
    txts: new Map([['Z', text('ZD_001.txt')], ['B', 'garbage'], ['C', '[Polygon]\n1 2\n[SelectedLinkOffsets]\n0\n99\n']]),
    linkLengths, links: null, existing: [],
  });
  assert.deepEqual(r.problems.map((p) => [p.kind, p.id]).sort(), [
    ['bad_offsets', 'C'], ['bad_txt', 'B'], ['dup_id', 'A'], ['no_length', 'A'], ['txt_only', 'Z'],
  ]);
  assert.deepEqual(r.rows.map((x) => [x.bid, x.length_src, x.length_m]), [['A', null, 0], ['B', 'attr', 2000], ['C', 'attr', 3000]]);
});

test('importPlan_attr_total_sum_len_km', () => {
  const r = importPlan({ shpRows: attrRows, txts: new Map(), linkLengths: null, links: null, existing: [] });
  assert.equal(r.rows[0].length_m, 45900);
  assert.equal(r.rows[0].length_src, 'attr');
  assert.equal(r.rows[0].link_count, 0);
  assert.equal(r.no_txt, 2);
  assert.deepEqual(r.problems, []);
});

test('importPlan_txt_beats_sum_len', () => {
  const r = importPlan({ shpRows, txts: new Map([['ZD_001', text('ZD_001.txt')]]), linkLengths, links, existing: [] });
  assert.deepEqual(r.rows[0], {
    // 51차 보정 4: txt는 그대로 — 0(RK3)·1(RK7)·3(RK2) 전부 193 m·3개
    bid: 'ZD_001', polygon: shpRows[0].rings, link_count: 3, length_m: expected.txt.ZD_001.length_m, length_src: 'txt', rk4_length_m: 0, alley_length_m: null,
  });
  // txt 없는 ZD_002 → 링크 매칭
  assert.deepEqual([r.rows[1].length_src, r.rows[1].length_m, r.rows[1].link_count], ['geom', expected.match.ZD_002.length_m, expected.match.ZD_002.count]);
  assert.equal(r.no_txt, 1);
});

test('importPlan_txt_uses_link_shp_lengths_when_no_dbf_lengths', () => {
  const r = importPlan({ shpRows, txts: new Map([['ZD_001', text('ZD_001.txt')]]), linkLengths: null, links, existing: [] });
  assert.equal(r.rows[0].length_src, 'txt');
  assert.equal(r.rows[0].length_m, expected.txt.ZD_001.length_m);
});

test('importPlan_removed_listed', () => {
  const r = importPlan({ shpRows, txts: new Map(), linkLengths: null, links: null, existing: ['ZD_001', 'OLD_1', 'OLD_2'] });
  assert.deepEqual(r.removed, ['OLD_1', 'OLD_2']);
});

test('importPlan_zero_length_falls_through', () => {
  const emptyTxt = '[Polygon]\n1 2\n[SelectedLinkOffsets]\n';
  const far = [[[50, 50], [50, 51], [51, 51], [50, 50]]]; // 링크가 하나도 안 걸리는 곳(다른 도시)
  const r = importPlan({
    shpRows: [
      { id: 'E', rings: shpRows[1].rings }, // 속성 없음 + 빈 오프셋 txt → geom
      { id: 'F', rings: far, attr: km(2.5) }, // 속성 전체 → attr
      { id: 'G', rings: far, attr: km(0) }, // 속성 0 + match 0 → no_length
      { id: 'H', rings: far, attr: km(null) }, // 속성 빈칸 → no_length
    ],
    txts: new Map([['E', emptyTxt]]), linkLengths, links, existing: [],
  });
  assert.deepEqual(r.rows.map((x) => [x.bid, x.length_src, x.length_m]), [
    ['E', 'geom', expected.match.ZD_002.length_m], ['F', 'attr', 2500], ['G', null, 0], ['H', null, 0],
  ]);
  assert.deepEqual(r.problems.map((p) => [p.kind, p.id]), [['no_length', 'G'], ['no_length', 'H']]);
});

// 51차 보정 4(예전 R27 txt 등급 거르기 없앰): links가 등급으로 걸러져 와도(withGrades) txt는 raw로 그대로 — 메인 등급(RK2) 링크도 연장에,
// link_count = 오프셋 수. 그래도 'txt'가 출처라 SHP SUM_LEN으로 떨어지지 않는다.
test('importPlan_txt_uses_raw_links_not_graded', () => {
  const raw = { len: new Float64Array([500, 300, 1000]), roadK: new Uint8Array([2, 2, 6]) };
  const links = { len: new Float64Array([0, 0, 1000]), roadK: new Uint8Array([0, 0, 6]), raw };
  const r = importPlan({
    shpRows: [{ id: 'A', rings: [ring], sum_len: 50 }], // 56차: SUM_LEN(속성 고르기 없음)은 더는 출처가 아니다
    txts: new Map([['A', '[Polygon]\n1 2\n[SelectedLinkOffsets]\n0\n1\n']]),
    linkLengths: null, links, existing: [],
  });
  assert.deepEqual([r.rows[0].length_src, r.rows[0].length_m, r.rows[0].link_count], ['txt', 800, 2]);
  assert.deepEqual(r.problems, []);
});

test('importPlan_bad_txt_reported_without_link_data', () => {
  const r = importPlan({ shpRows: attrRows, txts: new Map([['ZD_001', 'garbage']]), linkLengths: null, links: null, existing: [] });
  assert.deepEqual(r.problems, [{ kind: 'bad_txt', id: 'ZD_001', detail: '' }]);
  assert.equal(r.rows[0].length_src, 'attr');
});

test('importPlan_empty_shape_and_no_id', () => {
  const p = readPolygons(buf('bnd_empty.shp'), buf('bnd_empty.dbf'), 'SRC_FILE', { attrFields: { total: 'SUM_LEN' } });
  const r = importPlan({
    shpRows: [...p.rows, { id: '', rings: [ring], sum_len: 1 }], skipped: p.skipped,
    txts: new Map([['ZD_011', text('ZD_001.txt')]]), linkLengths: null, links: null, existing: ['ZD_011'],
  });
  assert.deepEqual(r.problems.map((x) => [x.kind, x.id]), [['empty_shape', 'ZD_011'], ['no_id', '']]);
  assert.deepEqual(r.rows.map((x) => x.bid), ['ZD_010', 'ZD_012']);
  assert.deepEqual(r.removed, []); // 빈 도형은 SHP에 있는 id — 지움 대상 아님, txt_only도 아님
});

test('addOnlyPlan_keeps_existing_untouched', () => {
  const plan = importPlan({
    shpRows: [
      { id: 'B-2', rings: [ring], attr: km(2) }, // 이미 있음(모양이 달라도 그대로)
      { id: 'b-3', rings: [ring], attr: km(null) }, // 이미 있음(대소문자만 다름) — no_length 문제도 빠진다
      { id: 'B-4', rings: [ring], attr: km(4) }, // 새것
    ],
    txts: new Map(), linkLengths: null, links: null, existing: ['B-1', 'B-2', 'B-3'],
  });
  assert.deepEqual(plan.removed, ['B-1', 'B-3']); // 전체 다시 맞추기는 대소문자를 가린다(그대로)
  const r = addOnlyPlan(plan, ['B-1', 'B-2', 'B-3', 'M-9']);
  assert.deepEqual(r.rows.map((x) => [x.bid, x.length_m]), [['B-4', 4000]]);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.removed, []);
  assert.equal(r.kept, 2);
});

// 25차: 고른 항목만 올린다 — 파일 모양 {name}만 있으면 된다.
const f = (name) => ({ name, size: 1 });
const BND = [f('b.shp'), f('b.shx'), f('b.dbf')];
const LINK = [f('link.shp'), f('link.shx'), f('link.dbf')];
const KSA = [{ name: '_link.dat', file: f('_LINK.dat') }];
const kinds = (r) => r.files.map((x) => [x.kind, x.name, x.createOnly]);

test('uploadPlan_add_only_subset_of_new_bids', () => {
  const r = uploadPlan({ addOnly: true, bnd: BND, txts: [f('B-4.txt'), f('B-5.txt'), f('B-6.txt'), f('B-1.txt')], saveBids: new Set(['B-4', 'B-6']) });
  assert.deepEqual(kinds(r), [
    ['boundary', 'b.shp', true], ['boundary', 'b.shx', true], ['boundary', 'b.dbf', true],
    ['boundary_txt', 'B-4.txt', true], ['boundary_txt', 'B-6.txt', true], // 체크 뺀 B-5·이미 있는 B-1은 안 올림
  ]);
  assert.deepEqual(r.txtUnknown, []);
  // 전체 다시 맞추기·새 도시는 txt 전부(예전 그대로), create_only 없음
  assert.deepEqual(uploadPlan({ bnd: BND, txts: [f('B-1.txt'), f('X.txt')], saveBids: new Set(['B-1']) }).files.map((x) => [x.name, x.createOnly]).slice(3),
    [['B-1.txt', false], ['X.txt', false]]);
});

test('uploadPlan_txt_only_matches_existing_bids', () => {
  const r = uploadPlan({ addOnly: true, txts: [f('b-1.txt'), f('B-2.txt'), f('B-9.txt')], alleyBids: ['B-1', 'B-2', 'M-1'] });
  assert.deepEqual(kinds(r), [['boundary_txt', 'b-1.txt', true], ['boundary_txt', 'B-2.txt', true]]); // 대소문자 무시, Drive에 있으면 그대로
  assert.deepEqual(r.txtUnknown, ['B-9.txt']);
  const all = uploadPlan({ txts: [f('B-1.txt')], alleyBids: ['B-1'] });
  assert.deepEqual(kinds(all), [['boundary_txt', 'B-1.txt', false]]); // 전체 다시 맞추기는 덮는다
  const main = uploadPlan({ addOnly: true, mainTxts: [f('A.txt'), f('M-B.txt'), f('C.txt')], mainBids: ['M-A', 'M-B'] });
  assert.deepEqual(kinds(main), [['boundary_main_txt', 'A.txt', true], ['boundary_main_txt', 'M-B.txt', true]]);
  assert.deepEqual(main.txtUnknown, ['C.txt']);
});

test('uploadPlan_link_only_and_ksa_only_and_boundary_only', () => {
  assert.deepEqual(kinds(uploadPlan({ addOnly: true, link: LINK })), LINK.map((x) => ['network', x.name, false])); // 링크 SHP는 늘 새 파일로
  assert.deepEqual(kinds(uploadPlan({ addOnly: true, ksa: KSA })), [['network_ksa', '_link.dat', false]]);
  assert.deepEqual(kinds(uploadPlan({ addOnly: true, bnd: BND, saveBids: new Set(['B-4']) })), BND.map((x) => ['boundary', x.name, true]));
  assert.deepEqual(uploadPlan({ addOnly: true }).files, []); // 아무것도 안 골랐으면 아무것도 안 나간다
});

// 33차: 시트 도시 [바운더리·링크 넣기]도 항목별 — 덮어쓰기(create_only 없음)지만 txt는 저장하는 bid 것만, 안 고른 항목은 0개.
test('uploadPlan_sheet_city_item_only', () => {
  const sheet = (o) => uploadPlan({ addOnly: false, onlySaved: true, alleyBids: ['ZD_001', 'SC_ONLY'], ...o });
  assert.deepEqual(kinds(sheet({ txts: [f('ZD_001.txt'), f('sc_only.txt'), f('X.txt')] })),
    [['boundary_txt', 'ZD_001.txt', false], ['boundary_txt', 'sc_only.txt', false]]); // txt만: 시트 bid(폴리곤 없어도)와 맞는 것만, 덮음
  assert.deepEqual(sheet({ txts: [f('X.txt')] }).txtUnknown, ['X.txt']);
  assert.deepEqual(kinds(sheet({ link: LINK })), LINK.map((x) => ['network', x.name, false])); // 링크만: 바운더리·txt 0개
  const bndOnly = sheet({ bnd: BND, txts: [f('ZD_001.txt'), f('S-NEW1.txt'), f('S-NEW2.txt')], saveBids: new Set(['ZD_001', 'S-NEW1']) });
  assert.deepEqual(kinds(bndOnly).map((x) => x[1]), ['b.shp', 'b.shx', 'b.dbf', 'ZD_001.txt', 'S-NEW1.txt']); // 체크 뺀 S-NEW2 txt 안 올림
  assert.ok(bndOnly.files.every((x) => x.createOnly === false));
});

test('importPlan_alley_length_rule_vs_main_endpoint_rule', () => {
  // 47차: 고른 등급 {3,5,6}이면 ZD_002 안 7(RK6)·8(RK3) 둘 다 — 두 규칙이 갈리는 모양(U자 등)은 공유 골든(alley_parity.json)이 본다.
  const k = new Set([3, 5, 6]);
  const row = (endpoints) => importPlan({ shpRows: [shpRows[1]], txts: new Map(), linkLengths, links, existing: [], matchK: k, endpoints }).rows[0];
  assert.deepEqual([row(false).length_src, row(false).link_count], ['geom', 2]); // 7·8 (각 ring 안 전부)
  assert.deepEqual([row(true).length_src, row(true).link_count], ['geom', 2]); // 7·8 (9는 ring 사이)
  const a = (endpoints) => importPlan({ shpRows: [shpRows[0]], txts: new Map(), linkLengths, links, existing: [], matchK: new Set([5]), endpoints }).rows[0];
  assert.deepEqual([a(false).length_src, a(true).length_src], [null, null]); // A에 반만 걸친 2(RK5): 두 규칙 다 빠짐 → 없음(속성 안 고름)
});

// 51차: rk4_length_m = 연장과 같은 출처에서 ROAD_K 4만 — txt = 그 txt 오프셋 중 RK4, match = 매칭 링크 중 RK4, SUM_LEN = null, 메인 = 0.
test('importPlan_rk4_length_same_source_as_length', () => {
  const roadK = Uint8Array.from(links.roadK);
  roadK[1] = 4; // ZD_001 txt 오프셋 1(57 m)·매칭 링크 1
  roadK[7] = 4; // ZD_002 매칭 링크 7(1500 m)
  const l4 = { ...links, roadK };
  const plan = (txts, extra = {}) => importPlan({ shpRows, txts, linkLengths: null, links: l4, existing: [], ...extra }).rows;
  const [t, m] = plan(new Map([['ZD_001', text('ZD_001.txt')]]));
  assert.deepEqual([t.length_src, t.rk4_length_m], ['txt', 57]);
  assert.deepEqual([m.length_src, m.length_m, m.rk4_length_m], ['geom', 1500, 1500]);
  const [a] = plan(new Map()); // txt 없음 → 매칭(1 RK4 57 + 4 RK8 300 + 5·6 RK4 45·79, LINK_K 안 봄)
  assert.deepEqual([a.length_src, a.length_m, a.rk4_length_m], ['geom', 481, 57 + 45 + 79]);
  const s = importPlan({ shpRows: attrRows, txts: new Map(), linkLengths: null, links: null, existing: [] }).rows[0];
  assert.deepEqual([s.length_src, s.rk4_length_m, s.alley_length_m], ['attr', null, null]); // RK4·골목 칸 안 고름
  const none = importPlan({ shpRows: [{ id: 'N', rings: [ring], sum_len: null }], txts: new Map(), links: null, existing: [] }).rows[0];
  assert.deepEqual([none.length_src, none.rk4_length_m], [null, null]);
  const main = plan(new Map([['ZD_001', text('ZD_001.txt')]]), { matchK: new Set([3, 4]), endpoints: true })[0];
  assert.equal(main.rk4_length_m, 0); // 메인 = 0
  // txt는 withGrades로 걸러진 링크가 와도 raw로 — 원래 ROAD_K 4 몫 그대로(보정 4)
  const graded = { ...l4, roadK: l4.roadK.map((k) => (k === 4 ? 0 : k)), len: l4.len.map((v, i) => (l4.roadK[i] === 4 ? 0 : v)), raw: l4 };
  const g = importPlan({ shpRows, txts: new Map([['ZD_001', text('ZD_001.txt')]]), linkLengths: null, links: graded, existing: [] }).rows[0];
  assert.deepEqual([g.length_src, g.length_m, g.rk4_length_m], ['txt', 193, 57]);
});

// 51차 보정 4: txt에 RK2 링크(3, 13 m)·LINK_K 5 링크(6, RK4 79 m)·중복(6)·RK7(1, 57 m) → 전부 셈 149 m·3개, RK4 = 79만.
test('importPlan_txt_counts_off_grade_and_link_k_rk4_only_rk4', () => {
  const r = importPlan({ shpRows: [shpRows[0]], txts: new Map([['ZD_001', '[Polygon]\n1 2\n[SelectedLinkOffsets]\n3\n6\n6\n1\n']]), linkLengths: null, links, existing: [] }).rows[0];
  assert.deepEqual([r.length_src, r.length_m, r.link_count, r.rk4_length_m], ['txt', 13 + 79 + 57, 3, 79]);
});

// 51차 보정 4: SHP만 있는 바운더리 = 4~9 링크, 바운더리끼리 중복 없이(bid 순 앞이 가져감 — 엔진과 같게). 다 빼앗긴 쪽은 SUM_LEN으로.
test('importPlan_shp_match_unique_across_boundaries', () => {
  const rows = importPlan({ shpRows: [{ id: 'P2', rings: shpRows[0].rings }, { id: 'P1', rings: shpRows[0].rings }], txts: new Map(), linkLengths: null, links, existing: [] }).rows;
  assert.deepEqual(rows.map((x) => [x.bid, x.length_src, x.length_m, x.link_count]), [['P2', null, 0, 0], ['P1', 'geom', 481, 4]]);
});

// 56차: 속성 연장이 1순위 — txt·도형보다 앞(사용자 "3번 방법을 제일 우선 순위로"), 링크 수는 아래 순위 그대로. m 단위도.
test('importPlan_attr_beats_txt_and_geom', () => {
  const rows = [
    { id: 'ZD_001', rings: shpRows[0].rings, attr: { total: 1200, rk4: 200, alley: 1000 } }, // txt도 있음 → attr
    { id: 'ZD_002', rings: shpRows[1].rings, attr: { total: 900.5, rk4: null, alley: 850 } }, // 도형도 됨 → attr, RK4 빈칸 null
    { id: 'ZD_003', rings: shpRows[1].rings, attr: { total: null, rk4: 5, alley: 5 } }, // 전체 빈칸 → 다음 순위(도형 — ZD_002가 먼저 가져가 0 → 없음)
  ];
  const r = importPlan({ shpRows: rows, txts: new Map([['ZD_001', text('ZD_001.txt')]]), linkLengths: null, links, existing: [], attrUnit: 'm' });
  assert.deepEqual(r.rows.map((x) => [x.bid, x.length_src, x.length_m, x.rk4_length_m, x.alley_length_m, x.link_count]), [
    ['ZD_001', 'attr', 1200, 200, 1000, 3], // 링크 수 = txt 3개
    ['ZD_002', 'attr', 900.5, null, 850, expected.match.ZD_002.count],
    ['ZD_003', null, 0, null, null, 0],
  ]);
  assert.deepEqual(r.problems, [{ kind: 'no_length', id: 'ZD_003', detail: '' }]);
  assert.deepEqual(r.attr_off, []); // RK4가 없으면 맞춰 보지 않는다
});

// 12-12: 계산 방법 고르기 — 고른 출처를 먼저, 없는 바운더리만 나머지(attr → txt → geom) 순서로.
test('importPlan_length_src_choice', () => {
  const rows = [
    { id: 'ZD_001', rings: shpRows[0].rings, attr: { total: 1200, rk4: 200, alley: 1000 } }, // txt·속성 둘 다
    { id: 'ZD_002', rings: shpRows[1].rings, attr: { total: 900.5, rk4: null, alley: 850 } }, // 속성·도형
  ];
  const run = (lengthSrc) => importPlan({ shpRows: rows, txts: new Map([['ZD_001', text('ZD_001.txt')]]), linkLengths: null, links, existing: [], attrUnit: 'm', lengthSrc })
    .rows.map((x) => [x.bid, x.length_src]);
  assert.deepEqual(run('attr'), [['ZD_001', 'attr'], ['ZD_002', 'attr']]);
  assert.deepEqual(run('txt'), [['ZD_001', 'txt'], ['ZD_002', 'attr']]); // ZD_002 txt 없음 → 속성
  assert.deepEqual(run('geom'), [['ZD_001', 'geom'], ['ZD_002', 'geom']]);
  const g = importPlan({ shpRows: rows, txts: new Map(), linkLengths: null, links, existing: [], attrUnit: 'm', lengthSrc: 'geom' }).rows;
  assert.equal(g[1].length_m, expected.match.ZD_002.length_m);
});

test('importPlan_attr_consistency_warning_and_main', () => {
  const rows = [
    { id: 'A', rings: [ring], attr: { total: 1, rk4: 0.2, alley: 0.7995 } }, // 0.5 m 차이 — 1 m 안
    { id: 'B', rings: [ring], attr: { total: 10, rk4: 2, alley: 7.9 } }, // 100 m(1 %) 차이 → 경고
    { id: 'C', rings: [ring], attr: { total: 1000, rk4: 300, alley: 696 } }, // 4 km(0.4 %) 차이 — 0.5 % 안
  ];
  const r = importPlan({ shpRows: rows, txts: new Map(), linkLengths: null, links: null, existing: [], attrUnit: 'km' });
  assert.deepEqual(r.attr_off, [{ id: 'B', total: 10000, rk4: 2000, alley: 7900 }]);
  assert.deepEqual(r.rows.map((x) => x.length_m), [1000, 10000, 1000000]); // 값은 그대로 쓴다
  const main = importPlan({ shpRows: rows.slice(1, 2), txts: new Map(), linkLengths: null, links: null, existing: [], attrUnit: 'km', endpoints: true });
  assert.deepEqual(main.rows.map((x) => [x.length_src, x.length_m, x.rk4_length_m, x.alley_length_m]), [['attr', 10000, 0, null]]); // 메인 = 전체만
  assert.deepEqual(main.attr_off, []);
});
