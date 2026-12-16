import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MAP_STYLE, mergeMapStyle, clampLabelSize, savedLabelSize, saveLabelSize, LABEL_CHOICES, mapOrderFor, localMapOrder, saveLocalMapOrder,
  BOUNDARY_STROKE, STATUS_STROKE, STROKE_PRESETS, okStroke, strokeFor, strokeColorFor, localStroke, saveLocalStroke } from './mapstyle.js';

test('null·빈 값이면 기본값(새 객체)', () => {
  for (const saved of [null, undefined, {}, 'x', []]) assert.deepEqual(mergeMapStyle(saved), DEFAULT_MAP_STYLE);
  const a = mergeMapStyle(null);
  a.alley.done.color = '#000000';
  assert.equal(DEFAULT_MAP_STYLE.alley.done.color, '#1E7445'); // 기본값을 안 건드린다
});

test('일부만 저장돼 있으면 나머지는 기본값', () => {
  const s = mergeMapStyle({ alley: { done: { color: '#ff0000' } }, link: { main: { width: 6 } } });
  assert.equal(s.alley.done.color, '#ff0000');
  assert.equal(s.alley.done.width, 2.5);
  assert.equal(s.link.main.width, 6);
  assert.equal(s.link.main.color, '#1B2430');
  assert.deepEqual(s.main, DEFAULT_MAP_STYLE.main);
});

test('틀린 값·모르는 키는 버린다', () => {
  const s = mergeMapStyle({
    alley: { done: { color: 'red', width: 0.2, fill: 2 }, doing: { width: 12, fill: 0 } },
    label: { color: '#12345' },
    extra: { a: 1 },
  });
  assert.deepEqual(s.alley.done, DEFAULT_MAP_STYLE.alley.done);
  assert.deepEqual(s.alley.doing, { color: '#8A5300', width: 12, fill: 0 }); // 경계값은 받는다
  assert.equal(s.label.color, '#1B2430');
  assert.equal('extra' in s, false);
});

test('27차 이름 크기: 0(숨김)·10~20 정수로 맞춘다, 저장값은 0·10~20 정수만', () => {
  assert.deepEqual([0, -3, 9, 10, 12.4, 20, 99].map((v) => clampLabelSize(v)), [0, 0, 10, 10, 12, 20, 20]);
  assert.deepEqual(['12', null, undefined, NaN, Infinity].map((v) => clampLabelSize(v, 11)), [11, 11, 11, 11, 11]);
  assert.equal(DEFAULT_MAP_STYLE.label.size, 11); // 기본 = 예전 모양(11px)
  for (const size of [0, 10, 20]) assert.equal(mergeMapStyle({ label: { size } }).label.size, size);
  for (const size of [9, 21, 12.5, -1, '12']) assert.equal(mergeMapStyle({ label: { size } }).label.size, 11, String(size));
  assert.ok(LABEL_CHOICES.every(([px]) => clampLabelSize(px) === px));
});

test('27차 이름 크기: 사람마다 localStorage에, 막혀 있으면 null(관리자 기본값)', () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  try {
    assert.equal(savedLabelSize('가'), null);
    saveLabelSize('가', 14);
    saveLabelSize('나', 0); // 숨김
    saveLabelSize('다', 99);
    assert.deepEqual([savedLabelSize('가'), savedLabelSize('나'), savedLabelSize('다'), savedLabelSize('라')], [14, 0, 20, null]);
    store.set('ksa_label_size', '{"가":"x"}');
    assert.equal(savedLabelSize('가'), null);
    store.set('ksa_label_size', 'not json');
    assert.equal(savedLabelSize('가'), null);
    saveLabelSize('가', 10); // 깨진 값 위에도 저장된다
    assert.equal(savedLabelSize('가'), 10);
    globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
    assert.equal(savedLabelSize('가'), null);
    saveLabelSize('가', 12); // 던지지 않는다
  } finally {
    delete globalThis.localStorage;
  }
});

