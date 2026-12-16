import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadWithPolys, putPolys, forgetMem } from './polystore.js';

// 가짜 Cache Storage(브라우저의 caches) — 상대 키는 http://x 기준으로.
function fakeCaches() {
  const store = new Map();
  const abs = (k) => new URL(k, 'http://x').href;
  const cache = {
    async match(k) {
      const v = store.get(abs(k));
      return v === undefined ? undefined : new Response(v);
    },
    async put(k, res) {
      store.set(abs(k), await res.text());
    },
    async keys() {
      return [...store.keys()].map((url) => ({ url }));
    },
    async delete(r) {
      return store.delete(r.url);
    },
  };
  return { store, caches: { open: async () => cache } };
}

const full = (rev, poly = [[[1, 2]]]) => ({ city_id: 7, poly_rev: rev, boundaries: [{ bid: 'A', status: '완료', polygon: poly }, { bid: 'B', polygon: null }] });
const lite = (rev) => ({ city_id: 7, poly_rev: rev, boundaries: [{ bid: 'A', status: '완료' }, { bid: 'B' }] });

function opts(lightRes, fullRes, calls) {
  return {
    light: async () => (calls.push('light'), lightRes()),
    full: async () => (calls.push('full'), fullRes()),
    scope: (d) => `city:${d.city_id}`,
    entries: (d) => d.boundaries.map((b) => [b.bid, b]),
  };
}

beforeEach(() => {
  forgetMem();
  delete globalThis.caches;
});

test('rev_match_reattaches_from_cache_storage', async () => {
  const fc = fakeCaches();
  globalThis.caches = fc.caches;
  await putPolys('city:7', 'r1', new Map([['A', [[[1, 2]]]], ['B', null]]));
  forgetMem(); // 새로고침한 것처럼 — 메모리 없이 Cache Storage에서
  const calls = [];
  const got = await loadWithPolys(opts(() => lite('r1'), () => full('r1'), calls));
  assert.deepEqual(calls, ['light']);
  assert.deepEqual(got.boundaries, full('r1').boundaries);
});

test('rev_mismatch_refetches_and_replaces_old_rev', async () => {
  const fc = fakeCaches();
  globalThis.caches = fc.caches;
  await putPolys('city:7', 'r1', new Map([['A', [[[1, 2]]]], ['B', null]]));
  const calls = [];
  const got = await loadWithPolys(opts(() => lite('r2'), () => full('r2', [[[9, 9]]]), calls));
  assert.deepEqual(calls, ['light', 'full']);
  assert.deepEqual(got.boundaries[0].polygon, [[[9, 9]]]); // 옛 모양을 그리지 않는다
  await new Promise((r) => setTimeout(r, 10)); // 보관은 기다리지 않고 뒤에서
  assert.deepEqual([...fc.store.keys()], ['http://x/__ksa_polys/city%3A7?rev=r2']); // 그 도시 옛 판은 지움
  // 다음은 보관본으로
  forgetMem();
  calls.length = 0;
  const again = await loadWithPolys(opts(() => lite('r2'), () => full('r2'), calls));
  assert.deepEqual(calls, ['light']);
  assert.deepEqual(again.boundaries[0].polygon, [[[9, 9]]]);
});

test('unknown_bid_refetches_even_with_same_rev', async () => {
  globalThis.caches = fakeCaches().caches;
  await putPolys('city:7', 'r1', new Map([['A', [[[1, 2]]]]]));
  const calls = [];
  await loadWithPolys(opts(() => lite('r1'), () => full('r1'), calls));
  assert.deepEqual(calls, ['light', 'full']);
});

test('storage_throwing_falls_back_to_full_then_memory', async () => {
  globalThis.caches = { open: async () => { throw new Error('SecurityError'); } };
  const calls = [];
  const got = await loadWithPolys(opts(() => lite('r1'), () => full('r1'), calls));
  assert.deepEqual(calls, ['light', 'full']);
  assert.deepEqual(got, full('r1'));
  calls.length = 0;
  const again = await loadWithPolys(opts(() => lite('r1'), () => full('r1'), calls)); // 이 탭 메모리에서
  assert.deepEqual(calls, ['light']);
  assert.deepEqual(again.boundaries, full('r1').boundaries);
  // caches 자체가 없는 브라우저도
  delete globalThis.caches;
  forgetMem();
  calls.length = 0;
  assert.deepEqual(await loadWithPolys(opts(() => lite('r1'), () => full('r1'), calls)), full('r1'));
  assert.deepEqual(calls, ['light', 'full']);
});

test('cities_never_mix', async () => {
  globalThis.caches = fakeCaches().caches;
  await putPolys('city:7', 'r1', new Map([['A', [[[1, 2]]]], ['B', null]]));
  const calls = [];
  const other = () => ({ ...lite('r1'), city_id: 8 });
  await loadWithPolys(opts(other, () => ({ ...full('r1'), city_id: 8 }), calls));
  assert.deepEqual(calls, ['light', 'full']); // 같은 rev라도 다른 도시 칸
});

test('server_without_rev_uses_full', async () => {
  const calls = [];
  const res = await loadWithPolys(opts(() => ({ ...lite(undefined) }), () => full(undefined), calls)); // 11차 overview light처럼 폴리곤 없음
  assert.deepEqual(calls, ['light', 'full']);
  assert.equal(res.boundaries.length, 2);
});

test('old_server_light_with_polygons_is_used_as_is', async () => {
  // 옛 Edge: polygons:false를 몰라 폴리곤까지 주고 rev 없음 → 그대로 쓴다(full 다시 안 받음)
  const calls = [];
  const res = await loadWithPolys(opts(() => full(undefined), () => full(undefined), calls));
  assert.deepEqual(calls, ['light']);
  assert.equal(res.boundaries[0].polygon.length, 1);
});
