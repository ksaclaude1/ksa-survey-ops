import { test } from 'node:test';
import assert from 'node:assert/strict';
import { km, pct, mmdd, kpi, distLabel, combinedKpi, overviewTotals, kpiSplit, kpiSplitOverview, splitKm } from './format.js';

// 45차: 모든 연장 = km 소수 2자리(0.10, 415.40, 17,670.42) — km(미터)
test('km_format', () => {
  assert.equal(km(1284500), '1,284.50');
  assert.equal(km(0), '0.00');
  assert.equal(km(5), '0.01'); // 0.005 km — 반은 멀어지는 쪽
  assert.equal(km(1234567), '1,234.57'); // 1234.567 km
  assert.equal(km(100), '0.10');
  assert.equal(km(415400), '415.40');
  assert.equal(km(17670420), '17,670.42');
  assert.equal(km(null), '–');
  assert.equal(km(undefined), '–');
});

test('pct_zero_total', () => {
  assert.equal(pct(100, 0), '0.0%');
  assert.equal(pct(100, -5), '0.0%');
});

test('pct_normal_and_clamped', () => {
  assert.equal(pct(632, 1000), '63.2%');
  assert.equal(pct(150, 100), '100.0%'); // 100% 상한
});

test('mmdd_format', () => {
  assert.equal(mmdd('2026-11-01'), '11/01');
});

// R27: 칸 경계에 걸친 링크처럼 1 km 미만 값은 "0.0 km"로 안 보이게 m 그대로.
test('dist_label_under_1km_is_km_2_decimals', () => { // 45차: m 대신 km
  assert.equal(distLabel(31), '0.03 km');
  assert.equal(distLabel(999), '1.00 km');
  assert.equal(distLabel(0), '0.00 km');
});

test('dist_label_1km_and_over_shows_km', () => {
  assert.equal(distLabel(1000), '1.00 km');
  assert.equal(distLabel(1557), '1.56 km');
});

test('dist_label_null', () => {
  assert.equal(distLabel(null), '–');
});

test('kpi_counts_manual_done_full_length', () => {
  // 완료 행은 manual_done·done_m과 무관하게 length_m 전체를 센다.
  const boundaries = [
    { bid: 'B1', length_m: 1000, done_m: 300, manual_done: true, status: '완료' },
    { bid: 'B2', length_m: 500, done_m: 200, status: '진행중' },
    { bid: 'B3', length_m: 2000, done_m: 0, status: '진행예정' },
  ];
  const result = kpi(boundaries, null);
  assert.equal(result.total_m, 3500);
  assert.equal(result.done_m, 1000); // 1000(완료 전체) + 0(119차: 골목길 진행중은 안 셈)
  assert.ok(Math.abs(result.pct - (1000 / 3500) * 100) < 1e-9);
});

test('kpi_done_m_in_progress_clamped_to_length', () => {
  const boundaries = [{ bid: 'B1', kind: 'main', length_m: 500, done_m: 900, status: '진행중' }];
  const result = kpi(boundaries, null);
  assert.equal(result.done_m, 500); // 메인도로: done_m > length_m이면 length_m으로 clamp
});

// T2b: 사람이 진행예정으로 내린 바운더리도 서버가 준 done_m(= RK4 센 연장)은 센다.
test('kpi_lowered_planned_keeps_rk4_done_m', () => {
  const boundaries = [{ bid: 'B1', kind: 'main', length_m: 1000, done_m: 300, status: '진행예정' }];
  assert.equal(kpi(boundaries, null).done_m, 300); // 메인도로는 그대로
  assert.equal(kpi([{ ...boundaries[0], kind: 'alley' }], null).done_m, 0); // 119차: 골목길은 완료만
});

test('kpi_empty_boundaries_is_all_zero', () => {
  assert.deepEqual(kpi([], null), { total_m: 0, done_m: 0, pct: 0 });
});

// R27 §5: 시트가 출처면 total_m = alley 쪽(시트 값) 그대로 — 메인 칸을 더하지 않는다.
test('combined_kpi_sheet_src_excludes_main_cells', () => {
  const alleyB = [{ bid: 'ZD_001', length_m: 1000, done_m: 500, status: '진행중' }];
  const mainB = [{ bid: 'M-1', length_m: 350, done_m: 0, status: '진행예정' }];
  const r = combinedKpi(alleyB, mainB, 4000, '시트');
  assert.equal(r.total_m, 4000); // 메인 칸(350) 더하지 않음
  assert.equal(r.done_m, 0); // 119차: 골목길 진행중은 안 셈
});