test('map_order_for_shared_local_default', () => {
  const server = { 7: 'link', 8: 'bogus' };
  assert.equal(mapOrderFor({ shared: true, city: 7, server, local: 'boundary' }), 'link'); // 관리자 = 서버 값만
  assert.equal(mapOrderFor({ shared: true, city: 9, server, local: 'link' }), 'boundary'); // 저장 없음 = 기본(바운더리 위)
  assert.equal(mapOrderFor({ shared: false, city: 7, server, local: 'boundary' }), 'boundary'); // 조사자 = 이 브라우저 값 먼저
  assert.equal(mapOrderFor({ shared: false, city: 7, server, local: null }), 'link');
  assert.equal(mapOrderFor({ shared: false, city: 8, server, local: 'x' }), 'boundary'); // 틀린 값 = 기본
  assert.equal(mapOrderFor({ shared: false, city: 1, server: null, local: null }), 'boundary');
});

test('local_map_order_roundtrip_and_storage_errors', () => {
  const store = {};
  globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
  assert.equal(localMapOrder(3), null);
  saveLocalMapOrder(3, 'link');
  saveLocalMapOrder('all', 'nope');
  assert.deepEqual([localMapOrder(3), localMapOrder('all')], ['link', 'boundary']);
  globalThis.localStorage = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
  assert.equal(localMapOrder(3), null);
  saveLocalMapOrder(3, 'link'); // 던지지 않는다
  delete globalThis.localStorage;
});

