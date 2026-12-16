import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alleyRecalcPlan, txtListState, txtToFetch, txtOverlap, rk4Of } from './alleyrecalc.js';
import { readLinkShp } from './linkmatch.js';
import { readPolygons } from './shp.js';
import { buf, text } from './fixtures.helper.js';

// 픽스처 링크(번호: ROAD_K·m): 0 RK3 123 · 1 RK7 57 · 2 RK5 999 · 3 RK2 13 · 4 RK8 300 · 5 RK4 45(LINK_K 4) · 6 RK4 79(LINK_K 5) · 7 RK6 1500 · 8 RK3 8001.
// 51차 보정 3·4: LINK_K는 기준 아님 → A 안 골목(4~9, 2/3) = 1·4·5·6 = 481 m(RK4 124), B = 7 = 1500 m. ZD_001.txt = 0·1·3 그대로 193 m.
const links = readLinkShp(buf('link.shp'), buf('link.dbf'));
const [A, B] = readPolygons(buf('bnd.shp'), buf('bnd.dbf')).rows.map((r) => r.rings);

const b = (bid, polygon, link_count, length_m, kind = 'alley', extra = {}) => ({ bid, kind, polygon, link_count, length_m, ...extra });

test('recalc_only_match_and_none_by_default', () => {
  const p = alleyRecalcPlan({
    boundaries: [
      b('M1', A, 3, 480), // 예전 매칭 → 481·4개(LINK_K 4·5 RK4 링크도)
      b('S1', B, 0, 3250), // SUM_LEN → 그대로(기본)
      b('N1', B, 0, 0), // 없음 → 1500
      b('Z1', [], 2, 70), // 폴리곤 없음
      b('M-1', A, 9, 999, 'main'), // 메인은 안 봄
    ],
    txtNames: ['other.txt'],
    links,
    mainRoadK: [1, 2, 3],
  });
  assert.deepEqual(p.changes, [{ bid: 'M1', from: 480, to: 481, src: 'match' }, { bid: 'N1', from: 0, to: 1500, src: 'match' }]);
  assert.deepEqual(p.rows.map((r) => [r.bid, r.link_count, r.length_m, r.rk4_length_m]), [['M1', 4, 481, 124], ['N1', 1, 1500, 0]]);
  assert.deepEqual(p.skipped, { attr: 0, txt: 0, txtbad: 0, shp: 1, nomatch: 0, nopoly: 1 });
  assert.equal(p.before_m, 480 + 3250 + 0 + 70);
  assert.equal(p.after_m, 481 + 3250 + 1500 + 70);
  // txt 파일은 있는데 내용을 못 받음(txtTexts에 없음) → 그대로(txtbad)
  const nb = alleyRecalcPlan({ boundaries: [b('T9', A, 3, 193)], txtNames: ['T9.txt'], links, mainRoadK: [1, 2, 3] });
  assert.deepEqual([nb.rows, nb.skipped.txtbad, nb.after_m], [[], 1, 193]);
});

// 보정 4: 도형 매칭은 골목 바운더리 전부 한 번에 — 링크는 bid 순 앞 바운더리에만(엔진 assign_links와 같게). 다른 바운더리는 nomatch로 그대로.
test('recalc_match_unique_across_boundaries_by_bid', () => {
  const p = alleyRecalcPlan({ boundaries: [b('Q2', A, 1, 10), b('Q1', A, 1, 20)], txtNames: [], links, mainRoadK: [1, 2, 3] });
  assert.deepEqual(p.changes, [{ bid: 'Q1', from: 20, to: 481, src: 'match' }]);
  assert.equal(p.skipped.nomatch, 1); // Q2는 다 빼앗김 → 0으로 지우지 않고 그대로
});

// 보정 4: txt는 그대로 — RK2·RK3도, LINK_K 4·5도 연장에 들고, RK4는 RK4 몫만. 끄면 그대로, 깨진 txt는 txtbad.
test('recalc_txt_taken_as_is', () => {
  const txtTexts = new Map([['t1', text('ZD_001.txt')]]);
  const base = { boundaries: [b('T1', A, 1, 57)], txtNames: ['T1.txt'], txtTexts, links, mainRoadK: [1, 2, 3] };
  const p = alleyRecalcPlan(base);
  assert.deepEqual([p.changes, p.rows[0].link_count, p.rows[0].rk4_length_m, p.txt], [[{ bid: 'T1', from: 57, to: 193, src: 'txt' }], 3, 0, 1]);
  const lk = alleyRecalcPlan({ ...base, txtTexts: new Map([['t1', '[Polygon]\n1 2\n[SelectedLinkOffsets]\n3\n5\n6\n5\n']]) });
  assert.deepEqual([lk.rows[0].length_m, lk.rows[0].link_count, lk.rows[0].rk4_length_m], [13 + 45 + 79, 3, 45 + 79]); // RK2 + LINK_K 4·5(RK4), 5 중복은 한 번
  const off = alleyRecalcPlan({ ...base, includeTxt: false });
  assert.deepEqual([off.rows, off.skipped.txt, off.txt], [[], 1, 1]);
  const broken = alleyRecalcPlan({ ...base, txtTexts: new Map([['t1', '[SelectedLinkOffsets]\n999\n']]) });
  assert.deepEqual([broken.rows, broken.skipped.txtbad], [[], 1]);
});

