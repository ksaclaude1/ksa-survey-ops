// decodeCsvBytes·sheetTotalM·unmatchedNames·aliasForName·dateRangeText(순수 함수)만 —
// openSheetImport(DOM)는 e2e(tests/e2e/smoke.mjs)에서 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeCsvBytes, sheetTotalM, unmatchedNames, aliasForName, dateRangeText, NAME_ALIASES } from './sheet_import.js';

test('decode_plain_utf8', () => {
  const { text, encoding } = decodeCsvBytes(new TextEncoder().encode('조사자,연장(km)\n김봉근,1.2'));
  assert.equal(text, '조사자,연장(km)\n김봉근,1.2');
  assert.equal(encoding, 'UTF-8');
});

test('decode_strips_bom', () => {
  const { text, encoding } = decodeCsvBytes(new TextEncoder().encode('﻿조사자,1'));
  assert.equal(text, '조사자,1'); // BOM이 섞여 들어오지 않음
  assert.equal(encoding, 'UTF-8');
});

test('decode_falls_back_to_euckr_on_replacement_char', () => {
  // EUC-KR '가'(0xB0,0xA1) + 'A' — UTF-8로 읽으면 U+FFFD가 섞여 EUC-KR로 다시 읽어야 한다.
  const bytes = new Uint8Array([0xb0, 0xa1, 0x41]);
  assert.ok(new TextDecoder('utf-8').decode(bytes).includes('�')); // 전제 확인
  const { text, encoding } = decodeCsvBytes(bytes);
  assert.equal(text, '가A');
  assert.equal(encoding, 'EUC-KR');
});

test('sheet_total_m_sums_km_and_counts_missing', () => {
  const rows = [{ km: 1.5 }, { km: null }, { km: 2 }, { km: null }];
  const { totalM, noKmCount } = sheetTotalM(rows);
  assert.equal(totalM, 3500); // (1.5+2)*1000
  assert.equal(noKmCount, 2);
});

test('sheet_total_m_empty_rows', () => {
  assert.deepEqual(sheetTotalM([]), { totalM: 0, noKmCount: 0 });
});

// ---- 5차 C: 이름 매칭(USMAN→우스만 등) ----
test('unmatched_names_lists_boundary_assignee_and_daily_name_not_in_surveyors', () => {
  const boundaryRows = [{ assignee: 'USMAN' }, { assignee: '우스만' }, { assignee: null }];
  const dailyRows = [{ name: 'MALIK1' }, { name: '우스만' }];
  assert.deepEqual(unmatchedNames(boundaryRows, dailyRows, ['우스만']), ['USMAN', 'MALIK1']);
});

test('unmatched_names_dedupes_and_keeps_first_seen_order', () => {
  const boundaryRows = [{ assignee: 'USMAN' }, { assignee: 'MALIK1' }];
  const dailyRows = [{ name: 'USMAN' }];
  assert.deepEqual(unmatchedNames(boundaryRows, dailyRows, []), ['USMAN', 'MALIK1']);
});

test('alias_for_name_matches_known_table_case_insensitively_when_target_exists', () => {
  assert.equal(aliasForName('USMAN', ['우스만', '다른사람']), '우스만');
  assert.equal(aliasForName('usman', ['우스만']), '우스만');
  assert.equal(aliasForName('MALIK1', ['말릭1', '말릭2']), '말릭1');
  assert.equal(aliasForName('malik2', ['말릭1', '말릭2']), '말릭2');
});

test('alias_for_name_null_when_target_not_an_active_user_or_name_unknown', () => {
  assert.equal(aliasForName('USMAN', ['다른사람']), null); // 우스만이 지금 활성 사용자 목록에 없음
  assert.equal(aliasForName('모르는이름', ['우스만']), null); // 별칭표에 없는 이름
});

// ---- 5차 C: 미리보기 날짜 범위 ----
test('date_range_text_spans_boundary_dates_and_daily_days', () => {
  const boundaryRows = [{ start: '2026-10-05', end: '2026-10-09' }, { start: '2026-09-20', end: null }];
  const dailyRows = [{ day: '2026-11-01' }];
  assert.equal(dateRangeText(boundaryRows, dailyRows), '2026-09-20 ~ 2026-11-01');
});

test('date_range_text_null_when_no_dates_at_all', () => {
  assert.equal(dateRangeText([{ start: null, end: null }], []), null);
});

// 11차 B: 가져오기 별칭 = [시트 업로드]·매일 계산이 시트 철자로 되돌릴 때 쓰는 별칭(tests/sheet_write_vector.json)
test('name_aliases_match_sheet_writers', () => {
  const vec = JSON.parse(readFileSync(new URL('../../../tests/sheet_write_vector.json', import.meta.url), 'utf8'));
  assert.deepEqual(NAME_ALIASES, vec.aliases);
});
