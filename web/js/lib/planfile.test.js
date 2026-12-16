// 71차 계획표 파일 → 날마다 계획(m): 칸 짐작·날짜/수 읽기·km/m·기간 밖·가로 방향.
import test from 'node:test';
import assert from 'node:assert/strict';
import { guessColumns, dayOf, numOf, planFromRows, transpose, detectCumulative, planFromCumulative, sheetForCity } from './planfile.js';

test('guessColumns: 날짜/일자/date · 계획/연장/km/m · 단위', () => {
  assert.deepEqual(guessColumns(['No', '날짜', '조사자', '계획 연장(km)']), { date: 1, km: 3, unit: 'km' });
  assert.deepEqual(guessColumns(['일자', '계획(m)']), { date: 0, km: 1, unit: 'm' });
  assert.deepEqual(guessColumns(['Date', 'Plan']), { date: 0, km: -1, unit: 'km' });
  assert.deepEqual(guessColumns(['a', 'b']), { date: -1, km: -1, unit: 'km' });
});

test('dayOf·numOf: 엑셀 일련번호·글 날짜·20261110 · 쉼표·단위 붙은 수', () => {
  assert.equal(dayOf(46336), '2026-11-10'); // 엑셀 2026-11-10
  assert.equal(dayOf(46336.75), '2026-11-10');
  assert.equal(dayOf('2026/11/1'), '2026-11-01');
  assert.equal(dayOf('2026.11.10 (월)'), '2026-11-10');
  assert.equal(dayOf('2026년 11월 10일'), '2026-11-10');
  assert.equal(dayOf(20261110), '2026-11-10');
  assert.equal(dayOf('20261110'), '2026-11-10');
  assert.equal(dayOf('2026-02-30'), null);
  assert.equal(dayOf('합계'), null);
  assert.equal(numOf('1,234.5'), 1234.5);
  assert.equal(numOf('3.2 km'), 3.2);
  assert.equal(numOf('800m'), 800);
  assert.equal(numOf(''), null);
  assert.equal(numOf('x'), null);
});

test('planFromRows: km·m, 같은 날 더함, 기간 밖·못 읽은 줄 세기, 빈 줄 조용히', () => {
  const t = [['날짜', '계획(km)'], ['2026-11-10', '3.2'], ['2026-11-10', 0.8], ['', ''], ['2026-11-30', 5], ['합계', 9], [46337, 1.5]];
  const r = planFromRows(t, { date: 0, km: 1, unit: 'km' }, { from: '2026-11-01', to: '2026-11-20' });
  assert.deepEqual(r, { rows: [{ day: '2026-11-10', plan_m: 4000 }, { day: '2026-11-11', plan_m: 1500 }], bad: 1, outside: 1 });
  const m = planFromRows([['d', 'm'], ['2026-11-10', '1500']], { date: 0, km: 1, unit: 'm' });
  assert.deepEqual(m.rows, [{ day: '2026-11-10', plan_m: 1500 }]);
});

test('가로 방향: transpose 뒤 같은 길', () => {
  const wide = [['날짜', '2026-11-10', '2026-11-11'], ['계획 km', 2, 3]];
  const t = transpose(wide);
  assert.deepEqual(t, [['날짜', '계획 km'], ['2026-11-10', 2], ['2026-11-11', 3]]);
  assert.deepEqual(planFromRows(t, guessColumns(t[0])).rows.map((r) => r.plan_m), [2000, 3000]);
});

// 78차 N1 일정표(누적): 실제 파일 모양 — 4~6줄 머리(구분 / Main Road·Minor road / Planed(kms)), 7줄부터 B 날짜(엑셀 일련번호) · C 메인 누적 · G 골목 누적.
const n1 = (data) => [
  [],
  ['', 'N1 Road Survey 계획 및 현황(제다)'],
  [],
  ['', '구분', 'N1 Road Survey', '', '', '', '', ''],
  ['', '', 'Main Road', '', '', '', 'Minor road', ''],
  ['', '', 'Planed\r\n(kms)', 'Completed\r\n(kms)', '증감', 'Ratio\r\n(%)', 'Planed\r\n(kms)', 'Completed\r\n(kms)'],
  ...data.map(([d, m, a]) => ['', d, m, '', '', '', a]),
];

