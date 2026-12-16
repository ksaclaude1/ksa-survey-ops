// 64차 고정 배분 패널의 순수 함수 — 지도 DOM(mountPinPane)은 e2e(tests/e2e/smoke.mjs b64_*)에서 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundaryShapes, shapeCenter, bidsInRect, setPins, pinStyle } from './assignmap.js';

const sq = (x, y) => [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]];

test('b64_boundary_shapes_polygon_then_link_lines_adapter', () => {
  assert.deepEqual(boundaryShapes({ polygon: sq(0, 0) }), [{ type: 'polygon', rings: sq(0, 0) }]);
  // 63차 메인도로 링크 목록 바운더리(폴리곤 없음) — 링크 선으로 그린다
  const lines = [[[0, 0], [2, 0]], [[2, 0], [2, 2]]];
  assert.deepEqual(boundaryShapes({ polygon: [], lines }), [{ type: 'line', rings: lines }]);
  assert.deepEqual(boundaryShapes({ link_geoms: [[[1, 1]], ...lines] }), [{ type: 'line', rings: lines }]); // 점 하나짜리 선은 버림
  assert.deepEqual(boundaryShapes({ bid: 'X' }), []);
  assert.deepEqual(shapeCenter(boundaryShapes({ lines })), [1, 1]);
  assert.equal(shapeCenter([]), null);
});

test('b64_bids_in_rect_uses_center_scope_and_any_corner_order', () => {
  const bs = [{ bid: 'A', polygon: sq(0, 0) }, { bid: 'B', polygon: sq(2, 0) }, { bid: 'C', polygon: sq(4, 0) }, { bid: 'L', lines: [[[1, 3], [2, 3]]] }, { bid: 'N' }];
  const all = new Set(['A', 'B', 'C', 'L', 'N']);
  assert.deepEqual(bidsInRect(bs, [0, 0, 3, 1], all), ['A', 'B']); // 가운데(0.5·2.5)가 안
  assert.deepEqual(bidsInRect(bs, [3, 4, 0, 0], all), ['A', 'B', 'L']); // 거꾸로 끌어도
  assert.deepEqual(bidsInRect(bs, [0, 0, 3, 1], new Set(['B'])), ['B']); // 이번 대상만
});

test('b64_set_pins_toggle_and_unpin_any_owner', () => {
  const pins = new Map([['A', '갑']]);
  assert.equal(setPins(pins, ['A', 'B'], '을'), 2);
  assert.deepEqual([...pins], [['A', '을'], ['B', '을']]);
  assert.equal(setPins(pins, ['A'], '을'), 0); // 이미 그 사람
  assert.equal(setPins(pins, ['A', 'Z'], null), 1);
  assert.deepEqual([...pins], [['B', '을']]);
});

test('b64_pin_style_pinned_solid_auto_light_dashed_unassigned_grey', () => {
  const p = pinStyle({ inScope: true, pinned: true, color: '#111111' });
  const a = pinStyle({ inScope: true, auto: true, color: '#111111' });
  const u = pinStyle({ inScope: true });
  const o = pinStyle({ inScope: false, pinned: true, color: '#111111' });
  assert.equal(p.fillColor, '#111111');
  assert.ok(p.fillOpacity > a.fillOpacity && a.dashArray && !p.dashArray);
  assert.notEqual(u.fillColor, '#111111');
  assert.ok(o.fillOpacity < u.fillOpacity && o.fillColor !== '#111111'); // 대상 밖은 고정이어도 흐리게
});
