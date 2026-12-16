// 76차 투입 계획표(엑셀 '제다' 시트 모양) → 사람 × 날 = 메인도로(main) | 골목길(alley). 순수 함수 — 파일 읽기는 lib/xlsx.js, 화면은 ui/workplan.js.
// 모양: 1줄 B칸부터 = 날짜(엑셀 일련번호 또는 날짜 글), A칸 = 조사자 이름, 칸 = '주요도로'(메인도로) | '골목길' | 그 밖(제다도착·출발준비…)·빈 칸 = 쉼.
// 이름 줄이 끝난 뒤 첫 빈 줄에서 멈춘다(그 아래 인원 합계·짧은 이름 명단은 안 본다). 일하는 날이 하루도 없는 줄도 건너뛴다.
import { dayOf } from './planfile.js';
import { crc32 } from './zip.js';

/** 칸 글 → 'main' | 'alley' | null(쉼). */
export function kindOfCell(v) {
  const s = String(v ?? '').replace(/\s+/g, '');
  if (s === '주요도로' || s === '메인도로') return 'main';
  if (s === '골목길') return 'alley';
  return null;
}

/** 이름 비교용 — 앞뒤·사이 공백 정리 + NFC. */
export const normName = (s) => String(s ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();

/** 1줄(머리)에서 칸 번호 → 날짜. A칸(0)은 안 본다. */
function headDays(rows) {
  const out = [];
  (rows[0] ?? []).forEach((v, j) => {
    if (j === 0 || v === '' || v == null) return;
    const d = dayOf(typeof v === 'string' && /^\s*\d{5}\s*$/.test(v) ? Number(v) : v); // CSV는 일련번호도 글
    if (d) out.push([j, d]);
  });
  return out;
}

/** 머리 줄 날짜 칸 수 — 시트 고르기(7칸 이상이면 계획표로 본다). */
export const dateCount = (rows) => headDays(rows).length;

/** 기본 시트 = 도시 이름과 같은 시트 > 머리 줄에 날짜가 7칸 이상인 첫 시트 > 첫 시트. */
export function pickSheet(sheets, cityName = '') {
  const c = normName(cityName);
  const byName = c ? sheets.findIndex((s) => normName(s.name) === c && dateCount(s.rows) > 0) : -1;
  if (byName >= 0) return byName;
  const i = sheets.findIndex((s) => dateCount(s.rows) >= 7);
  return i >= 0 ? i : 0;
}

const blankRow = (r) => !r || r.every((v) => String(v ?? '').trim() === '');

/**
 * 줄×칸 → {days: 날짜 오름차순, people: [{name, row(0부터 줄 번호), main: [날짜], alley: [날짜]}], dupNames: [이름]}.
 * 같은 날짜 칸이 둘이면 앞 칸. 같은 이름이 두 줄이면 첫 줄만(dupNames로 알린다).
 */
export function parseSchedule(rows) {
  const cols = headDays(rows);
  const seenDay = new Set();
  const use = cols.filter(([, d]) => (seenDay.has(d) ? false : (seenDay.add(d), true)));
  const people = [];
  const dup = new Set();
  const seen = new Set();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (blankRow(r)) {
      if (people.length) break;
      continue;
    }
    const name = normName(r[0]);
    if (!name) continue;
    const main = [];
    const alley = [];
    for (const [j, d] of use) {
      const k = kindOfCell(r[j]);
      if (k === 'main') main.push(d);
      else if (k === 'alley') alley.push(d);
    }
    if (!main.length && !alley.length) continue;
    if (seen.has(name)) {
      dup.add(name);
      continue;
    }
    seen.add(name);
    people.push({ name, row: i, main: main.sort(), alley: alley.sort() });
  }
  return { days: [...seenDay].sort(), people, dupNames: [...dup] };
}

/** 계획표 이름 → 도시 조사자(surveyors) 이름. {matched: [{…person, name: 앱 이름}], unknown: [계획표 이름]} — 사람을 만들지 않는다. */
export function matchNames(people, surveyors) {
  const by = new Map(surveyors.map((n) => [normName(n), n]));
  const matched = [];
  const unknown = [];
  for (const p of people) {
    const n = by.get(p.name);
    if (n) matched.push({ ...p, name: n });
    else unknown.push(p.name);
  }
  return { matched, unknown };
}

/** matched → 서버로 보낼 줄 [{name, day, kind}] 이름·날짜 순. */
export function scheduleRows(matched) {
  const out = matched.flatMap((p) => [...p.main.map((day) => ({ name: p.name, day, kind: 'main' })), ...p.alley.map((day) => ({ name: p.name, day, kind: 'alley' }))]);
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

/** 계획표 판(rev) — 줄 내용의 CRC32(16진수 8자리). 순서가 달라도 같은 내용이면 같은 값. 배분 params에 남겨 [계획 보기]가 어느 판인지 안다. */
export function scheduleRev(rows) {
  const s = rows.map((r) => `${r.name}|${r.day}|${r.kind}`).sort().join('\n');
  return crc32(new TextEncoder().encode(s)).toString(16).padStart(8, '0');
}

/** 서버 줄 → Map(이름 → {main: [날짜], alley: [날짜]}) 날짜 오름차순. */
export function daysByName(rows) {
  const m = new Map();
  for (const r of rows) {
    const p = m.get(r.name) ?? { main: [], alley: [] };
    if (r.kind === 'main' || r.kind === 'alley') p[r.kind].push(r.day);
    m.set(r.name, p);
  }
  for (const p of m.values()) {
    p.main.sort();
    p.alley.sort();
  }
  return m;
}

/** 요약 — 사람 수 · 메인도로 칸 · 골목길 칸 · 첫날~끝날. */
export function scheduleSummary(rows) {
  const days = rows.map((r) => r.day).sort();
  return {
    people: new Set(rows.map((r) => r.name)).size,
    main: rows.filter((r) => r.kind === 'main').length,
    alley: rows.filter((r) => r.kind === 'alley').length,
    from: days[0] ?? null,
    to: days.at(-1) ?? null,
  };
}
