import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shpLonLatOk, suggestMapping, guessUnit, pickUnit, toMeters, attrOff, attrSummary, prjKind, prefillMapping, readAttrRows, numericFields, lenMapValue } from './attrlen.js';
import { openDbf } from './shp.js';
import { buf } from './fixtures.helper.js';

test('suggest_mapping_by_name', () => {
  assert.deepEqual(suggestMapping(['SRC_FILE_N', 'SUM_LEN', 'RK4_LEN', 'ALLEY_LEN']), { total: 'SUM_LEN', rk4: 'RK4_LEN', alley: 'ALLEY_LEN' });
  assert.deepEqual(suggestMapping(['LEN_ALL', 'LEN_R4', 'LEN_SUB']), { total: 'LEN_ALL', rk4: 'LEN_R4', alley: 'LEN_SUB' });
  assert.deepEqual(suggestMapping(['total', 'rk_4', '골목길']), { total: 'total', rk4: 'rk_4', alley: '골목길' }); // 대소문자·한글
  assert.deepEqual(suggestMapping(['TOTAL_RK4', 'X']), { total: null, rk4: 'TOTAL_RK4', alley: null }); // RK4 먼저 가려 전체로 안 잡힘
  assert.deepEqual(suggestMapping(['AREA', 'R40']), { total: null, rk4: null, alley: null }); // R40은 RK4 아님
  assert.deepEqual(suggestMapping([]), { total: null, rk4: null, alley: null });
});

test('guess_unit_median_under_1000_is_km', () => {
  assert.equal(guessUnit([45.9, 12.3, 3, 0, null]), 'km');
  assert.equal(guessUnit([45900, 12300, 3000]), 'm');
  assert.equal(guessUnit([95.964, 63.729, 77.931, 88.928, 110.349]), 'km'); // 12-12 메카 SUM_LEN(km) — 예전 기준 50에선 m로 읽음
  assert.equal(guessUnit([800, 1200, 1500]), 'm'); // 가운데 값 1200
  assert.equal(guessUnit([10, 20, 1500, 1800]), 'km'); // 짝수 개 — 가운데 둘 평균 (20+1500)/2 = 760 < 1000
  assert.equal(guessUnit([]), 'km');
});

test('to_meters_km_m_and_blank', () => {
  assert.equal(toMeters(45.9, 'km'), 45900); // 부동소수 꼬리 없이
  assert.equal(toMeters(0.0123, 'km'), 12.3);
  assert.equal(toMeters(1234.5678, 'm'), 1234.568);
  assert.equal(toMeters(0, 'km'), 0);
  for (const v of [null, undefined, NaN, -1]) assert.equal(toMeters(v, 'km'), null);
});

test('attr_off_tolerance_max_1m_or_half_percent', () => {
  assert.equal(attrOff(100, 30, 70.9), false); // 0.9 m
  assert.equal(attrOff(100, 30, 71.5), true); // 1.5 m > max(1, 0.5)
  assert.equal(attrOff(10000, 3000, 6960), false); // 40 m = 0.4 %
  assert.equal(attrOff(10000, 3000, 6940), true); // 60 m = 0.6 %
  assert.equal(attrOff(10000, null, 6940), false); // 하나라도 없으면 맞춰 보지 않음
});

test('attr_summary_preview_totals_off', () => {
  const rows = [1, 2, 3, 4, 5, 6].map((i) => ({ id: `B${i}`, attr: { total: i, rk4: i * 0.25, alley: i === 6 ? 1 : i * 0.75 } }));
  const s = attrSummary(rows, 'km');
  assert.equal(s.preview.length, 5);
  assert.deepEqual(s.preview[0], { id: 'B1', total: 1000, rk4: 250, alley: 750 });
  assert.deepEqual(s.totals, { total: 21000, rk4: 5250, alley: 12250 });
  assert.equal(s.count, 6);
  assert.deepEqual(s.off.map((r) => r.id), ['B6']);
  assert.deepEqual(attrSummary([{ id: 'X', attr: { total: 5, rk4: null, alley: null } }], 'm').totals, { total: 5, rk4: null, alley: null }); // 안 고른 칸 = null
});

