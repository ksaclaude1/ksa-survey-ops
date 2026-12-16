// 71차 계획표 파일(엑셀·CSV) → 날마다 계획 연장(m). 순수 함수 — 시트 읽기(lib/xlsx.js)·화면은 ui/planupload.js.
// 표 = 줄×칸 배열(sheet_to_json header:1 raw:true 또는 parseCsv). 첫 줄 = 칸 이름. 가로 방향(날짜가 한 줄에 옆으로)은 transpose 뒤 같은 길.

const DATE_HEAD = /날짜|일자|date|day/i;
const KM_HEAD = /계획|연장|km|거리|미터|meter|\bm\b/i;

/** 줄×칸 뒤집기(가로 방향 표 → 세로). 짧은 줄은 ''로 채운다. */
export function transpose(rows) {
  const n = rows.reduce((a, r) => Math.max(a, r.length), 0);
  return Array.from({ length: n }, (_, j) => rows.map((r) => r[j] ?? ''));
}

/** 첫 줄(칸 이름)로 날짜 칸·연장 칸·단위를 짐작한다. 못 찾은 칸은 -1. 단위: 이름에 km → km, (m)·m·미터 → m, 모르면 km. */
export function guessColumns(header) {
  const h = header.map((v) => String(v ?? '').trim());
  const date = h.findIndex((s) => DATE_HEAD.test(s));
  const km = h.findIndex((s, i) => i !== date && KM_HEAD.test(s));
  const name = h[km] ?? '';
  return { date, km, unit: /km|킬로/i.test(name) ? 'km' : /\bm\b|미터|meter/i.test(name) ? 'm' : 'km' };
}

const valid = (y, m, d) => {
  const s = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = Date.UTC(y, m - 1, d);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
};

/** 칸 하나 → 'YYYY-MM-DD' | null. 엑셀 날짜 일련번호(1900 체계), 20261110, '2026-11-10'·'2026/11/10'·'2026.11.10'·'2026년 11월 10일'.
 * ponytail: 1904 체계 엑셀(옛 맥)·'11/10/2026'처럼 연도가 뒤인 글은 못 읽는다(일/월 순서가 모호) — 그 줄은 '못 읽은 줄'로 센다. */
export function dayOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v >= 19000101 && v <= 29991231 && Number.isInteger(v)) return valid(Math.floor(v / 10000), Math.floor(v / 100) % 100, v % 100);
    if (v >= 1 && v < 2958466) return new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86_400_000).toISOString().slice(0, 10);
    return null;
  }
  const m = /^\s*(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})/.exec(String(v ?? ''));
  if (m) return valid(Number(m[1]), Number(m[2]), Number(m[3]));
  const n = /^\s*(\d{8})\s*$/.exec(String(v ?? ''));
  return n ? dayOf(Number(n[1])) : null;
}

/** 칸 하나 → 수 | null. '1,234.5'·'3.2 km'·'800m'도 읽는다. 빈 칸 = null. */
export function numOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v ?? '').replace(/[,\s]/g, '').replace(/(km|m)$/i, '');
  return s && /^-?\d*\.?\d+$/.test(s) ? Number(s) : null;
}

/**
 * 78차 N1 일정표(누적) 알아보기 — 'Main Road'·'Minor road' 머리줄(같은 줄) + 그 밑 'Planed/Planned' 줄 다음부터 데이터.
 * 날짜 칸 = 메인도로 칸 왼쪽에서 데이터 첫 줄들에 날짜가 있는 칸(실제 파일 B). 못 알아보면 null(칸 고르기 그대로).
 * → {date, main, alley, start} (줄 번호는 0부터). 사용자 "b열 날짜 · c열 메인도로 누적 · g열 골목길 누적".
 */
export function detectCumulative(rows) {
  const txt = (v) => String(v ?? '');
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const r = rows[i] ?? [];
    const main = r.findIndex((v) => /main\s*road/i.test(txt(v)));
    const alley = r.findIndex((v) => /minor\s*road/i.test(txt(v)));
    if (main < 0 || alley < 0) continue;
    let start = i + 1;
    for (let j = i + 1; j < Math.min(rows.length, i + 4); j++) {
      if (/plann?ed/i.test(txt(rows[j]?.[main]))) start = j + 1;
    }
    const sample = rows.slice(start, start + 5);
    for (let c = main - 1; c >= 0; c--) {
      if (sample.some((x) => dayOf(x?.[c]))) return { date: c, main, alley, start };
    }
  }
  return null;
}

