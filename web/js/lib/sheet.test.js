import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sheetBoundaryRows, sheetDailyRows, lengthMismatches } from './sheet.js';
import { parseCsv } from './csv.js';
import { text } from './fixtures.helper.js';

const HEADER = ['SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '비고'];

test('sheet_date_formats', () => {
  const table = [
    HEADER,
    ['B1', '조사자', '', '완료', '2026-10-1', '2026.10.05', ''],
    ['B2', '조사자', '', '완료', '10/06/2026', '20261007', ''],
    ['B3', '조사자', '', '진행예정', '', '', ''], // 빈 날짜 → null
  ];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    rows.map((r) => [r.start, r.end]),
    [
      ['2026-10-01', '2026-10-05'],
      ['2026-10-06', '2026-10-07'],
      [null, null],
    ],
  );
});

test('sheet_bad_date_rejected', () => {
  // 실재하지 않는 달력 날짜, DD/MM 순서(월 13은 불가)
  const table = [HEADER, ['B1', '', '', '완료', '2026-02-30', '', ''], ['B2', '', '', '완료', '13/01/2026', '', '']];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.equal(rows.length, 0);
  assert.deepEqual(
    errors.map((e) => e.line),
    [2, 3],
  );
});

test('sheet_bad_status_reported', () => {
  const table = [HEADER, ['B1', '', '', '알수없음', '', '', '']];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.deepEqual(rows, []);
  assert.deepEqual(errors, [{ line: 2, detail: '조사관리 값 이상: 알수없음' }]);
});

test('sheet_missing_required_header_single_error', () => {
  const badHeader = ['조사자', '연장(km)', '조사시작일', '조사완료일', '비고']; // SRC_FILE·조사관리 없음
  const { rows, errors } = sheetBoundaryRows([badHeader, ['x', '', '', '', '']]);
  assert.deepEqual(rows, []);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].line, 1);
});

test('sheet_missing_header_names_only_actual_missing', () => {
  const header = ['SRC_FILE', '조사자', '연장(km)', '조사시작일', '조사완료일', '비고']; // 조사관리만 없음
  const { rows, errors } = sheetBoundaryRows([header, ['B1', '', '', '', '', '']]);
  assert.deepEqual(rows, []);
  assert.deepEqual(errors, [{ line: 1, detail: '필수 머리글 없음: 조사관리' }]);
});

// 리뷰 1차 Critical #1(회귀): "NO" 열이 없는 옛 클린 포맷에서 SRC_FILE이 빈 행은 noIdx===-1이라
// cell(noIdx)가 항상 ''이 되는데, 이걸 "표 아래 잔여 행"으로 오인해 조용히 사라지면 안 된다 — 여전히
// 'SRC_FILE 없음' 에러로 남아야 한다(base 406e152와 같은 동작).
test('sheet_blank_src_file_in_old_clean_format_without_no_column_is_still_an_error', () => {
  const table = [HEADER, ['', '조사자1', '5.0', '완료', '2026-10-01', '2026-10-05', '메모']];
  const { rows, errors, warnings } = sheetBoundaryRows(table);
  assert.deepEqual(rows, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(errors, [{ line: 2, detail: 'SRC_FILE 없음' }]);
});

test('sheet_assignee_blank_is_null_and_rest_is_applied', () => {
  const table = [HEADER, ['B1', '', '', '진행중', '', '', '메모']];
  const { rows } = sheetBoundaryRows(table);
  assert.deepEqual(rows, [{ bid: 'B1', assignee: null, status: '진행중', start: null, end: null, note: '메모', km: null }]);
});

test('sheet_km_blank_is_null_no_error', () => {
  const table = [HEADER, ['B1', '', '', '진행예정', '', '', '']];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.deepEqual(errors, []);
  assert.equal(rows[0].km, null);
});

test('sheet_km_garbage_reported_and_row_dropped', () => {
  const table = [HEADER, ['B1', '', '안읽힘', '진행예정', '', '', '']];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.deepEqual(rows, []);
  assert.deepEqual(errors, [{ line: 2, detail: '연장(km) 값 이상: 안읽힘' }]);
});

test('sheet_km_negative_reported_and_row_dropped', () => {
  const table = [HEADER, ['B1', '', '-5', '진행예정', '', '', '']];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.deepEqual(rows, []);
  assert.deepEqual(errors, [{ line: 2, detail: '연장(km)이 음수: -5' }]);
});

test('daily_skips_blank_and_dash', () => {
  const table = [['일자', 'A', 'B'], ['2026-11-01', '', '-'], ['2026-11-02', '5', '3.5']];
  const { daily, errors } = sheetDailyRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual(daily, [
    { day: '2026-11-02', name: 'A', km: 5 },
    { day: '2026-11-02', name: 'B', km: 3.5 },
  ]);
});

// brief 2차 수정(5차 C): 숫자 자리에 글자(숫자 모양도 아님)는 에러가 아니라 경고로 내리고 그 칸만 건너뜀.
test('daily_bad_number_is_warning_not_error_and_cell_skipped', () => {
  const table = [['일자', 'A'], ['2026-11-01', '숫자아님']];
  const { daily, errors, warnings } = sheetDailyRows(table);
  assert.deepEqual(daily, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, [{ line: 2, detail: 'A 연장(km) 칸의 글자라 그 칸을 건너뜀: 숫자아님' }]);
});

test('daily_negative_km_reported', () => {
  const table = [['일자', 'A'], ['2026-11-01', '-5']];
  const { daily, errors } = sheetDailyRows(table);
  assert.deepEqual(daily, []);
  assert.deepEqual(errors, [{ line: 2, detail: 'A 연장(km)이 음수: -5' }]);
});

// brief 2차 수정(5차 C): 날짜 칸이 날짜 모양조차 아닌 글자 메모("주말 메인주행" 같은)면 — 그 행이 어느
// 날인지 모르니 비고로 옮길 자리가 없어 — 그 행을 경고로 내리고 건너뛴다(에러 아님).
test('daily_non_date_text_in_day_column_is_warning_and_row_skipped', () => {
  const table = [['일자', 'A'], ['2026-11-01', '5'], ['주말 메인주행', '9']];
  const { daily, errors, warnings } = sheetDailyRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, [{ line: 3, detail: '날짜 칸의 글자라 그 행을 건너뜀: 주말 메인주행' }]);
  assert.deepEqual(daily, [{ day: '2026-11-01', name: 'A', km: 5 }]);
});

