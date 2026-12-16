import { test } from 'node:test';
import assert from 'node:assert/strict';
import { meshMainUnits } from './mainroad.js';
import { readLinkShp } from './linkmatch.js';
import { buf, expected } from './fixtures.helper.js';

const links = readLinkShp(buf('mainlink.shp'), buf('mainlink.dbf'));
const run = (locals, k = [1, 2, 3], idFields) =>
  meshMainUnits(buf('mainmesh.shp'), buf('mainmesh.dbf'), locals, links, k, undefined, idFields);

test('mesh_main_units_match_python_fixture', () => {
  const e = expected.main;
  const { units, crossing_m } = run(e.locals, e.main_road_k);
  assert.deepEqual(units.map(({ bid, length_m, link_count }) => ({ bid, length_m, link_count })), e.units);
  assert.equal(crossing_m, e.crossing_m);
  // 칸 0: 링크 0(RK1)·1(RK3), 칸 1: 링크 5(RK3)·4(RK1, LINK_K 4 — 51차부터 셈 44m). 3은 경계 넘음(31m), 7은 구역 밖으로 나감
  assert.deepEqual(units.map((u) => u.length_m), [150, 244]);
  assert.equal(crossing_m, 31);
  assert.ok(units.every((u) => u.kind === 'main' && u.polygon.length === 1));
});

test('mesh_main_units_grade_set_and_locals', () => {
  // 메인 = RK5만 → 칸 0의 링크 2(70m)
  assert.deepEqual(run(['Jeddah'], [5]).units.map((u) => u.length_m), [70, 0]);
  // Other 칸은 id가 비어 mesh 숫자로. Other까지 고르면 링크 7(칸1→Other)도 경계 링크
  const all = run(['Jeddah', 'Other']);
  assert.deepEqual(all.units.map((u) => [u.bid, u.length_m]), [['M-9978-7170-14', 150], ['M-9979-7170-14', 244], ['M-998007170', 400]]);
  assert.equal(all.crossing_m, 31 + 25);
  assert.deepEqual(run(['Nowhere']), { units: [], crossing_m: 0 });
});

test('mesh_main_units_id_fields', () => {
  // 기본 = id 텍스트 열의 정수들 (SUM_LEN 같은 숫자 열은 안 씀)
  assert.deepEqual(run(['Jeddah']).units.map((u) => u.bid), ['M-9978-7170-14', 'M-9979-7170-14']);
  // 열을 고르면 그 열만, 같은 id는 _2·_3 (PK 충돌 대신)
  assert.deepEqual(run(['Jeddah', 'Other'], [1, 2, 3], ['SUM_LEN']).units.map((u) => u.bid), ['M-12-5', 'M-12-5_2', 'M-12-5_3']);
  assert.deepEqual(run(['Jeddah'], [1], ['mesh']).units.map((u) => u.bid), ['M-997807170', 'M-997907170']);
  assert.throws(() => run(['Jeddah'], [1], ['NOPE']), { message: 'no_mesh_id' });
  // id·mesh 열이 없는 메시(local만) → no_mesh_id
  assert.throws(() => meshMainUnits(buf('mesh.shp'), buf('mesh.dbf'), ['Jeddah'], links, [1]), { message: 'no_mesh_id' });
});
