import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weeklyPlan, dailyPlan, weeklyRows, dailyRows, toCsv, planFileName } from './plan.js';
import { km, kmPlain } from './format.js';
import { parseCsv } from './csv.js';
import { assignByWeeks } from './assignweeks.js';
import { planOf } from '../ui/assign.js';

const dash = (lens) => ({ boundaries: Object.entries(lens).map(([bid, length_m]) => ({ bid, length_m })) });

test('b48_weekly_plan_rows_totals_and_missing_bid', () => {
  const run = { kind: 'alley', weeks: [
    { week: 1, start: '2026-12-01', end: '2026-12-05', people: [
      { name: 'A', carry_m: 0, dates: ['2026-12-01', '2026-12-02'], bids: ['B1', 'B2'] },
      { name: 'B', carry_m: 0, dates: ['2026-12-01'], bids: ['B3', 'GONE'] }, // 지운 bid는 건너뜀
    ] },
  ] };
  const p = weeklyPlan(run, dash({ B1: 1234, B2: 1000, B3: 500 }));
  assert.deepEqual(p.weeks[0].rows, [
    { name: 'A', days: 2, bids: ['B1', 'B2'], count: 2, m: 2234 },
    { name: 'B', days: 1, bids: ['B3'], count: 1, m: 500 },
  ]);
  assert.deepEqual(p.weeks[0].total, { days: 3, count: 3, m: 2734 });
  assert.deepEqual(weeklyRows([p]).at(-1), ['골목길', '1주차', '2026-12-01~2026-12-05', '합계', '3일', '', '3', '2.73']);
  assert.equal(weeklyPlan({ kind: 'alley' }, dash({})), null); // 48차 전 run(weeks 없음)
  assert.equal(dailyPlan(null, dash({})), null);
});

