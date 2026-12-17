// 12-17 사용자 「해당 도시인 걸 판별할 때는 gpslog나 없으면 rst를 비교해서」: 조사DB complete 때 올라온 GPSLog(NMEA)의 GGA 좌표,
// 없으면 rst(32바이트 기록: u32 링크, u32, f64 경도, f64 위도, u32 상태, u32)의 좌표를 몇 개 뽑아 upload_city_auto(SQL)에 맡긴다.
// 파일 앞부분만 읽는다(GPS 3개 × 256KB, rst 10개 × 6.4KB). 실패해도 업로드는 그대로(부르는 쪽이 삼킨다).
import type { DriveFile, Storage } from './drive.ts';
import type { Db } from './db.ts';

const GPS_BYTES = 256 * 1024;
const RST_BYTES = 32 * 200;
const MAX_POINTS = 300;

type Pt = [number, number];
const ok = (x: number, y: number) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 180 && Math.abs(y) <= 90 && (x !== 0 || y !== 0);

/** NMEA GGA(…GGA,시각,ddmm.mmmm,N,dddmm.mmmm,E,fix>0,…) → [경도, 위도]. */
export function gpsPoints(text: string): Pt[] {
  const out: Pt[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(',');
    if (!/^\$..GGA$/.test(f[0] ?? '') || !(Number(f[6]) > 0)) continue;
    const dm = (v: string, deg: number) => Number(v.slice(0, deg)) + Number(v.slice(deg)) / 60;
    const lat = dm(f[2], 2) * (f[3] === 'S' ? -1 : 1);
    const lon = dm(f[4], 3) * (f[5] === 'W' ? -1 : 1);
    if (f[2] && f[4] && ok(lon, lat)) out.push([lon, lat]);
  }
  return out;
}

/** rst 기록(32바이트, little-endian) → [경도, 위도]. */
export function rstPoints(bytes: Uint8Array): Pt[] {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Pt[] = [];
  for (let o = 0; o + 32 <= bytes.byteLength; o += 32) {
    const x = v.getFloat64(o + 8, true);
    const y = v.getFloat64(o + 16, true);
    if (ok(x, y)) out.push([x, y]);
  }
  return out;
}

/** 고르게 n개까지. */
export function sample<T>(xs: T[], n = MAX_POINTS): T[] {
  if (xs.length <= n) return xs;
  return Array.from({ length: n }, (_, i) => xs[Math.floor((i * xs.length) / n)]);
}

async function head(storage: Storage, id: string, n: number): Promise<Uint8Array> {
  const s = await storage.getBytes(id, [0, n - 1]);
  if (!s) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let len = 0;
  for await (const c of s as unknown as AsyncIterable<Uint8Array>) {
    parts.push(c);
    len += c.byteLength;
    if (len >= n) break;
  }
  const out = new Uint8Array(Math.min(len, n));
  let o = 0;
  for (const p of parts) {
    out.set(p.subarray(0, out.length - o), o);
    o += p.byteLength;
    if (o >= out.length) break;
  }
  return out;
}

/** tree = 그날 조사DB·rst 폴더(rel → 파일). 정한 도시 id, 못 정하면 null. */
export async function detectCity(storage: Storage, db: Db, name: string, isoDay: string, tree: Map<string, DriveFile>): Promise<number | null> {
  const files = (re: RegExp) => [...tree].filter(([rel, f]) => re.test(rel) && f.size > 0).map(([, f]) => f);
  let pts: Pt[] = [];
  for (const f of files(/^gpslog\/.+\.txt$/i).slice(0, 3)) {
    pts.push(...gpsPoints(new TextDecoder('latin1').decode(await head(storage, f.id, GPS_BYTES))));
  }
  if (pts.length < 5) {
    pts = [];
    for (const f of files(/^rst\/.+\.rst$/i).slice(0, 10)) pts.push(...rstPoints(await head(storage, f.id, RST_BYTES)));
  }
  if (!pts.length) return null;
  const pts6 = sample(pts).map(([x, y]) => [Math.round(x * 1e6) / 1e6, Math.round(y * 1e6) / 1e6]);
  return db.rpc<number | null>('upload_city_auto', { p_name: name, p_day: isoDay, p_points: pts6 });
}