// R27 §5: 메시·null이면 메인 칸을 더한다(메시 total_m은 골목 등급 기준이라 메인 칸이 안 들어 있음).
test('combined_kpi_mesh_or_null_src_adds_main_cells', () => {
  const alleyB = [{ bid: 'ZD_001', length_m: 1000, done_m: 500, status: '진행중' }];
  const mainB = [{ bid: 'M-1', length_m: 350, done_m: 350, status: '완료' }];
  const mesh = combinedKpi(alleyB, mainB, 4000, '메시');
  assert.equal(mesh.total_m, 4350);
  assert.equal(mesh.done_m, 350); // 메인 완료 350 + 골목 진행중 0(119차)
  const none = combinedKpi(alleyB, mainB, null, null);
  assert.equal(none.total_m, 1350); // cityTotalM 없음 → 바운더리 합(1000) + 메인(350)
});

test('kpi_uses_city_total_when_set', () => {
  const boundaries = [
    { bid: 'B1', length_m: 1000, done_m: 1000, status: '완료' },
    { bid: 'B2', length_m: 1000, done_m: 500, status: '진행중' },
  ];
  const result = kpi(boundaries, 10000); // 도시 총 연장(시트/메시)이 바운더리 합보다 큼
  assert.equal(result.total_m, 10000); // cityTotalM을 그대로 씀
  assert.equal(result.done_m, 1000); // done_m은 바운더리 기준 그대로(영향 없음), 골목 진행중 0(119차)
  assert.ok(Math.abs(result.pct - 10) < 1e-9);
});

test('overview_totals_sum_cities_and_cap', () => {
  const rows = [
    { total_m: 7000, done_m: 2500, counts: { 진행예정: 1, 진행중: 3, 완료: 1 } },
    { total_m: 900, done_m: 600, counts: { 진행예정: 1, 진행중: 0, 완료: 1 } },
    { total_m: 0, done_m: 0, counts: { 진행예정: 0, 진행중: 0, 완료: 0 } },
  ];
  const t = overviewTotals(rows);
  assert.deepEqual([t.total_m, t.done_m, t.counts], [7900, 3100, { 진행예정: 2, 진행중: 3, 완료: 2 }]);
  assert.equal(pct(t.done_m, t.total_m), '39.2%');
  assert.equal(overviewTotals([]).pct, 0);
  assert.equal(overviewTotals([{ total_m: 10, done_m: 20, counts: {} }]).pct, 100);
});

// 49차 D(리뷰 I1·I2): 총 연장·조사 완료를 메인도로 / RK4 / 골목길로 — 큰 숫자(combinedKpi)와 같은 바운더리 규칙이라 세 부분 합 = 큰 숫자.
const bigOf = (dash) => {
  const main = dash.boundaries.filter((b) => b.kind === 'main');
  const alley = dash.boundaries.filter((b) => b.kind !== 'main');
  return combinedKpi(alley, main, dash.total_m ?? null, dash.total_src ?? null);
};
const cents = (t) => Math.round(Number(t.replace(/,/g, '')) * 100);
const sumShown = (shown) => cents(shown.main_m) + (shown.rk4_m == null ? 0 : cents(shown.rk4_m)) + cents(shown.alley_m);

test('kpi_split_completed_alley_counts_full_length_and_sums_to_big', () => {
  const dash = { total_m: null, total_src: '메시', rk4_ready: true, boundaries: [
    { kind: 'alley', status: '완료', length_m: 1000, done_m: 700, done_rk4_m: 200, rk4_total_m: 300 }, // 사람 완료 — 연장 전부
    { kind: 'alley', status: '진행중', length_m: 2000, done_m: 900.004, done_rk4_m: 300.333, rk4_total_m: 500 },
    { kind: 'main', status: '완료', length_m: 1500.555, done_m: 0 },
    { kind: 'main', status: '진행중', length_m: 1000, done_m: 1200, done_rk4_m: 0, rk4_total_m: 0 }, // done > length → length까지
  ] };
  const s = kpiSplit(dash);
  assert.equal(s.mode, 'ok');
  const r3 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
  assert.deepEqual(r3(s.done), { main_m: 2500.555, rk4_m: 300, alley_m: 700 }); // 완료 1000 = RK4 300 + 골목 700, 골목 진행중 0(119차)
  assert.deepEqual(r3(s.total), { main_m: 2500.555, rk4_m: 800, alley_m: 2200 });
  const big = bigOf(dash);
  for (const k of ['done', 'total']) {
    assert.equal(sumShown(splitKm(s[k])), cents(km(k === 'done' ? big.done_m : big.total_m)), k); // 소수 둘째 자리까지 합이 맞게
  }
});

