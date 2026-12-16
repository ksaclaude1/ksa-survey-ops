import { test } from 'node:test';
import assert from 'node:assert/strict';
import { riyadhToday, workdays, DEFAULT_EXCLUDE } from './days.js';

test('workdays_default_excludes_sun_mon', () => {
  // 2026-11-01은 일요일. 2주(14일) 중 일·월 2개씩 제외 → 10.
  assert.equal(workdays('2026-11-01', '2026-11-14', DEFAULT_EXCLUDE), 10);
});

test('workdays_from_after_to_returns_zero', () => {
  assert.equal(workdays('2026-11-14', '2026-11-01', DEFAULT_EXCLUDE), 0);
});

test('workdays_no_exclusions_counts_every_day', () => {
  assert.equal(workdays('2026-11-01', '2026-11-14', []), 14);
});

test('workdays_bad_date_throws', () => {
  assert.throws(() => workdays('2026-02-30', '2026-11-14', DEFAULT_EXCLUDE), { message: 'bad_date' });
  assert.throws(() => workdays('not-a-date', '2026-11-14', DEFAULT_EXCLUDE), { message: 'bad_date' });
});

test('riyadhToday_uses_riyadh_offset_not_utc', () => {
  // UTC 21:30 + 3시간(리야드) = 익일 00:30 → 날짜가 넘어가야 함.
  const result = riyadhToday(new Date('2026-11-03T21:30:00Z'));
  assert.equal(result, '2026-11-04');
});
