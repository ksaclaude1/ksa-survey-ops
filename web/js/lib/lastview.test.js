import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { lastView, lastViewer, saveView, initialPanel, saveMapPanel, mapNeeded } from './lastview.js';

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

beforeEach(() => {
  globalThis.localStorage = memStorage();
});

test('per_user_last_view', () => {
  assert.equal(lastView(), '');
  assert.equal(lastViewer(), null);
  saveView('가', '#city=3');
  saveView('나', '#city=all&view=map');
  assert.equal(lastViewer(), '나');
  assert.equal(lastView(), '#city=all&view=map');
  assert.equal(lastView('가'), '#city=3');
  assert.equal(lastView('다'), '');
  saveView(undefined, '#city=9'); // 이름 모르면 안 담음
  assert.equal(lastViewer(), '나');
});

test('storage_throwing_or_garbage_is_ignored', () => {
  globalThis.localStorage.setItem('ksa_last_view', '{깨짐');
  assert.equal(lastView(), '');
  globalThis.localStorage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
  assert.doesNotThrow(() => saveView('가', '#city=1'));
  assert.equal(lastView('가'), '');
  assert.equal(lastViewer(), null);
});

// 41차: 지도 패널 상태 — 보통(normal)·최소화(min)·최대화(max). max는 주소(&view=map)가 정하고, 저장은 normal/min만.
test('b41_map_panel_state_default_persist_lazy', () => {
  assert.equal(initialPanel('관', true), 'normal'); // 관리자 기본 = 보통
  assert.equal(initialPanel('조', false), 'normal'); // 60차: 조사자 기본도 보통(지도 중심)
  assert.equal(initialPanel('관', true, { phone: true }), 'normal'); // 60차: 휴대폰도 기본 보통(지도가 위)
  assert.equal(initialPanel('조', false, { hashMap: true }), 'max'); // 지도 전체 주소는 최대화로 연다
  saveMapPanel('관', 'min');
  saveMapPanel('조', 'normal');
  assert.equal(initialPanel('관', true), 'min');
  assert.equal(initialPanel('조', false, { phone: true }), 'normal'); // 고른 값이 휴대폰 기본보다 먼저
  assert.equal(initialPanel('다른', false), 'normal'); // 남의 선택은 안 따라간다(60차: 기본 = 보통)
  saveMapPanel('관', 'max'); // max는 normal로 기억(돌아간 뒤에도 펼친 채 — 36차 리뷰 M4)
  assert.equal(initialPanel('관', true), 'normal');
  // 36차 값(true/false)도 읽는다
  globalThis.localStorage.setItem('ksa_map_open', JSON.stringify({ 옛: true, 접: false }));
  assert.equal(initialPanel('옛', false), 'normal');
  assert.equal(initialPanel('접', true), 'min');
  // 게으른 지도: min이면 지도를 안 만든다
  assert.deepEqual(['normal', 'min', 'max'].map(mapNeeded), [true, false, true]);
  globalThis.localStorage.setItem('ksa_map_open', '{깨짐');
  assert.equal(initialPanel('관', true), 'normal'); // 깨진 값 → 기본
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(initialPanel('조', false), 'normal'); // 60차: 기본 = 보통
  saveMapPanel('조', 'normal'); // 던지지 않는다
});

// 72차: 지도는 켜진 게 기본 — 고른 적 없으면(누구든·어느 폭이든) 켬, 최소화를 고른 사람만 최소화
test('b72_map_default_on_unless_chose_min', () => {
  for (const admin of [true, false]) for (const phone of [true, false]) assert.equal(initialPanel('처음', admin, { phone }), 'normal');
  saveMapPanel('끈사람', 'min');
  for (const phone of [true, false]) assert.equal(initialPanel('끈사람', false, { phone }), 'min');
  saveMapPanel('끈사람', 'normal');
  assert.equal(initialPanel('끈사람', false), 'normal');
});
