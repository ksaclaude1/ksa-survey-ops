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

// 12-18 [바운더리 SHP 내려받기] — 여러 바운더리를 폴리곤 레이어 하나로, 속성 되읽기
import { boundaryLayerFiles } from './shpwrite.js';
import { openDbf } from './shp.js';
import { shpTargets, shpEntries } from '../ui/shpdownload.js';

const sqr = (x) => [[[x, 21.5], [x + 0.01, 21.5], [x + 0.01, 21.51], [x, 21.51], [x, 21.5]]];
const bs = [
  { bid: 'ZD_001', kind: 'alley', status: '완료', assignee: '김택한', length_m: 1234.6, done_m: 1234.6, start_date: '2026-12-01', end_date: '2026-12-03', week: 1, polygon: sqr(39.1) },
  { bid: 'ZD_002', kind: 'alley', status: '진행예정', assignee: null, length_m: 900, done_m: 0, polygon: sqr(39.2) },
  { bid: 'M-01', kind: 'main', status: '진행중', assignee: '배준호', length_m: 5000, done_m: 2000, polygon: sqr(39.3) },
  { bid: 'M-02', kind: 'main', status: '진행예정', length_m: 3000, done_m: 0, link_idx: [1, 2] },
  { bid: 'M-03', kind: 'main', status: '완료', length_m: 10, done_m: 10 },
];

test('b1218_boundary_layer_round_trip_attrs', () => {
  const files = boundaryLayerFiles('제다_골목길_바운더리', bs.slice(0, 2));
  assert.deepEqual(files.map((f) => f.name.split('.').pop()), ['shp', 'shx', 'dbf', 'prj', 'cpg']);
  const by = Object.fromEntries(files.map((f) => [f.name.split('.').pop(), f.data]));
  const { rows, skipped } = readPolygons(buf(by.shp), buf(by.dbf), 'BID', { cpg: 'UTF-8', sumLenField: 'LEN_M' });
  assert.deepEqual(skipped, []);
  assert.deepEqual(rows.map((r) => [r.id, r.sum_len]), [['ZD_001', 1235], ['ZD_002', 900]]);
  const d = openDbf(buf(by.dbf), 'UTF-8');
  const val = (i, name) => d.str(i, d.field(name)).trim();
  assert.equal(val(0, 'KIND'), '골목길');
  assert.equal(val(0, 'STATUS'), '완료');
  assert.equal(val(0, 'ASSIGNEE'), '김택한');
  assert.equal(val(0, 'END_D'), '2026-12-03');
  assert.equal(val(1, 'ASSIGNEE'), '');
});

test('b1218_shp_targets_filter_kind_status_and_link_groups', () => {
  const all = shpTargets(bs, new Set(['main', 'alley']), new Set(['진행중', '진행예정', '완료']));
  assert.deepEqual([all.poly.alley.length, all.poly.main.length, all.links.map((b) => b.bid), all.none.map((b) => b.bid), all.count], [2, 1, ['M-02'], ['M-03'], 5]);
  const pend = shpTargets(bs, new Set(['alley']), new Set(['진행예정']));
  assert.deepEqual([pend.poly.alley.map((b) => b.bid), pend.poly.main.length, pend.links.length, pend.count], [['ZD_002'], 0, 0, 1]);
  const links = new Map([['M-02', { files: [{ name: 'M-02.shp', data: new Uint8Array(1) }] }]]);
  const { entries, failed } = shpEntries('제다', all, links);
  const names = entries.map((e) => e.name);
  assert.ok(names.includes('제다_골목길_바운더리.shp') && names.includes('제다_메인도로_바운더리.dbf') && names.includes('제다_메인도로_링크/M-02/M-02.shp'));
  assert.deepEqual(failed, []);
  assert.equal(shpEntries('제다', all, new Map()).failed.length, 1);
});