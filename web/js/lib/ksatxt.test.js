import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseKsaTxt, writeKsaTxt, decodeTxt, txtPreview } from './ksatxt.js';
import { text } from './fixtures.helper.js';

test('txt_lat_lon_order', () => {
  const t = parseKsaTxt('# KSA Explorer drive area v2\n[Polygon]\n24.79381 46.63089\n24.79678 46.63792\n[SelectedLinkOffsets]\n413045 24.79019 46.63339\n');
  assert.deepEqual(t.polygon, [[46.63089, 24.79381], [46.63792, 24.79678]]); // [lon, lat]
  assert.deepEqual(t.offsets, [413045]);
});

test('txt_duplicate_offsets_once', () => {
  // fixture ZD_001: 0, 1, 0(중복), 3(오프셋만 있는 줄)
  assert.deepEqual(parseKsaTxt(text('ZD_001.txt')).offsets, [0, 1, 3]);
  assert.deepEqual(parseKsaTxt(text('ZD_002.txt')).offsets, [7, 8]); // CRLF
});

test('txt_bad_throws', () => {
  for (const bad of [
    '',
    '# 머리줄만\n24.1 46.2\n', // 54차: [Polygon] 머리가 없으면 여전히 bad_txt(오프셋 머리만 없는 건 이제 0개)
    '[SelectedLinkOffsets]\n1\n', // 폴리곤 섹션 없음
    '[Polygon]\n21 abc\n[SelectedLinkOffsets]\n1\n',
    '[Polygon]\n21 39\n[SelectedLinkOffsets]\nx 21 39\n',
    '[Polygon]\n21 39\n[SelectedLinkOffsets]\n1.5\n',
    '[Polygon]\n21 39\n[SelectedLinkOffsets]\n-1\n',
  ]) assert.throws(() => parseKsaTxt(bad), { message: 'bad_txt' }, JSON.stringify(bad));
});

// KSA Explorer 실제 txt 모양: 머리줄·CRLF·소수 5자리·닫힌 ring. 88차: 링크가 없으면 [SelectedLinkOffsets] 머리줄도 없다(빈 머리줄 = KSA 링크 0개).
test('write_txt_polygon_only_round_trip', () => {
  const ring = [[46.63089, 24.79381], [46.63792, 24.79678], [46.65189, 24.8028]]; // 안 닫힘 → 첫 점을 붙인다
  const t = writeKsaTxt(ring);
  assert.equal(t, '# KSA Explorer drive area v2\r\n[Polygon]\r\n24.79381 46.63089\r\n24.79678 46.63792\r\n24.80280 46.65189\r\n24.79381 46.63089\r\n');
  assert.ok(!t.includes('[SelectedLinkOffsets]'));
  // 88차: 엔진(engine/autotxt.py f5)과 같은 반올림 — float32 값이 정확히 반(1/64 배수)이면 큰 쪽
  assert.equal(writeKsaTxt([[46.015625, -24.015625]]).split('\r\n')[2], '-24.01563 46.01563');
  assert.deepEqual(parseKsaTxt(t), { polygon: [...ring, ring[0]], offsets: [] });
  const closed = [[1, 2], [3, 2], [3, 4], [1, 2]]; // 이미 닫힘 → 그대로
  assert.deepEqual(parseKsaTxt(writeKsaTxt(closed)), { polygon: closed, offsets: [] });
});

