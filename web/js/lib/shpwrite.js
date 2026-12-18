// 81차: 아주 작은 SHP·SHX·DBF 쓰기 — 순수 함수. 레코드 내용(도형 종류부터)은 부르는 쪽이 준다(원본 바이트 그대로 또는 polyLine).
// 읽기는 lib/shp.js(eachShpRecord·openDbf)·lib/linkgroup.js(readLineShp) — 테스트가 그걸로 되읽는다.

export const WGS84_PRJ = 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

/** 파트들 [[[x, y], …], …] → PolyLine(3) 레코드 내용 바이트. */
export function polyLine(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const u8 = new Uint8Array(44 + parts.length * 4 + n * 16);
  const dv = new DataView(u8.buffer);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  dv.setInt32(0, 3, true);
  dv.setInt32(36, parts.length, true);
  dv.setInt32(40, n, true);
  let k = 0;
  const pts = 44 + parts.length * 4;
  parts.forEach((p, i) => {
    dv.setInt32(44 + i * 4, k, true);
    for (const [x, y] of p) {
      dv.setFloat64(pts + k * 16, x, true);
      dv.setFloat64(pts + k * 16 + 8, y, true);
      [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
      k++;
    }
  });
  [x0, y0, x1, y1].forEach((v, i) => dv.setFloat64(4 + i * 8, v, true));
  return u8;
}

/** 138차 영상 조사 현황 [바운더리 이름 → SHP]: 바운더리 폴리곤(ring 목록 [[[lon,lat],…],…] — DB polygon 모양)을 Polygon(5) 한 레코드로.
 * ring은 닫고(처음 점 = 끝 점), SHP 규칙대로 시계 방향(바깥)으로 돌린다 — 바운더리 ring은 합집합(구멍 없음).
 * → [{name, data}] bid.shp·.shx·.dbf(BID·LEN_M)·.prj·.cpg. 점이 3개 미만인 ring은 뺀다. */
/** 바운더리 ring 목록 → Polygon(5) 레코드 내용(ring 닫기·시계 방향). 쓸 ring이 없으면 Null(0) 레코드. */
export function polygonRecord(rings) {
  const parts = (rings ?? []).filter((r) => r?.length >= 3).map((r) => {
    const ring = r.map(([x, y]) => [x, y]);
    const [a, z] = [ring[0], ring[ring.length - 1]];
    if (a[0] !== z[0] || a[1] !== z[1]) ring.push([a[0], a[1]]);
    let s = 0; // 신발끈 넓이 부호: 양수 = 반시계
    for (let i = 0; i < ring.length - 1; i++) s += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    return s > 0 ? ring.reverse() : ring;
  });
  const rec = parts.length ? polyLine(parts) : new Uint8Array(4);
  if (parts.length) new DataView(rec.buffer).setInt32(0, 5, true); // Polygon — 바이트 모양은 PolyLine과 같다
  return rec;
}

const KIND_KO = { main: '메인도로', alley: '골목길' };
/** 12-18 [바운더리 SHP 내려받기]: 바운더리 여러 개 → 폴리곤 레이어 하나 {base}.shp·.shx·.dbf·.prj·.cpg.
 * 속성 = BID·KIND(메인도로/골목길)·STATUS·ASSIGNEE·LEN_M·DONE_M·START_D·END_D·WEEK. 폴리곤 없는 것은 부르는 쪽이 뺀다. */
export function boundaryLayerFiles(base, boundaries) {
  const { shp, shx } = writeShp(5, boundaries.map((b) => polygonRecord(b.polygon)));
  const fields = [
    { name: 'BID', type: 'C', len: 60 }, { name: 'KIND', type: 'C', len: 12 }, { name: 'STATUS', type: 'C', len: 12 },
    { name: 'ASSIGNEE', type: 'C', len: 40 }, { name: 'LEN_M', type: 'N', len: 12, dec: 0 }, { name: 'DONE_M', type: 'N', len: 12, dec: 0 },
    { name: 'START_D', type: 'C', len: 10 }, { name: 'END_D', type: 'C', len: 10 }, { name: 'WEEK', type: 'N', len: 4, dec: 0 },
  ];
  const rows = boundaries.map((b) => [b.bid, KIND_KO[b.kind ?? 'alley'], b.status ?? '', b.assignee ?? '', Math.round(b.length_m ?? 0),
    Math.round(b.done_m ?? 0), b.start_date ?? '', b.end_date ?? '', Number.isFinite(b.week) ? b.week : null]);
  return [
    { name: `${base}.shp`, data: shp },
    { name: `${base}.shx`, data: shx },
    { name: `${base}.dbf`, data: writeDbf(fields, rows) },
    { name: `${base}.prj`, data: WGS84_PRJ },
    { name: `${base}.cpg`, data: 'UTF-8' },
  ];
}

export function polygonShpFiles(bid, rings, length_m = 0) {
  const { shp, shx } = writeShp(5, [polygonRecord(rings)]);
  const fields = [{ name: 'BID', type: 'C', len: 60, dec: 0 }, { name: 'LEN_M', type: 'N', len: 12, dec: 0 }];
  return [
    { name: `${bid}.shp`, data: shp },
    { name: `${bid}.shx`, data: shx },
    { name: `${bid}.dbf`, data: writeDbf(fields, [[bid, Math.round(length_m || 0)]]) },
    { name: `${bid}.prj`, data: WGS84_PRJ },
    { name: `${bid}.cpg`, data: 'UTF-8' },
  ];
}

/**
 * recs = 레코드 내용 바이트들(PolyLine 3·13·23 — 4~36 바이트에 상자) → {shp, shx}(Uint8Array). 머리 상자 = 레코드 상자 합.
 * zm = 머리의 Z·M 범위 [zmin, zmax, mmin, mmax](13·23일 때 — 원본 머리 것을 그대로, ponytail: 고른 레코드보다 넓을 수 있다).
 */
export function writeShp(type, recs, zm = [0, 0, 0, 0]) {
  const body = recs.reduce((s, r) => s + 8 + r.length, 0);
  const shp = new Uint8Array(100 + body);
  const shx = new Uint8Array(100 + recs.length * 8);
  const sv = new DataView(shp.buffer);
  const xv = new DataView(shx.buffer);
  let box = [Infinity, Infinity, -Infinity, -Infinity];
  let off = 100;
  recs.forEach((r, i) => {
    const rv = new DataView(r.buffer, r.byteOffset, r.byteLength);
    if (r.length >= 36 && rv.getInt32(0, true) !== 0) {
      const b = [0, 1, 2, 3].map((k) => rv.getFloat64(4 + k * 8, true));
      box = [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])];
    }
    xv.setInt32(100 + i * 8, off / 2, false);
    xv.setInt32(104 + i * 8, r.length / 2, false);
    sv.setInt32(off, i + 1, false);
    sv.setInt32(off + 4, r.length / 2, false);
    shp.set(r, off + 8);
    off += 8 + r.length;
  });
  if (!recs.length) box = [0, 0, 0, 0];
  for (const [v, len] of [[sv, shp.length], [xv, shx.length]]) {
    v.setInt32(0, 9994, false);
    v.setInt32(24, len / 2, false);
    v.setInt32(28, 1000, true);
    v.setInt32(32, type, true);
    box.forEach((x, k) => v.setFloat64(36 + k * 8, x, true));
    zm.forEach((x, k) => v.setFloat64(68 + k * 8, x, true));
  }
  return { shp, shx };
}

