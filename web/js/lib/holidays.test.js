import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_HOLIDAYS, holidaysOf, isOffDay, holidayNote, validHolidays } from './holidays.js';

test('기본 = 일·월 휴무(지금까지의 규칙)', () => {
  assert.deepEqual(DEFAULT_HOLIDAYS, { weekly: [0, 1], dates: [] });
  assert.equal(isOffDay('2026-11-08', DEFAULT_HOLIDAYS), true); // 일
  assert.equal(isOffDay('2026-11-09', DEFAULT_HOLIDAYS), true); // 월
  assert.equal(isOffDay('2026-11-10', DEFAULT_HOLIDAYS), false); // 화
  assert.equal(isOffDay('2026-11-14', undefined), false); // 토 — 설정이 없으면 기본
});

test('지정 휴무일 + 메모', () => {
  const s = { weekly: [5], dates: [{ day: '2026-11-11', note: '국경일' }] };
  assert.equal(isOffDay('2026-11-11', s), true);
  assert.equal(holidayNote('2026-11-11', s), '국경일');
  assert.equal(isOffDay('2026-11-13', s), true); // 금
  assert.equal(isOffDay('2026-11-08', s), false); // 일 — 이제 근무일
  assert.equal(holidayNote('2026-11-13', s), '');
  assert.equal(holidayNote('2026-11-10', s), null);
});

test('holidaysOf: dash.holidays가 이상하면 기본', () => {
  assert.deepEqual(holidaysOf({}), DEFAULT_HOLIDAYS);
  assert.deepEqual(holidaysOf({ holidays: null }), DEFAULT_HOLIDAYS);
  assert.deepEqual(holidaysOf({ holidays: { weekly: 'x', dates: 3 } }), DEFAULT_HOLIDAYS);
  const ok = { weekly: [6], dates: [{ day: '2026-12-01', note: '' }] };
  assert.deepEqual(holidaysOf({ holidays: ok }), ok);
});

test('validHolidays: 서버(app.ts holidaysArg)와 같은 모양 검사', () => {
  assert.equal(validHolidays({ weekly: [0, 1], dates: [] }), true);
  assert.equal(validHolidays({ weekly: [0, 0], dates: [] }), false); // 중복
  assert.equal(validHolidays({ weekly: [7], dates: [] }), false);
  assert.equal(validHolidays({ weekly: [0, 1, 2, 3, 4, 5, 6], dates: [] }), false); // 근무일이 하나도 없음
  assert.equal(validHolidays({ weekly: [], dates: [{ day: '2026-02-30', note: '' }] }), false);
  assert.equal(validHolidays({ weekly: [], dates: [{ day: '2026-11-11', note: 'x'.repeat(41) }] }), false);
  assert.equal(validHolidays({ weekly: [], dates: [{ day: '2026-11-11', note: 'a' }, { day: '2026-11-11', note: 'b' }] }), false);
});
