// 38차 테스트용 작은 zip 만들기(web/js/lib/unzip.test.js·e2e가 같이 쓴다). entries = [[이름, 바이트|글, 'store'|'deflate']].
// UTF-8 이름 플래그(11)를 켠다. CRC는 0(읽는 쪽이 보지 않는다 — 크기만 맞춘다).
import { deflateRawSync } from 'node:zlib';

export function makeZip(entries) {
  const enc = new TextEncoder();
  const locals = [];
  const cens = [];
  let off = 0;
  for (const [name, content, how] of entries) {
    const n = enc.encode(name);
    const data = typeof content === 'string' ? enc.encode(content) : Uint8Array.from(content);
    const body = how === 'deflate' ? new Uint8Array(deflateRawSync(data)) : data;
    const method = how === 'deflate' ? 8 : 0;
    const loc = new Uint8Array(30 + n.length);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, n.length, true);
    loc.set(n, 30);
    const cen = new Uint8Array(46 + n.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, n.length, true);
    cv.setUint32(42, off, true);
    cen.set(n, 46);
    locals.push(loc, body);
    cens.push(cen);
    off += loc.length + body.length;
  }
  const cenLen = cens.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cenLen, true);
  ev.setUint32(16, off, true);
  const parts = [...locals, ...cens, end];
  const out = new Uint8Array(parts.reduce((a, x) => a + x.length, 0));
  let p = 0;
  for (const x of parts) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}
