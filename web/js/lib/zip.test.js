// 62차 zip(저장만, 압축 없음) — 다시 읽어 구조·CRC·UTF-8 이름(한글 폴더)을 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipStore, crc32 } from './zip.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

// 아주 작은 읽기(가운데 목록 → 로컬 머리 → 내용) — 쓰기와 따로 짠 것(같은 실수를 되풀이하지 않게 오프셋을 직접 읽는다).
function readZip(u8) {
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const eocd = u8.length - 22;
  assert.equal(v.getUint32(eocd, true), 0x06054b50, 'EOCD');
  const count = v.getUint16(eocd + 10, true);
  const cenSize = v.getUint32(eocd + 12, true);
  let p = v.getUint32(eocd + 16, true);
  assert.equal(p + cenSize, eocd, '가운데 목록 끝 = EOCD');
  const out = [];
  for (let i = 0; i < count; i++) {
    assert.equal(v.getUint32(p, true), 0x02014b50, '가운데 머리');
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const size = v.getUint32(p + 20, true);
    const usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true);
    const off = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    assert.equal(v.getUint32(off, true), 0x04034b50, '로컬 머리');
    assert.equal(v.getUint32(off + 14, true), crc, '로컬 CRC = 가운데 CRC');
    const lnlen = v.getUint16(off + 26, true);
    const elen = v.getUint16(off + 28, true);
    const data = u8.subarray(off + 30 + lnlen + elen, off + 30 + lnlen + elen + size);
    out.push({ name, flags, method, crc, size, usize, data, time: v.getUint16(p + 12, true), date: v.getUint16(p + 14, true) });
    p += 46 + nlen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return out;
}

test('b62_crc32_known_values', () => {
  assert.equal(crc32(enc.encode('')), 0);
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926); // 표준 검사 값
  assert.equal(crc32(enc.encode('The quick brown fox jumps over the lazy dog')), 0x414fa339);
});

test('b62_zip_round_trip_korean_folders', () => {
  const txt = '# KSA Explorer drive area v2\r\n[Polygon]\r\n24.70000 46.60000\r\n[SelectedLinkOffsets]\r\n';
  const entries = [
    { name: '김봉근/ZD_001.txt', data: txt },
    { name: '미배정/ZD_002.txt', data: enc.encode('abc') },
    { name: '메인도로/말릭1/1.txt', data: new Uint8Array(0) },
  ];
  const z = zipStore(entries, new Date(2026, 10, 10, 13, 45, 30));
  const got = readZip(z);
  assert.deepEqual(got.map((e) => e.name), entries.map((e) => e.name));
  for (const [i, e] of got.entries()) {
    const want = typeof entries[i].data === 'string' ? enc.encode(entries[i].data) : entries[i].data;
    assert.equal(e.flags & 0x0800, 0x0800, 'UTF-8 이름 플래그(11)');
    assert.equal(e.method, 0, '저장만');
    assert.equal(e.size, want.length);
    assert.equal(e.usize, want.length);
    assert.deepEqual([...e.data], [...want]);
    assert.equal(e.crc, crc32(want));
    assert.equal(e.time, (13 << 11) | (45 << 5) | 15, 'DOS 시각(2초 단위)');
    assert.equal(e.date, ((2026 - 1980) << 9) | (11 << 5) | 10, 'DOS 날짜');
  }
});

test('b62_zip_empty_is_valid', () => {
  const z = zipStore([]);
  assert.equal(z.length, 22);
  assert.deepEqual(readZip(z), []);
});
