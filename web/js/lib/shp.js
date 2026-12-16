// SHP·DBF 읽기 — 순수 함수, DOM 없음. 엔진 engine/ksa_core/shp_lib.py(read_shp·read_dbf·dbf_encoding)와
// engine/boundary.py(load_boundaries)의 규칙을 그대로 옮겼다.

/** .cpg 내용 → TextDecoder. 숫자면 코드페이지(65001=UTF-8, 949→windows-949=EUC-KR), 모르는 이름이면 UTF-8. */
export function dbfDecoder(cpg) {
  const raw = (cpg || '').trim();
  const name = raw.replace(/[-_]/g, '').toUpperCase();
  let label = raw || 'utf-8';
  if (/^\d+$/.test(name)) label = name === '65001' ? 'utf-8' : `windows-${name}`;
  try {
    return new TextDecoder(label);
  } catch {
    return new TextDecoder('utf-8');
  }
}

/**
 * DBF 머리 + 레코드 접근자. 삭제 표시 행도 자리는 그대로(deleted(i)로 확인) — 거르는 건 부르는 쪽.
 * 숫자 칸은 엔진처럼 빈 값·숫자 아님 → 0.
 */
export function openDbf(dbf, cpg) {
  const u8 = new Uint8Array(dbf);
  const dv = new DataView(dbf);
  const dec = dbfDecoder(cpg);
  const total = dv.getUint32(4, true);
  const headerLen = dv.getUint16(8, true);
  const fields = [];
  let off = 32;
  let pos = 1;
  while (off + 32 <= headerLen - 1) {
    let end = off;
    while (end < off + 11 && u8[end] !== 0) end++;
    const name = dec.decode(u8.subarray(off, end)).trim();
    if (!name) break;
    const len = u8[off + 16];
    fields.push({ name, type: String.fromCharCode(u8[off + 11]), len, pos });
    pos += len;
    off += 32;
  }
  const recLen = pos;
  // 엔진 read_dbf처럼 시작 바이트가 파일 안에 있는 레코드까지 센다(끝이 잘린 마지막 레코드도 포함 — 모자란 칸은 빈 값)
  const count = Math.max(0, Math.min(total, Math.floor((u8.length - headerLen + recLen - 1) / recLen)));
  const field = (name) => fields.find((f) => f.name === name);
  const at = (i, f) => headerLen + i * recLen + f.pos;
  return {
    fields,
    count,
    field,
    deleted: (i) => u8[headerLen + i * recLen] === 0x2a,
    num(i, f) {
      const s = String.fromCharCode(...u8.subarray(at(i, f), at(i, f) + f.len)).trim();
      const n = s === '' ? 0 : Number(s);
      return Number.isFinite(n) ? n : 0;
    },
    /** 56차: 빈칸·숫자 아님(넘침 '****' 등)은 0이 아니라 null — 속성 연장의 "값 없음"과 0을 가른다. */
    numOrNull(i, f) {
      const s = String.fromCharCode(...u8.subarray(at(i, f), at(i, f) + f.len)).trim();
      const n = s === '' ? NaN : Number(s);
      return Number.isFinite(n) ? n : null;
    },
    str: (i, f) => dec.decode(u8.subarray(at(i, f), at(i, f) + f.len)).trimEnd(),
    value(i, f) {
      return f.type === 'N' || f.type === 'F' ? this.num(i, f) : this.str(i, f);
    },
  };
}

/** 가져오기 화면의 속성 열 선택용 필드 이름 목록. */
export function dbfFields(dbf, cpg) {
  return openDbf(dbf, cpg).fields.map((f) => f.name);
}

/**
 * SHP 레코드를 순서대로 돌며 cb(shapeType, contentStart, dataView, index, contentEnd)를 부른다. 빈 도형은 shapeType 0.
 * 레코드 길이가 음수이거나 파일 끝을 넘으면 Error('bad_shp') (무한 반복·잘못 읽기 대신 멈춤).
 * @returns 레코드 수
 */