// 날짜 모양인데 달력에 없으면(글자 메모가 아니라) 여전히 에러 — looksDateShaped()가 가르는 경계.
test('daily_date_shaped_but_invalid_calendar_is_still_an_error', () => {
  const table = [['일자', 'A'], ['2026-02-30', '5']];
  const { daily, errors, warnings } = sheetDailyRows(table);
  assert.deepEqual(daily, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(errors, [{ line: 2, detail: '날짜 형식 이상: 2026-02-30' }]);
});

test('daily_km_allows_thousands_commas', () => {
  const table = [['일자', 'A'], ['2026-11-01', '1,234.5']];
  const { daily, errors } = sheetDailyRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual(daily, [{ day: '2026-11-01', name: 'A', km: 1234.5 }]);
});

test('daily_total_column_and_row_skipped_not_error', () => {
  const table = [
    ['일자', 'A', 'Total'],
    ['2026-11-01', '5', '5'],
    ['합계', '5', '5'],
  ];
  const { daily, errors } = sheetDailyRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual(daily, [{ day: '2026-11-01', name: 'A', km: 5 }]);
});

// 정확성 우선(최종 리뷰 T6): 예전엔 마지막 값이 조용히 이겼다 — 이제 첫 값을 쓰고 뒤의 것은 줄 오류로 보인다.
test('daily_duplicate_day_name_keeps_first_and_flags_later', () => {
  const table = [['일자', 'A', 'B'], ['2026-11-01', '5', '1'], ['2026-11-02', '2', ''], ['2026-11-01', '9', '']];
  const { daily, errors } = sheetDailyRows(table);
  assert.deepEqual(errors, [{ line: 4, detail: 'A 2026-11-01 중복(2번째 줄에 먼저 있음): 9' }]);
  assert.deepEqual(daily, [
    { day: '2026-11-01', name: 'A', km: 5 },
    { day: '2026-11-01', name: 'B', km: 1 },
    { day: '2026-11-02', name: 'A', km: 2 },
  ]);
});

test('daily_same_day_written_two_ways_is_duplicate', () => {
  // 2026-11-01과 2026.11.1은 같은 날 — 정규화한 날짜로 비교한다.
  const table = [['일자', 'A'], ['2026-11-01', '5'], ['2026.11.1', '9']];
  const { daily, errors } = sheetDailyRows(table);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].line, 3);
  assert.deepEqual(daily, [{ day: '2026-11-01', name: 'A', km: 5 }]);
});

