// 6차 D: sheetCityPlan(순수) + Sheets API 모양(뒤쪽 빈 칸이 빠진 짧은 행) 표도 lib/sheet.js가 CSV처럼 읽는지.
// 대화상자(DOM)는 e2e(tests/e2e/smoke.mjs sheet_city)에서 본다. 값은 익명 픽스처(실제 시트 아님).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sheetCityPlan, withSheetOnly, unmappedBids, sheetNameFill } from './sheet_city.js';
import { sheetBoundaryRows, sheetDailyRows } from '../lib/sheet.js';

test('sheet_city_plan_km_to_m_and_missing', () => {
  const { rows, missing } = sheetCityPlan(
    [{ bid: 'A', km: 174 }, { bid: 'B', km: 0.1 }, { bid: 'C', km: null }],
    ['A', 'X', 'C', 'Y'],
  );
  assert.deepEqual(rows, [{ bid: 'A', length_m: 174000 }, { bid: 'B', length_m: 100 }, { bid: 'C', length_m: 0 }]);
  assert.deepEqual(missing, ['X', 'Y']);
  assert.deepEqual(sheetCityPlan([{ bid: 'A', km: 1 }]).missing, []); // 새 도시
});

test('sheets_api_ragged_rows_parse_like_csv', () => {
  // 요약 블록 → 라벨 행 → SRC_FILE 행, 오른쪽에 일일 표. Sheets API는 행 끝 빈 칸을 빼고 준다.
  const values = [
    ['K', '전체 연장'],
    ['2', '1'],
    [],
    ['NO', '바운더리', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '비고', '일자', '가', '나'],
    ['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '', '2026-09-16(수)', '97', '0'],
    ['1', 'T_000', '가', '1,174.0', '완료', '2026. 10. 22', '2026. 10. 23', '', '2026-09-17(목)', '', '12'],
    ['2', 'T_001', 'USMAN', '17.0', '완료', '2026. 9. 24', '군사지역', '', '주말 메인주행'],
    [],
    ['', '', '', '', '', '', '', '', '합계', '97', '12'],
  ];
  const b = sheetBoundaryRows(values);
  assert.equal(b.rows.length, 2);
  assert.equal(b.errors.length, 0);
  assert.equal(b.warnings.length, 1); // 날짜 칸 '군사지역' → 비고
  assert.deepEqual(b.rows.map((r) => [r.bid, r.km, r.end, r.note]), [['T_000', 1174, '2026-10-23', ''], ['T_001', 17, null, '군사지역']]);
  const d = sheetDailyRows(values);
  assert.deepEqual(d.daily, [{ day: '2026-09-16', name: '가', km: 97 }, { day: '2026-09-17', name: '나', km: 12 }]);
  assert.equal(d.errors.length, 0);
  assert.equal(d.warnings.length, 1); // '주말 메인주행' 행
});

test('with_sheet_only_marks_current_and_list', () => {
  const dash = withSheetOnly({ city_id: 2, cities: [{ id: 1 }, { id: 2 }] }, [2]);
  assert.equal(dash.sheet_only, true);
  assert.deepEqual(dash.cities.map((c) => c.sheet_only), [false, true]);
  assert.equal(withSheetOnly({ city_id: null, cities: [] }, [2]).sheet_only, false);
});

// 7차 리뷰: 다시 맞추기의 지우기 후보는 폴리곤 없는 bid만 — SHP로 들어온 바운더리는 시트에 없어도 후보가 아니다.
test('unmapped_bids_only_without_polygon', () => {
  const sq = [[[0, 0], [0, 1], [1, 1], [0, 0]]];
  assert.deepEqual(unmappedBids([{ bid: 'A', polygon: [] }, { bid: 'B', polygon: sq }, { bid: 'C' }]), ['A', 'C']);
});

// 23차: 앱에 없는 이름은 계정 없이 시트 글자 그대로 — 매칭에서 다른 사람을 고른 이름은 빼고, 서버가 받은 이름만 채운다.
test('sheet_name_fill_verbatim_names', () => {
  const nameMap = new Map([['USMAN', '우스만'], ['Abdullah  Al-Qahtani (2)', ''], ['a/b', '']]);
  const rows = [{ bid: 'A', assignee: 'Abdullah  Al-Qahtani (2)' }, { bid: 'B', assignee: 'USMAN' }, { bid: 'C', assignee: 'a/b' }, { bid: 'D', assignee: null }];
  const daily = [{ day: '2026-09-01', name: 'a/b', km: 3 }, { day: '2026-09-01', name: 'USMAN', km: 4 }];
  assert.deepEqual(sheetNameFill(nameMap).names, ['Abdullah  Al-Qahtani (2)', 'a/b']);
  const f = sheetNameFill(nameMap, rows, daily, ['Abdullah  Al-Qahtani (2)', 'a/b']);
  assert.deepEqual(f.rows, [{ bid: 'A', assignee: 'Abdullah  Al-Qahtani (2)' }, { bid: 'C', assignee: 'a/b' }]);
  assert.deepEqual(f.daily, [{ day: '2026-09-01', name: 'a/b', km: 3 }]);
});

// 리뷰 I2: 서버가 받지 않은 시트 이름(다른 계정과 같은 이름 등)은 결과에 경고 한 줄로.
test('skipped_names_line', async () => {
  const { skippedNamesLine } = await import('./sheet_city.js');
  assert.equal(skippedNamesLine([]), null);
  assert.equal(skippedNamesLine(['관리', 'ALI']), '시트 이름 2개는 넣지 못했습니다(다른 계정 이름과 같거나, 100자를 넘거나, 쓸 수 없는 글자가 있음): 관리, ALI');
});

test('unmappedBids: 63차 메인 링크 묶음(폴리곤 없음)은 시트에만 있던 것이 아니다', () => {
  assert.deepEqual(unmappedBids([{ bid: 'S1', polygon: [] }, { bid: 'M-R1', polygon: [], link_idx: [1] }, { bid: 'B1', polygon: [[[0, 0]]] }]), ['S1']);
});
