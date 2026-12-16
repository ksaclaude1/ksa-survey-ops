// 11차 B [시트 업로드]: 앱 값 → 도시의 기존 시트 탭 칸 쓰기 계획. ci/sheet.py plan()의 한 줄 한 줄 포트 —
// 두 쪽은 tests/sheet_write_vector.json으로 같은 칸·값·경고를 낸다(한쪽만 고치면 그 테스트가 깨진다).
// 머리 줄: 'SRC_FILE' 줄(없으면 라벨 줄 NO|바운더리|…|조사관리), '일자' 줄. 정해진 열(조사자·연장(km)·조사관리·
// 조사시작일·조사완료일)과 일자×이름 칸만 쓴다. 새 바운더리 행은 완전히 빈 줄에만, 새 이름 열은 완전히 빈 열에만.
// 시트 호출 없음(순수 함수) — 읽기·쓰기는 actions/sheet_upload.ts.

export type Val = string | number;
export type PlanRow = { bid: string; assignee: string | null; length_km: number | null; status: string; start: string | null; end: string | null };
/** kind: bnd = 있는 행의 칸 · bnd_new = 표 끝에 붙인 행의 칸 · day_new = 새 날짜 줄 · name_new = 새 이름 열 · daily = 일일 칸 */
export type Put = { range: string; i: number; j: number; v: Val; kind: 'bnd' | 'bnd_new' | 'day_new' | 'name_new' | 'daily'; key?: keyof PlanRow };

const COLS: [keyof PlanRow, string][] = [
  ['assignee', '조사자'], ['length_km', '연장(km)'], ['status', '조사관리'], ['start', '조사시작일'], ['end', '조사완료일'],
];
const TOTAL_LABELS = new Set(['합계', 'Total']);
const STATUSES = new Set(['진행예정', '진행중', '완료']);
/** 시트 철자 → 앱 이름(대소문자 무시). ci/sheet.py·web/js/ui/sheet_import.js와 같아야 한다(공유 벡터·테스트가 확인). */
export const NAME_ALIASES: Record<string, string> = { USMAN: '우스만', MALIK1: '말릭1', MALIK2: '말릭2' };
// 괄호는 요일 한 글자만 — '2026. 9. 1(군사지역 재조사)'는 사람 메모(재리뷰 R1)
const DATE_RE = /^(\d{4})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})\s*\.?\s*(\([월화수목금토일]\))?$/;
const NUM_RE = /^-?\d[\d,]*(\.\d+)?$/;

/** 앱이 쓰는 모양의 값인지 — 앱 값이 비었을 때 이런 칸만 비운다(사람 메모 '군사지역' 등은 절대 안 지움). */
function appShaped(key: keyof PlanRow, cur: string, users: Set<string>): boolean {
  if (key === 'assignee') return users.has(cur) || cur.toUpperCase() in NAME_ALIASES;
  if (key === 'start' || key === 'end') return DATE_RE.test(cur);
  if (key === 'length_km') return NUM_RE.test(cur);
  return STATUSES.has(cur);
}

/** 'YYYY. M. D'·'YYYY-MM-DD(요일)' 같은 날짜 모양이면 ISO, 아니면 null(바뀐 칸 비교용). */
export function dateIso(s: string): string | null {
  const m = DATE_RE.exec(s.trim());
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}

/** '일자' 머리 줄 → {줄, 일자 열, [이름, 열][]} — 빈 칸에서 끝, 합계·Total 건너뜀. 없으면 d = -1. */
export function dailyHeader(grid: unknown[][]): { d: number; dayJ: number; names: [string, number][] } {
  const d = findRow(grid, '일자');
  if (d === -1) return { d, dayJ: -1, names: [] };
  const dayJ = idx(grid[d], '일자');
  const names: [string, number][] = [];
  for (let j = dayJ + 1; cell(grid, d, j); j++) if (!TOTAL_LABELS.has(cell(grid, d, j))) names.push([cell(grid, d, j), j]);
  return { d, dayJ, names };
}
const WEEKDAY = '월화수목금토일';

