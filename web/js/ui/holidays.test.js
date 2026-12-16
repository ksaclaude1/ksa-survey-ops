import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holidaysValue, holidayScope } from './holidays.js';

test('12-13 holidayScope: 기본·도시 값·도시 이름, 옛 응답은 holidays가 기본', () => {
  const def = { weekly: [0, 1], dates: [] };
  const own = { weekly: [5, 6], dates: [] };
  const cities = [{ id: 3, name: '제다' }];
  assert.deepEqual(holidayScope({ city_id: 3, cities, holidays: own, holidays_default: def, holidays_city: own }),
    { def, own, cityId: 3, cityName: '제다' });
  assert.deepEqual(holidayScope({ city_id: 3, cities, holidays: def, holidays_default: def, holidays_city: null }).own, null);
  assert.deepEqual(holidayScope({ holidays: own }), { def: own, own: null, cityId: null, cityName: '' });
  assert.deepEqual(holidayScope(null).def, def);
});
import { offLabel } from './dashboard.js';

test('holidaysValue: 요일·날짜 정렬, 중복 요일 하나로', () => {
  assert.deepEqual(holidaysValue(new Set([1, 0]), [{ day: '2026-12-01', note: 'b' }, { day: '2026-11-11', note: 'a' }]),
    { weekly: [0, 1], dates: [{ day: '2026-11-11', note: 'a' }, { day: '2026-12-01', note: 'b' }] });
});

test('offLabel: 휴무일이면 날짜 뒤에 휴무(기본 일·월, 지정 휴무일)', () => {
  const dash = { holidays: { weekly: [0, 1], dates: [{ day: '2026-11-11', note: '국경일' }] } };
  assert.equal(offLabel(dash, '2026-11-09', '11/9'), '11/9 휴무'); // 월
  assert.equal(offLabel(dash, '2026-11-11', '11/11'), '11/11 휴무');
  assert.equal(offLabel(dash, '2026-11-10', '11/10'), '11/10');
  assert.equal(offLabel({}, '2026-11-08', '11/8'), '11/8 휴무'); // 옛 응답(holidays 없음) = 기본
});
