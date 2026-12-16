// 기존 시트(CSV) 읽기 — 순수 함수, DOM 없음. 결과 행은 Task 6 app_sheet_import의 p_rows/p_daily
// 모양 그대로(bid/assignee/status/start/end/note, day/name/km) — 서버가 그대로 받는다.
// 날짜 기준·달력 유효성 검사는 days.js의 parseUTCDate를 재사용(중복 금지).
import { parseUTCDate } from './days.js';

const BOUNDARY_HEADERS = {
  bid: 'SRC_FILE',
  assignee: '조사자',
  km: '연장(km)',
  status: '조사관리',
  start: '조사시작일',
  end: '조사완료일',
  note: '비고',
};

const STATUSES = new Set(['진행예정', '진행중', '완료']);
const TOTAL_LABELS = new Set(['합계', 'Total']);

// 106차: 영문 머리글은 대소문자 무시 — 제다 V37 시트가 'src_file'(소문자)이라 SRC_FILE을 못 찾아 바운더리 0행이었다.
function headerIndex(header, name) {
  const want = name.toUpperCase();
  return header.findIndex((h) => (h ?? '').trim().toUpperCase() === want);
}

// 표 전체에서 marker(예: 'SRC_FILE'·'일자')가 어느 행에 있는지 찾는다(실제 시트는 요약 블록 때문에
// 머리글이 1행이 아닐 수 있다 — brief). 못 찾으면 -1(호출자가 옛 동작대로 0행으로 되돌린다).
function findHeaderRow(table, marker) {
  return table.findIndex((row) => headerIndex(row, marker) !== -1);
}

// 머리글 행에 이름이 없으면 바로 위 행에서도 찾는다 — 실제 시트는 '비고' 같은 일부 이름이 기술 머리글행
// (SRC_FILE 행) 대신 그 위 보기용 라벨 행에만 있다(brief 관찰: line6 라벨행·line7 SRC_FILE행).
const BID_LABEL = '바운더리';

function headerIndexAround(table, rowIdx, name) {
  const direct = headerIndex(table[rowIdx] ?? [], name);
  if (direct !== -1 || rowIdx <= 0) return direct;
  return headerIndex(table[rowIdx - 1] ?? [], name);
}

function isBlankRow(row) {
  return row.every((c) => (c ?? '').trim() === '');
}

// 'YYYY.MM.DD' 계열(점 뒤 공백·오타 허용 — "2026. 10 .8"·"2026. 10 29" 등)의 세 조각을 뽑는다. 머리
// (YYYY 다음 점 또는 공백)가 아니면 null. 머리여도 전체가 숫자 3조각으로 안 쪼개지면(예: "2026 휴무
// 예정"·"2026.갱신필요" — 리뷰 1차 Important #1) null. parseSheetDate·looksDateShaped가 이 판정을
// 공유한다(한쪽만 고치면 둘이 어긋나던 버그를 원천적으로 막는다).
function splitDotDate(s) {
  if (!/^\d{4}[.\s]/.test(s)) return null;
  const parts = s.split(/[.\s]+/).filter(Boolean);
  return parts.length === 3 && parts.every((p) => /^\d{1,4}$/.test(p)) ? parts : null;
}

// 날짜 "모양"인지만 본다(parseSheetDate가 null을 돌려줄 때, 에러로 행을 버릴지 경고로 내리고 살릴지
// 가르는 기준 — brief 2차 수정). 숫자 자리에 글자 메모가 섞이면(예: "군사지역"·"주말 메인주행", 또는
// 숫자로 시작만 하는 "2026 휴무 예정") 모양조차 아니라서 false, 자릿수는 맞는데 달력에 없거나
// (2026-02-30) 범위가 틀리면(월 13) true로 여전히 에러.
function looksDateShaped(raw) {
  const s = raw.trim().replace(/\([^)]*\)\s*$/, '');
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(s)) return true;
  if (/^\d{4}[.\s]/.test(s)) return splitDotDate(s) !== null;
  return /^\d{2}\/\d{2}\/\d{4}$/.test(s) || /^\d{8}$/.test(s);
}