test('boundary_duplicate_src_file_keeps_first_and_flags_later', () => {
  const table = [HEADER, ['B1', '', '', '완료', '', '', '첫째'], ['B2', '', '', '진행예정', '', '', ''], ['B1', '', '', '진행중', '', '', '둘째']];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.deepEqual(errors, [{ line: 4, detail: 'SRC_FILE 중복(2번째 줄에 먼저 있음): B1' }]);
  assert.deepEqual(rows.map((r) => [r.bid, r.note]), [['B1', '첫째'], ['B2', '']]);
});

test('boundary_duplicate_after_bad_first_row_is_kept', () => {
  // 첫 B1이 형식 오류로 빠졌으면 뒤의 B1이 유일한 행 — 중복이 아니다.
  const table = [HEADER, ['B1', '', '', '이상', '', '', ''], ['B1', '', '', '완료', '', '', '']];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.equal(errors.length, 1);
  assert.deepEqual(rows.map((r) => r.bid), ['B1']);
});

test('length_mismatch_over_100m', () => {
  const rows = [
    { bid: 'B1', km: 10.2 }, // app 10.0 → 0.2km 차이, over 0.1
    { bid: 'B2', km: 5.05 }, // app 5.0 → 0.05km 차이, under 0.1
  ];
  const boundaries = [{ bid: 'B1', length_m: 10000 }, { bid: 'B2', length_m: 5000 }];
  assert.deepEqual(lengthMismatches(rows, boundaries), [{ bid: 'B1', sheet_km: 10.2, app_km: 10 }]);
});

test('length_mismatch_exactly_at_threshold_not_reported', () => {
  const rows = [{ bid: 'B1', km: 10.1 }]; // 정확히 0.1 차이는 "넘게"가 아님
  const boundaries = [{ bid: 'B1', length_m: 10000 }];
  assert.deepEqual(lengthMismatches(rows, boundaries), []);
});

test('length_mismatch_skips_rows_without_km_or_unknown_bid', () => {
  const rows = [{ bid: 'B1', km: null }, { bid: 'UNKNOWN', km: 99 }];
  const boundaries = [{ bid: 'B1', length_m: 10000 }];
  assert.deepEqual(lengthMismatches(rows, boundaries), []);
});

// ---- 5차 C: 실제 시트 그대로 가져오기(fixtures/sheet_real_shape.csv — 요약 블록 5줄 + 머리글이 1행이 아님 +
// 바운더리/일일 표가 같은 칸을 옆으로 공유 + 꼬리 잔여 행) ----
const REAL_SHAPE = parseCsv(text('sheet_real_shape.csv'));

test('real_shape_header_not_on_line_1_still_finds_boundary_table', () => {
  const { rows, errors } = sheetBoundaryRows(REAL_SHAPE);
  assert.deepEqual(errors, []);
  assert.deepEqual(rows.map((r) => r.bid), ['RY_T_001', 'RY_T_002', 'RY_T_003', 'RY_T_004', 'RY_T_005', 'RY_T_006']);
});

test('real_shape_dates_normalised_both_dot_and_dash_styles', () => {
  const { rows } = sheetBoundaryRows(REAL_SHAPE);
  // '2026. 10. 1'(점 뒤 공백) 과 '2026-10-05'(옛 대시 꼴)이 한 표에 같이 있어도 둘 다 정규화된다.
  assert.deepEqual(rows.map((r) => [r.start, r.end]), [
    ['2026-10-01', '2026-10-03'],
    ['2026-09-20', '2026-09-22'],
    [null, null],
    [null, null],
    ['2026-10-05', '2026-10-06'],
    [null, null],
  ]);
});

test('real_shape_note_column_merged_from_label_row_above_technical_header', () => {
  // '비고'는 SRC_FILE이 있는 기술 머리글 행엔 없고 그 바로 위 라벨 행에만 있다(brief 관찰) — 그래도 읽혀야 한다.
  const { rows } = sheetBoundaryRows(REAL_SHAPE);
  assert.deepEqual(rows.map((r) => r.note), ['', '메모1', '', '', '', '']);
});

test('real_shape_trailing_junk_row_below_table_is_not_an_error', () => {
  // 마지막 줄(SRC_FILE도 NO도 비어 있고 '조사완료일' 글자만 섞인 잔여 행)이 errors에 안 들어간다.
  const { errors } = sheetBoundaryRows(REAL_SHAPE);
  assert.equal(errors.length, 0);
});

