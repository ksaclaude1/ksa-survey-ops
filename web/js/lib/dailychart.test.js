import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chartRange, unionPeriod, chartSeries, targetPerDay, yTicks, labelStep, tipText, totalsOf, endLabel, hasPlan, chartMax, planTip, cumulativeSeries, cumulativePct, pctMax, pctTicks, cumulativeTip } from './dailychart.js';

const H = { weekly: [0, 1], dates: [{ day: '2026-11-11', note: '국경일' }] };

test('chartRange: 조사기간이 있으면 그대로, 없으면 오늘까지 30일', () => {
  assert.deepEqual(chartRange({ period_from: '2026-11-01', period_to: '2026-11-30' }, '2026-11-10'), { from: '2026-11-01', to: '2026-11-30', period: true });
  assert.deepEqual(chartRange({ period_from: null, period_to: null }, '2026-11-10'), { from: '2026-10-12', to: '2026-11-10', period: false });
  assert.deepEqual(chartRange({ period_from: '2026-11-01', period_to: null }, '2026-11-10').period, false);
  // 366일보다 긴 기간은 끝에서 366일만(서버 상한)
  assert.deepEqual(chartRange({ period_from: '2025-01-01', period_to: '2026-12-31' }, '2026-11-10'), { from: '2025-12-31', to: '2026-12-31', period: true });
});

test('unionPeriod: 기간 있는 도시들의 처음~끝, 하나도 없으면 null', () => {
  assert.deepEqual(unionPeriod([{ period_from: '2026-11-05', period_to: '2026-11-20' }, { period_from: '2026-10-20', period_to: '2026-11-15' }, { period_from: null, period_to: null }]),
    { period_from: '2026-10-20', period_to: '2026-11-20' });
  assert.deepEqual(unionPeriod([{ period_from: null, period_to: null }]), { period_from: null, period_to: null });
});