test('detectCumulative: N1 머리줄 → B 날짜 · C 메인 · G 골목, 7줄부터 / 보통 표는 null', () => {
  assert.deepEqual(detectCumulative(n1([[46343, '', 850]])), { date: 1, main: 2, alley: 6, start: 6 });
  assert.equal(detectCumulative([['날짜', '계획(km)'], ['2026-11-10', 3]]), null);
  assert.equal(detectCumulative([]), null);
});

test('planFromCumulative: 두 누적 합이 늘어난 만큼(km → m), 빈 칸 = 전날 누적, 첫날 = 0부터', () => {
  // 11-17 골목 850 / 11-18 1700 / 11-19 2550 / 11-20 메인 500 + 골목 2975 / 11-21 1000 + 3400 / 11-22 그대로
  const t = n1([[46343, '', 850], [46344, '', 1700], [46345, '', 2550], [46346, 500, 2975], [46347, 1000, 3400], [46348, 1000, 3400]]);
  const r = planFromCumulative(t, detectCumulative(t));
  assert.deepEqual(r.rows, [
    { day: '2026-11-17', plan_m: 850000, main_m: 0, alley_m: 850000 },
    { day: '2026-11-18', plan_m: 850000, main_m: 0, alley_m: 850000 },
    { day: '2026-11-19', plan_m: 850000, main_m: 0, alley_m: 850000 },
    { day: '2026-11-20', plan_m: 925000, main_m: 500000, alley_m: 425000 },
    { day: '2026-11-21', plan_m: 925000, main_m: 500000, alley_m: 425000 },
    { day: '2026-11-22', plan_m: 0, main_m: 0, alley_m: 0 },
  ]);
  assert.equal(r.main_m, 1_000_000);
  assert.equal(r.alley_m, 3_400_000);
  assert.equal(r.bad + r.down + r.outside, 0);
});

test('planFromCumulative: 조사기간 밖은 누적만 따라가고 빼기 · 줄어든 날 0 · 못 읽은 줄 · 날짜 순 정렬', () => {
  const t = n1([[46345, 100, 200], [46343, 50, 100], [46344, 60, 100], [46346, 40, 100], [46347, 'x', 100], ['합계', '', '']]);
  const r = planFromCumulative(t, detectCumulative(t), { from: '2026-11-18', to: '2026-11-30' });
  // 11-17 밖(150) → 11-18 = 160-150 = 10km, 11-19 = 300-160 = 140km, 11-20 메인 40(줄어듦) → 0, 그 뒤 누적은 큰 값 유지
  assert.deepEqual(r.rows, [
    { day: '2026-11-18', plan_m: 10000, main_m: 10000, alley_m: 0 },
    { day: '2026-11-19', plan_m: 140000, main_m: 40000, alley_m: 100000 },
    { day: '2026-11-20', plan_m: 0, main_m: 0, alley_m: 0 },
  ]);
  assert.equal(r.outside, 1);
  assert.equal(r.down, 1);
  assert.equal(r.bad, 2); // 'x' 줄 · '합계' 줄(날짜 아님)
});

test('sheetForCity: 같은 이름 > 서로 포함 > 없음', () => {
  assert.equal(sheetForCity(['제다', '담맘', '코바르'], '담맘'), 1);
  assert.equal(sheetForCity(['제다', '담맘 2차'], '담맘'), 1);
  assert.equal(sheetForCity(['Sheet1'], '제다'), -1);
  assert.equal(sheetForCity(['제다'], ''), -1);
});