test('prj_kind_wgs84_only', () => {
  const wgs = 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';
  assert.equal(prjKind(wgs), 'ok');
  assert.equal(prjKind('GEOGCRS["WGS 84",ID["EPSG",4326]]'), 'ok');
  assert.equal(prjKind('PROJCS["WGS_1984_UTM_Zone_38N",GEOGCS["GCS_WGS_1984"]]'), 'bad'); // 투영 좌표
  assert.equal(prjKind('GEOGCS["GCS_Ain_el_Abd_1970",DATUM["D_Ain_el_Abd_1970"]]'), 'bad'); // 다른 기준
  assert.equal(prjKind(''), 'missing');
  assert.equal(prjKind(null), 'missing');
});

test('prefill_saved_mapping_or_suggest', () => {
  const names = ['SUM_LEN', 'RK4_LEN', 'ALLEY_LEN', 'MY_TOT'];
  assert.deepEqual(prefillMapping(null, names), { total: 'SUM_LEN', rk4: 'RK4_LEN', alley: 'ALLEY_LEN' });
  assert.deepEqual(prefillMapping({ total: 'MY_TOT', rk4: null, alley: 'GONE', unit: 'm' }, names), { total: 'MY_TOT', rk4: null, alley: 'ALLEY_LEN' });
});

// 리뷰 I1: 저장된 km가 m 값 파일(가운데 1500)을 1000배로 만들지 않게
test('pick_unit_saved_only_when_same_fields_and_guess_agrees', () => {
  const saved = { total: 'SUM_LEN', rk4: null, alley: null, unit: 'km' };
  const same = { total: 'SUM_LEN', rk4: null, alley: null };
  assert.deepEqual(pickUnit(saved, same, [1.2, 3.4]), { unit: 'km', warn: null }); // 같은 칸·짐작도 km
  assert.deepEqual(pickUnit(saved, same, [1500, 2000, 800]), { unit: 'm', warn: '저장된 단위(km)와 이번 파일 값 크기가 달라 m로 골랐습니다 — 확인해 주세요' });
  const other = { total: 'LEN_ALL', rk4: 'LEN_RK4', alley: 'LEN_ALLEY' }; // 새 SHP — 칸이 다름
  assert.deepEqual(pickUnit(saved, other, [1500, 2000]), { unit: 'm', warn: '저장된 단위(km)와 이번 파일 값 크기가 달라 m로 골랐습니다 — 확인해 주세요' });
  assert.deepEqual(pickUnit(saved, other, [1.5, 2]), { unit: 'km', warn: null }); // 칸은 달라도 짐작이 같으면 경고 없음
  assert.deepEqual(pickUnit({ ...saved, unit: 'm' }, same, []), { unit: 'm', warn: null }); // 값이 없으면 저장값
  assert.deepEqual(pickUnit(null, same, [1500]), { unit: 'm', warn: null });
});

test('total_regex_not_inside_alley_or_small', () => {
  assert.equal(suggestMapping(['ALLEY_LEN', 'ALLEY_CNT', 'SMALL_X']).total, null);
  assert.equal(suggestMapping(['LEN_ALL', 'X']).total, 'LEN_ALL');
});

test('read_attr_rows_blank_is_null', () => {
  const d = openDbf(buf('bnd.dbf'));
  assert.ok(numericFields(d.fields).includes('SUM_LEN'));
  const rows = readAttrRows(d, 'SRC_FILE', { total: 'SUM_LEN', rk4: null, alley: null });
  assert.deepEqual(rows[0], { id: 'ZD_001', attr: { total: 45.9, rk4: null, alley: null } });
});

test('len_map_value_shape', () => {
  assert.deepEqual(lenMapValue({ total: 'A', rk4: '', unit: 'x' }), { total: 'A', rk4: null, alley: null, unit: 'km' });
});

test('shp_lonlat_ok_by_header_bbox', () => {
  const head = (x0, y0, x1, y1) => {
    const b = new ArrayBuffer(100);
    const dv = new DataView(b);
    [x0, y0, x1, y1].forEach((v, i) => dv.setFloat64(36 + i * 8, v, true));
    return b;
  };
  assert.equal(shpLonLatOk(head(46.5, 24.5, 47, 25)), true);
  assert.equal(shpLonLatOk(head(650000, 2700000, 680000, 2750000)), false); // UTM 미터
  assert.equal(shpLonLatOk(head(-181, 0, 0, 1)), false);
  assert.equal(shpLonLatOk(head(0, -91, 1, 1)), false);
  assert.equal(shpLonLatOk(head(NaN, 0, 1, 1)), false);
  assert.equal(shpLonLatOk(new ArrayBuffer(10)), true);
});