// 58차 바운더리 선 색·굵기 — 관리자 도시마다(map_settings map_stroke), 조사자·[전체]는 이 브라우저(기본으로 = 지우기).
// 59차: 상태마다 {done, doing, planned, main, width} · 58차 옛 값은 그 색을 모든 칸에.
const S = (done, doing, planned, main, width = null) => ({ done, doing, planned, main, width });
const ALL = (c, w = null) => S(c, c, c, c, w);
test('b59 okStroke: 새 모양(main 없어도 됨) · 58차 옛 모양 → 새 모양, #RRGGBB|status + 굵기 null|1~4만', () => {
  assert.equal(BOUNDARY_STROKE, '#1B3A6B');
  assert.equal(STATUS_STROKE, 'status');
  assert.equal(STROKE_PRESETS[0][0], BOUNDARY_STROKE);
  assert.ok(STROKE_PRESETS.length >= 6 && STROKE_PRESETS.length <= 8);
  for (const [c] of STROKE_PRESETS) assert.match(c, /^#[0-9A-F]{6}$/);
  // 옛 → 새
  assert.deepEqual(okStroke({ boundary_stroke: 'status', boundary_stroke_w: 2 }), ALL('status', 2));
  assert.deepEqual(okStroke({ boundary_stroke: '#ff0000', boundary_stroke_w: 3 }), ALL('#ff0000', 3));
  assert.deepEqual(okStroke({ boundary_stroke: '#000000', boundary_stroke_w: null }), ALL('#000000'));
  // 새
  assert.deepEqual(okStroke(S('status', '#E03131', '#000000', '#00B8D9', 4)), S('status', '#E03131', '#000000', '#00B8D9', 4));
  assert.deepEqual(okStroke({ done: 'status', doing: '#E03131', planned: 'status', width: null }), S('status', '#E03131', 'status', 'status')); // main 없음 = 상태 색
  for (const bad of [null, 'x', [], {}, { boundary_stroke: 'red', boundary_stroke_w: 2 }, { boundary_stroke: 'STATUS', boundary_stroke_w: 2 }, { boundary_stroke: '#fff', boundary_stroke_w: 2 },
    { boundary_stroke: '#ffffff', boundary_stroke_w: 5 }, { boundary_stroke: '#ffffff', boundary_stroke_w: 0 }, { boundary_stroke: '#ffffff', boundary_stroke_w: 1.5 },
    { boundary_stroke: '#ffffff' }, { boundary_stroke: '#ffffff', boundary_stroke_w: 2, x: 1 },
    S('red', 'status', 'status', 'status'), S('status', '#fff', 'status', 'status'), S('status', 'status', 'status', 'Status'), S('status', 'status', 'status', null),
    S('status', 'status', 'status', 'status', 5), S('status', 'status', 'status', 'status', '2'), { ...ALL('status'), x: 1 }, { done: 'status', doing: 'status', width: null },
    { done: 'status', doing: 'status', planned: 'status', main: 'status' }, { ...ALL('status'), boundary_stroke: '#ffffff', boundary_stroke_w: 2 }]) {
    assert.equal(okStroke(bad), null, JSON.stringify(bad));
  }
});

test('b59 strokeColorFor: 골목길은 그 상태 칸, 메인 칸은 main — status = null(상태 색)', () => {
  const v = S('status', '#E03131', '#000000', '#00B8D9');
  assert.equal(strokeColorFor(v, 'alley', 'done'), null);
  assert.equal(strokeColorFor(v, 'alley', 'doing'), '#E03131');
  assert.equal(strokeColorFor(v, 'alley', 'planned'), '#000000');
  for (const st of ['done', 'doing', 'planned']) assert.equal(strokeColorFor(v, 'main', st), '#00B8D9');
  assert.equal(strokeColorFor(ALL('status'), 'main', 'done'), null);
});

test('b58 strokeFor: 관리자(도시 하나) = 서버 값만, 조사자 = 이 브라우저 → 서버 → 기본(상태 색·굵기 그대로 = 58차 전)', () => {
  const server = { 7: S('#ff0000', 'status', 'status', 'status', 2), 8: { boundary_stroke: 'bad', boundary_stroke_w: 2 }, 6: { boundary_stroke: '#ff0000', boundary_stroke_w: 2 } };
  const local = { done: '#00ff00', doing: 'status', planned: 'status', width: null };
  const def = ALL('status');
  assert.deepEqual(strokeFor({ shared: true, city: 7, server, local }), server[7]);
  assert.deepEqual(strokeFor({ shared: true, city: 6, server, local }), ALL('#ff0000', 2)); // 58차 서버 값
  assert.deepEqual(strokeFor({ shared: true, city: 9, server, local }), def);
  assert.deepEqual(strokeFor({ shared: false, city: 7, server, local }), S('#00ff00', 'status', 'status', 'status'));
  assert.deepEqual(strokeFor({ shared: false, city: 7, server, local: null }), server[7]);
  assert.deepEqual(strokeFor({ shared: false, city: 8, server, local: null }), def); // 틀린 서버 값 = 기본
  assert.deepEqual(strokeFor({ shared: false, city: 1, server: null, local: null }), def);
});

test('b58 localStroke: 도시마다 저장(새 모양)·지우기(기본으로), 58차 옛 값 읽기, 막힌 저장소·깨진 값도 던지지 않음', () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(localStroke(3), null);
  saveLocalStroke(3, { boundary_stroke: '#ffffff', boundary_stroke_w: 4 }); // 옛 모양을 받아도 새 모양으로 쓴다
  saveLocalStroke('all', { boundary_stroke: 'nope', boundary_stroke_w: 4 }); // 틀린 값 = 저장 안 함
  assert.deepEqual(localStroke(3), ALL('#ffffff', 4));
  assert.deepEqual(JSON.parse(store.get('ksa_map_stroke'))[3], ALL('#ffffff', 4));
  assert.equal(localStroke('all'), null);
  store.set('ksa_map_stroke', JSON.stringify({ 5: { boundary_stroke: '#E03131', boundary_stroke_w: null } })); // 58차가 남긴 값
  assert.deepEqual(localStroke(5), ALL('#E03131'));
  saveLocalStroke(5, null);
  assert.equal(localStroke(5), null);
  store.set('ksa_map_stroke', '{broken');
  assert.equal(localStroke(3), null);
  globalThis.localStorage = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
  assert.equal(localStroke(3), null);
  saveLocalStroke(3, ALL('#ffffff', 4)); // 던지지 않는다
  delete globalThis.localStorage;
});