const enc = new TextEncoder();
/** UTF-8 바이트를 len까지(글자 중간에서 자르지 않게). */
export function utf8Cut(s, len) {
  const b = enc.encode(s);
  if (b.length <= len) return b;
  let cut = len;
  while (cut > 0 && (b[cut] & 0xc0) === 0x80) cut--;
  return b.subarray(0, cut);
}

/**
 * fields = [{name, type: 'C'|'N'|'F'|…, len, dec}], rows = [[값, …]] → DBF(Uint8Array). 글은 UTF-8(.cpg 'UTF-8'과 같이 쓴다).
 * 값: Uint8Array = 원래 칸 바이트 그대로(N·F는 오른쪽 맞춤), string = C는 왼쪽(UTF-8, 글자 단위로 자름)·N은 오른쪽, number = N·F(dec 자리),
 * null·undefined = 빈칸. 숫자가 칸보다 길면 '*'.
 */
export function writeDbf(fields, rows, date = new Date()) {
  const headerLen = 32 + fields.length * 32 + 1;
  const recLen = 1 + fields.reduce((s, f) => s + f.len, 0);
  const u8 = new Uint8Array(headerLen + rows.length * recLen + 1).fill(0x20, headerLen);
  const dv = new DataView(u8.buffer);
  u8[0] = 3;
  u8[1] = date.getFullYear() - 1900;
  u8[2] = date.getMonth() + 1;
  u8[3] = date.getDate();
  dv.setUint32(4, rows.length, true);
  dv.setUint16(8, headerLen, true);
  dv.setUint16(10, recLen, true);
  fields.forEach((f, k) => {
    u8.set(utf8Cut(f.name, 10), 32 + k * 32);
    u8[32 + k * 32 + 11] = f.type.charCodeAt(0);
    u8[32 + k * 32 + 16] = f.len;
    u8[32 + k * 32 + 17] = f.dec ?? 0;
  });
  u8[headerLen - 1] = 0x0d;
  rows.forEach((row, i) => {
    let at = headerLen + i * recLen + 1;
    fields.forEach((f, k) => {
      const v = row[k];
      const right = f.type === 'N' || f.type === 'F';
      let b = null;
      if (v instanceof Uint8Array) {
        let e = v.length;
        let s = 0;
        while (e > s && v[e - 1] === 0x20) e--;
        if (right) while (s < e && v[s] === 0x20) s++;
        b = v.subarray(s, Math.min(e, s + f.len));
      } else if (typeof v === 'number') {
        const t = Number.isFinite(v) ? v.toFixed(f.dec ?? 0) : '';
        b = enc.encode(t.length > f.len ? '*'.repeat(f.len) : t);
      } else if (v != null) b = utf8Cut(String(v), f.len);
      if (b) u8.set(b, right ? at + f.len - b.length : at);
      at += f.len;
    });
  });
  u8[u8.length - 1] = 0x1a;
  return u8;
}
