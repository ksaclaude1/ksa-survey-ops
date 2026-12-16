import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { md5Hex, Md5, md5Blob } from './md5.js';

const enc = (s) => new TextEncoder().encode(s);

test('md5_rfc1321_vectors', () => {
  const vectors = [
    ['', 'd41d8cd98f00b204e9800998ecf8427e'],
    ['a', '0cc175b9c0f1b6a831c399e269772661'],
    ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
    ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'd174ab98d277d9f5a5611c2c9f419d9f'],
    ['12345678901234567890123456789012345678901234567890123456789012345678901234567890', '57edf4a22be3c955ac49da2e2107b67a'],
  ];
  for (const [s, hex] of vectors) assert.equal(md5Hex(enc(s)), hex, JSON.stringify(s));
});

test('md5_chunked_equals_one_shot_and_node', () => {
  const data = new Uint8Array(200_003);
  for (let i = 0; i < data.length; i++) data[i] = (i * 2654435761) >>> 24;
  const want = createHash('md5').update(data).digest('hex');
  assert.equal(md5Hex(data), want);
  // 64바이트 경계에 안 맞는 크기들로 나눠 넣어도 같아야 한다
  for (const step of [1, 63, 64, 65, 4096, 99_999]) {
    const h = new Md5();
    for (let i = 0; i < data.length; i += step) h.update(data.subarray(i, i + step));
    assert.equal(h.hex(), want, `step ${step}`);
  }
});

test('md5_padding_lengths_55_56_64', () => {
  for (const n of [55, 56, 57, 63, 64, 119, 120]) {
    const data = new Uint8Array(n).fill(0x61);
    assert.equal(md5Hex(data), createHash('md5').update(data).digest('hex'), `len ${n}`);
  }
});

test('md5Blob_reads_in_chunks_with_progress', async () => {
  const data = new Uint8Array(10_000).map((_, i) => i & 0xff);
  const seen = [];
  const hex = await md5Blob(new Blob([data]), (done, total) => seen.push([done, total]), 3000);
  assert.equal(hex, createHash('md5').update(data).digest('hex'));
  assert.deepEqual(seen, [[3000, 10000], [6000, 10000], [9000, 10000], [10000, 10000]]);
});