export function eachShpRecord(shp, cb) {
  const dv = new DataView(shp);
  let cursor = 100;
  let n = 0;
  while (cursor + 8 <= dv.byteLength) {
    const bytes = dv.getInt32(cursor + 4, false) * 2;
    const start = cursor + 8;
    if (bytes < 0 || start + bytes > dv.byteLength) throw new Error('bad_shp');
    const type = bytes >= 4 ? dv.getInt32(start, true) : 0;
    cb(type, start, dv, n, start + bytes);
    n++;
    cursor = start + bytes;
  }
  return n;
}

const MULTIPART = new Set([3, 5, 13, 15, 23, 25]); // Z·M 형도 XY 배치는 같다

/** 다중 파트 도형의 XY 파트들 [[x, y], ...][] (다중 파트가 아니면 null). 개수·인덱스가 레코드를 넘으면 Error('bad_shp'). */
export function shpParts(type, start, dv, end) {
  if (!MULTIPART.has(type)) return null;
  if (start + 44 > end) throw new Error('bad_shp');
  const numParts = dv.getInt32(start + 36, true);
  const numPoints = dv.getInt32(start + 40, true);
  const ptsStart = start + 44 + numParts * 4;
  if (numParts < 0 || numPoints < 0 || ptsStart + numPoints * 16 > end) throw new Error('bad_shp');
  const parts = [];
  for (let p = 0; p < numParts; p++) {
    const a = dv.getInt32(start + 44 + p * 4, true);
    const b = p + 1 < numParts ? dv.getInt32(start + 44 + (p + 1) * 4, true) : numPoints;
    if (a < 0 || a > b || b > numPoints) throw new Error('bad_shp');
    const ring = [];
    for (let i = a; i < b; i++) ring.push([dv.getFloat64(ptsStart + i * 16, true), dv.getFloat64(ptsStart + i * 16 + 8, true)]);
    parts.push(ring);
  }
  return parts;
}

/**
 * 바운더리 폴리곤 SHP+DBF → {rows: [{id, rings, sum_len}], skipped: [{id, reason}]}.
 * rows는 엔진 load_boundaries와 같은 규칙: DBF 삭제 표시 행은 엔진 read_dbf처럼 빼고 센다 → SHP 개수와 다르면
 * shp_dbf_mismatch. 빈(또는 다중 파트가 아닌) 도형은 rows에서 빠지지만 조용히 사라지지 않게 skipped에
 * reason 'empty_shape'로 남긴다. sum_len = opts.sumLenField(기본 'SUM_LEN', km) 값, 필드가 없으면 null.
 * 56차 attrFields = {total, rk4, alley}(DBF 칸 이름 또는 null) → 행마다 attr = 그 칸의 원래 값(빈칸·없는 칸 null, 단위 변환 전).
 */
export function readPolygons(shp, dbf, idField = 'SRC_FILE', { cpg, sumLenField = 'SUM_LEN', attrFields = null } = {}) {
  const d = openDbf(dbf, cpg);
  const idF = d.field(idField);
  if (!idF) throw new Error('no_field');
  const sumF = d.field(sumLenField);
  const attrF = attrFields && Object.fromEntries(['total', 'rk4', 'alley'].map((k) => [k, attrFields[k] ? d.field(attrFields[k]) ?? null : null]));
  const recs = [];
  for (let i = 0; i < d.count; i++) if (!d.deleted(i)) recs.push(i);
  const feats = [];
  eachShpRecord(shp, (type, start, dv, _n, end) => feats.push(shpParts(type, start, dv, end)));
  if (feats.length !== recs.length) throw new Error('shp_dbf_mismatch');
  const rows = [];
  const skipped = [];
  feats.forEach((rings, k) => {
    const i = recs[k];
    const id = String(d.value(i, idF)).trim();
    if (!rings || rings.length === 0) skipped.push({ id, reason: 'empty_shape' });
    else {
      const row = { id, rings, sum_len: sumF ? d.num(i, sumF) : null };
      if (attrF) row.attr = Object.fromEntries(Object.entries(attrF).map(([k, f]) => [k, f ? d.numOrNull(i, f) : null]));
      rows.push(row);
    }
  });
  return { rows, skipped };
}
