// 49차 A: 배분 달력의 순수 함수(날짜 계산·끌기 → 구간·합치기·빼기). DOM 동작(끌기·키보드)은 e2e.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shiftDay, addMonths, monthCells, spanOf, addSpan, rangeAt, removeAt, monthOf } from './rangecal.js';

test('shift_day_and_months', () => {
  assert.equal(shiftDay('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftDay('2026-03-01', -1), '2026-02-28');
  assert.equal(shiftDay('2026-11-10', 7), '2026-11-17');
  assert.equal(addMonths('2026-12', 1), '2027-01');
  assert.equal(addMonths('2026-01', -1), '2025-12');
  assert.equal(addMonths('2026-11', 14), '2028-01');
  assert.equal(monthOf('2026-11-10'), '2026-11');
});

test('month_cells_sunday_first_with_blanks', () => {
  const c = monthCells('2026-12'); // 2026-12-01 = 화
  assert.deepEqual(c.slice(0, 3), [null, null, '2026-12-01']);
  assert.equal(c.filter(Boolean).length, 31);
  assert.equal(c.length % 7, 0); // 주 단위로 채운다
  assert.equal(c.at(-1) === null || c.at(-1) === '2026-12-31', true);
  assert.equal(monthCells('2026-02').filter(Boolean).at(-1), '2026-02-28');
});

test('drag_span_either_direction', () => {
  assert.deepEqual(spanOf('2026-11-14', '2026-11-10'), { from: '2026-11-10', to: '2026-11-14' });
  assert.deepEqual(spanOf('2026-11-10', '2026-11-10'), { from: '2026-11-10', to: '2026-11-10' });
});

test('add_span_merges_overlapping_and_adjacent', () => {
  let rs = addSpan([], { from: '2026-11-10', to: '2026-11-14' });
  rs = addSpan(rs, { from: '2026-11-24', to: '2026-11-28' }); // 두 번째 끌기 = 구간 하나 더
  assert.deepEqual(rs, [{ from: '2026-11-10', to: '2026-11-14' }, { from: '2026-11-24', to: '2026-11-28' }]);
  // 이미 있는 구간 위로 끌면 늘어나 합쳐진다
  assert.deepEqual(addSpan(rs, { from: '2026-11-12', to: '2026-11-17' }), [{ from: '2026-11-10', to: '2026-11-17' }, { from: '2026-11-24', to: '2026-11-28' }]);
  // 바로 이어지면 하나로, 둘 사이를 다 덮으면 하나로
  assert.deepEqual(addSpan(rs, { from: '2026-11-15', to: '2026-11-23' }), [{ from: '2026-11-10', to: '2026-11-28' }]);
  // 빈·틀린 구간(48차 [+ 구간 추가]가 남긴 것)은 버린다
  assert.deepEqual(addSpan([{ from: '', to: '' }], { from: '2026-11-10', to: '2026-11-10' }), [{ from: '2026-11-10', to: '2026-11-10' }]);
});

test('range_at_and_remove', () => {
  const rs = [{ from: '2026-11-10', to: '2026-11-14' }, { from: '2026-11-24', to: '2026-11-28' }];
  assert.deepEqual(rangeAt(rs, '2026-11-12'), { from: '2026-11-10', to: '2026-11-14' });
  assert.equal(rangeAt(rs, '2026-11-20'), null);
  assert.deepEqual(removeAt(rs, '2026-11-28'), [{ from: '2026-11-10', to: '2026-11-14' }]);
  assert.deepEqual(removeAt(rs, '2026-11-20'), rs); // 구간 밖 = 그대로
  assert.notEqual(removeAt(rs, '2026-11-20'), rs); // 늘 새 배열
});