// 54차: 너그러운 읽기 — BOM, 머리 대소문자·빈칸·단수, 탭·쉼표, 오프셋 머리 없음 = 0개
test('txt_tolerant_headers_and_separators', () => {
  const want = { polygon: [[46.2, 24.1], [46.4, 24.3]], offsets: [5, 7] };
  for (const t of [
    '﻿# KSA Explorer drive area v2\r\n[Polygon]\r\n24.1 46.2\r\n24.3 46.4\r\n[SelectedLinkOffsets]\r\n5\r\n7\r\n',
    '[ Polygon ]\n24.1\t46.2\n24.3,46.4\n[SELECTEDLINKOFFSETS]\n5\t24.1\t46.2\n7, 24.3, 46.4\n',
    '[polygon]\r24.1, 46.2\r24.3 ,46.4\r[Selected Link Offset]\r5\r7\r', // CR만 · 단수
  ]) assert.deepEqual(parseKsaTxt(t), want, JSON.stringify(t));
  assert.deepEqual(parseKsaTxt('[Polygon]\n21 39\n'), { polygon: [[39, 21]], offsets: [] }); // 빈 오프셋 섹션을 아예 안 씀
  assert.deepEqual(parseKsaTxt('[Polygon]\n21 39\n[Other]\nzzz\n'), { polygon: [[39, 21]], offsets: [] }); // 모르는 섹션은 건너뜀
});

const u16 = (s, be = false) => {
  const b = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    b[2 * i + (be ? 1 : 0)] = s.charCodeAt(i) & 255;
    b[2 * i + (be ? 0 : 1)] = s.charCodeAt(i) >> 8;
  }
  return b;
};
const cat = (...p) => Uint8Array.from(p.flatMap((x) => [...x]));

test('decodeTxt_bom_utf16_utf8', () => {
  const s = '# KSA Explorer drive area v2\r\n[Polygon]\r\n24.1 46.2\r\n[SelectedLinkOffsets]\r\n';
  const utf8 = new TextEncoder().encode(s);
  for (const [b, enc] of [
    [utf8, 'utf-8'],
    [cat([0xef, 0xbb, 0xbf], utf8), 'utf-8-bom'],
    [cat([0xff, 0xfe], u16(s)), 'utf-16le'],
    [cat([0xfe, 0xff], u16(s, true)), 'utf-16be'],
    [u16(s), 'utf-16le'], // BOM 없음 — 홀수 자리 NUL
    [u16(s, true), 'utf-16be'],
  ]) {
    const d = decodeTxt(b);
    assert.deepEqual(d, { text: s, encoding: enc }, enc);
    assert.equal(parseKsaTxt(d.text).polygon.length, 1, enc);
  }
  assert.deepEqual(decodeTxt(new Uint8Array(0)), { text: '', encoding: 'utf-8' });
});

test('bad_txt_preview_windows1256', () => {
  // 아랍어 Windows-1256 바이트 + 머리 없음 → UTF-8로 깨진 글, bad_txt, 단서엔 첫 줄 60자·인코딩·크기만
  const b = cat([0xc7, 0xe1, 0xd1, 0xed, 0xc7, 0xd6, 0x09], new TextEncoder().encode('x'.repeat(80) + '\r\nsecond line\r\n'));
  const d = decodeTxt(b);
  assert.equal(d.encoding, 'not-utf-8');
  assert.throws(() => parseKsaTxt(d.text), { message: 'bad_txt' });
  const p = txtPreview(d.text, { encoding: d.encoding, bytes: 5837 });
  assert.match(p, /^첫 줄: '�+x+…', 인코딩 not-utf-8, 5\.7 KB$/);
  assert.equal([...p.slice(p.indexOf("'") + 1, p.indexOf('…'))].length, 60);
  assert.ok(!p.includes('second'));
  assert.equal(txtPreview('\n  \n\u0000ab\tc\n', { encoding: 'utf-8', bytes: 12 }), "첫 줄: 'abc', 인코딩 utf-8, 12 B"); // 빈 줄 건너뜀, 제어 문자 뺌
  assert.equal(txtPreview(undefined), "첫 줄: ''");
});

test('writeKsaTxt: 63차 링크 묶음 — [SelectedLinkOffsets]에 오프셋 한 줄씩, 다시 읽으면 같은 값', () => {
  const ring = [[46.1, 24.1], [46.2, 24.1], [46.2, 24.2], [46.1, 24.1]];
  const t = writeKsaTxt(ring, [7, 3, 12]);
  assert.ok(t.endsWith('[SelectedLinkOffsets]\r\n7\r\n3\r\n12\r\n'));
  assert.deepEqual(parseKsaTxt(t).offsets, [7, 3, 12]);
});
