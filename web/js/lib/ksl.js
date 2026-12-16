// 21차: 링크 경량 파일(.ksl) — 지도가 쓰는 것(선 모양 + ROAD_K)만 담는다. 리야드급 링크 SHP+DBF 63 MB를 도시마다 받던 것을
// 관리자 브라우저가 한 번 이 모양으로 만들어 Drive(네트워크_링크/{도시}/)에 올리고, 모두 이것만 받는다(없거나 낡거나 깨지면 SHP).
// 링크 순서는 packLinks와 같다(완료 색·rst 연결이 링크 번호를 쓴다). 매일 계산 엔진은 KSA _link.dat을 쓰므로 이것과 무관.
//
// 파일 = gzip( 머리 + roadK + 개수 + 좌표 ), 모두 little-endian:
//   머리 HEAD바이트: 'KSL1' · u16 판(1) · u16 머리 길이 · u32 링크 n · u32 파트 · u32 점 · f64 원점 x·y(격자 칸, 정수)
//                    · f64 inv(좌표 1당 격자 칸, 기본 1e8 = 1e-8° ≈ 1 mm) · SHP md5 16 · DBF md5 16(이 파일을 만든 원본)
//                    · u32 개수 구역 길이 · u32 좌표 구역 길이
//   roadK u8[n] · 개수 = varint(링크마다 파트 수, 파트마다 점 수) · 좌표 = 파트마다 첫 점 i32 x·y(원점 기준, 격자 칸),
//   다음 점부터 앞 점과의 차이 i16(−32767~32767, 넘으면 −32768 표시 뒤 i32) · 끝점 보정 i32[n*4]
//   (링크마다 처음·끝 점 x·y가 격자 값에서 원본 double까지 몇 ulp인지 — 완료 색은 끝점으로 정하므로 끝점은 원본과 비트까지 같게).
//   푼 좌표 = (원점 + 칸) / inv — 원본이 소수 8자리 이하면(실제 리야드 LINK가 그렇다) 원본 double과 비트까지 같다(리뷰 M8: 바운더리 선 위 끝점의 완료 색).
//   45차 판 2: 끝에 링크 번호표 — u32 레코드 수 · varint(첫 레코드 번호, 다음부터 앞 번호와의 차이 − 1). 지도 번호 k → LINK 레코드 번호
//   (계산 엔진 counted_links.link_idx). 판 1 파일도 그대로 푼다(번호표 없음 — [일일 현황]이 센 링크를 칠하지 않는다).
import { packChecked } from './mapgeo.js';
import { md5Hex } from './md5.js';

export const KSL_VERSION = 2;
const MAGIC = 0x314c534b; // 'KSL1'
const HEAD = 84;
const ESC = -32768;
const MD5_RE = /^[0-9a-f]{32}$/;

/** 원본 SHP·DBF md5로 정해지는 Drive 이름 — 서버(link_files)도 이 이름으로 원본과 맞는지 본다(assets.ts COMPACT_RE). */
export const compactName = ([shp, dbf], v = KSL_VERSION) => `links-v${v}-${shp}-${dbf}.ksl`;
/** name이 src(원본 md5 둘)로 만든 경량 파일이면 그 판(2·1), 아니면 0. */
export const compactVersion = (name, src) => (name === compactName(src) ? KSL_VERSION : name === compactName(src, 1) ? 1 : 0);

