import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overviewMapDash, asOverview } from './overview.js';

const full = () => [
  { id: 1, name: '가', boundaries: [{ bid: 'A', polygon: [[[1, 2]]] }, { bid: 'B', polygon: [] }] },
  { id: 2, name: '나', boundaries: [{ bid: 'A', polygon: [[[3, 4]]] }] },
];

test('overview_map_dash_keys_by_city', () => {
  const d = overviewMapDash({ me: { name: 'x' }, rows: full() }, () => {});
  assert.equal(d.city_id, 'all');
  // 폴리곤 없는 바운더리(1|B — 시트 도시처럼)는 지도용에서 뺀다('지도에 없는 바운더리 N개' 안내가 안 뜨게)
  assert.deepEqual(d.boundaries.map((b) => [b.key, b.city]), [['1|A', '가'], ['2|A', '나']]);
  assert.deepEqual(d.boundaries.map((b) => b.city_id), [1, 2]);
});

test('overview_map_dash_link_cities_only_mapped', () => {
  // 27차 [링크 보기] 고르기 목록: 지도(폴리곤)가 있는 도시만, 표 순서
  const rows = [...full(), { id: 3, name: '다', boundaries: [{ bid: 'S', polygon: [] }] }];
  assert.deepEqual(overviewMapDash({ me: {}, rows }, () => {}).cities, [{ id: 1, name: '가' }, { id: 2, name: '나' }]);
});

test('as_overview_marks_sheet_cities_in_header_list', () => {
  const ov = { me: {}, cities: [{ id: 1, name: '가' }, { id: 2, name: '나' }], rows: [{ id: 2, sheet_only: true, boundaries: [] }, { id: 1, sheet_only: false, boundaries: [] }] };
  const cur = asOverview(ov);
  assert.deepEqual(cur.cities, [{ id: 1, name: '가', sheet_only: false }, { id: 2, name: '나', sheet_only: true }]);
  assert.deepEqual([cur.all, cur.city_id, cur.boundaries, cur.sheet_only], [true, null, [], false]);
});
