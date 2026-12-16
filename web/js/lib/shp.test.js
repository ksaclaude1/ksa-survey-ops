import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPolygons, dbfFields } from './shp.js';
import { buf, expected } from './fixtures.helper.js';

test('polygons_match_engine', () => {
  const rows = readPolygons(buf('bnd.shp'), buf('bnd.dbf')).rows;
  assert.deepEqual(rows.map(({ id, rings }) => ({ id, rings })), expected.polygons);
  assert.deepEqual(rows.map((r) => r.sum_len), [45.9, 3.25]);
});

test('dbf_fields_and_utf8_text', () => {
  assert.deepEqual(dbfFields(buf('bnd.dbf')), ['Worker', 'SUM_LEN', 'SRC_FILE']);
  const rows = readPolygons(buf('bnd.shp'), buf('bnd.dbf'), 'Worker', { cpg: 'UTF-8' }).rows;
  assert.deepEqual(rows.map((r) => r.id), ['배준호', '김철수']);
});

test('no_sum_len_field_gives_null', () => {
  const rows = readPolygons(buf('mesh.shp'), buf('mesh.dbf'), 'local').rows;
  assert.deepEqual(rows.map((r) => r.sum_len), [null, null, null]);
});

test('shp_errors', () => {
  assert.throws(() => readPolygons(buf('bnd.shp'), buf('mesh.dbf'), 'local'), { message: 'shp_dbf_mismatch' });
  assert.throws(() => readPolygons(buf('bnd.shp'), buf('bnd.dbf'), 'NOPE'), { message: 'no_field' });
});

test('empty_shape_reported_not_dropped', () => {
  const r = readPolygons(buf('bnd_empty.shp'), buf('bnd_empty.dbf'));
  assert.deepEqual(r.rows.map(({ id, rings }) => ({ id, rings })), expected.polygons_empty); // 엔진과 같은 rows
  assert.deepEqual(r.skipped, [{ id: 'ZD_011', reason: 'empty_shape' }]);
});

test('bad_shp_record_length', () => {
  for (const words of [-4, 0x7fffffff]) {
    const b = buf('bnd.shp');
    new DataView(b).setInt32(100 + 4, words, false); // 첫 레코드 내용 길이(16비트 워드)
    assert.throws(() => readPolygons(b, buf('bnd.dbf')), { message: 'bad_shp' }, String(words));
  }
  const b = buf('bnd.shp');
  new DataView(b).setInt32(100 + 8 + 40, 1e6, true); // 첫 레코드 점 개수가 레코드를 넘음
  assert.throws(() => readPolygons(b, buf('bnd.dbf')), { message: 'bad_shp' });
});
