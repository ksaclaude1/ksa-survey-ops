// MD5 (RFC 1321) — Web Crypto엔 md5가 없어서 직접. Drive가 돌려주는 md5Checksum과 대조해 같은 파일은 다시 안 올린다.
// 순수 함수(md5Blob만 Blob.slice를 쓴다 — 브라우저·Node 둘 다 있음).

const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
const K = new Int32Array(64).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));

/** 조금씩 넣는 MD5: new Md5() → update(bytes)… → hex(). */
export class Md5 {
  constructor() {
    this.h = new Int32Array([0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]);
    this.buf = new Uint8Array(64);
    this.bufLen = 0;
    this.total = 0;
    this.w = new Int32Array(16);
  }

  block(b, o) {
    const w = this.w;
    for (let i = 0; i < 16; i++) w[i] = b[o + i * 4] | (b[o + i * 4 + 1] << 8) | (b[o + i * 4 + 2] << 16) | (b[o + i * 4 + 3] << 24);
    let [a, bb, c, d] = this.h;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) (f = (bb & c) | (~bb & d)), (g = i);
      else if (i < 32) (f = (d & bb) | (~d & c)), (g = (5 * i + 1) & 15);
      else if (i < 48) (f = bb ^ c ^ d), (g = (3 * i + 5) & 15);
      else (f = c ^ (bb | ~d)), (g = (7 * i) & 15);
      const t = d;
      d = c;
      c = bb;
      const x = (a + f + K[i] + w[g]) | 0;
      bb = (bb + ((x << S[i]) | (x >>> (32 - S[i])))) | 0;
      a = t;
    }
    const h = this.h;
    h[0] += a;
    h[1] += bb;
    h[2] += c;
    h[3] += d;
  }

  update(bytes) {
    let i = 0;
    this.total += bytes.length;
    if (this.bufLen) {
      while (this.bufLen < 64 && i < bytes.length) this.buf[this.bufLen++] = bytes[i++];
      if (this.bufLen < 64) return this;
      this.block(this.buf, 0);
      this.bufLen = 0;
    }
    for (; i + 64 <= bytes.length; i += 64) this.block(bytes, i);
    while (i < bytes.length) this.buf[this.bufLen++] = bytes[i++];
    return this;
  }

  hex() {
    const bits = this.total * 8;
    const pad = new Uint8Array(((this.bufLen < 56 ? 56 : 120) - this.bufLen) + 8);
    pad[0] = 0x80;
    const n = pad.length - 8;
    for (let i = 0; i < 8; i++) pad[n + i] = Math.floor(bits / 2 ** (8 * i)) & 0xff;
    const total = this.total;
    this.update(pad);
    this.total = total;
    let out = '';
    for (const v of this.h) for (let i = 0; i < 4; i++) out += ((v >>> (8 * i)) & 0xff).toString(16).padStart(2, '0');
    return out;
  }
}

export const md5Hex = (bytes) => new Md5().update(bytes).hex();

/**
 * 큰 파일(70MB DBF 등)을 chunk씩 읽어 해시 — 조각마다 await라 화면이 멈추지 않는다.
 * onProgress(읽은 바이트, 전체)는 조각마다.
 */
export async function md5Blob(blob, onProgress = () => {}, chunk = 4 * 1024 * 1024) {
  const h = new Md5();
  for (let off = 0; off < blob.size; off += chunk) {
    h.update(new Uint8Array(await blob.slice(off, off + chunk).arrayBuffer()));
    onProgress(Math.min(off + chunk, blob.size), blob.size);
  }
  return h.hex();
}