/**
 * 누적 계획(메인도로 + 골목길, km) → 날마다 계획(m) = 두 누적 합의 그날 늘어난 만큼. 첫날은 0에서 늘어난 만큼.
 * 빈 칸 = 그 길은 전날 누적 그대로(아직 시작 전이면 0). 누적이 줄어든 날은 0으로 넣고 down 으로 센다.
 * 조사기간 밖의 날도 누적은 따라가고(기간 첫날 값이 맞게) 넣지만 않는다(outside).
 * → {rows:[{day, plan_m}], bad, outside, down, main_m, alley_m}(main_m·alley_m = 마지막 누적, m).
 */
export function planFromCumulative(table, { date, main, alley, start }, period = null) {
  const by = new Map();
  let bad = 0;
  const blank = (v) => String(v ?? '').trim() === '';
  for (const r of table.slice(start)) {
    if (blank(r?.[date]) && blank(r?.[main]) && blank(r?.[alley])) continue;
    const day = dayOf(r?.[date]);
    const vm = blank(r?.[main]) ? null : numOf(r[main]);
    const va = blank(r?.[alley]) ? null : numOf(r[alley]);
    if (!day || (!blank(r?.[main]) && (vm == null || vm < 0)) || (!blank(r?.[alley]) && (va == null || va < 0))) {
      bad++;
      continue;
    }
    by.set(day, { vm, va }); // 같은 날이 또 나오면 뒤 줄(누적은 마지막 값이 맞다)
  }
  let pm = 0;
  let pa = 0;
  let down = 0;
  const out = new Set();
  const rows = [];
  for (const [day, { vm, va }] of [...by].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const m = vm ?? pm;
    const a = va ?? pa;
    // 80차: 메인도로·골목길 몫을 따로(그래프 선 둘) — 각자 줄어들면 그 몫만 0
    if (m < pm || a < pa) down++;
    const incM = Math.max(0, m - pm);
    const incA = Math.max(0, a - pa);
    pm = Math.max(pm, m);
    pa = Math.max(pa, a);
    if (period?.from && period?.to && (day < period.from || day > period.to)) {
      out.add(day);
      continue;
    }
    const r2 = (v) => Math.round(v * 1000 * 100) / 100;
    rows.push({ day, plan_m: r2(incM + incA), main_m: r2(incM), alley_m: r2(incA) });
  }
  return { rows, bad, outside: out.size, down, main_m: pm * 1000, alley_m: pa * 1000 };
}

/** 78차 시트 이름이 도시 이름과 같은(또는 서로 들어간) 시트 번호, 없으면 -1 — N1 일정표는 도시마다 시트 하나(제다·담맘·코바르). */
export function sheetForCity(names, city) {
  const c = String(city ?? '').replace(/\s/g, '');
  if (!c) return -1;
  const n = names.map((s) => String(s ?? '').replace(/\s/g, ''));
  const exact = n.indexOf(c);
  return exact >= 0 ? exact : n.findIndex((s) => s && (s.includes(c) || c.includes(s)));
}

/**
 * 표 → {rows: [{day, plan_m}] 날짜 순, bad: 못 읽은 줄 수, outside: 조사기간 밖이라 건너뛴 날 수}.
 * 첫 줄은 칸 이름. 날짜·연장 둘 다 빈 줄은 조용히 건너뛴다(합계 줄처럼 한쪽만 있으면 bad). 같은 날이 여러 줄이면 더한다.
 * period = {from, to}(둘 다 있으면) — 밖의 날은 outside.
 */
export function planFromRows(table, { date, km, unit }, period = null) {
  const by = new Map();
  let bad = 0;
  const out = new Set();
  for (const r of table.slice(1)) {
    const rawD = r[date] ?? '';
    const rawV = r[km] ?? '';
    if (String(rawD).trim() === '' && String(rawV).trim() === '') continue;
    const day = dayOf(rawD);
    const v = numOf(rawV);
    if (!day || v == null || v < 0) {
      bad++;
      continue;
    }
    if (period?.from && period?.to && (day < period.from || day > period.to)) {
      out.add(day);
      continue;
    }
    by.set(day, (by.get(day) ?? 0) + v * (unit === 'm' ? 1 : 1000));
  }
  const rows = [...by].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, m]) => ({ day, plan_m: Math.round(m * 100) / 100 }));
  return { rows, bad, outside: out.size };
}
