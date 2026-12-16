// 36차 리뷰 R1-I2: loadLeaflet — 받는 중엔 스크립트를 두 번 넣지 않고, 시간 초과에도 CSS·스크립트 태그는 남기며,
// 늦게 온 스크립트를 다음 호출이 그대로 쓴다. 오류면 태그를 빼고 다음 호출이 새로 넣는다. (가짜 document — 브라우저 없음)
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

class FakeEl extends EventTarget {
  constructor(tag) {
    super();
    this.tag = tag;
    this.isConnected = false;
  }
  remove() {
    this.isConnected = false;
    head.items = head.items.filter((x) => x !== this);
  }
}
const head = {
  items: [],
  append(...els) {
    for (const e of els) {
      e.isConnected = true;
      this.items.push(e);
    }
  },
};
globalThis.document = { head, createElement: (t) => new FakeEl(t) };
const { loadLeaflet } = await import('./map_leaflet.js');
const scripts = () => head.items.filter((e) => e.tag === 'script');
const links = () => head.items.filter((e) => e.tag === 'link');
const settled = async (p) => {
  let r = 'pending';
  p.then(() => (r = 'ok'), () => (r = 'fail'));
  await new Promise((res) => setImmediate(res));
  return r;
};

beforeEach(() => {
  delete globalThis.L;
});

test('loadLeaflet: 시간 초과 → 태그는 남기고 이번만 실패, 다시 불러도 스크립트는 하나, 늦게 오면 그것으로 성공', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const p1 = loadLeaflet();
    assert.equal(scripts().length, 1);
    assert.equal(links().length, 1);
    assert.equal(loadLeaflet(), p1, '받는 중엔 같은 약속');
    mock.timers.tick(15_000);
    assert.equal(await settled(p1), 'fail');
    assert.equal(links().length, 1, 'CSS는 남는다');
    assert.equal(scripts().length, 1, '받는 중 스크립트도 남는다');
    const p2 = loadLeaflet(); // 다시 — 새 스크립트를 넣지 않는다
    assert.equal(scripts().length, 1);
    globalThis.L = {}; // 늦게 온 스크립트가 돈다
    scripts()[0].dispatchEvent(new Event('load'));
    assert.equal(await settled(p2), 'ok');
    assert.equal(await settled(loadLeaflet()), 'ok');
    assert.equal(scripts().length, 1);
    assert.equal(links().length, 1);
  } finally {
    mock.timers.reset();
  }
});

test('loadLeaflet: L이 이미 있어도 CSS가 없으면 넣는다', async () => {
  for (const l of links()) l.remove();
  globalThis.L = {};
  assert.equal(await settled(loadLeaflet()), 'ok');
  assert.equal(links().length, 1);
});

test('loadLeaflet: 스크립트 오류 → 태그를 빼고 실패, 다음 호출이 새로 넣는다', async () => {
  for (const s of scripts()) s.remove();
  const p = loadLeaflet();
  const first = scripts().at(-1);
  first.dispatchEvent(new Event('error'));
  assert.equal(await settled(p), 'fail');
  assert.equal(scripts().length, 0);
  const p2 = loadLeaflet();
  assert.equal(scripts().length, 1);
  assert.notEqual(scripts()[0], first);
  scripts()[0].dispatchEvent(new Event('error')); // 정리(15초 타이머가 남지 않게)
  assert.equal(await settled(p2), 'fail');
});