test('kpi_split_in_progress_uses_done_values', () => {
  const dash = { rk4_ready: true, boundaries: [{ kind: 'alley', status: '진행예정', length_m: 1000, done_m: 150, done_rk4_m: 150, rk4_total_m: 400 }] };
  const s = kpiSplit(dash);
  assert.deepEqual(s.done, { main_m: 0, rk4_m: 0, alley_m: 0 }); // 119차: 골목길 미완료는 RK4 센 것도 안 셈
  assert.equal(sumShown(splitKm(s.done)), cents(km(bigOf(dash).done_m)));
});

test('kpi_split_city_total_modes_still_split_by_boundaries', () => {
  const b = [{ kind: 'alley', status: '완료', length_m: 1000, done_m: 600, done_rk4_m: 0, rk4_total_m: 300 }];
  for (const [src, tm] of [['시트', 9000], ['메시', 9000]]) { // 시트 총 연장 · 메시 + 도시 총 연장
    const s = kpiSplit({ boundaries: b, total_src: src, total_m: tm, rk4_ready: true });
    assert.deepEqual([s.mode, s.cityTotal], ['ok', true], src);
    assert.deepEqual(s.total, { main_m: 0, rk4_m: 300, alley_m: 700 }); // 바운더리 합(완료 = 연장 전부)
    assert.deepEqual(s.done, { main_m: 0, rk4_m: 300, alley_m: 700 });
  }
  assert.equal(kpiSplit({ boundaries: b, total_src: null, total_m: null, rk4_ready: true }).cityTotal, false);
  assert.deepEqual(kpiSplit({ boundaries: [], total_src: '시트', total_m: 1 }), { mode: 'empty', cityTotal: true }); // 구분 없음
});

test('kpi_split_pending_vs_not_computable', () => {
  const b = [
    { kind: 'alley', status: '진행중', length_m: 2000, done_m: 900, done_rk4_m: 300, rk4_total_m: 500 },
    { kind: 'alley', status: '완료', length_m: 1000, done_m: 600, done_rk4_m: 100, rk4_total_m: null },
  ];
  const p = kpiSplit({ boundaries: b, rk4_ready: true }); // 한 바운더리 RK4 모름 → 아는 것만 부분 합(51차)
  assert.deepEqual([p.mode, p.missing], ['pending', 1]);
  assert.deepEqual(p.total, { main_m: 0, rk4_m: 500, alley_m: 2500 });
  const none = kpiSplit({ boundaries: b.map((x) => ({ ...x, rk4_total_m: null })), rk4_ready: true }); // 하나도 모름 → null
  assert.deepEqual([none.mode, none.missing, none.total.rk4_m, none.total.alley_m], ['pending', 2, null, 3000]);
  assert.deepEqual(p.done, { main_m: 0, rk4_m: 100, alley_m: 900 }); // 완료인데 RK4 총 연장 null → 센 RK4로, 합은 연장 전부(진행중은 0, 119차)
  const n = kpiSplit({ boundaries: b, rk4_ready: false }); // 시트 전용·도로망 없음 — 영원히 null
  assert.equal(n.mode, 'none');
  assert.deepEqual([n.total.rk4_m, n.total.alley_m, n.done.rk4_m, n.done.alley_m], [null, 3000, null, 1000]);
  assert.equal(kpiSplit({ boundaries: [] }).mode, 'empty');
  // 부동소수점 잡음으로 골목길이 음수가 되지 않게
  assert.equal(kpiSplit({ boundaries: [{ kind: 'alley', status: '진행중', length_m: 0.3, done_m: 0.1 + 0.2, done_rk4_m: 0.3, rk4_total_m: 0.30000000000000004 }] }).total.alley_m, 0);
});