// 52차: "txt를 읽지 못한"이 받기 실패·형식·링크 판 다름을 한데 셌다 — 바운더리마다 이유. 오프셋 0개 txt는 가져오기처럼 매칭으로.
test('recalc_txt_bad_reasons_and_empty_offsets_go_to_match', () => {
  const p = alleyRecalcPlan({
    boundaries: [b('T1', A, 1, 57), b('T2', A, 1, 57), b('T3', A, 1, 57), b('T4', B, 1, 10)],
    txtNames: ['T1.txt', 'T2.txt', 'T3.txt', 'T4.txt'],
    txtTexts: new Map([['t2', 'not a txt'], ['t3', '[Polygon]\n1 2\n[SelectedLinkOffsets]\n99999\n'], ['t4', '[Polygon]\n1 2\n[SelectedLinkOffsets]\n']]),
    links,
    mainRoadK: [1, 2, 3],
  });
  assert.deepEqual(p.txt_bad, [{ bid: 'T1', reason: 'missing' }, { bid: 'T2', reason: 'bad_txt' }, { bid: 'T3', reason: 'bad_offsets' }]);
  assert.equal(p.skipped.txtbad, 3);
  assert.deepEqual(p.changes, [{ bid: 'T4', from: 10, to: 1500, src: 'match' }]); // 빈 txt → 도형 매칭(예전엔 txtbad로 그대로)
  assert.equal(p.diag.by_src.match.n, 1);
});

test('txt_list_state_and_fetch_list', () => {
  const bs = [b('A1', A, 1, 1), b('M-1', A, 0, 0, 'main')];
  assert.equal(txtListState({ list: null, error: new Error('x'), boundaries: bs }), 'error'); // 목록 실패 = 멈춤(txt 없음으로 보지 않는다)
  assert.equal(txtListState({ list: {}, boundaries: bs }), 'error');
  assert.equal(txtListState({ list: { alley: [] }, boundaries: bs }), 'empty');
  assert.equal(txtListState({ list: { alley: [] }, boundaries: [bs[1]] }), 'ok'); // 골목 바운더리가 없으면 비어도 됨
  assert.equal(txtListState({ list: { alley: ['a1.txt'] }, boundaries: bs }), 'ok');
  assert.deepEqual(txtToFetch(['a1.TXT', 'zz.txt', 'm-1.txt'], bs), [{ bid: 'A1', name: 'a1.TXT' }]);
});

test('recalc_include_shp_and_no_match_kept', () => {
  const far = [[[50, 50], [50, 51], [51, 51], [50, 50]]];
  const p = alleyRecalcPlan({ boundaries: [b('S1', B, 0, 3250), b('F1', far, 4, 800)], txtNames: [], links, mainRoadK: [1, 2, 3], includeShp: true });
  assert.deepEqual(p.changes, [{ bid: 'S1', from: 3250, to: 1500, src: 'match' }]);
  assert.deepEqual(p.skipped, { attr: 0, txt: 0, txtbad: 0, shp: 0, nomatch: 1, nopoly: 0 }); // 매칭 0개면 0으로 지우지 않고 그대로
  assert.equal(p.after_m, 1500 + 800);
});

test('recalc_grades_follow_main_boundaries', () => {
  // 메인 바운더리가 없으면 골목 = 4~9 그대로(메인 등급 4를 골라 뒀어도). 있으면 4~9 − 메인 등급.
  const one = (extra) => alleyRecalcPlan({ boundaries: [b('X', A, 1, 1), ...extra], txtNames: [], links, mainRoadK: [4] }).rows[0];
  assert.deepEqual([one([]).length_m, one([]).rk4_length_m], [481, 124]);
  const withMain = one([b('M-1', A, 0, 0, 'main')]);
  assert.deepEqual([withMain.length_m, withMain.rk4_length_m], [357, 0]); // RK4 = 메인 등급
});

