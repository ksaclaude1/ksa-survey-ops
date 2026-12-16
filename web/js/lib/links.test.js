import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readLinkLengths, sumLengthM } from './links.js';
import { parseKsaTxt } from './ksatxt.js';
import { buf, text, expected } from './fixtures.helper.js';

const close3 = (a, b) => assert.ok(Math.abs(a - b) < 5e-4, `${a} != ${b}`);

test('length_matches_engine', () => {
  const lengths = readLinkLengths(buf('link.dbf'));
  assert.deepEqual([...lengths], expected.link_lengths_m);
  for (const id of ['ZD_001', 'ZD_002']) {
    const r = sumLengthM(lengths, parseKsaTxt(text(`${id}.txt`)).offsets);
    close3(r.length_m, expected.txt[id].length_m);
    assert.deepEqual(r.bad, []);
  }
});

test('links_dbf_equals_link_dat', () => {
  // _link.dat 식(globals): 레코드 i의 바이트 i*28+12 u32 LE >>16 & 0x1FFF
  const dat = new DataView(buf('_link.dat'));
  const fromDat = [];
  for (let i = 0; i < dat.byteLength / 28; i++) fromDat.push((dat.getUint32(i * 28 + 12, true) >>> 16) & 0x1fff);
  assert.deepEqual([...readLinkLengths(buf('link.dbf'))], fromDat);
});

test('deleted_row_keeps_slot', () => {
  const l = readLinkLengths(buf('link_deleted.dbf'));
  assert.equal(l.length, 10);
  assert.equal(l[3], 0);
  assert.equal(l[4], expected.link_lengths_m[4]);
});

test('no_link_len_field', () => {
  assert.throws(() => readLinkLengths(buf('nolen.dbf')), { message: 'no_link_len' });
});

test('sum_bad_offsets_collected', () => {
  const r = sumLengthM(new Float64Array([10, 20, 30]), [0, 2, 3, 99]);
  assert.equal(r.length_m, 40);
  assert.deepEqual(r.bad, [3, 99]);
  assert.equal(r.count, 2); // mask 없음 → 범위 안 오프셋 전부(bad 뺴고)
});

// 51차 보정 4: txt는 그대로 — 등급·LINK_K 거르기 없음, 같은 오프셋은 한 번, roadK를 주면 등급별 몫(RK4 = by_k[4]).
test('sum_length_takes_txt_as_is_once', () => {
  const r = sumLengthM(new Float64Array([10, 20, 30]), [0, 1, 1, 2, 0], Uint8Array.from([2, 4, 4]));
  assert.deepEqual(r, { length_m: 60, bad: [], count: 3, by_k: { 2: 10, 4: 50 } });
});
