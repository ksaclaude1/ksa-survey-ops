// 56차(사용자 2026-11-10 "바운더리 내 전체 연장, rk4 연장, 골목길 연장 이렇게 3가지의 값이 있을 거야"): 바운더리 SHP DBF 속성의
// 세 연장(전체·RK4·골목길)을 1순위 연장 출처로. 필드 이름은 도시마다 달라 가져오기에서 고른다(이 파일 = 고르기 도움·변환·검사, 순수 함수).

export const ATTR_KEYS = ['total', 'rk4', 'alley'];
export const ATTR_LABEL = { total: '전체 연장', rk4: 'RK4 연장', alley: '골목길 연장' };

/** DBF 숫자 칸(N·F) 이름들 — openDbf(...).fields. */
export function numericFields(fields) {
  return fields.filter((f) => f.type === 'N' || f.type === 'F').map((f) => f.name);
}

// 이름 규칙(대소문자 무시). RK4·골목을 먼저 가린 뒤 남은 것에서 전체를 찾는다(예: RK4_LEN이 전체로 잡히지 않게).
const RK4_RE = /(^|[^A-Z0-9])RK?_?4(?![0-9])/i;
const ALLEY_RE = /ALLEY|골목|SUB/i;
const TOTAL_EXACT = ['SUM_LEN', 'TOTAL', 'LEN_ALL', 'ALL_LEN', 'TOTAL_LEN', 'TOT_LEN'];
const TOTAL_RE = /(^|_)(TOTAL|TOT|SUM|ALL)(_|$)|전체/i; // 리뷰 M4: ALLEY·SMALL 안의 ALL은 아님

/** 숫자 칸 이름들 → 기본 고르기 {total, rk4, alley}(못 찾으면 null). */
export function suggestMapping(names) {
  const rk4 = names.find((n) => RK4_RE.test(n)) ?? null;
  const alley = names.find((n) => n !== rk4 && ALLEY_RE.test(n)) ?? null;
  const rest = names.filter((n) => n !== rk4 && n !== alley);
  const total = rest.find((n) => TOTAL_EXACT.includes(n.toUpperCase())) ?? rest.find((n) => TOTAL_RE.test(n)) ?? null;
  return { total, rk4, alley };
}

/** 단위 짐작: 0보다 큰 값의 가운데 값이 1000 미만이면 km, 아니면 m. 값이 없으면 km(예전 SUM_LEN).
 * 12-12: 예전 기준 50은 바운더리 ~100 km(메카 SUM_LEN 64~110)를 m로 읽어 1000배 작게 넣음 → 1000(바운더리 하나가 1 km 미만이거나 1000 km 넘을 일 없음). */
export function guessUnit(values) {
  const v = values.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!v.length) return 'km';
  const mid = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  return mid < 1000 ? 'km' : 'm';
}

/** 속성 값 → m(mm 단위 반올림 — 45.9 km가 45900.000000004가 되지 않게). 빈칸·숫자 아님·음수 → null. */
export function toMeters(v, unit) {
  if (v == null || !Number.isFinite(v) || v < 0) return null;
  return unit === 'km' ? Math.round(v * 1e6) / 1e3 : Math.round(v * 1e3) / 1e3;
}

/** 한 행 속성(원래 값 {total, rk4, alley}) → m. */
export function attrMeters(attr, unit) {
  if (!attr) return null;
  return { total: toMeters(attr.total, unit), rk4: toMeters(attr.rk4, unit), alley: toMeters(attr.alley, unit) };
}

/** 골목길 + RK4가 전체와 max(1 m, 0.5 %)보다 다른가(둘 다 있을 때만 — 하나라도 없으면 맞춰 볼 수 없다). */
export function attrOff(total, rk4, alley) {
  if (total == null || rk4 == null || alley == null) return false;
  return Math.abs(rk4 + alley - total) > Math.max(1, 0.005 * total);
}

/**
 * DBF만 읽어 행마다 {id, attr: {total, rk4, alley}}(고른 칸의 원래 값 — 빈칸 null) — 고르기 단계 미리보기·단위 짐작용(SHP는 안 읽음).
 * d = openDbf(...), idField = ID 열, mapping = {total, rk4, alley}(칸 이름 또는 null). 삭제 표시 행은 뺀다.
 */
export function readAttrRows(d, idField, mapping) {
  const idF = d.field(idField);
  const fs = Object.fromEntries(ATTR_KEYS.map((k) => [k, mapping[k] ? d.field(mapping[k]) : null]));
  const rows = [];
  for (let i = 0; i < d.count; i++) {
    if (d.deleted(i)) continue;
    rows.push({ id: idF ? String(d.value(i, idF)).trim() : '', attr: Object.fromEntries(ATTR_KEYS.map((k) => [k, fs[k] ? d.numOrNull(i, fs[k]) : null])) });
  }
  return rows;
}

