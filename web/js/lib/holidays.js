// 43차 휴무일 — 관리자 [설정]의 요일 휴무(weekly, 0=일…6=토) + 지정 휴무일(dates [{day:'YYYY-MM-DD', note}]).
// 대시보드 응답 holidays(settings 'holidays', 없으면 기본 = 일·월). 순수 함수. 같은 규칙: SQL app_settings_set('holidays'),
// Edge app.ts holidaysArg. 휴무일을 바꿔도 지난 기록은 안 바뀐다 — 앞으로의 배분·화면 표시만.
import { parseUTCDate } from './days.js';

export const DEFAULT_HOLIDAYS = Object.freeze({ weekly: [0, 1], dates: [] });
export const MAX_HOLIDAY_DATES = 200;
export const MAX_NOTE = 40;

const dayOk = (d) => {
  try {
    parseUTCDate(d);
    return true;
  } catch {
    return false;
  }
};

/** 모양이 맞는가: weekly = 0~6 정수 중복 없이(전부 휴무 금지), dates = 날짜 중복 없이 ≤ 200, note ≤ 40자. */
export function validHolidays(h) {
  if (!h || typeof h !== 'object' || !Array.isArray(h.weekly) || !Array.isArray(h.dates)) return false;
  const w = h.weekly;
  if (w.length > 6 || new Set(w).size !== w.length || !w.every((x) => Number.isInteger(x) && x >= 0 && x <= 6)) return false;
  if (h.dates.length > MAX_HOLIDAY_DATES) return false;
  const seen = new Set();
  for (const x of h.dates) {
    if (!x || typeof x !== 'object' || !dayOk(x.day) || typeof x.note !== 'string' || x.note.length > MAX_NOTE || seen.has(x.day)) return false;
    seen.add(x.day);
  }
  return true;
}

/** dash(대시보드 응답)의 휴무 설정 — 없거나 모양이 틀리면 기본. */
export function holidaysOf(dash) {
  return validHolidays(dash?.holidays) ? dash.holidays : DEFAULT_HOLIDAYS;
}

/** 그 날이 휴무인가(요일 휴무 또는 지정 휴무일). settings가 없으면 기본(일·월). */
export function isOffDay(day, settings = DEFAULT_HOLIDAYS) {
  const s = validHolidays(settings) ? settings : DEFAULT_HOLIDAYS;
  return s.weekly.includes(new Date(parseUTCDate(day)).getUTCDay()) || s.dates.some((x) => x.day === day);
}

/** 휴무면 메모(지정 휴무일 메모, 요일 휴무면 ''), 근무일이면 null. */
export function holidayNote(day, settings = DEFAULT_HOLIDAYS) {
  if (!isOffDay(day, settings)) return null;
  return (validHolidays(settings) ? settings.dates.find((x) => x.day === day)?.note : '') ?? '';
}