test('b48_daily_split_fills_days_in_sweep_order_and_big_boundary_continues', () => {
  // 4일, 짐 4000 → 하루 1000. B1·B2(시작 0·500) → 1일, B3(2500, 시작 1000) → 2일, 3일은 B3이 덮어 "B3 이어서"(93차), B4(시작 3500) → 4일.
  const run = { kind: 'alley', weeks: [{ week: 1, start: '2026-12-01', end: '2026-12-05', people: [
    { name: 'A', carry_m: 0, dates: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'], bids: ['B1', 'B2', 'B3', 'B4'] },
  ] }] };
  const d = dailyPlan(run, dash({ B1: 500, B2: 500, B3: 2500, B4: 500 }));
  assert.deepEqual(d.rows.map((r) => [r.day, r.bids.join('+'), r.m, r.note]), [
    ['2026-12-01', 'B1+B2', 1000, ''],
    ['2026-12-02', 'B3', 2500, ''],
    ['2026-12-03', 'B3', 0, '이어서'],
    ['2026-12-04', 'B4', 500, ''],
  ]);
  // 한 바운더리가 한 주 짐 전부보다 커도 첫날 하나 — 나머지 날은 이어서
  const big = dailyPlan({ kind: 'main', weeks: [{ week: 1, start: '2026-12-01', end: '2026-12-03', people: [
    { name: 'A', carry_m: 0, dates: ['2026-12-01', '2026-12-02', '2026-12-03'], bids: ['X'] }] }] }, dash({ X: 9000 }));
  assert.deepEqual(big.rows.map((r) => [r.bids.join(), r.count, r.note]), [['X', 1, ''], ['X', 0, '이어서'], ['X', 0, '이어서']]);
  // 93차 CSV 행: 바운더리 칸 = 앞 구역 이름, 개수·km 0, 비고 '이어서'
  assert.deepEqual(dailyRows([big]).map((r) => [r[4], r[5], r[6], r[7]]), [['X', '1', '9.00', ''], ['X', '0', '0.00', '이어서'], ['X', '0', '0.00', '이어서']]);
});

test('b48_daily_carry_first_then_boundaries', () => {
  // 이월 1500 + 새 1500 = 3000, 3일 → 하루 1000: 1일 이월, 2일 이월(500)+B1 시작 1500 → 2일, B2 시작 2000 → 3일
  const run = { kind: 'alley', weeks: [{ week: 1, start: '2026-12-01', end: '2026-12-05', people: [
    { name: 'A', carry_m: 1500, dates: ['2026-12-01', '2026-12-02', '2026-12-03'], bids: ['B1', 'B2'] }] }] };
  const d = dailyPlan(run, dash({ B1: 500, B2: 1000 }));
  assert.deepEqual(d.rows.map((r) => [r.day, r.bids.join('+'), r.note]), [
    ['2026-12-01', '', '이월 이어서'],
    ['2026-12-02', 'B1', ''],
    ['2026-12-03', 'B2', ''],
  ]);
});

test('b48_plan_from_real_assignment_gap_person_and_holiday', () => {
  // 실제 배분 결과(assignByWeeks)로: A는 2주차 빔(구간 둘), 12/3(목)은 지정 휴무일 → 날 행 없음
  const units = Array.from({ length: 10 }, (_, i) => ({ bid: `U${i}`, length_m: 1000, polygon: [[[i * 0.001, 0], [i * 0.001 + 0.001, 0], [i * 0.001 + 0.001, 0.001], [i * 0.001, 0.001]]] }));
  const people = [
    { name: 'A', ranges: [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-15', to: '2026-12-19' }], blocked_days: ['2026-12-03'] },
    { name: 'B', from: '2026-12-01', to: '2026-12-19', blocked_days: ['2026-12-03'] },
  ];
  const res = assignByWeeks(units, people, '2026-12-01', '2026-12-19');
  const run = { kind: 'alley', weeks: planOf(res) };
  const d = dash(Object.fromEntries(units.map((u) => [u.bid, u.length_m])));
  const daily = dailyPlan(run, d);
  assert.ok(!daily.rows.some((r) => r.day === '2026-12-03'));
  assert.ok(!daily.rows.some((r) => r.name === 'A' && r.week === 2));
  assert.equal(daily.rows.filter((r) => r.name === 'A').length, 9); // 4 + 5
  // 모든 bid가 정확히 한 번(93차 '이어서' 행은 앞 구역 이름만 — 개수 0이라 뺀다), 주차별과 일일의 합이 같다
  const wk = weeklyPlan(run, d);
  assert.deepEqual(daily.rows.filter((r) => r.count).flatMap((r) => r.bids).sort(), units.map((u) => u.bid).sort());
  assert.ok(daily.rows.filter((r) => !r.count).every((r) => r.note === '이어서' && r.bids.length === 1 && r.m === 0));
  assert.equal(wk.weeks.reduce((s, w) => s + w.total.m, 0), daily.rows.reduce((s, r) => s + r.m, 0));
  assert.deepEqual(wk.weeks.map((w) => w.rows.map((r) => r.name).join('')), ['AB', 'B', 'AB']);
});

test('b48_daily_rows_merge_kinds_by_day', () => {
  const mk = (kind, name, day, bid) => ({ kind, weeks: [{ week: 1, start: day, end: day, people: [{ name, carry_m: 0, dates: [day], bids: [bid] }] }] });
  const d = dash({ A1: 100, M1: 200 });
  const rows = dailyRows([dailyPlan(mk('alley', '갑', '2026-12-02', 'A1'), d), dailyPlan(mk('main', '갑', '2026-12-01', 'M1'), d)]);
  assert.deepEqual(rows, [
    ['메인도로', '2026-12-01', '1주차', '갑', 'M1', '1', '0.20', ''],
    ['골목길', '2026-12-02', '1주차', '갑', 'A1', '1', '0.10', ''],
  ]);
});

test('b48_csv_bom_crlf_and_escaping', () => {
  const csv = toCsv([['종류', '바운더리'], ['골목길', 'a,b'], ['x', 'say "hi"'], ['y', 'two\nlines']]);
  assert.ok(csv.startsWith('﻿종류,바운더리\r\n'));
  assert.ok(csv.includes('골목길,"a,b"\r\n'));
  assert.ok(csv.includes('x,"say ""hi"""\r\n'));
  assert.deepEqual(parseCsv(csv), [['종류', '바운더리'], ['골목길', 'a,b'], ['x', 'say "hi"'], ['y', 'two\nlines']]);
  assert.equal(planFileName('리야드', 'weekly', '2026-11-08'), '리야드_주차별계획_20261108.csv');
  assert.equal(planFileName('a/b', 'daily', '2026-11-08'), 'a_b_일일계획_20261108.csv');
  // 화면은 공유 km()(쉼표), CSV는 쉼표 없는 같은 반올림
  assert.equal(kmPlain(1234.5), '1.23');
  assert.equal(kmPlain(17670425), '17670.43');
  assert.equal(km(17670425), '17,670.43');
  const big = { kind: 'alley', weeks: [{ week: 1, start: '2026-12-01', end: '2026-12-01', people: [{ name: 'A', carry_m: 0, dates: ['2026-12-01'], bids: ['B'] }] }] };
  const d = { boundaries: [{ bid: 'B', length_m: 1234567 }] };
  assert.equal(weeklyRows([weeklyPlan(big, d)], km)[0][7], '1,234.57');
  assert.equal(weeklyRows([weeklyPlan(big, d)])[0][7], '1234.57');
  assert.equal(dailyRows([dailyPlan(big, d)], km)[0][6], '1,234.57');
});