test('kpi_split_overview_sums_cities_and_counts_left_out', () => {
  const ok = { total_src: '메시', has_city_total: false, rk4_ready: true, boundaries: [{ kind: 'alley', status: '완료', length_m: 1000, done_m: 1000, done_rk4_m: 0, rk4_total_m: 200 }] };
  const sheet = { total_src: '시트', has_city_total: true, rk4_ready: false, boundaries: [{ kind: 'alley', status: '완료', length_m: 50, done_m: 50 }] };
  const noNet = { total_src: null, has_city_total: false, rk4_ready: false, boundaries: [{ kind: 'alley', status: '진행중', length_m: 70, done_m: 7 }] };
  const s = kpiSplitOverview([ok, sheet, noNet]);
  assert.deepEqual([s.mode, s.left, s.cityTotal], ['ok', 2, false]); // 도로망 없는 두 도시만 빠짐
  assert.deepEqual(s.total, { main_m: 0, rk4_m: 200, alley_m: 800 });
  assert.deepEqual(s.done, { main_m: 0, rk4_m: 200, alley_m: 800 });
  assert.equal(kpiSplitOverview([sheet]).mode, 'empty');
  const sheetReady = { ...sheet, rk4_ready: true, boundaries: [{ kind: 'alley', status: '완료', length_m: 50, done_m: 50, rk4_total_m: 10 }] };
  const t = kpiSplitOverview([ok, sheetReady]);
  assert.deepEqual([t.left, t.cityTotal, t.total.rk4_m, t.total.alley_m], [0, true, 210, 840]); // 시트 도시도 바운더리 합으로 넣고 '바운더리 합 기준'
  const pend = { ...ok, boundaries: [{ ...ok.boundaries[0], rk4_total_m: null }] };
  const p = kpiSplitOverview([ok, pend]);
  assert.deepEqual([p.mode, p.total.rk4_m, p.total.alley_m, p.missing], ['pending', 200, 1800, 1]); // 아는 도시만 부분 합
  assert.equal(kpiSplitOverview([pend]).total.rk4_m, null);
});

test('split_km_last_part_absorbs_rounding', () => {
  const shown = splitKm({ main_m: 1004.9, rk4_m: 1004.9, alley_m: 1004.9 }); // 각 1.00 → 합 3.00이지만 큰 숫자는 3.01
  assert.equal(sumShown(shown), cents(km(3014.7)));
  assert.equal(splitKm({ main_m: 0, rk4_m: null, alley_m: 1234 }).rk4_m, null);
});

// 51차: RK4 = rk4_length_m(연장과 같은 출처) ?? rk4_total_m. 완료 바운더리 조사 완료 RK4도 같은 숫자(보정 1), 진행 중은 엔진 done_rk4_m.
test('kpi_split_rk4_length_first_then_engine', () => {
  const dash = { rk4_ready: true, boundaries: [
    { kind: 'alley', status: '완료', length_m: 1000, done_m: 1000, done_rk4_m: 120, rk4_length_m: 250, rk4_total_m: 300 }, // txt 250 ≠ 엔진 300
    { kind: 'alley', status: '진행중', length_m: 2000, done_m: 500, done_rk4_m: 80, rk4_length_m: 400, rk4_total_m: 900 },
    { kind: 'alley', status: '진행예정', length_m: 500, done_m: 0, rk4_length_m: null, rk4_total_m: 50 }, // SUM_LEN 출처 → 엔진 값
    { kind: 'alley', status: '진행예정', length_m: 300, done_m: 0, rk4_length_m: 0, rk4_total_m: 100 }, // 0도 값(txt에 RK4 없음)
    { kind: 'main', status: '완료', length_m: 700, done_m: 700, rk4_length_m: 0 },
  ] };
  const s = kpiSplit(dash);
  assert.deepEqual([s.mode, s.missing], ['ok', 0]); // 모든 골목 RK4를 앎 → '(RK4 포함)' 없음
  assert.deepEqual(s.total, { main_m: 700, rk4_m: 250 + 400 + 50 + 0, alley_m: 750 + 1600 + 450 + 300 });
  assert.deepEqual(s.done, { main_m: 700, rk4_m: 250, alley_m: 750 }); // 완료 = rk4_length_m 250(엔진 300·센 120 아님), 진행중 0(119차)
  const big = bigOf(dash);
  for (const k of ['done', 'total']) assert.equal(sumShown(splitKm(s[k])), cents(km(k === 'done' ? big.done_m : big.total_m)), k);
  // 도로망이 없어도(rk4_ready false) txt·매칭으로 나눈 값이 있으면 나눈다
  const noNet = kpiSplit({ rk4_ready: false, boundaries: [{ kind: 'alley', status: '진행중', length_m: 100, done_m: 0, rk4_length_m: 30 }] });
  assert.deepEqual([noNet.mode, noNet.total.rk4_m, noNet.total.alley_m], ['ok', 30, 70]);
});

