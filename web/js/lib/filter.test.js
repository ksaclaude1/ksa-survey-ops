import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFilter, summary, todayDoneDay, todayDoneLabel, doneIdsText } from './filter.js';

const BOUNDARIES = [
  { bid: 'B001', assignee: '배준호', status: '완료', length_m: 1000, end_date: '2026-11-01' },
  { bid: 'B002', assignee: '배준호', status: '진행중', length_m: 2000, end_date: null },
  { bid: 'b003', assignee: null, status: '진행예정', length_m: 3000, end_date: null },
  { bid: 'B004', assignee: '김철수', status: '완료', length_m: 4000, end_date: '2026-11-05' },
];

test('filter_and_combination', () => {
  // q + assignee + status + 날짜 범위 모두 동시에 만족해야 함(AND).
  const result = applyFilter(BOUNDARIES, {
    q: 'b00',
    assignee: '배준호',
    status: '완료',
    from: '2026-10-01',
    to: '2026-11-30',
  });
  assert.deepEqual(result.map((b) => b.bid), ['B001']);
});

test('filter_unassigned', () => {
  const result = applyFilter(BOUNDARIES, { assignee: '__none__' });
  assert.deepEqual(result.map((b) => b.bid), ['b003']);
});

test('filter_date_range_one_side', () => {
  // to만 줘도 동작 — end_date가 없는 행은 날짜 범위 필터가 있으면 제외.
  const onlyTo = applyFilter(BOUNDARIES, { to: '2026-11-01' });
  assert.deepEqual(onlyTo.map((b) => b.bid), ['B001']);

  const onlyFrom = applyFilter(BOUNDARIES, { from: '2026-11-02' });
  assert.deepEqual(onlyFrom.map((b) => b.bid), ['B004']);
});

test('filter_date_range_from_after_to_is_empty', () => {
  const result = applyFilter(BOUNDARIES, { from: '2026-11-30', to: '2026-11-01' });
  assert.deepEqual(result, []);
});

test('done_on_toggle_ignores_stale_from_after_to', () => {
  // doneOn이 켜져 있으면 from>to인 날짜 범위 입력이 남아 있어도 무시한다(R17) — doneOn만으로 판정.
  const result = applyFilter(BOUNDARIES, { doneOn: '2026-11-05', from: '2026-11-30', to: '2026-11-01' });
  assert.deepEqual(result.map((b) => b.bid), ['B004']);
});

test('done_on_toggle', () => {
  // [오늘 완료] 토글: status='완료' && end_date===doneOn만.
  const result = applyFilter(BOUNDARIES, { doneOn: '2026-11-05' });
  assert.deepEqual(result.map((b) => b.bid), ['B004']);

  const none = applyFilter(BOUNDARIES, { doneOn: '2026-11-02' });
  assert.deepEqual(none, []);
});

test('q_matching_trims_spaces_and_ignores_case', () => {
  assert.deepEqual(applyFilter(BOUNDARIES, { q: '  b00 ' }).map((b) => b.bid).sort(), ['B001', 'B002', 'b003', 'B004'].sort());
  assert.deepEqual(applyFilter(BOUNDARIES, { q: 'B004' }).map((b) => b.bid), ['B004']);
});

test('summary_counts_and_sums_length', () => {
  assert.deepEqual(summary(BOUNDARIES.slice(0, 2)), { count: 2, length_m: 3000 });
  assert.deepEqual(summary([]), { count: 0, length_m: 0 });
});

test('today_done_day_reads_dashboard_last_processed_day', () => {
  assert.equal(todayDoneDay({ last_processed_day: '2026-11-01' }), '2026-11-01');
  assert.equal(todayDoneDay({ last_processed_day: null }), null);
});

test('label_today_vs_date', () => {
  assert.equal(todayDoneLabel('2026-11-03', '2026-11-03'), '오늘 완료');
  assert.equal(todayDoneLabel('2026-11-01', '2026-11-03'), '11/01 완료');
  assert.equal(todayDoneLabel(null, '2026-11-03'), null);
});

test('local_today_and_view_today', async () => {
  const { localToday, viewToday } = await import('./filter.js');
  assert.equal(localToday(new Date('2026-11-04T20:59:00Z')), '2026-11-04'); // 97차: 리야드 23:59
  assert.equal(localToday(new Date('2026-11-04T21:00:00Z')), '2026-11-05'); // 리야드 자정 = 한국 새벽 3시
  assert.equal(viewToday({ today: '2026-11-05' }), '2026-11-05'); // 서버(리야드) 날짜가 우선
});

test('b93_done_ids_text_quotes_and_commas', () => {
  const rows = [{ bid: 'ZD_001', status: '완료' }, { bid: 'ZD_002', status: '진행중' }, { bid: 'ZD_003', status: '완료' }, { bid: "O'K", status: '완료' }];
  assert.equal(doneIdsText(rows), "'ZD_001','ZD_003','O''K'");
  assert.equal(doneIdsText([]), '');
});

test('b103 colOptions·applyFilter: 머리 칸 고르기(주차·연장·시작일·완료일·비고·조사자·상태)', async () => {
  const { colOptions } = await import('./filter.js');
  const rows = [
    { bid: 'A', assignee: '가', week: 1, length_m: 5e3, status: '완료', start_date: '2026-11-01', end_date: '2026-11-03', note: '다시' },
    { bid: 'B', assignee: null, week: 2, length_m: 60e3, status: '진행중', start_date: '2026-11-02', end_date: null, note: '' },
    { bid: 'C', assignee: '가', week: null, length_m: 120e3, status: '진행예정', start_date: null, end_date: null, note: null },
  ];
  assert.deepEqual(colOptions(rows, 'week'), [['__none__', '(빈 칸)', 1], ['1', '1', 1], ['2', '2', 1]]);
  assert.deepEqual(colOptions(rows, 'len').map(([k, , n]) => [k, n]), [['lt10', 1], ['50-100', 1], ['ge100', 1]]);
  assert.deepEqual(colOptions(rows, 'assignee'), [['__none__', '미배정', 1], ['가', '가', 2]]);
  assert.deepEqual(colOptions(rows, 'note'), [['__any__', '(내용 있음)', 1], ['__none__', '(빈 칸)', 2], ['다시', '다시', 1]]);
  assert.deepEqual(colOptions(rows, 'status').map(([k]) => k), ['진행예정', '진행중', '완료']);
  const ids = (f) => applyFilter(rows, f).map((b) => b.bid);
  assert.deepEqual(ids({ week: '2' }), ['B']);
  assert.deepEqual(ids({ week: '__none__' }), ['C']);
  assert.deepEqual(ids({ len: 'ge100' }), ['C']);
  assert.deepEqual(ids({ start: '2026-11-01' }), ['A']);
  assert.deepEqual(ids({ end: '__none__' }), ['B', 'C']);
  assert.deepEqual(ids({ note: '__any__' }), ['A']);
  assert.deepEqual(ids({ note: '__none__', assignee: '가' }), ['C']);
});
