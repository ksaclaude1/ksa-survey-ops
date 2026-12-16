import test from 'node:test';
import assert from 'node:assert/strict';
import { linkLru, pkBytes } from './linkmem.js';

const pk = (mb) => ({ n: 1, coords: new Float64Array((mb * 1e6) / 8) });

test('pkBytes: typed array 바이트 합(숫자는 안 센다)', () => {
  assert.equal(pkBytes({ n: 3, a: new Uint8Array(10), b: new Float64Array(2) }), 26);
});

test('linkLru: 도시 수 상한 — 가장 오래 안 쓴 것부터 놓고, get은 최근으로 올린다', () => {
  const lru = linkLru({ max: 2, maxBytes: 1e9 });
  lru.put(1, 'a', pk(1));
  lru.put(2, 'b', pk(1));
  assert.equal(lru.get(1).key, 'a'); // 1이 최근
  lru.put(3, 'c', pk(1));
  assert.deepEqual(lru.ids(), [1, 3]); // 2를 놓음
  assert.equal(lru.get(2), null);
  lru.put(1, 'a2', pk(1)); // 같은 도시 새 key → 바꿔 넣음
  assert.equal(lru.get(1).key, 'a2');
  assert.equal(lru.bytes, 2e6);
});

test('linkLru: 크기 상한 — 합이 넘으면 오래된 것부터, 혼자 넘는 도시는 안 든다', () => {
  const lru = linkLru({ max: 3, maxBytes: 100e6 });
  lru.put(1, 'a', pk(60));
  lru.put(2, 'b', pk(30));
  lru.put(3, 'c', pk(30)); // 120 > 100 → 1을 놓음
  assert.deepEqual(lru.ids(), [2, 3]);
  assert.equal(lru.bytes, 60e6);
  lru.put(4, 'd', pk(150));
  assert.equal(lru.get(4), null);
  assert.deepEqual(lru.ids(), [2, 3]);
  lru.drop(2);
  lru.clear();
  assert.equal(lru.bytes, 0);
});

test('리뷰 I1: peek은 보기만 — 차례를 안 올려 다음 put이 그 도시를 밀어낸다', () => {
  const lru = linkLru({ max: 2, maxBytes: 1e9 });
  lru.put(1, 'a', pk(1));
  lru.put(2, 'b', pk(1));
  assert.equal(lru.peek(1).key, 'a');
  assert.equal(lru.peek(9), null);
  lru.put(3, 'c', pk(1));
  assert.deepEqual(lru.ids(), [2, 3]); // get이었으면 1이 남고 2가 빠졌다
});
