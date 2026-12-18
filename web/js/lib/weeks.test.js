import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planWeeks } from './weeks.js';

test('weeks_tue_to_sat_start_wed_end_mon', () => {
  // 2026-11-04 = 수, 2026-11-16 = 월
  const w = planWeeks('2026-11-04', '2026-11-16', [{ name: 'A' }, { name: 'B' }]).map(({ dates, ...x }) => x);
  assert.deepEqual(w, [
    { week: 1, start: '2026-11-04', end: '2026-11-07', perPerson: { A: 4, B: 4 }, totalDays: 8 },
    { week: 2, start: '2026-11-10', end: '2026-11-14', perPerson: { A: 5, B: 5 }, totalDays: 10 },
  ]);
});

test('weeks_sun_mon_only_and_empty', () => {
  assert.deepEqual(planWeeks('2026-11-08', '2026-11-09', [{ name: 'A' }]), []); // 일·월
  assert.deepEqual(planWeeks('2026-11-10', '2026-11-03', [{ name: 'A' }]), []);
  // 일요일 시작 → 첫 주 = 화요일부터
  assert.deepEqual(planWeeks('2026-11-08', '2026-11-11', [{ name: 'A' }]).map((x) => [x.start, x.end, x.totalDays]), [['2026-11-10', '2026-11-11', 2]]);
});

test('weeks_person_from_to_and_excludes', () => {
  const people = [
    { name: 'A', exclude_weekdays: [5] }, // 금 쉼
    { name: 'B', from: '2026-11-12', to: '2026-11-18' }, // 2주차 목~토 + 3주차 화·수
    { name: 'C', to: '2026-11-06' }, // 1주차 수~금
  ];
  const w = planWeeks('2026-11-04', '2026-11-21', people);
  assert.deepEqual(w.map((x) => x.perPerson), [
    { A: 3, B: 0, C: 3 },
    { A: 4, B: 3, C: 0 },
    { A: 4, B: 2, C: 0 },
  ]);
  assert.deepEqual(w.map((x) => x.totalDays), [6, 7, 6]);
  // 근무일 0인 주는 빠지고 번호를 다시 매긴다
  const only = planWeeks('2026-11-04', '2026-11-21', [{ name: 'B', from: '2026-11-17' }]);
  assert.deepEqual(only.map((x) => [x.week, x.start]), [[1, '2026-11-17']]);
  assert.throws(() => planWeeks('2026-02-30', '2026-03-01', []), { message: 'bad_date' });
});

test('weeks_duplicate_person_rejected', () => {
  assert.throws(() => planWeeks('2026-11-10', '2026-11-14', [{ name: 'A' }, { name: 'A' }]), { message: 'dup_person' });
});

test('weeks_blocked_days', () => {
  // 1주차 수~토(11/4~7), 2주차 화~토(11/10~14). A는 11/5·11/6(목·금) + 일요일 11/8(원래 휴무 — 두 번 빼지 않음) 막힘,
  // B는 2주차 전부 막힘 → 2주차 0일.
  const w = planWeeks('2026-11-04', '2026-11-14', [
    { name: 'A', blocked_days: ['2026-11-05', '2026-11-06', '2026-11-08'] },
    { name: 'B', blocked_days: ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'] },
  ]);
  assert.deepEqual(w.map((x) => [x.perPerson, x.totalDays]), [[{ A: 2, B: 4 }, 6], [{ A: 5, B: 0 }, 5]]);
  // 한 사람뿐인데 한 주가 다 막히면 그 주는 빠진다
  assert.deepEqual(planWeeks('2026-11-04', '2026-11-14', [{ name: 'B', blocked_days: ['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'] }])
    .map((x) => [x.week, x.start]), [[1, '2026-11-10']]);
  assert.throws(() => planWeeks('2026-11-04', '2026-11-14', [{ name: 'A', blocked_days: ['2026-11-31'] }]), { message: 'bad_date' });
});

test('weeks_custom_weekly_off: 휴무 요일을 바꿔도 주는 화요일에 시작(지난 주 번호 그대로), 휴무 아닌 일·월은 그 주 끝에', () => {
  // 금(5)만 휴무: 2026-11-10(화) ~ 2026-11-16(월) 한 주 = 화수목 토일월 6일
  const w = planWeeks('2026-11-10', '2026-11-16', [{ name: 'A' }], [5]);
  assert.deepEqual(w, [{ week: 1, start: '2026-11-10', end: '2026-11-16', perPerson: { A: 6 },
    dates: { A: ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-14', '2026-11-15', '2026-11-16'] }, totalDays: 6 }]);
  // 기본(일·월)은 예전과 같다: 끝 = 토
  assert.deepEqual(planWeeks('2026-11-10', '2026-11-16', [{ name: 'A' }]),
    [{ week: 1, start: '2026-11-10', end: '2026-11-14', perPerson: { A: 5 }, dates: { A: ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'] }, totalDays: 5 }]);
  // 화요일이 휴무면 그 주 시작 = 수요일
  assert.equal(planWeeks('2026-11-10', '2026-11-14', [{ name: 'A' }], [2])[0].start, '2026-11-11');
});

test('weeks_ranges_gap: 48차 구간 여러 개 — 비는 주는 0일(그 주에서 빠짐), 겹친 구간은 한 번만', () => {
  // A: 11/04~11/06 + 11/17~11/20(2주차 통째로 빔), B: 기간 전체
  const people = [
    { name: 'A', ranges: [{ from: '2026-11-04', to: '2026-11-06' }, { from: '2026-11-17', to: '2026-11-20' }, { from: '2026-11-18', to: '2026-11-19' }] },
    { name: 'B' },
  ];
  const w = planWeeks('2026-11-04', '2026-11-21', people);
  assert.deepEqual(w.map((x) => x.perPerson), [{ A: 3, B: 4 }, { A: 0, B: 5 }, { A: 4, B: 5 }]);
  assert.deepEqual(w[0].dates.A, ['2026-11-04', '2026-11-05', '2026-11-06']);
  assert.deepEqual(w[1].dates.A, []);
  // 구간 하나 = from~to와 같다
  assert.deepEqual(planWeeks('2026-11-04', '2026-11-21', [{ name: 'A', ranges: [{ from: '2026-11-12', to: '2026-11-18' }] }]),
    planWeeks('2026-11-04', '2026-11-21', [{ name: 'A', from: '2026-11-12', to: '2026-11-18' }]));
});

test('b1218 planWeeks days(계획표): 휴무 요일·blocked_days(지정 휴무일)는 계획표 날이어도 뺀다', () => {
  const w = planWeeks('2026-12-01', '2026-12-13', [{ name: 'A', days: ['2026-12-01', '2026-12-02', '2026-12-06', '2026-12-08'], blocked_days: ['2026-12-02'] }], [0, 1]);
  assert.deepEqual(w.flatMap((x) => x.dates.A), ['2026-12-01', '2026-12-08']); // 12/2 지정 휴무 · 12/6(일) 휴무 요일
});