// 56차: SHP 속성 출처 골목 — RK4 = rk4_length_m, 골목 = alley_length_m 그대로(완료도 같게). 합이 전체와 다르면 attrOff로 센다.
test('kpi_split_attr_uses_given_parts', () => {
  const b = [
    { kind: 'alley', length_src: 'attr', status: '완료', length_m: 1000, done_m: 400, done_rk4_m: 50, rk4_length_m: 300, alley_length_m: 700, rk4_total_m: 999 },
    { kind: 'alley', length_src: 'attr', status: '진행중', length_m: 2000, done_m: 500, done_rk4_m: 100, rk4_length_m: 400, alley_length_m: 1500 }, // 1,900 ≠ 2,000
    { kind: 'alley', length_src: 'attr', status: '진행예정', length_m: 500, done_m: 0, rk4_length_m: 100, alley_length_m: null }, // 골목 없음 → 500 − 100
    { kind: 'alley', length_src: 'txt', status: '진행예정', length_m: 800, done_m: 0, rk4_length_m: 100, alley_length_m: 9999 }, // attr 아니면 무시
  ];
  const s = kpiSplit({ boundaries: b, rk4_ready: true });
  assert.deepEqual([s.mode, s.attrOff], ['ok', 1]);
  assert.deepEqual(s.total, { main_m: 0, rk4_m: 900, alley_m: 700 + 1500 + 400 + 700 });
  assert.deepEqual(s.done, { main_m: 0, rk4_m: 300, alley_m: 700 }); // 완료 = 속성 값, 진행 중 = 0(119차)
  assert.equal(kpiSplit({ boundaries: b.slice(0, 1), rk4_ready: true }).attrOff, 0);
  assert.equal(kpiSplitOverview([{ boundaries: b, rk4_ready: true }]).attrOff, 1);
});

// 56차 리뷰 M2: 속성 골목만 있고 RK4 칸은 안 고름 → RK4 = 전체 − 골목(엔진 rk4_total_m 안 씀), 안 맞음으로 세지 않음.
test('kpi_split_attr_alley_only_derives_rk4', () => {
  const s = kpiSplit({ rk4_ready: true, boundaries: [
    { kind: 'alley', length_src: 'attr', status: '진행예정', length_m: 1000, done_m: 0, rk4_length_m: null, alley_length_m: 800, rk4_total_m: 50 }] });
  assert.deepEqual([s.mode, s.attrOff, s.missing], ['ok', 0, 0]);
  assert.deepEqual(s.total, { main_m: 0, rk4_m: 200, alley_m: 800 });
});

test('b102_field_boundary_city_done_rk4_only', async () => {
  const { doneOf } = await import('./reassign.js');
  const rows = [
    { bid: 'A1', kind: 'alley', status: '진행중', length_m: 1000, done_m: 300, done_rk4_m: 0, rk4_length_m: 100 },
    { bid: 'F1', kind: 'alley', status: '진행중', length_m: 2000, done_m: 1500, done_rk4_m: 200, rk4_length_m: 400, assignee_field: true },
  ];
  assert.equal(kpi(rows, null).done_m, 0); // 119차: 골목길 미완료는 도시·조사자 모두 0
  const s = kpiSplit({ boundaries: rows, rk4_ready: true });
  assert.deepEqual([s.done.rk4_m, s.done.alley_m], [0, 0]);
  assert.equal(doneOf(rows[1]), 0);
  assert.equal(kpi([{ ...rows[1], status: '완료' }], null).done_m, 2000);
  const mainF = { ...rows[1], kind: 'main' }; // 메인도로는 102차 규칙 그대로: 도시 = RK4 몫, 조사자 = 전부
  assert.equal(kpi([mainF], null).done_m, 200);
  assert.equal(doneOf(mainF), 1500);
});

