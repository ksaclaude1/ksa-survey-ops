// 날짜 계산 — 순수 함수, DOM 없음.
// 날짜 기준: 사우디 Asia/Riyadh(UTC+3, DST 없음). 'YYYY-MM-DD' 문자열은 캘린더 날짜로
// 취급하므로 Date.UTC만 쓴다(로컬 타임존 영향 금지).

export const DEFAULT_EXCLUDE = [0, 1]; // 일요일, 월요일 (2026-11-03 기준 사용자 설정)

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 'YYYY-MM-DD' 문자열의 ms 타임스탬프를 돌려준다. 실재하지 않는 달력 날짜(예: 2026-02-30)는 Error('bad_date'). */
export function parseUTCDate(s) {
  const m = typeof s === 'string' ? DATE_RE.exec(s) : null;
  if (!m) throw new Error('bad_date');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const t = Date.UTC(y, mo - 1, d);
  const check = new Date(t);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    throw new Error('bad_date'); // Date.UTC가 넘침을 다음 달/해로 넘겨버리는 걸 잡아냄 (예: 2026-02-30)
  }
  return t;
}

/** 'YYYY-MM-DD' + n일(음수 = 앞 날). 45차: 일일 조사 완료 표와 지도 [일일 현황]이 같이 쓴다. */
export function shiftDay(day, n) {
  const d = new Date(parseUTCDate(day));
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 리야드(UTC+3, DST 없음) 기준 오늘 날짜를 'YYYY-MM-DD'로 돌려준다. */
export function riyadhToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(now);
}

/**
 * from~to(양 끝 포함) 중 excludeWeekdays(0=일…6=토)에 없는 날의 수.
 * from > to면 0. from/to가 'YYYY-MM-DD' 형식의 유효한 날짜가 아니면 Error('bad_date').
 */
export function workdays(from, to, excludeWeekdays) {
  const start = parseUTCDate(from);
  const end = parseUTCDate(to);
  if (start > end) return 0;
  let count = 0;
  for (let t = start; t <= end; t += DAY_MS) {
    if (!excludeWeekdays.includes(new Date(t).getUTCDay())) count++;
  }
  return count;
}