test('real_shape_daily_header_is_the_일자_row_not_line_1_and_names_are_to_its_right', () => {
  const { daily, errors } = sheetDailyRows(REAL_SHAPE);
  assert.deepEqual(errors, []);
  assert.deepEqual([...new Set(daily.map((d) => d.name))].sort(), ['이름A', '이름B', '이름C', '이름D']);
});

test('real_shape_daily_dates_have_weekday_suffix_stripped', () => {
  const { daily } = sheetDailyRows(REAL_SHAPE);
  assert.deepEqual([...new Set(daily.map((d) => d.day))].sort(), ['2026-09-16', '2026-09-17', '2026-09-18', '2026-09-19']);
});

test('real_shape_daily_thousands_comma_parsed', () => {
  const { daily } = sheetDailyRows(REAL_SHAPE);
  assert.deepEqual(daily.find((d) => d.day === '2026-09-17' && d.name === '이름A'), { day: '2026-09-17', name: '이름A', km: 1234 });
});

test('real_shape_daily_zero_km_is_treated_as_no_entry_and_skipped', () => {
  // ruling(brief): 0은 "그날 조사 안 함" — 2026-09-16 이름B가 0이라 건너뛴다(에러도 아님).
  const { daily, errors } = sheetDailyRows(REAL_SHAPE);
  assert.equal(daily.some((d) => d.day === '2026-09-16' && d.name === '이름B'), false);
  assert.deepEqual(errors, []);
});

test('real_shape_daily_total_count_matches_non_blank_non_zero_cells', () => {
  const { daily } = sheetDailyRows(REAL_SHAPE);
  assert.equal(daily.length, 10);
});

test('real_shape_messy_dot_space_typo_dates_still_parse', () => {
  // 실제 시트의 오타("2026. 10 .8"·"2026. 10 29" 꼴 — 점 하나가 빠지거나 자리가 밀림)도 받는다.
  const table = [HEADER, ['B1', '', '', '완료', '2026. 10 .8', '2026. 10 29', '']];
  const { rows, errors } = sheetBoundaryRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual([rows[0].start, rows[0].end], ['2026-10-08', '2026-10-29']);
});

// brief 2차 수정(5차 C): 날짜 칸에 글자로 된 메모("군사지역" 같은)가 섞이면 — 날짜 모양조차 아니면 —
// 더는 행을 버리지 않는다. 그 날짜는 null로, 글자는 비고 끝에 이어 붙이고 경고(errors 아님)로만 남긴다.
test('real_shape_non_date_text_in_date_column_is_kept_as_warning_and_moved_to_note', () => {
  const table = [HEADER, ['B1', '', '', '완료', '2026-10-01', '군사지역', '']];
  const { rows, errors, warnings } = sheetBoundaryRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, [{ line: 2, detail: "날짜 칸의 글자를 비고로 옮김: B1 조사완료일 '군사지역'" }]);
  assert.deepEqual(rows, [{ bid: 'B1', assignee: null, status: '완료', start: '2026-10-01', end: null, note: '군사지역', km: null }]);
});

test('real_shape_non_date_text_in_both_start_and_end_appends_both_to_existing_note', () => {
  const table = [HEADER, ['B1', '', '', '완료', '휴무', '군사지역', '원래메모']];
  const { rows, warnings } = sheetBoundaryRows(table);
  assert.equal(warnings.length, 2);
  assert.deepEqual(rows[0], { bid: 'B1', assignee: null, status: '완료', start: null, end: null, note: '원래메모 / 휴무 / 군사지역', km: null });
});

test('real_shape_note_plus_date_text_truncated_at_500_chars', () => {
  const longNote = 'x'.repeat(495);
  const table = [HEADER, ['B1', '', '', '완료', '', '군사지역', longNote]];
  const { rows } = sheetBoundaryRows(table);
  assert.equal(rows[0].note.length, 500);
  assert.equal(rows[0].note, `${longNote} / 군사지역`.slice(0, 500));
});