// 'YYYY-MM-DD'·'YYYY.MM.DD' 계열(점·공백이 뒤섞여도 됨 — 실제 시트엔 "2026. 10 .8"·"2026. 10 29"처럼
// 점 하나가 빠지거나 자리가 밀린 오타가 있어, 점·공백 연속을 통째로 구분자 하나로 본다)·'MM/DD/YYYY'·
// 'YYYYMMDD'를 받아 'YYYY-MM-DD'로. 요일이 붙은 'YYYY-MM-DD(수)' 꼴(daily 표)은 꼬리 (…)를 먼저 떼어낸다.
// 형식에 안 맞거나(날짜 자리에 글자가 섞인 메모 등) 실재하지 않는 달력 날짜(2026-02-30 등)면 null —
// 호출자가 looksDateShaped()로 어느 쪽인지 가른다.
function parseSheetDate(raw) {
  const s = raw.trim().replace(/\([^)]*\)\s*$/, '');
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  let y, mo, d;
  if (m) {
    [, y, mo, d] = m;
  } else if (/^\d{4}[.\s]/.test(s)) {
    const parts = splitDotDate(s);
    if (parts) [y, mo, d] = parts;
    else return null;
  } else if ((m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s))) {
    [, mo, d, y] = m; // MM/DD/YYYY만(DD/MM 불가)
  } else if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) {
    [, y, mo, d] = m;
  } else {
    return null;
  }
  const iso = `${y.padStart(4, '0')}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  try {
    parseUTCDate(iso);
  } catch {
    return null;
  }
  return iso;
}

// 천 단위 쉼표 허용 숫자 파싱. 못 읽으면 null(음수는 호출자가 따로 본다).
function parseKmNumber(raw) {
  const cleaned = raw.replace(/,/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  return Number(cleaned);
}

/**
 * 바운더리 시트 표 → sheet_import용 행. 머리글 이름으로 열을 찾는다(앞뒤 공백 무시).
 * SRC_FILE·조사관리는 필수 머리글 — 하나라도 없으면 {rows: [], errors: [{line:1, ...}], warnings: []}
 * (실제로 없는 것만 이름을 댄다).
 * 행마다 bid(SRC_FILE, 1~60자)·조사관리(세 상태) 필수, 나머지는 비면 null/''.
 * 날짜 형식이 안 맞거나(달력에 없는 날짜·범위 밖 등 — looksDateShaped()로 "날짜 모양"임을 확인한 경우)
 * 상태가 세 상태가 아니거나 연장(km)이 숫자가 아니거나 음수면 그 행은 버리고 errors에 담는다(서버로
 * 보내지 않음) — 연장(km)은 Task 19가 합산하므로 조용히 사라지면 안 된다.
 * 날짜 칸에 숫자 모양도 아닌 글자 메모가 섞이면(실제 시트: "군사지역" 등, brief 2차 수정) 행을 버리지
 * 않고 그 날짜만 null로, 글자는 비고(note) 끝에 " / "로 이어 붙이고(500자 넘으면 자름) warnings에 담는다
 * — 에러가 아니라 경고.
 * 빈 연장(km) 칸만 에러 없이 null.
 * 같은 SRC_FILE이 (형식 검사를 통과한 행끼리) 또 나오면 첫 행을 쓰고 뒤의 행은 errors(정확성 우선 — 어느
 * 값이 맞는지 화면이 고르지 않는다).
 * km(연장)은 행에 함께 실어 lengthMismatches에서 쓴다(서버 전송 모양에는 영향 없음 — extra 필드는 무시됨).
 */
export function sheetBoundaryRows(table) {
  const found = findHeaderRow(table, BOUNDARY_HEADERS.bid); // 실제 시트: 요약 블록 아래, 1행이 아닐 수 있다
  // 리야드 1차 탭처럼 SRC_FILE 기술 머리글 줄이 없고 보기용 라벨 줄(NO|바운더리|…|조사관리)만 있으면 그 줄의 '바운더리'를 ID 열로.
  const labelRow = found === -1
    ? table.findIndex((row) => headerIndex(row, BID_LABEL) !== -1 && headerIndex(row, BOUNDARY_HEADERS.status) !== -1)
    : -1;
  const headerRow = found !== -1 ? found : labelRow !== -1 ? labelRow : 0; // 둘 다 없으면 옛 동작대로 0행 → missingHeaders로 보고
  const header = table[headerRow] ?? [];
  const idx = Object.fromEntries(Object.entries(BOUNDARY_HEADERS).map(([k, name]) => [k, headerIndexAround(table, headerRow, name)]));
  if (labelRow !== -1) idx.bid = headerIndex(table[labelRow], BID_LABEL);
  const noIdx = headerIndexAround(table, headerRow, 'NO'); // 표 아래 잔여 행 판별용(brief) — 없으면 항상 -1
  const missingHeaders = [idx.bid === -1 && BOUNDARY_HEADERS.bid, idx.status === -1 && BOUNDARY_HEADERS.status].filter(Boolean);
  if (missingHeaders.length > 0) {
    return { rows: [], errors: [{ line: headerRow + 1, detail: `필수 머리글 없음: ${missingHeaders.join(', ')}` }], warnings: [] };
  }

  const rows = [];
  const errors = [];
  const warnings = [];
  const firstLine = new Map(); // bid → 처음 받은 줄 번호
  for (let i = headerRow + 1; i < table.length; i++) {
    const row = table[i];
    if (isBlankRow(row)) continue; // 완전 공백 행(trailing 빈 줄 등) — 조용히 건너뜀
    const line = i + 1;
    const cell = (j) => (j === -1 ? '' : (row[j] ?? '').trim());

    const bid = cell(idx.bid);
    if (bid === '') {
      // 표 아래 잔여 행(실제 시트의 SQL 헬퍼·안내 문구 등, brief) — "NO" 머리글이 실제로 있고 그 칸이
      // 숫자가 아닐 때만 조용히 건너뜀. 리뷰 1차 Critical #1: noIdx===-1(NO 열이 없는 옛 클린 포맷)일 때
      // cell(-1)이 항상 ''이라 이 조건이 늘 참이 되어 빈 SRC_FILE 행이 전부 에러 없이 사라졌었다.
      if (noIdx !== -1 && !/^\d+$/.test(cell(noIdx))) continue;
      errors.push({ line, detail: `${BOUNDARY_HEADERS.bid} 없음` });
      continue;
    }
    if (bid.length > 60) { errors.push({ line, detail: `${BOUNDARY_HEADERS.bid} 길이 초과(60자): ${bid}` }); continue; }

    const status = cell(idx.status);
    if (!STATUSES.has(status)) { errors.push({ line, detail: `${BOUNDARY_HEADERS.status} 값 이상: ${status || '(없음)'}` }); continue; }

    // 날짜 모양이 아닌 글자 메모면 경고로 내려 비고로 옮기고(noteExtras) 행은 살린다. 날짜 모양인데
    // 달력·범위가 틀리면 여전히 에러(bad=true)로 행을 버린다(brief 2차 수정).
    // 경고는 바로 warnings에 넣지 않고 pendingWarnings에 모아 뒀다가, 뒤의 SRC_FILE 중복 검사를 통과해
    // 이 행이 실제로 rows에 들어갈 때만 옮긴다(리뷰 1차 Important #2) — 그렇지 않으면 "비고로 옮김"
    // 경고가 찍힌 행이 중복 때문에 실제로는 드롭됐는데도 경고만 남아 사실과 다른 정보가 된다.
    const noteExtras = [];
    const pendingWarnings = [];
    let bad = false;
    const readDate = (raw, label) => {
      if (raw === '') return null;
      const parsed = parseSheetDate(raw);
      if (parsed !== null) return parsed;
      if (looksDateShaped(raw)) { errors.push({ line, detail: `${label} 형식 이상: ${raw}` }); bad = true; return null; }
      pendingWarnings.push({ line, detail: `날짜 칸의 글자를 비고로 옮김: ${bid} ${label} '${raw}'` });
      noteExtras.push(raw);
      return null;
    };
    const start = readDate(cell(idx.start), BOUNDARY_HEADERS.start);
    if (bad) continue;
    const end = readDate(cell(idx.end), BOUNDARY_HEADERS.end);
    if (bad) continue;

    const noteRaw = cell(idx.note);
    if (noteRaw.length > 500) { errors.push({ line, detail: `${BOUNDARY_HEADERS.note} 길이 초과(500자)` }); continue; }
    const note = [noteRaw, ...noteExtras].filter(Boolean).join(' / ').slice(0, 500);

    const kmRaw = cell(idx.km);
    let km = null;
    if (kmRaw !== '') {
      km = parseKmNumber(kmRaw);
      if (km === null) { errors.push({ line, detail: `${BOUNDARY_HEADERS.km} 값 이상: ${kmRaw}` }); continue; }
      if (km < 0) { errors.push({ line, detail: `${BOUNDARY_HEADERS.km}이 음수: ${kmRaw}` }); continue; }
    }

    const assigneeRaw = cell(idx.assignee);
    const assignee = assigneeRaw === '' ? null : assigneeRaw;

    if (firstLine.has(bid)) { errors.push({ line, detail: `${BOUNDARY_HEADERS.bid} 중복(${firstLine.get(bid)}번째 줄에 먼저 있음): ${bid}` }); continue; }
    firstLine.set(bid, line);
    warnings.push(...pendingWarnings); // 이 행이 실제로 들어갈 때만 "비고로 옮김" 경고를 확정한다
    rows.push({ bid, assignee, status, start, end, note, km });
  }
  return { rows, errors, warnings };
}

/**
 * 일일 조사거리 표(가로: 날짜 × 조사자) → sheet_import용 daily 배열.
 * 머리글 행은 '일자'가 있는 행을 찾는다(실제 시트는 바운더리 표 오른쪽에 붙어 있어 1행도 0열도 아닐 수
 * 있다 — brief). 못 찾으면 옛 동작대로 0행·0열을 날짜 열로 본다("첫 열 머리글은 무엇이든 상관없음").
 * 날짜 열 오른쪽 머리글 = 조사자 이름. 그중 '합계'·'Total'은 건너뛰고 계속, 완전히 빈 칸이 나오면 거기서
 * 명단이 끝난다(실제 시트에서 이름 뒤 빈 칸들은 다른 표가 아니라 표 밖이라 — brief).
 * 첫 칸이 '합계'·'Total'인 행은 에러가 아니라 건너뜀.
 * 칸이 비거나 '-'거나 0이면 건너뜀(에러 아님) — 0은 "그날 조사 안 함"으로 본다(brief 판단).
 * 날짜 칸이 날짜 모양조차 아닌 글자 메모면(실제 시트: "주말 메인주행" 등) 그 행은 에러가 아니라
 * warnings로 내리고 건너뜀(그 행이 어느 날인지 모르니 되살릴 비고 자리가 없다 — brief 2차 수정). 날짜
 * 모양인데 달력·범위가 틀리면 여전히 errors.
 * 숫자 칸이 숫자 모양조차 아닌 글자면(brief 2차 수정) 그 칸만 warnings로 내리고 건너뜀 — 음수는 숫자이긴
 * 하니 여전히 errors.
 * 같은 (day,name)이 여러 번 나오면(날짜는 정규화한 값으로 비교) 첫 값을 쓰고 뒤의 칸은 errors —
 * 예전엔 마지막 값이 조용히 이겼다(최종 리뷰 T6, 정확성 우선으로 바꿈).
 */
export function sheetDailyRows(table) {
  if (table.length === 0) return { daily: [], errors: [], warnings: [] };
  const found = findHeaderRow(table, '일자'); // 실제 시트: 바운더리 표 옆 — 0행이 아닐 수 있다
  const headerRow = found === -1 ? 0 : found;
  const header = table[headerRow] ?? [];
  const dayCol = found === -1 ? 0 : headerIndex(header, '일자');
  const nameCols = [];
  for (let j = dayCol + 1; j < header.length; j++) {
    const name = (header[j] ?? '').trim();
    if (name === '') break; // 빈 칸부터는 표 밖(brief)
    if (TOTAL_LABELS.has(name)) continue; // 합계 칸은 건너뛰고 계속
    nameCols.push({ index: j, name });
  }

  const daily = [];
  const firstLine = new Map(); // `${day}\u0000${name}` → 처음 받은 줄 번호
  const errors = [];
  const warnings = [];
  for (let i = headerRow + 1; i < table.length; i++) {
    const row = table[i];
    if (isBlankRow(row)) continue;
    const dayRaw = (row[dayCol] ?? '').trim();
    if (dayRaw === '' || TOTAL_LABELS.has(dayRaw)) continue; // 빈 행·합계 행 — 건너뜀
    const line = i + 1;
    const day = parseSheetDate(dayRaw);
    if (day === null) {
      if (looksDateShaped(dayRaw)) { errors.push({ line, detail: `날짜 형식 이상: ${dayRaw}` }); continue; }
      warnings.push({ line, detail: `날짜 칸의 글자라 그 행을 건너뜀: ${dayRaw}` });
      continue;
    }

    for (const { index, name } of nameCols) {
      const raw = (row[index] ?? '').trim();
      if (raw === '' || raw === '-') continue;
      const km = parseKmNumber(raw);
      if (km === null) {
        warnings.push({ line, detail: `${name} 연장(km) 칸의 글자라 그 칸을 건너뜀: ${raw}` });
        continue;
      }
      if (km < 0) { errors.push({ line, detail: `${name} 연장(km)이 음수: ${raw}` }); continue; }
      if (km === 0) continue; // ruling(brief): 0은 "그날 조사 안 함" — 건너뜀, 에러 아님
      const key = `${day}\u0000${name}`;
      if (firstLine.has(key)) { errors.push({ line, detail: `${name} ${day} 중복(${firstLine.get(key)}번째 줄에 먼저 있음): ${raw}` }); continue; }
      firstLine.set(key, line);
      daily.push({ day, name, km });
    }
  }
  return { daily, errors, warnings };
}

/**
 * sheetBoundaryRows가 돌려준 rows(km 포함)와 현재 바운더리({bid, length_m})를 비교해
 * 0.1km(100m) 넘게 다른 것만 모은다. km이 없는(연장 칸을 안 쓴) 행이나 모르는 bid는 건너뜀.
 */
export function lengthMismatches(rows, boundaries) {
  const lengthByBid = new Map(boundaries.map((b) => [b.bid, b.length_m]));
  const mismatches = [];
  for (const row of rows) {
    if (row.km == null) continue;
    const lengthM = lengthByBid.get(row.bid);
    if (lengthM === undefined) continue;
    const appKm = lengthM / 1000;
    if (Math.abs(row.km - appKm) > 0.1) mismatches.push({ bid: row.bid, sheet_km: row.km, app_km: appKm });
  }
  return mismatches;
}
