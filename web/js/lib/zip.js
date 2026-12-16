// 62차: 아주 작은 zip 쓰기 — 저장만(압축 없음, txt 몇 KB라 충분), UTF-8 이름(플래그 11: Windows 탐색기가 한글 폴더·이름을 바로 읽는다),
// CRC32, DOS 시각. 폴더는 따로 항목을 만들지 않고 이름의 '/'로(탐색기·7-Zip·Python zipfile 모두 폴더로 보인다).
// ponytail: zip64 없음 — 항목 65,535개·전체 4 GB까지(txt 수천 개 = 수 MB).

let table = null;
/** CRC-32(IEEE, zip과 같은 것). */
export function crc32(u8) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = table[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * entries = [{name: 'a/b.txt', data: Uint8Array | string}] → zip 바이트(Uint8Array). date = 모든 항목의 수정 시각(그 PC 시각대).
 */
export function zipStore(entries, date = new Date()) {
  const enc = new TextEncoder();
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts = [];
  const cens = [];
  let off = 0;
  for (const { name, data } of entries) {
    const n = enc.encode(name);
    const body = typeof data === 'string' ? enc.encode(data) : data;
    const crc = crc32(body);
    const head = (sig, size) => {
      const h = new Uint8Array(size + n.length);
      const v = new DataView(h.buffer);
      v.setUint32(0, sig, true);
      return [h, v];
    };
    const [loc, lv] = head(0x04034b50, 30);
    lv.setUint16(4, 20, true); // 풀 판
    lv.setUint16(6, 0x0800, true); // UTF-8 이름
    lv.setUint16(10, time, true);
    lv.setUint16(12, day, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, body.length, true);
    lv.setUint16(26, n.length, true);
    loc.set(n, 30);
    const [cen, cv] = head(0x02014b50, 46);
    cv.setUint16(4, 20, true); // 만든 판
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, day, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, body.length, true);
    cv.setUint16(28, n.length, true);
    cv.setUint32(42, off, true);
    cen.set(n, 46);
    parts.push(loc, body);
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
  const all = [...parts, ...cens, end];
  const out = new Uint8Array(off + cenLen + 22);
  let p = 0;
  for (const x of all) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}