// 173차: 영문 머리글은 대소문자 무시(제다 V37 'src_file') — web/js/lib/sheet.js 106차·ci/sheet.py _idx와 같게
const idx = (row: unknown[], name: string) => row.findIndex((c) => String(c).trim().toUpperCase() === name.toUpperCase());
const findRow = (grid: unknown[][], marker: string) => grid.findIndex((r) => idx(r, marker) !== -1);
function idxAround(grid: unknown[][], i: number, name: string): number {
  const j = idx(grid[i], name);
  return j !== -1 || i === 0 ? j : idx(grid[i - 1], name);
}
const cell = (grid: unknown[][], i: number, j: number) =>
  i < grid.length && j >= 0 && j < grid[i].length ? String(grid[i][j]).trim() : '';

export function col(j: number): string {
  let s = '';
  for (let n = j + 1; n; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** 파이썬 round(x, 1)과 같은 값 — 이진값이 정확히 반(…x5)일 때만 짝수 쪽, 나머지는 toFixed(정확한 값 기준 반올림). */
export function round1(x: number): number {
  if (/^-?\d+\.\d50*$/.test(x.toFixed(40))) {
    const f = Math.floor(x * 10); // 정확한 반이면 x*10 = k/2라 오차 없음
    return (f % 2 === 0 ? f : f + 1) / 10;
  }
  return Number(x.toFixed(1));
}

function isoOf(raw: string): string | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw.replace(/\([^)]*\)\s*$/, '').trim());
  if (!m) return null;
  const [y, mo, d] = m.slice(1).map(Number);
  const t = new Date(0);
  t.setUTCFullYear(y, mo - 1, d); // Date.UTC는 0~99년을 19xx로 바꾼다
  if (y < 1 || t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const dot = (iso: string | null) => {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return `${y}. ${m}. ${d}`;
};

function value(key: keyof PlanRow, v: unknown): Val {
  if (v === null || v === undefined) return '';
  if (key === 'start' || key === 'end') return dot(v as string);
  if (key === 'length_km') return round1(Number(v));
  return v as Val;
}

const weekday = (iso: string) => WEEKDAY[(new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7];
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** grid = 탭 표시값(FORMATTED_VALUE), tab = 따옴표 붙은 A1 탭 이름, daily = [YYYY-MM-DD, 이름, km], users = 사용자 이름 전부. */
export function planCity(grid: unknown[][], tab: string, rows: PlanRow[], daily: [string, string, number][], userList: string[] = []): { data: Put[]; warnings: string[] } {
  const users = new Set(userList);
  const warnings: string[] = [];
  const data: Put[] = [];
  const put = (i: number, j: number, v: Val, kind: Put['kind'], key?: keyof PlanRow) =>
    data.push({ range: `${tab}!${col(j)}${i + 1}`, i, j, v, kind, ...(key ? { key } : {}) });

  let h = findRow(grid, 'SRC_FILE');
  let bidJ = h === -1 ? -1 : idx(grid[h], 'SRC_FILE');
  if (h === -1) {
    h = grid.findIndex((r) => idx(r, '바운더리') !== -1 && idx(r, '조사관리') !== -1);
    bidJ = h === -1 ? -1 : idx(grid[h], '바운더리');
  }
  // 별칭: 시트가 USMAN으로 쓰고 앱 이름(우스만)은 시트에 없으면 시트 철자로 쓴다(중복 이름 열·조사자 칸 바꿔쓰기 없음)
  const aJ = h === -1 ? -1 : idxAround(grid, h, '조사자');
  const onSheet = new Set(dailyHeader(grid).names.map(([n]) => n));
  if (aJ !== -1) for (let i = h + 1; i < grid.length; i++) if (cell(grid, i, aJ)) onSheet.add(cell(grid, i, aJ));
  const spell = new Map<string, string>();
  for (const n of [...onSheet].sort(cmp)) {
    const a = NAME_ALIASES[n.toUpperCase()];
    if (a && !onSheet.has(a) && !spell.has(a)) spell.set(a, n);
  }
  if (spell.size) {
    rows = rows.map((r) => ({ ...r, assignee: r.assignee === null ? null : spell.get(r.assignee) ?? r.assignee }));
    daily = daily.map(([day, n, km]) => [day, spell.get(n) ?? n, km]);
  }
  let kept = 0;

  if (h === -1) {
    warnings.push('시트에 SRC_FILE 머리 줄 없음 — 바운더리 표 기록 건너뜀');
  } else {
    const noJ = idxAround(grid, h, 'NO');
    const all = COLS.map(([k, name]) => [k, idxAround(grid, h, name)] as const);
    const missing = all.filter(([, j]) => j === -1).map(([k]) => COLS.find(([kk]) => kk === k)![1]);
    if (missing.length) warnings.push(`시트에 열 없음: ${missing.join(', ')} — 그 열은 기록 안 함`);
    const cols = all.filter(([, j]) => j !== -1);
    const where = new Map<string, number>();
    let last = h;
    for (let i = h + 1; i < grid.length; i++) {
      const b = cell(grid, i, bidJ);
      if (!b) continue;
      last = i;
      if (where.has(b)) warnings.push(`시트에 SRC_FILE 중복: ${b} — 첫 줄(${where.get(b)! + 1})만 기록`);
      else where.set(b, i);
    }
    let no: number;
    const lastNo = cell(grid, last, noJ);
    if (!(last > h && noJ !== -1)) no = 0;
    else if (/^[+-]?\d+$/.test(lastNo)) no = Number(lastNo);
    else {
      no = 0;
      for (let i = h + 1; i <= last; i++) if (cell(grid, i, bidJ)) no++;
    }
    const added: string[] = [];
    const guard = [bidJ, noJ, ...cols.map(([, j]) => j)].filter((j) => j !== -1);
    for (const r of rows) {
      let i = where.get(r.bid);
      let kind: Put['kind'] = 'bnd';
      if (i === undefined) {
        last += 1;
        while (guard.some((j) => cell(grid, last, j))) last += 1; // 표 아래 사람이 쓴 칸(잔여 라벨·메모)은 덮지 않는다
        no += 1;
        i = last;
        kind = 'bnd_new';
        added.push(r.bid);
        put(i, bidJ, r.bid, kind);
        if (noJ !== -1) put(i, noJ, no, kind);
      }
      for (const [k, j] of cols) {
        const v = value(k, r[k]);
        const cur = cell(grid, i, j);
        if (v === '' && cur && !appShaped(k, cur, users)) {
          kept++; // 사람이 쓴 글자 — 앱 값이 비어도 지우지 않는다
          continue;
        }
        put(i, j, v, kind, k);
      }
    }
    if (added.length) warnings.push(`시트에 없던 바운더리 ${added.length}개 표 끝에 추가: ${added.slice(0, 10).join(', ')}`);
    if (kept) warnings.push(`앱에 값이 없어 시트 값을 그대로 둔 칸 ${kept}개`);
  }

  if (daily.length) {
    const { d, dayJ, names: header } = dailyHeader(grid);
    if (d === -1) {
      warnings.push("시트에 '일자' 머리 줄 없음 — 일일 조사거리 기록 건너뜀");
    } else {
      const names = new Map<string, number>();
      for (const [n, j] of header) if (!names.has(n)) names.set(n, j);
      let j = dayJ + 1;
      while (cell(grid, d, j)) j++;
      const dayRows = new Map<string, number>();
      let lastDay = d;
      for (let i = d + 1; i < grid.length; i++) {
        const iso = isoOf(cell(grid, i, dayJ));
        if (iso) {
          if (!dayRows.has(iso)) dayRows.set(iso, i);
          lastDay = i;
        }
      }
      // 파이썬 sorted(dict.items()) — 키(날짜, 이름) 순, 같은 키는 마지막 값(딕셔너리)
      const byKey = new Map(daily.map(([day, name, km]) => [`${day}\u0000${name}`, [day, name, km] as const]));
      const items = [...byKey.values()].sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
      for (const [day, name, km] of items) {
        if (!dayRows.has(day)) {
          lastDay += 1;
          while (cell(grid, lastDay, dayJ)) lastDay += 1; // 날짜 아닌 메모 칸은 덮지 않는다
          dayRows.set(day, lastDay);
          put(lastDay, dayJ, `${day}(${weekday(day)})`, 'day_new');
        }
        if (!names.has(name)) {
          let used = false;
          for (let i = d; i < grid.length; i++) if (cell(grid, i, j)) used = true;
          if (used) {
            // 표 바로 오른쪽 열이 비어 있지 않음(SQL 헬퍼 등) — 사람 칸을 덮지 않고 건너뜀
            warnings.push(`시트 일자 표 오른쪽에 빈 열 없음 — ${name} 일일 조사거리 기록 건너뜀`);
            names.set(name, -1);
          } else {
            names.set(name, j);
            put(d, j, name, 'name_new');
            j += 1;
          }
        }
        if (names.get(name) === -1) continue;
        put(dayRows.get(day)!, names.get(name)!, round1(Number(km)), 'daily');
      }
    }
  }
  return { data, warnings };
}