// 날짜 "모양"인데 달력·범위가 틀리면(글자 메모가 아니라) 여전히 에러로 행을 버린다 — looksDateShaped()가
// 가르는 경계.
test('real_shape_date_shaped_but_invalid_calendar_is_still_an_error', () => {
  const table = [HEADER, ['B1', '', '', '완료', '2026-10-01', '2026-02-30', '']];
  const { rows, errors, warnings } = sheetBoundaryRows(table);
  assert.deepEqual(rows, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(errors, [{ line: 2, detail: '조사완료일 형식 이상: 2026-02-30' }]);
});

// 리뷰 1차 Important #1: looksDateShaped가 "YYYY" 머리(접두사 5글자)만 보고 "날짜 모양"을 오판해,
// 사실은 숫자로 시작하는 글자 메모인 셀을 에러(행 드롭)로 잘못 보냈었다 — parseSheetDate와 같은
// 분해 기준(점·공백으로 쪼갰을 때 정확히 숫자 3조각)을 공유해 바로잡았다.
test('real_shape_text_starting_with_year_is_not_date_shaped_so_warning_not_error', () => {
  const table = [HEADER, ['B1', '', '', '완료', '2026-10-01', '2026 휴무 예정', '']];
  const { rows, errors, warnings } = sheetBoundaryRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, [{ line: 2, detail: "날짜 칸의 글자를 비고로 옮김: B1 조사완료일 '2026 휴무 예정'" }]);
  assert.deepEqual(rows, [{ bid: 'B1', assignee: null, status: '완료', start: '2026-10-01', end: null, note: '2026 휴무 예정', km: null }]);
});

test('real_shape_year_dot_text_with_no_space_is_not_date_shaped_so_warning_not_error', () => {
  const table = [HEADER, ['B1', '', '', '완료', '2026-10-01', '2026.갱신필요', '']];
  const { rows, errors, warnings } = sheetBoundaryRows(table);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, [{ line: 2, detail: "날짜 칸의 글자를 비고로 옮김: B1 조사완료일 '2026.갱신필요'" }]);
  assert.deepEqual(rows, [{ bid: 'B1', assignee: null, status: '완료', start: '2026-10-01', end: null, note: '2026.갱신필요', km: null }]);
});

// 리뷰 1차 Important #2: 날짜 칸의 "비고로 옮김" 경고는 그 행이 실제로 rows에 들어갈 때만(= SRC_FILE
// 중복 검사를 통과했을 때만) 확정돼야 한다 — 먼저 있던 행이 이기고(정확성 우선) 중복으로 드롭된 뒤 행에
// 대해서는 경고도 없어야 사실과 일치한다.
test('real_shape_date_text_warning_not_emitted_for_a_row_dropped_as_duplicate', () => {
  const table = [
    HEADER,
    ['B1', '', '', '완료', '', '', '첫째'], // 먼저 있는 B1 — 정상, 이게 이긴다
    ['B1', '', '', '완료', '', '군사지역', '둘째'], // 중복 B1 + 날짜 칸 글자 — 중복으로 드롭되니 경고도 없어야 함
  ];
  const { rows, errors, warnings } = sheetBoundaryRows(table);
  assert.deepEqual(rows.map((r) => r.bid), ['B1']);
  assert.deepEqual(rows[0].note, '첫째'); // 둘째 줄의 "군사지역"이 섞여 들어가지 않음
  assert.deepEqual(warnings, []); // "비고로 옮김" 경고가 찍히면 안 됨 — 그 행은 실제로 안 들어갔다
  assert.deepEqual(errors, [{ line: 3, detail: 'SRC_FILE 중복(2번째 줄에 먼저 있음): B1' }]);
});

test('label_only_header_uses_바운더리_column', () => {
  // 리야드 1차 탭 모양: SRC_FILE 기술 머리글 줄 없이 보기용 라벨 줄만 있다.
  const table = [
    ['639', '전체 연장', '완료 연장'],
    ['NO', '바운더리', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '', '일자', '조사자1'],
    ['0', 'RY_99_000', '조사자1', '73.7', '완료', '2026. 8. 28', '2026. 8. 29', '', '2026-09-16(수)', '97'],
    ['1', 'RY_99_001', '조사자2', '74.2', '완료', '2026. 8. 29', '2026. 8. 30', '', '', ''],
  ];
  const r = sheetBoundaryRows(table);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.rows.map((x) => [x.bid, x.assignee, x.status, x.start, x.end, x.km]), [
    ['RY_99_000', '조사자1', '완료', '2026-08-28', '2026-08-29', 73.7],
    ['RY_99_001', '조사자2', '완료', '2026-08-29', '2026-08-30', 74.2],
  ]);
});

test('sheet_lowercase_src_file_header (106차 제다 V37)', () => {
  const { rows, errors } = sheetBoundaryRows([['NO', 'src_file', '조사자', '연장(km)', '조사관리'], ['1', 'ZD_001', '', '1.5', '진행예정']]);
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bid, 'ZD_001');
});
