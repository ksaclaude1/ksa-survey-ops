// 바운더리 리스트 필터 — 순수 함수, DOM 없음. 설계서 §4-5.
import { mmdd } from './format.js';
import { riyadhToday } from './days.js';

/**
 * boundaries를 f로 필터링(조건은 AND).
 * f.q: bid 부분 일치(대소문자 무시, 양쪽 공백 제거). f.assignee: 이름 | ''(전체) | '__none__'(미배정).
 * f.status: 세 상태 | ''(전체). f.from/f.to: end_date 기간(양 끝 포함, 한쪽만 줘도 됨) — from > to면 빈 배열.
 * f.doneOn: 날짜 문자열이면 status==='완료' && end_date===doneOn만([오늘 완료] 토글).
 */
// 103차(사용자 「각 바운더리 속성별로 필터할 수 있게 해줘. 속성 줄에 만들어줘」): 표 머리 칸마다 고르기 — '' = 전체, '__none__' = 빈 칸.
const LEN_BUCKETS = [['lt10', '10 km 미만', 0, 10e3], ['10-50', '10~50 km', 10e3, 50e3], ['50-100', '50~100 km', 50e3, 100e3], ['ge100', '100 km 이상', 100e3, Infinity]];
const lenBucket = (m) => LEN_BUCKETS.find(([, , lo, hi]) => (m ?? 0) >= lo && (m ?? 0) < hi)?.[0];
const COL_VALUE = {
  week: (b) => (b.week == null ? '' : String(b.week)),
  start: (b) => b.start_date ?? '',
  end: (b) => b.end_date ?? '',
  note: (b) => (b.note ?? '').trim(),
};
const pickOk = (sel, v) => !sel || (sel === '__none__' ? v === '' : sel === '__any__' ? v !== '' : v === sel);

/** 머리 칸 고르기 목록 [값, 글, 개수] — rows = 그 표(메인·골목)의 전체 행. assignee·status는 위 줄 필터와 같은 값. */
export function colOptions(rows, key) {
  const count = (fn) => {
    const m = new Map();
    for (const b of rows) m.set(fn(b), (m.get(fn(b)) ?? 0) + 1);
    return m;
  };
  if (key === 'status') {
    const m = count((b) => b.status);
    return ['진행예정', '진행중', '완료'].filter((s) => m.has(s)).map((s) => [s, s, m.get(s)]);
  }
  if (key === 'len') {
    const m = count((b) => lenBucket(b.length_m));
    return LEN_BUCKETS.filter(([k]) => m.has(k)).map(([k, t]) => [k, t, m.get(k)]);
  }
  const fn = key === 'assignee' ? (b) => b.assignee ?? '' : COL_VALUE[key];
  const m = count(fn);
  const vals = [...m.keys()].filter((v) => v !== '');
  if (key === 'week') vals.sort((a, b) => Number(a) - Number(b));
  else if (key === 'start' || key === 'end') vals.sort().reverse();
  else vals.sort((a, b) => a.localeCompare(b, 'ko'));
  const blank = key === 'assignee' ? '미배정' : '(빈 칸)';
  const out = [];
  if (key === 'note' && vals.length) out.push(['__any__', '(내용 있음)', rows.length - (m.get('') ?? 0)]);
  if (m.has('')) out.push(['__none__', blank, m.get('')]);
  for (const v of vals) out.push([v, v.length > 24 ? `${v.slice(0, 24)}…` : v, m.get(v)]);
  return out;
}

export function applyFilter(boundaries, f = {}) {
  const { q = '', assignee = '', status = '', from = null, to = null, doneOn = null, week = '', len = '', start = '', end = '', note = '' } = f;
  if (!doneOn && from && to && from > to) return []; // doneOn이 켜져 있으면 from/to는 무시(토글이 우선)
  const needle = q.trim().toLowerCase();

  return boundaries.filter((b) => {
    if (needle && !b.bid.toLowerCase().includes(needle)) return false;
    if (assignee === '__none__') {
      if (b.assignee) return false;
    } else if (assignee && b.assignee !== assignee) {
      return false;
    }
    if (status && b.status !== status) return false;
    if (!pickOk(week, COL_VALUE.week(b)) || !pickOk(start, COL_VALUE.start(b)) || !pickOk(end, COL_VALUE.end(b)) || !pickOk(note, COL_VALUE.note(b))) return false;
    if (len && lenBucket(b.length_m) !== len) return false;
    if (doneOn) return b.status === '완료' && b.end_date === doneOn;
    if (from && (!b.end_date || b.end_date < from)) return false;
    if (to && (!b.end_date || b.end_date > to)) return false;
    return true;
  });
}

/** 필터 결과 합계: 개수와 length_m 합. */
export function summary(list) {
  return { count: list.length, length_m: list.reduce((s, b) => s + b.length_m, 0) };
}

/** [오늘 완료] 토글이 가리키는 날 = 대시보드가 가장 최근 처리한 조사일(없으면 null). */
export function todayDoneDay(dash) {
  return dash.last_processed_day;
}

/** day===today면 '오늘 완료', 아니면 'MM/DD 완료'. day가 null이면 null(버튼 비활성). */
export function todayDoneLabel(day, today) {
  if (day == null) return null;
  return day === today ? '오늘 완료' : `${mmdd(day)} 완료`;
}

/** 리야드 날짜 'YYYY-MM-DD' — viewToday의 예비값(97차: 한국에서 봐도 사우디 날짜). */
export function localToday(d = new Date()) {
  return riyadhToday(d);
}

/** 화면의 '오늘' = 서버의 리야드 날짜(dash.today, end_date와 같은 기준) — 없을 때만 브라우저 날짜. */
export function viewToday(dash) {
  return dash.today ?? localToday();
}

/** 93차(사용자 "지금까지 완료된 바운더리 id를 작은따옴표 안에 쉼표로 구분"): 상태 완료인 바운더리 'A','B',… (표 순서, 걸러 보기와 무관). */
export const doneIdsText = (rows) => rows.filter((b) => b.status === '완료').map((b) => `'${String(b.bid).replaceAll("'", "''")}'`).join(',');
