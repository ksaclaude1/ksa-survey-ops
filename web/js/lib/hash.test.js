import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHash, cityHash } from './hash.js';

test('parse_city_only', () => {
  assert.deepEqual(parseHash('#city=12'), { cityId: 12, map: false });
});

test('parse_city_with_map_view', () => {
  assert.deepEqual(parseHash('#city=7&view=map'), { cityId: 7, map: true });
});

test('parse_unknown_shapes_are_empty', () => {
  for (const h of ['', '#', '#city=', '#city=x', '#view=map', '#city=1&view=list', '#city=1&view=map&x=1', undefined]) {
    assert.deepEqual(parseHash(h), { cityId: null, map: false }, String(h));
  }
});

test('city_hash_round_trips', () => {
  assert.equal(cityHash(3, false), '#city=3');
  assert.equal(cityHash(3, true), '#city=3&view=map');
  assert.equal(cityHash(null, true), '');
  assert.deepEqual(parseHash(cityHash(42, true)), { cityId: 42, map: true });
});

test('all_tab_hash', () => {
  assert.deepEqual(parseHash('#city=all'), { cityId: 'all', map: false });
  assert.deepEqual(parseHash('#city=all&view=map'), { cityId: 'all', map: true });
  assert.equal(cityHash('all', true), '#city=all&view=map');
  assert.deepEqual(parseHash('#city=allx'), { cityId: null, map: false });
});
