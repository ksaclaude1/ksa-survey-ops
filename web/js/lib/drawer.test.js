import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawerState, saveDrawerState, stepState, cycleState, stateShift, snapState, panelPad, panelWidths, savePanelWidth, clampPanelW, PANEL_MIN } from './drawer.js';

function withStorage(fn, store = new Map()) {
  const old = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  try {
    return fn(store);
  } finally {
    globalThis.localStorage = old;
  }
}

test('서랍 상태: 사람마다 저장·읽기, 모르는 값·없음 = peek, 저장소가 막혀도 peek', () => {
  withStorage(() => {
    assert.equal(drawerState('김봉근'), 'peek');
    saveDrawerState('김봉근', 'half');
    saveDrawerState('배준호', 'full');
    saveDrawerState('배준호', 'nope'); // 무시
    assert.equal(drawerState('김봉근'), 'half');
    assert.equal(drawerState('배준호'), 'full');
  });
  withStorage((s) => {
    s.set('ksa_drawer', '{broken');
    assert.equal(drawerState('김봉근'), 'peek');
  });
  const old = globalThis.localStorage;
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  try {
    assert.equal(drawerState('x'), 'peek');
    saveDrawerState('x', 'full'); // 던지지 않는다
  } finally {
    globalThis.localStorage = old;
  }
});

test('서랍 단계: 위·아래 한 칸, 끝에서 멈춤, 단추는 돌아감', () => {
  assert.equal(stepState('peek', 1), 'half');
  assert.equal(stepState('full', 1), 'full');
  assert.equal(stepState('peek', -1), 'peek');
  assert.equal(stepState('full', -1), 'half');
  assert.deepEqual(['peek', 'half', 'full'].map(cycleState), ['half', 'full', 'peek']);
});

test('서랍 올림 거리: peek 0 · half = 지도 절반까지 · full = 지도 전체', () => {
  assert.equal(stateShift('peek', 800, 120), 0);
  assert.equal(stateShift('half', 800, 120), 280);
  assert.equal(stateShift('full', 800, 120), 680);
  assert.equal(stateShift('half', 100, 120), 0); // 지도가 더 낮으면 0
});

test('끌어 놓기: 속도로 내다본 자리에서 가장 가까운 상태', () => {
  assert.equal(snapState(10, 0, 800, 120), 'peek');
  assert.equal(snapState(300, 0, 800, 120), 'half');
  assert.equal(snapState(600, 0, 800, 120), 'full');
  assert.equal(snapState(40, 500, 800, 120), 'half'); // 위로 휙 — 놓은 곳은 peek 근처지만 half로
  assert.equal(snapState(300, -1500, 800, 120), 'peek'); // 아래로 휙
});

test('지도 맞추기 여백: 왼쪽·오른쪽 패널과 아래 서랍만큼, 좁으면 기본 여백', () => {
  const canvas = { left: 0, top: 0, right: 1440, bottom: 844, width: 1440, height: 844 };
  const r = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const p = panelPad(canvas, [r(16, 16, 372, 600), r(1004, 72, 420, 300), r(16, 724, 1408, 400)], 16);
  assert.deepEqual(p, { top: 16, right: 452, bottom: 136, left: 404 });
  assert.deepEqual(panelPad(canvas, [r(16, 16, 700, 600), r(700, 72, 700, 300)], 16), { top: 16, right: 16, bottom: 16, left: 16 });
  assert.deepEqual(panelPad(canvas, [r(2000, 0, 100, 100), null], 16), { top: 16, right: 16, bottom: 16, left: 16 }); // 지도 밖
});

test('b72 패널 폭: 최소 280 · 지도 30% 이상 남김 · 사람마다 저장 · 되돌리기 · 저장소가 막혀도', () => {
  assert.equal(PANEL_MIN, 280);
  assert.equal(clampPanelW(100, 1440, 420), 280); // 최소
  assert.equal(clampPanelW(500, 1440, 420), 500); // 안쪽
  assert.equal(clampPanelW(900, 1440, 420), 555); // ⌊1008 − 420 − 32⌋ — 지도 = 1440 − 32 − 555 − 420 = 433 ≥ 30%
  assert.ok(1440 - 32 - clampPanelW(900, 1440, 420) - 420 >= 1440 * 0.3);
  assert.equal(clampPanelW(400, 1024, 600), 280); // 최대가 최소보다 작으면 최소
  withStorage(() => {
    assert.deepEqual(panelWidths('김봉근'), {});
    savePanelWidth('김봉근', 'left', 420.4);
    savePanelWidth('김봉근', 'right', 300);
    savePanelWidth('배준호', 'right', 500);
    assert.deepEqual(panelWidths('김봉근'), { left: 420, right: 300 });
    savePanelWidth('김봉근', 'left', null); // 두 번 누르기 = 기본
    assert.deepEqual(panelWidths('김봉근'), { right: 300 });
    assert.deepEqual(panelWidths('배준호'), { right: 500 });
  });
  withStorage((s) => {
    s.set('ksa_panel_w', '{"x":{"left":"wide"}}');
    assert.deepEqual(panelWidths('x'), {});
  });
  const old = globalThis.localStorage;
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  try {
    assert.deepEqual(panelWidths('x'), {});
    savePanelWidth('x', 'left', 400); // 던지지 않는다
  } finally {
    globalThis.localStorage = old;
  }
});