// 119차(「시트는 단순 완료처리된 연장을 계산하거든 … 골목길은 그러기로 한 거 아니야??」): 골목길 = 완료 연장만, 메인도로 = 부분 완료 그대로.
test('b119_alley_done_completed_only_main_unchanged', async () => {
  const { cityDoneOf } = await import('./format.js');
  const a = (status, extra = {}) => ({ kind: 'alley', status, length_m: 1000, done_m: 600, done_rk4_m: 200, ...extra });
  assert.deepEqual([a('완료'), a('진행중'), a('진행예정'), a('진행중', { assignee_field: true }), a('진행중', { kind: undefined })].map(cityDoneOf),
    [1000, 0, 0, 0, 0]); // kind 없음 = 골목
  const m = (status, extra = {}) => ({ kind: 'main', status, length_m: 1000, done_m: 600, done_rk4_m: 200, ...extra });
  assert.deepEqual([m('완료'), m('진행중'), m('진행예정'), m('진행중', { done_m: 1500 }), m('진행중', { assignee_field: true })].map(cityDoneOf),
    [1000, 600, 600, 1000, 200]);
  const r = combinedKpi([a('완료'), a('진행중')], [m('진행중')], null, null);
  assert.deepEqual([r.alley.done_m, r.main.done_m, r.done_m], [1000, 600, 1600]);
});

// 119차-2(「RK4는 따로 보여 주기」): RK4 조사 연장 — 완료 전에 센 RK4까지, 완료 연장·진행률(큰 숫자·3구분)에는 안 더한다.
test('b119_rk4_survey_separate_from_done', async () => {
  const { rk4SurveyOf } = await import('./format.js');
  const { surveyorProgress } = await import('./reassign.js');
  const rows = [
    { bid: 'A1', kind: 'alley', status: '진행중', length_m: 1000, done_m: 600, done_rk4_m: 150, assignee: '가' },
    { bid: 'F1', kind: 'alley', status: '진행예정', length_m: 500, done_m: 0, done_rk4_m: 900, assignee: '가', assignee_field: true }, // 연장까지
    { bid: 'C1', kind: 'alley', status: '완료', length_m: 800, done_m: 800, done_rk4_m: 50, rk4_length_m: 300, assignee: '나' },
    { bid: 'C2', kind: 'alley', status: '완료', length_m: 400, done_m: 400, done_rk4_m: 70, assignee: '나' }, // RK4 연장 모름 → 센 값
    { bid: 'T1', kind: 'alley', length_src: 'attr', status: '완료', length_m: 1000, rk4_length_m: null, alley_length_m: 900, assignee: '나' },
    { bid: 'M1', kind: 'main', status: '진행중', length_m: 700, done_m: 200, done_rk4_m: 100, assignee: '가' },
  ];
  assert.deepEqual(rows.map(rk4SurveyOf), [150, 500, 300, 70, 100, 0]);
  const s = kpiSplit({ boundaries: rows, rk4_ready: true });
  assert.equal(s.rk4_survey_m, 150 + 500 + 300 + 70 + 100);
  assert.equal(s.done.rk4_m, 300 + 70 + 100); // 3구분 완료 RK4 = 완료 바운더리만(합 = 완료 연장)
  assert.equal(kpi(rows, null).done_m, 800 + 400 + 1000 + 200); // 완료 연장은 그대로
  assert.equal(kpiSplitOverview([{ boundaries: rows, rk4_ready: true }, { boundaries: rows, rk4_ready: true }]).rk4_survey_m, 2 * 1120);
  assert.equal(kpiSplit({ boundaries: [{ kind: 'alley', status: '진행중', length_m: 10, done_rk4_m: 5 }], rk4_ready: false }).rk4_survey_m, null); // 못 나누는 도시
  const p = Object.fromEntries(surveyorProgress({ boundaries: rows }).rows.map((r) => [r.name, [r.done_m, r.rk4_m]]));
  assert.deepEqual(p, { 가: [200, 650], 나: [2200, 470] });
});