const bad = () => Object.assign(new Error('bad_ksl'), { code: 'bad_ksl' });
const hexBytes = (h) => Uint8Array.from({ length: 16 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
const bytesHex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');

export const KSL_INV = 1e8; // 리뷰 M8: 실제 리야드 LINK 좌표는 소수 8자리 — 1e-8°면 모든 점이 원본 double과 비트까지 같다
const unq = (a, inv) => (inv >= 1 ? a / inv : a * Math.round(1 / inv));
// base(정상 double)의 ulp — 비트로 읽어 엔진마다 같다(Math.log2는 엔진마다 다를 수 있다).
const F64 = new DataView(new ArrayBuffer(8));
function ulp(base) {
  F64.setFloat64(0, base);
  const e = (F64.getUint16(0) >> 4) & 0x7ff;
  return e > 52 ? 2 ** (e - 1075) : 0;
}
// 리뷰 M8: 끝점 보정 — 격자 값 base에서 원본 x까지 ulp 몇 개(i32). 같은 binade가 아니거나 너무 멀면 0(격자 값 그대로, 1 cm 안).
function fix(x, base) {
  const u = ulp(base);
  const k = u ? (x - base) / u : 0;
  return Number.isInteger(k) && Math.abs(k) < 2 ** 31 && base + k * u === x ? k : 0;
}

/** packLinks 결과 → 압축 전 .ksl 바이트. src = [shp md5, dbf md5]. inv = 좌표 1당 격자 칸(측정용으로만 바꾼다).
 * 풀었을 때 packLinks와 같은 모양(파트·끝점)이 안 나오는 링크(파트 0개·점 0개, 파트가 링크 첫 점에서 시작 안 함 — 깨진 SHP),
 * 유한하지 않은 좌표면 throw(리뷰 I1·M3·M5) — 그 도시는 경량 없이 원본으로. */
export function encodeLinks(pk, src, inv = KSL_INV) {
  if (!src.every((m) => MD5_RE.test(m))) throw new Error('bad_md5');
  const { n, roadK, coords, partOff, linkPart, ends } = pk;
  const nParts = linkPart[n];
  const nPts = partOff[nParts];
  if (linkPart[0] !== 0 || partOff[0] !== 0 || coords.length !== nPts * 2) throw new Error('bad_parts');
  for (let j = 0; j < nPts * 2; j++) if (!Number.isFinite(coords[j])) throw new Error('bad_coords');
  for (let k = 0; k < n; k++) {
    const a = partOff[linkPart[k]], b = partOff[linkPart[k + 1]];
    if (!(linkPart[k + 1] > linkPart[k]) || !(b > a)) throw new Error('bad_parts');
    for (let q = linkPart[k]; q < linkPart[k + 1]; q++) if (!(partOff[q + 1] >= partOff[q])) throw new Error('bad_parts');
    if (ends[k * 4] !== coords[a * 2] || ends[k * 4 + 1] !== coords[a * 2 + 1] || ends[k * 4 + 2] !== coords[(b - 1) * 2] || ends[k * 4 + 3] !== coords[(b - 1) * 2 + 1]) throw new Error('bad_parts');
  }
  let ox = Infinity, oy = Infinity, mx = -Infinity, my = -Infinity;
  for (let j = 0; j < nPts; j++) {
    const x = coords[j * 2], y = coords[j * 2 + 1];
    if (x < ox) ox = x;
    if (x > mx) mx = x;
    if (y < oy) oy = y;
    if (y > my) my = y;
  }
  if (!nPts) ox = oy = mx = my = 0;
  // 투영 좌표(m)처럼 범위가 크면 칸 수가 i32·2^53에 들어갈 때까지 10배씩 거칠게
  while (Math.max(mx - ox, my - oy) * inv > 2 ** 31 - 4 || Math.max(Math.abs(ox), Math.abs(oy), Math.abs(mx), Math.abs(my)) * inv > 2 ** 52) inv /= 10;
  const g = (v) => Math.round(v * inv);
  const gx = g(ox), gy = g(oy);

  const counts = [];
  const varint = (v) => {
    if (!(v >= 0)) throw new Error('bad_parts'); // SHP 파트 시작이 거꾸로 — 만들지 않는다(지도는 SHP로)
    while (v > 0x7f) {
      counts.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    counts.push(v);
  };
  for (let k = 0; k < n; k++) {
    varint(linkPart[k + 1] - linkPart[k]);
    for (let q = linkPart[k]; q < linkPart[k + 1]; q++) varint(partOff[q + 1] - partOff[q]);
  }
  const cbuf = new DataView(new ArrayBuffer(nPts * 10 + nParts * 8)); // 최악: 점마다 표시 2 + i32 4 두 번
  let c = 0;
  const qx = (j) => g(coords[j * 2]) - gx;
  const qy = (j) => g(coords[j * 2 + 1]) - gy;
  const d16 = (d) => {
    if (d > -32768 && d < 32768) {
      cbuf.setInt16(c, d, true);
      c += 2;
    } else {
      cbuf.setInt16(c, ESC, true);
      cbuf.setInt32(c + 2, d, true);
      c += 6;
    }
  };
  for (let q = 0; q < nParts; q++) {
    if (partOff[q + 1] === partOff[q]) continue; // 점 없는 파트 — 첫 점도 안 쓴다
    let px = qx(partOff[q]), py = qy(partOff[q]);
    cbuf.setInt32(c, px, true);
    cbuf.setInt32(c + 4, py, true);
    c += 8;
    for (let j = partOff[q] + 1; j < partOff[q + 1]; j++) {
      const x = qx(j), y = qy(j);
      d16(x - px);
      d16(y - py);
      px = x;
      py = y;
    }
  }
  const efix = new Int32Array(n * 4);
  for (let k = 0; k < n; k++) {
    const a = partOff[linkPart[k]], b = partOff[linkPart[k + 1]] - 1;
    efix[k * 4] = fix(coords[a * 2], unq(gx + qx(a), inv));
    efix[k * 4 + 1] = fix(coords[a * 2 + 1], unq(gy + qy(a), inv));
    efix[k * 4 + 2] = fix(coords[b * 2], unq(gx + qx(b), inv));
    efix[k * 4 + 3] = fix(coords[b * 2 + 1], unq(gy + qy(b), inv));
  }
  if (!(pk.rec?.length === n) || !(pk.nRec >= n)) throw new Error('bad_rec'); // 판 2는 번호표가 있어야
  const rv = [];
  for (let k = 0; k < n; k++) {
    let d = k ? pk.rec[k] - pk.rec[k - 1] - 1 : pk.rec[0];
    if (!(d >= 0) || pk.rec[k] >= pk.nRec) throw new Error('bad_rec');
    while (d > 0x7f) {
      rv.push((d & 0x7f) | 0x80);
      d = Math.floor(d / 128);
    }
    rv.push(d);
  }
  const out = new Uint8Array(HEAD + n + counts.length + c + n * 16 + 4 + rv.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint16(4, KSL_VERSION, true);
  dv.setUint16(6, HEAD, true);
  dv.setUint32(8, n, true);
  dv.setUint32(12, nParts, true);
  dv.setUint32(16, nPts, true);
  dv.setFloat64(20, gx, true);
  dv.setFloat64(28, gy, true);
  dv.setFloat64(36, inv, true);
  out.set(hexBytes(src[0]), 44);
  out.set(hexBytes(src[1]), 60);
  dv.setUint32(76, counts.length, true);
  dv.setUint32(80, c, true);
  out.set(roadK, HEAD);
  out.set(counts, HEAD + n);
  out.set(new Uint8Array(cbuf.buffer, 0, c), HEAD + n + counts.length);
  const e0 = HEAD + n + counts.length + c;
  for (let i = 0; i < n * 4; i++) dv.setInt32(e0 + i * 4, efix[i], true);
  dv.setUint32(e0 + n * 16, pk.nRec, true);
  out.set(rv, e0 + n * 16 + 4);
  return out;
}

/** 압축 전 .ksl 바이트 → packLinks와 같은 모양 + src(원본 md5 둘). 모양이 하나라도 안 맞으면 Error('bad_ksl'). */
export function decodeLinks(u8) {
  if (!(u8 instanceof Uint8Array) || u8.length < HEAD) throw bad();
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const ver = dv.getUint16(4, true);
  if (dv.getUint32(0, true) !== MAGIC || (ver !== 1 && ver !== 2) || dv.getUint16(6, true) !== HEAD) throw bad();
  const n = dv.getUint32(8, true), nParts = dv.getUint32(12, true), nPts = dv.getUint32(16, true);
  const ox = dv.getFloat64(20, true), oy = dv.getFloat64(28, true), inv = dv.getFloat64(36, true);
  const cLen = dv.getUint32(76, true), pLen = dv.getUint32(80, true);
  const base = HEAD + n + cLen + pLen + n * 16;
  if ((ver === 1 ? base !== u8.length : base + 4 + n > u8.length) || ![ox, oy, inv].every(Number.isFinite) || !(inv > 0)) throw bad();
  // 리뷰 M4: 할당 전에 개수를 구역 길이로 묶는다 — 링크·파트마다 varint 1바이트 이상, 점마다 좌표 4바이트 이상
  if (n > nParts || nParts > cLen || nPts * 4 > pLen) throw bad();
  const src = [bytesHex(u8.subarray(44, 60)), bytesHex(u8.subarray(60, 76))];
  const out = {
    n, roadK: u8.slice(HEAD, HEAD + n), bbox: new Float64Array(n * 4), ends: new Float64Array(n * 4),
    coords: new Float64Array(nPts * 2), partOff: new Uint32Array(nParts + 1), linkPart: new Uint32Array(n + 1),
  };
  let v = HEAD + n;
  const vEnd = v + cLen;
  const varint = () => {
    let r = 0;
    for (let s = 0; s < 35; s += 7) {
      if (v >= vEnd) throw bad();
      const b = u8[v++];
      r += (b & 0x7f) * 2 ** s;
      if (b < 0x80) return r;
    }
    throw bad();
  };
  let c = vEnd;
  const pEnd = c + pLen;
  const i16 = () => {
    if (c + 2 > pEnd) throw bad();
    const d = dv.getInt16(c, true);
    c += 2;
    if (d !== ESC) return d;
    if (c + 4 > pEnd) throw bad();
    c += 4;
    return dv.getInt32(c - 4, true);
  };
  let q = 0, j = 0;
  for (let k = 0; k < n; k++) {
    out.linkPart[k] = q;
    const np = varint();
    if (np < 1 || q + np > nParts) throw bad();
    const first = j;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let e = q + np; q < e; q++) {
      const cnt = varint();
      out.partOff[q] = j;
      if (!cnt) continue;
      if (j + cnt > nPts || c + 8 > pEnd) throw bad();
      let px = dv.getInt32(c, true), py = dv.getInt32(c + 4, true);
      c += 8;
      for (let t = 0; t < cnt; t++, j++) {
        if (t) {
          px += i16();
          py += i16();
        }
        const x = unq(ox + px, inv), y = unq(oy + py, inv);
        out.coords[j * 2] = x;
        out.coords[j * 2 + 1] = y;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    if (j === first) throw bad(); // 점 없는 링크는 packLinks가 안 낸다
    // 끝점 보정(원본 double 그대로). ponytail: bbox는 격자 값과 보정 값을 다 품는다(1 cm 넓을 수 있음 — 화면 고르기용이라 무해).
    for (let e = 0; e < 4; e++) {
      const at = (e < 2 ? first : j - 1) * 2 + (e & 1);
      const kk = dv.getInt32(pEnd + (k * 4 + e) * 4, true);
      if (!kk) continue;
      const v = (out.coords[at] += kk * ulp(out.coords[at]));
      if (e & 1) {
        if (v < y0) y0 = v;
        if (v > y1) y1 = v;
      } else {
        if (v < x0) x0 = v;
        if (v > x1) x1 = v;
      }
    }
    out.bbox.set([x0, y0, x1, y1], k * 4);
    out.ends.set([out.coords[first * 2], out.coords[first * 2 + 1], out.coords[(j - 1) * 2], out.coords[(j - 1) * 2 + 1]], k * 4);
  }
  if (q !== nParts || j !== nPts || v !== vEnd || c !== pEnd) throw bad();
  out.partOff[q] = j;
  out.linkPart[n] = q;
  if (ver === 2) { // 45차 링크 번호표
    const nRec = dv.getUint32(base, true);
    const rec = new Uint32Array(n);
    let r = base + 4, prev = -1;
    for (let k = 0; k < n; k++) {
      let d = 0;
      for (let sh = 0; ; sh += 7) {
        if (r >= u8.length || sh > 28) throw bad();
        const b = u8[r++];
        d += (b & 0x7f) * 2 ** sh;
        if (b < 0x80) break;
      }
      prev = k ? prev + 1 + d : d;
      if (prev >= nRec) throw bad();
      rec[k] = prev;
    }
    if (r !== u8.length) throw bad();
    out.rec = rec;
    out.nRec = nRec;
  }
  return { pk: out, src };
}

const pipe = async (u8, stream) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(stream)).arrayBuffer());
export const gzip = (u8) => pipe(u8, new CompressionStream('gzip'));
export const gunzip = (u8) => pipe(u8, new DecompressionStream('gzip')).catch(() => Promise.reject(bad()));

/**
 * linkworker.js(못 쓰면 화면 스레드)가 하는 일 하나.
 * - {shp, dbf, md5s, encode?: [shp md5, dbf md5]} → {pk, ksl?: {name, bytes, md5}} — 받은 SHP 읽기(md5 확인은 packChecked).
 *   encode가 있으면(관리자, 경량 파일이 없거나 낡음) 경량 파일도 만든다. 만들다 실패해도 pk는 낸다(지도가 먼저) —
 *   29차: 그때 kslError = 이유 코드(bad_parts·bad_coords·bad_ksl 등, 화면이 안내 줄에 보인다 — 조용히 삼키지 않게).
 * - {ksl, md5, src} → {pk} — 받은 경량 파일(md5 = 받은 것일 때만 확인, 보관본은 null). 풀어서 원본 md5가 src와 같은지까지.
 */
export async function linkJob(msg) {
  if (msg.ksl) {
    const raw = new Uint8Array(msg.ksl);
    if (msg.md5 && md5Hex(raw) !== msg.md5) throw bad();
    const { pk, src } = decodeLinks(await gunzip(raw));
    if (src[0] !== msg.src?.[0] || src[1] !== msg.src?.[1]) throw bad();
    return { pk };
  }
  const pk = packChecked(msg.shp, msg.dbf, msg.md5s);
  if (!msg.encode) return { pk };
  try {
    const raw = encodeLinks(pk, msg.encode);
    if (decodeLinks(raw).pk.n !== pk.n) throw bad(); // 리뷰 I1: 못 푸는 파일은 올리지 않는다(올리면 모두가 매번 받고 버린다)
    const bytes = await gzip(raw);
    return { pk, ksl: { name: compactName(msg.encode), bytes, md5: md5Hex(bytes) } };
  } catch (e) {
    return { pk, kslError: String(e?.code ?? e?.message ?? 'encode') };
  }
}

/** 결과 안 typed array들의 버퍼(worker가 복사 없이 넘겨준다). */
export const transfers = (out) => [...Object.values(out.pk).filter((v) => ArrayBuffer.isView(v)), ...(out.ksl ? [out.ksl.bytes] : [])].map((v) => v.buffer);