test('chartSeries: 기간 모든 날 · 휴무 · 오늘 · 미래는 빈 칸 · 옛 줄은 구분 없음', () => {
  const totals = [
    { day: '2026-11-09', main_m: 380, rk4_m: 1770, alley_m: 2190, done_m: 4340 },
    { day: '2026-11-10', main_m: 0, rk4_m: 0, alley_m: 0, done_m: 1234 },
    { day: '2026-11-12', main_m: 1, rk4_m: 0, alley_m: 0, done_m: 1 }, // 미래 줄은 무시
  ];
  const s = chartSeries({ from: '2026-11-08', to: '2026-11-12', today: '2026-11-10', holidays: H, totals });
  assert.deepEqual(s.map((p) => p.day), ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']);
  assert.deepEqual(s.map((p) => p.m), [0, 4340, 1234, null, null]);
  assert.deepEqual(s.map((p) => p.off), [true, true, false, true, false]);
  assert.equal(s[3].note, '국경일');
  assert.deepEqual(s.map((p) => p.today), [false, false, true, false, false]);
  assert.deepEqual(s.map((p) => p.future), [false, false, false, true, true]);
  assert.equal(s[2].other_m, 1234);
  assert.equal(s[1].other_m, 0);
});

test('targetPerDay: 총 연장 ÷ 기간 근무일(휴무 빼고) — 기간 없거나 근무일 0이면 null', () => {
  const s = chartSeries({ from: '2026-11-08', to: '2026-11-14', today: '2026-11-10', holidays: H, totals: [] });
  assert.equal(targetPerDay(16000, s, true), 4000); // 10·12·13·14 = 4일
  assert.equal(targetPerDay(16000, s, false), null);
  assert.equal(targetPerDay(0, s, true), null);
  assert.equal(targetPerDay(16000, s.slice(0, 2), true), null); // 일·월만
});

test('yTicks: 0부터 1·2·5 간격, 최대를 덮는다', () => {
  assert.deepEqual(yTicks(4.34), [0, 2, 4, 6]);
  assert.deepEqual(yTicks(0), [0, 1]);
  assert.deepEqual(yTicks(18), [0, 5, 10, 15, 20]);
  assert.deepEqual(yTicks(0.3), [0, 0.1, 0.2, 0.3]);
});

test('labelStep: 날짜 글자가 겹치지 않게 솎는다', () => {
  assert.equal(labelStep(10, 400), 1);
  assert.equal(labelStep(30, 400), 3);
  assert.equal(labelStep(366, 600), 25);
  assert.equal(labelStep(0, 400), 1);
});

test('tipText: 날짜 · km 2자리 (메인 · RK4 · 골목), 옛 줄·휴무·미래', () => {
  const s = chartSeries({ from: '2026-11-08', to: '2026-11-12', today: '2026-11-10', holidays: H, totals: [
    { day: '2026-11-09', main_m: 380, rk4_m: 1770, alley_m: 2190, done_m: 4340 },
    { day: '2026-11-10', main_m: 0, rk4_m: 0, alley_m: 0, done_m: 1234 },
  ] });
  assert.equal(tipText(s[1]), '11/09 · 4.34 km (메인 0.38 · RK4 1.77 · 골목 2.19) · 휴무');
  assert.equal(tipText(s[2]), '11/10 · 1.23 km (구분 없음)');
  assert.equal(tipText(s[0]), '11/08 · 0.00 km · 휴무');
  assert.equal(tipText(s[3]), '11/11 · 예정 · 휴무 국경일');
  const mixed = chartSeries({ from: '2026-11-10', to: '2026-11-10', today: '2026-11-10', holidays: H, totals: [{ day: '2026-11-10', main_m: 1000, rk4_m: 0, alley_m: 0, done_m: 1500 }] });
  assert.equal(tipText(mixed[0]), '11/10 · 1.50 km (메인 1.00 · RK4 0.00 · 골목 0.00 · 구분 없음 0.50)');
});

test('70차 totalsOf: 65차 배열도, 새 {days, end_cities}도 읽는다', () => {
  const d = [{ day: '2026-11-09', main_m: 0, rk4_m: 0, alley_m: 0, done_m: 5 }];
  assert.deepEqual(totalsOf(d), { days: d, end_cities: [] });
  assert.deepEqual(totalsOf({ days: d, end_cities: ['리야드 1차'] }), { days: d, end_cities: ['리야드 1차'] });
  assert.deepEqual(totalsOf(null), { days: [], end_cities: [] });
});

test('70차 endLabel: 도시 탭은 완료일 기준, [전체]는 곳 수 · 없으면 null', () => {
  assert.equal(endLabel([], false), null);
  assert.equal(endLabel(['리야드 1차'], false).text, '완료일 기준');
  const all = endLabel(['리야드 1차', '리야드 2차'], true);
  assert.equal(all.text, '완료일 기준 2곳');
  assert.ok(all.title.startsWith('리야드 1차 · 리야드 2차'));
});

test('71차 chartSeries plans: 계획은 기간 끝까지(미래도), 실제는 오늘까지 · 같은 y · 계획 툴팁', () => {
  const totals = [{ day: '2026-11-09', main_m: 0, rk4_m: 0, alley_m: 0, done_m: 2500 }];
  const plans = [{ day: '2026-11-09', plan_m: 3000 }, { day: '2026-11-12', plan_m: 6000 }, { day: '2026-12-01', plan_m: 9e9 }]; // 범위 밖은 안 본다
  const s = chartSeries({ from: '2026-11-08', to: '2026-11-12', today: '2026-11-10', holidays: H, totals, plans });
  assert.deepEqual(s.map((p) => p.plan_m), [0, 3000, 0, 0, 6000]);
  assert.deepEqual(s.map((p) => p.m), [0, 2500, 0, null, null]);
  assert.equal(hasPlan(s), true);
  assert.equal(chartMax(s, null), 6);
  assert.equal(planTip(s[4]), '11/12 · 계획 6.00 km');
  assert.equal(planTip(s[3]), '11/11 · 계획 0.00 km · 휴무 국경일');
  const none = chartSeries({ from: '2026-11-08', to: '2026-11-12', today: '2026-11-10', holidays: H, totals, plans: [] });
  assert.equal(hasPlan(none), false);
  assert.equal(chartMax(none, 4000), 4);
  assert.equal(chartSeries({ from: '2026-11-08', to: '2026-11-08', today: '2026-11-10', holidays: H, totals }).at(0).plan_m, null);
});

// 80차: 계획 대비 누적 — 누적 계획(메인·골목 따로 / 나누지 않으면 합) · 누적 조사(오늘까지, 골목 = RK4 + 골목) · y 최대 · 툴팁
test('cumulativeSeries: 나눈 계획 누적 · 조사 누적은 오늘까지 · RK4는 메인 몫(164차)', () => {
  const totals = [
    { day: '2026-11-17', main_m: 1000, rk4_m: 500, alley_m: 2000, done_m: 3500 },
    { day: '2026-11-18', main_m: null, rk4_m: null, alley_m: null, done_m: 800 }, // 나뉘지 않은 옛 줄
  ];
  const plans = [
    { day: '2026-11-17', plan_m: 850000, main_m: 0, alley_m: 850000 },
    { day: '2026-11-19', plan_m: 925000, main_m: 500000, alley_m: 425000 },
  ];
  const series = chartSeries({ from: '2026-11-17', to: '2026-11-19', today: '2026-11-18', holidays: [], totals, plans });
  const { points, split } = cumulativeSeries(series);
  assert.equal(split, true);
  assert.deepEqual(points.map((c) => c.plan), [
    { total: 850000, main: 0, alley: 850000 },
    { total: 850000, main: 0, alley: 850000 },
    { total: 1775000, main: 500000, alley: 1275000 },
  ]);
  assert.deepEqual(points[0].done, { main: 1500, alley: 2000, other: 0, total: 3500 });
  assert.deepEqual(points[1].done, { main: 1500, alley: 2000, other: 800, total: 4300 });
  assert.equal(points[2].done, null, '미래 = 조사 없음');
  // 83차 %: 100 = 계획 끝(메인 500 km · 골목 1,275 km) — 선 둘 다 마지막 날 100
  const pc = cumulativePct({ points, split });
  assert.deepEqual(pc.base, { main: 500000, alley: 1275000, total: 0 });
  assert.deepEqual([pc.points[2].plan.main, pc.points[2].plan.alley], [100, 100]);
  assert.equal(Math.round(pc.points[1].plan.alley * 10) / 10, 66.7);
  assert.equal(pc.points[0].done.main, 0.3); // 1.5 km ÷ 500 km
  assert.equal(pc.points[2].done, null);
  assert.equal(pctMax(pc), 100);
  const tip = cumulativeTip(series[1], points[1], pc.points[1], split);
  assert.equal(tip, '11/18 · 계획 메인 0% (0.00 km) · 골목 66.7% (850.00 km) · 조사 메인 0.3% (1.50 km) · 골목 0.2% (2.00 km) · 구분 없음 0.80 km');
  assert.ok(!cumulativeTip(series[2], points[2], pc.points[2], split).includes('조사'), '미래는 계획만');
});

test('cumulativeSeries: 71차처럼 나누지 않은 계획 → 선 하나(합)', () => {
  const series = chartSeries({ from: '2026-11-17', to: '2026-11-18', today: '2026-11-18', holidays: [], totals: [], plans: [{ day: '2026-11-17', plan_m: 3000 }, { day: '2026-11-18', plan_m: 2000 }] });
  const r = cumulativeSeries(series);
  assert.equal(r.split, false);
  assert.deepEqual(r.points.map((c) => c.plan.total), [3000, 5000]);
  const pc = cumulativePct(r);
  assert.deepEqual(pc.points.map((c) => c.plan.total), [60, 100]);
  assert.equal(pc.points[0].plan.main, null, '나누지 않은 계획 = 메인·골목 없음');
  assert.equal(pctMax(pc), 100);
  assert.equal(cumulativeTip(series[1], r.points[1], pc.points[1], false), '11/18 · 계획 100% (5.00 km) · 조사 0% (0.00 km)');
});

test('83차 pctMax: 계획보다 앞선 조사는 100% 넘게 그린다', () => {
  const pc = { points: [{ plan: { main: 50, alley: 40, total: null }, done: { main: 130, alley: 20, total: null } }] };
  assert.equal(pctMax(pc), 130);
});

test('84차 pctTicks: 10%마다 0부터 최대를 덮는 데까지', () => {
  assert.deepEqual(pctTicks(100), [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.deepEqual(pctTicks(123).slice(-2), [120, 130]);
  assert.deepEqual(pctTicks(0), [0, 10]);
});

test('84차 cumulativeSeries(alleyDone): 골목 = 완료일까지 끝난 골목 바운더리 연장 합(첫날 전 완료는 첫날에) · GPS 골목·구분 없음은 안 셈', () => {
  const totals = [{ day: '2026-11-17', main_m: 1000, rk4_m: 500, alley_m: 2000, done_m: 3800 }];
  const plans = [{ day: '2026-11-17', plan_m: 10, main_m: 5, alley_m: 5 }];
  const series = chartSeries({ from: '2026-11-17', to: '2026-11-19', today: '2026-11-18', holidays: [], totals, plans });
  const done = [{ end_date: '2026-11-10', length_m: 300 }, { end_date: '2026-11-18', length_m: 700 }, { end_date: '2026-11-19', length_m: 999 }];
  const { points } = cumulativeSeries(series, done);
  assert.deepEqual(points.map((c) => c.done && c.done.alley), [300, 1000, null]); // 11-19는 미래
  assert.deepEqual(points.map((c) => c.done && c.done.main), [1000, 1000, null]); // 메인은 그대로 일일 실적
  assert.equal(points[0].done.other, 0);
  assert.ok(cumulativeTip(series[1], points[1], cumulativePct({ points, split: true }).points[1], true, true).includes('(완료 바운더리)'));
});

test('164차 cumulativeSeries(alleyDone rk4_m): 완료 골목 바운더리의 RK4 몫은 메인 막대로, 나머지만 골목', () => {
  const totals = [{ day: '2026-11-17', main_m: 1000, rk4_m: 500, alley_m: 2000, done_m: 3500 }];
  const series = chartSeries({ from: '2026-11-17', to: '2026-11-18', today: '2026-11-18', holidays: [], totals, plans: [] });
  const done = [{ end_date: '2026-11-10', length_m: 300, rk4_m: 100 }, { end_date: '2026-11-18', length_m: 700, rk4_m: 900 }];
  const { points } = cumulativeSeries(series, done);
  assert.deepEqual(points.map((c) => c.done.alley), [200, 200]); // 700 중 RK4가 연장보다 크면 연장까지
  assert.deepEqual(points.map((c) => c.done.main), [1100, 1800]); // 메인 실적 1000 + RK4 100 → + 700
});

test('89차 cumulativeSeries(mainDone): 메인 = max(조사DB 실적 누적, 완료 메인 바운더리 합) — 완료일에 남은 연장이 한 번에', () => {
  const totals = [
    { day: '2026-11-17', main_m: 30000, rk4_m: 0, alley_m: 0, done_m: 30000 },
    { day: '2026-11-18', main_m: 30000, rk4_m: 0, alley_m: 0, done_m: 30000 },
    { day: '2026-11-19', main_m: 50000, rk4_m: 0, alley_m: 0, done_m: 50000 },
  ];
  const plans = [{ day: '2026-11-17', plan_m: 10, main_m: 5, alley_m: 5 }];
  const series = chartSeries({ from: '2026-11-17', to: '2026-11-20', today: '2026-11-19', holidays: [], totals, plans });
  // 100 km 바운더리가 11-18 완료 → 그날 60 → 100, 다음날 실적 누적 110이 더 크면 실적대로
  const { points } = cumulativeSeries(series, [], [{ end_date: '2026-11-18', length_m: 100000 }]);
  assert.deepEqual(points.map((c) => c.done && c.done.main), [30000, 100000, 110000, null]);
  assert.deepEqual(cumulativeSeries(series).points.map((c) => c.done && c.done.main), [30000, 60000, 110000, null], 'mainDone 없으면 실적만');
});