// 51차: RK4도 채운다 — 연장이 그대로여도(사용자의 "바뀌는 것 없음" 도시). 진단: txt 안 등급, 같은 txt 바운더리의 도형 합, 출처.
test('recalc_fills_rk4_and_diag', () => {
  const txtTexts = new Map([['t1', text('ZD_001.txt')]]);
  const p = alleyRecalcPlan({
    boundaries: [
      b('T1', A, 3, 193, 'alley', { rk4_total_m: 10 }), // txt: 연장 그대로(193), RK4 = 0(엔진 10 대신)
      b('G1', B, 1, 1500), // match: 그대로, RK4 0(bid 순 S1보다 앞이라 링크 7을 가져감)
      b('S1', B, 0, 3250, 'alley', { rk4_total_m: 100 }), // SUM_LEN: 그대로, RK4 = 엔진 값
      b('S2', B, 0, 900), // SUM_LEN, RK4 둘 다 없음
    ],
    txtNames: ['T1.txt'], txtTexts, links, mainRoadK: [1, 2, 3],
  });
  assert.deepEqual(p.changes, []);
  assert.deepEqual(p.rows.map((r) => [r.bid, r.length_m, r.rk4_length_m]), [['T1', 193, 0], ['G1', 1500, 0]]);
  assert.equal(p.rk4_only, 2);
  assert.deepEqual([p.before_rk4_m, p.before_missing, p.after_rk4_m, p.after_missing], [110, 2, 100, 1]);
  assert.deepEqual(p.diag.txt_k, { 3: { n: 1, m: 123 }, 7: { n: 1, m: 57 }, 2: { n: 1, m: 13 } }); // txt 안 RK1~3 136 m
  assert.deepEqual([p.diag.txt_m, p.diag.txt_geo_m], [193, 481]); // 같은 txt 바운더리를 도형(4~9)으로 재면 481
  assert.deepEqual(p.diag.by_k, { other: 3250 + 900, 2: 13, 3: 123, 6: 1500, 7: 57 });
  assert.deepEqual(p.diag.by_src, { attr: { n: 0, m: 0 }, txt: { n: 1, m: 193 }, match: { n: 1, m: 1500 }, shp: { n: 2, m: 4150 }, none: { n: 0, m: 0 } });
  // 같은 RK4가 이미 저장돼 있으면 행이 없다
  const same = alleyRecalcPlan({ boundaries: [b('M1', A, 4, 481, 'alley', { rk4_length_m: 124 })], txtNames: [], links, mainRoadK: [1, 2, 3] });
  assert.deepEqual([same.rows, same.rk4_only], [[], 0]);
});

test('txt_overlap_counts_links_in_two_or_more_txts', () => {
  const len = Float64Array.from([100, 200, 300, 0]);
  // 1은 세 바운더리(한 txt 안 중복은 한 번), 2는 두 바운더리, 3은 0 m라 안 셈, 0은 하나뿐
  const r = txtOverlap([[0, 1, 1], [1, 2, 3], [1, 2, 3]], len);
  assert.deepEqual(r, { links: 2, length_m: 500, extra_m: 200 * 2 + 300 });
  assert.deepEqual(txtOverlap([], len), { links: 0, length_m: 0, extra_m: 0 });
  // 다시 계산 plan에서도: 같은 txt 두 개 → 0·1·3 셋 다 겹침(알리기만 — 연장은 그대로 txt 합)
  const p = alleyRecalcPlan({ boundaries: [b('T1', A, 3, 193), b('T2', A, 3, 193)], txtNames: ['t1.txt', 't2.txt'],
    txtTexts: new Map([['t1', text('ZD_001.txt')], ['t2', text('ZD_001.txt')]]), links, mainRoadK: [1, 2, 3] });
  assert.deepEqual(p.diag.overlap, { links: 3, length_m: 193, extra_m: 193 });
  assert.equal(p.after_m, 386);
});

test('rk4_of_prefers_same_source_then_engine', () => {
  assert.equal(rk4Of({ length_m: 100, rk4_length_m: 30, rk4_total_m: 50 }), 30);
  assert.equal(rk4Of({ length_m: 100, rk4_length_m: null, rk4_total_m: 50 }), 50);
  assert.equal(rk4Of({ length_m: 100, rk4_length_m: 0, rk4_total_m: 50 }), 0); // 0도 값
  assert.equal(rk4Of({ length_m: 40, rk4_total_m: 50 }), 40); // 연장을 넘지 않게
  assert.equal(rk4Of({ length_m: 40 }), null);
});

// 56차: SHP 속성 출처는 다시 계산이 안 건드린다(다시 올릴 때만) — 세고, 합계·출처별엔 그대로. 저장 행엔 length_src를 같이.
// 'sumlen_legacy'는 SUM_LEN 체크 때만, 'geom'은 link_count가 0이어도 도형 출처로 본다.
test('recalc_leaves_attr_and_uses_stored_source', () => {
  const p = alleyRecalcPlan({
    boundaries: [
      b('P1', A, 0, 5000, 'alley', { length_src: 'attr', rk4_length_m: 1000, alley_length_m: 4000 }), // 폴리곤 A라도 그대로
      b('L1', A, 3, 3250, 'alley', { length_src: 'sumlen_legacy' }), // link_count가 있어도 표시가 SUM_LEN → 기본은 그대로
      b('N1', B, 0, 0),
    ],
    txtNames: [], links, mainRoadK: [1, 2, 3],
  });
  assert.deepEqual(p.skipped, { attr: 1, txt: 0, txtbad: 0, shp: 1, nomatch: 0, nopoly: 0 });
  assert.deepEqual(p.rows.map((r) => [r.bid, r.length_m, r.length_src, r.alley_length_m]), [['N1', 1500, 'geom', null]]);
  assert.deepEqual([p.before_m, p.after_m], [8250, 8250 + 1500]);
  assert.deepEqual(p.diag.by_src.attr, { n: 1, m: 5000 });
  assert.deepEqual([p.before_rk4_m, p.after_rk4_m], [1000, 1000]); // 속성 RK4 그대로(L1·N1은 RK4 모름)
});