/**
 * 고르기 미리보기 — rows = [{id, attr: 원래 값}](readAttrRows), mapping·unit은 지금 고른 것.
 * → {preview: 앞 5행 [{id, total, rk4, alley}](m), totals: {total, rk4, alley}(m, 고른 칸만 — 안 고르면 null), count: 전체 값이 있는 행 수,
 *    off: 골목길 + RK4 ≠ 전체인 행 [{id, total, rk4, alley}]}
 */
export function attrSummary(rows, unit) {
  const m = rows.map((r) => ({ id: r.id, ...attrMeters(r.attr, unit) }));
  const totals = {};
  for (const k of ATTR_KEYS) totals[k] = m.some((r) => r[k] != null) ? m.reduce((s, r) => s + (r[k] ?? 0), 0) : null;
  return {
    preview: m.slice(0, 5), totals, count: m.filter((r) => r.total > 0).length,
    off: m.filter((r) => attrOff(r.total, r.rk4, r.alley)),
  };
}

/**
 * .prj 글 → 'ok'(지리 좌표 WGS84 = EPSG:4326) · 'missing'(없음 — 4326으로 보고 경고만) · 'bad'(투영 좌표·다른 기준).
 * WKT1(GEOGCS)·WKT2(GEOGCRS) 둘 다. 투영(PROJCS·PROJCRS)이면 'bad'.
 */
export function prjKind(text) {
  const t = (text ?? '').trim();
  if (!t) return 'missing';
  if (/^\s*(PROJCS|PROJCRS|PROJECTEDCRS)\b/i.test(t)) return 'bad';
  if (!/^\s*(GEOGCS|GEOGCRS|GEODCRS)\b/i.test(t)) return 'bad';
  return /WGS[ _-]?(19)?84/i.test(t) || /"EPSG"\s*,\s*"?4326/i.test(t) ? 'ok' : 'bad';
}

/**
 * 리뷰 M5: .prj가 없을 때 좌표가 경위도 범위인지 — SHP 머리(100바이트)의 bbox(36~68)만 본다. 경도 −180~180·위도 −90~90 밖이거나
 * 숫자가 아니면 false(투영 좌표 — 미터 값은 수십만이라 바로 걸린다).
 */
export function shpLonLatOk(head) {
  const dv = new DataView(head);
  if (dv.byteLength < 68) return true; // 머리가 모자라면 판단하지 않는다(읽기 단계가 bad_shp로 막는다)
  const [x0, y0, x1, y1] = [36, 44, 52, 60].map((o) => dv.getFloat64(o, true));
  return [x0, y0, x1, y1].every(Number.isFinite) && x0 >= -180 && x1 <= 180 && y0 >= -90 && y1 <= 90;
}

export const PRJ_BAD_TEXT = '좌표계가 EPSG:4326(WGS84)이 아닙니다 — 4326으로 내보낸 SHP를 올려 주세요';
export const prjMissingText = (what) => `${what}에 좌표계 파일(.prj)이 없어 EPSG:4326(WGS84)으로 봅니다`;

/** 저장할 고르기 모양 검사(화면 쪽 — 서버도 같은 규칙으로 다시 본다): {total, rk4, alley, unit}. 이름은 DBF 칸 이름(1~11자) 또는 null. */
export function lenMapValue({ total = null, rk4 = null, alley = null, unit = 'km' } = {}) {
  return { total: total || null, rk4: rk4 || null, alley: alley || null, unit: unit === 'm' ? 'm' : 'km' };
}

/** 저장된 고르기(있으면)를 지금 DBF 칸에 맞춘다 — 없는 칸 이름은 버리고 그 자리는 이름 짐작으로. 단위는 pickUnit이 정한다. */
export function prefillMapping(saved, names) {
  const s = suggestMapping(names);
  if (!saved) return s;
  // 저장한 null = 사람이 (없음)을 고른 것 — 그대로. 저장한 이름이 이번 DBF에 없으면 이름 짐작으로.
  const pick = (k) => (saved[k] === null ? null : names.includes(saved[k]) ? saved[k] : s[k]);
  return { total: pick('total'), rk4: pick('rk4'), alley: pick('alley') };
}

/**
 * 리뷰 I1: 단위 = 이번 파일 값 크기 짐작(guessUnit). 저장된 단위는 고른 칸이 지난번과 모두 같고 짐작과도 맞을 때만(값이 없으면 저장값).
 * 저장된 단위와 짐작이 다르면 짐작을 고르고 warn 문구 — 지난번 km로 기억해 m 파일을 1000배로 넣는 일이 없게.
 * → {unit, warn}
 */
export function pickUnit(saved, mapping, values) {
  const guess = guessUnit(values);
  const su = saved?.unit === 'km' || saved?.unit === 'm' ? saved.unit : null;
  if (!su) return { unit: guess, warn: null };
  const same = ATTR_KEYS.every((k) => (saved[k] ?? null) === (mapping[k] ?? null));
  const any = values.some((v) => Number.isFinite(v) && v > 0);
  if (same && (guess === su || !any)) return { unit: su, warn: null };
  return { unit: guess, warn: guess === su ? null : `저장된 단위(${su})와 이번 파일 값 크기가 달라 ${guess}로 골랐습니다 — 확인해 주세요` };
}
