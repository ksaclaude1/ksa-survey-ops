import { test } from 'node:test';
import assert from 'node:assert/strict';
import { polygonShpFiles } from './shpwrite.js';
import { readPolygons } from './shp.js';

const buf = (u8) => (typeof u8 === 'string' ? new TextEncoder().encode(u8) : u8).buffer;

test('b138_polygon_shp_round_trip_bid_len_closed_clockwise', () => {
  // 반시계·안 닫힌 ring 하나 + 점 2개짜리(빠짐) → 닫힌 시계 방향 ring 하나
  const files = polygonShpFiles('ZD_045', [[[39.1, 21.5], [39.2, 21.5], [39.2, 21.6], [39.1, 21.6]], [[0, 0], [1, 1]]], 98730.4);
  assert.deepEqual(files.map((f) => f.name), ['ZD_045.shp', 'ZD_045.shx', 'ZD_045.dbf', 'ZD_045.prj', 'ZD_045.cpg']);
  const by = Object.fromEntries(files.map((f) => [f.name.slice(-3), f.data]));
  const { rows, skipped } = readPolygons(buf(by.shp), buf(by.dbf), 'BID', { cpg: 'UTF-8', sumLenField: 'LEN_M' });
  assert.deepEqual(skipped, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'ZD_045');
  assert.equal(rows[0].sum_len, 98730);
  const ring = rows[0].rings[0];
  assert.equal(rows[0].rings.length, 1);
  assert.deepEqual(ring[0], ring[ring.length - 1]); // 닫힘
  let s = 0;
  for (let i = 0; i < ring.length - 1; i++) s += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  assert.ok(s < 0, '시계 방향');
});
