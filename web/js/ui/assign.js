// 구역 자동 배분 대화상자(설계서 §8). 리스트 필터 줄([구역 자동 배분], 관리자만) → 사람·기간·제외요일
// 입력 → [미리보기](lib/assignweeks.assignByWeeks — 화~토 주차별 인접 묶음, 대상 = 이 도시 그 종류 '진행예정'
// 바운더리, 주차 블록 표 + 작은 지도) → [확정](assign_apply, items에 week).
// city_import.js/sheet_import.js와 같은 이유로 document.body에 붙는다(main.js가 60초마다 #app를 다시
// 그려도 영향 없음). 배분 확정 뒤 토스트(n개 배분했습니다·되돌리기)는 리스트 카드 쪽에 붙어야 하고 main.js의
// 재렌더(폴링 등)에도 살아남아야 하므로, list.js를 고치지 않고(이 작업의 파일 목록) mountAssignBar가 매번
// main.js 호출로 리스트가 새로 그려진 뒤 밖에서 버튼·토스트를 덧붙인다 — toastState는 list.js의
// filterState/pending과 같은 이유로 모듈 전역.
import { workdays, parseUTCDate, riyadhToday } from '../lib/days.js';
import { shapeOf } from '../lib/linkgroup.js';
import { DEFAULT_HOLIDAYS, holidaysOf, isOffDay, validHolidays } from '../lib/holidays.js';
import { carryOf } from '../lib/distribute.js';
import { assignByWeeks, applyPins } from '../lib/assignweeks.js';
import { weekStartDow, weekStartOf } from '../lib/weeks.js';
// 64차 고정 배분 패널(./assignmap.js)은 대화상자를 열 때 동적 import
import { distLabel, mmdd } from '../lib/format.js';
import { el, button } from './dom.js';
import { PERSON_PALETTE, personColors } from '../lib/mapstyle.js';
import { call } from '../api.js';
import { apiErrorText, undoGoneText } from './errors.js';
import { openPlanDialog, hasAnyRun } from './plan.js';

const WEEKDAY_LABELS = ['일', '월', '화', '수', '목', '금', '토'];
// 43차: 관리자 [설정] 휴무일(lib/holidays.js). 대화상자를 열 때 그 dash 값으로 바꾼다 — 근무일 계산(rowWorkdays·dayList·미리보기)이 다 이걸 본다.
let OFF = DEFAULT_HOLIDAYS;
// 12-18 묶는 방법 — 'person' 조사자별로 붙게(지금까지) | 'week' 주차별로 붙게(한 바퀴). 대화상자를 다시 열어도 고른 것 유지(새로고침하면 기본).
let GROUP = 'person';
const GROUP_LABEL = { person: '조사자별로 가깝게', week: '주차별로 가깝게 (한 바퀴)' };
const offDates = () => OFF.dates.map((x) => x.day);

function apiErrorMessage(e) {
  return apiErrorText(e, {
    forbidden: '권한이 없습니다',
    not_found: '도시를 찾을 수 없습니다',
    too_large: '한 번에 배분할 수 있는 양을 넘었습니다',
    bad_request: '서버가 받지 않는 값이 있습니다',
    stale: '그사이 상태가 바뀌었습니다. 미리보기를 다시 만드세요.',
  });
}

/** from·to 중 하나라도 비었거나 to가 from보다 앞이면 0(워크데이 계산 자체가 의미 없음) — 그 외엔
 * workdays() 그대로. from이 비어도 그냥 리턴해야 한다 — workdays()에 ''를 넘기면 parseUTCDate가
 * Error('bad_date')를 던져서 화면이 멈춘다(리뷰 fix round 1: 시작일을 지우면 멈추던 버그의 근본 원인).
 * excludeWeekdays는 Set|배열 둘 다 받는다(workdays()는 .includes가 있는 배열을 원해서 펼쳐 넘긴다). */
// 휴무 요일(OFF.weekly, 기본 일·월)은 늘 뺀다 — 폼의 "N일"이 미리보기 근무일(lib/weeks.js)과 같아야 한다.
// blocked = 그 사람이 막힌 날('YYYY-MM-DD', mainDays) + 지정 휴무일 — 기간 안 · 제외요일 아닌 날만 더 뺀다(planWeeks와 같은 규칙).
export function rowWorkdays(from, to, excludeWeekdays, blocked = []) {
  if (!from || !to || from > to) return 0;
  const ex = [...new Set([...excludeWeekdays, ...OFF.weekly])];
  const hit = [...new Set([...blocked, ...offDates()])].filter((d) => d >= from && d <= to && !ex.includes(new Date(parseUTCDate(d)).getUTCDay()));
  return workdays(from, to, ex) - hit.length;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

// ---- 48차: 사람마다 근무 구간 여러 개(중간에 비는 사람) ----
// r.ranges = [{from, to}]가 진짜 값이고 r.from·r.to = 전체 첫날·끝날(syncSpan). 구간 사이 빈 날(gapDays)은 막힌 날처럼 뺀다 —
// 그래서 rowWorkdays·dayList의 "기간 + 막힌 날" 규칙을 그대로 쓴다(planWeeks는 ranges를 직접 받는다).
// ranges가 없는 row(옛 params·테스트)는 from~to 한 구간.
/** 빈 칸·거꾸로 된 구간은 빼고 날짜순, 겹치거나 바로 이어진 구간은 하나로. */
export function mergeRanges(ranges = []) {
  const ok = ranges.filter((g) => g?.from && g?.to && g.from <= g.to).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const out = [];
  for (const g of ok) {
    const last = out.at(-1);
    if (last && parseUTCDate(g.from) <= parseUTCDate(last.to) + DAY_MS) {
      if (g.to > last.to) last.to = g.to;
    } else out.push({ from: g.from, to: g.to });
  }
  return out;
}

/** 구간 사이 빈 날('YYYY-MM-DD') — 첫 구간 시작~마지막 구간 끝 중 어느 구간에도 없는 날. */
export function gapDays(ranges) {
  const m = mergeRanges(ranges);
  const out = [];
  for (let i = 1; i < m.length; i++) {
    for (let t = parseUTCDate(m[i - 1].to) + DAY_MS, end = parseUTCDate(m[i].from); t < end; t += DAY_MS) out.push(isoDay(t));
  }
  return out;
}

const rangesOf = (r) => r.ranges ?? [{ from: r.from, to: r.to }];
/** 그 row의 막힌 날 + 구간 사이 빈 날. */
const rowBlocked = (r, blocked = r.blocked ?? []) => [...blocked, ...gapDays(r.ranges)];

/** 구간을 바꾼 뒤 r.from·r.to를 맞는 구간들의 첫날·끝날로(맞는 구간이 없으면 첫 구간 값 그대로 — 폼 오류가 알린다). */
export function syncSpan(r) {
  const m = mergeRanges(r.ranges);
  r.from = m.length ? m[0].from : r.ranges[0]?.from ?? '';
  r.to = m.length ? m.at(-1).to : r.ranges[0]?.to ?? '';
  return r;
}

/** 기본 구간 — 지난 배분 params에 ranges가 있으면 그것(진행 중이면 끝난 구간은 빼고 오늘부터 — defaultPeriod의 리뷰 I3과 같은 규칙),
 * 없으면 defaultPeriod 한 구간. */
export function defaultRanges(dash, name, p = defaultPeriod(dash, name)) {
  const last = dash.kind && dash.last_assign ? dash.last_assign[dash.kind] : dash.assign_defaults;
  const d = (last?.people ?? []).find((x) => x.name === name);
  const rs = Array.isArray(d?.ranges) && d.ranges.length ? d.ranges : null;
  if (!rs) return [{ from: p.from, to: p.to }];
  if (!(d.from < dash.today && d.to >= dash.today)) return rs.map((g) => ({ from: g.from, to: g.to }));
  return rs.filter((g) => g.to >= dash.today).map((g) => ({ from: g.from < dash.today ? dash.today : g.from, to: g.to }));
}

/** 그 사람 근무일 'YYYY-MM-DD' 목록 — from~to 중 휴무일(OFF), exclude(제외요일) · blocked(막힌 날) 뺀 날. 날짜가 틀리면 던진다. */
export function dayList(from, to, exclude = [], blocked = []) {
  const ex = new Set([...exclude, ...OFF.weekly]);
  const bl = new Set([...blocked, ...offDates()]);
  const out = [];
  for (let t = parseUTCDate(from), end = parseUTCDate(to); t <= end; t += DAY_MS) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (!ex.has(new Date(t).getUTCDay()) && !bl.has(d)) out.push(d);
  }
  return out;
}

/** 겹치면 메인도로 우선(사용자 2026-11-04): 골목길 배분(dash.kind === 'alley')에서 이 사람이 메인도로에서 일하는 날 —
 * 메인도로 마지막 미취소 배분(dash.last_assign.main.people)의 그 사람 from~to 중 화~토, 그 사람 제외요일 뺀 날.
 * 메인 배분에 없는 사람·메인도로 배분 자체가 없음·메인도로 대화상자면 []. */
export function mainDays(dash, name) {
  if (dash.kind !== 'alley') return [];
  const p = (dash.last_assign?.main?.people ?? []).find((x) => x.name === name);
  // 22차 리뷰 I: 메인 run에 없으면 골목길 run에 예약해 둔 main_days(메인 바운더리 없이 '함께'로 고른 날)로 막는다 — 없으면 안 막음
  if (!p) return (dash.last_assign?.alley?.people ?? []).find((x) => x.name === name)?.main_days ?? [];
  if (!p.from || !p.to) return [];
  if (Array.isArray(p.main_days)) return p.main_days; // 19차: 고른 메인 날만(범위 사이 골목길 날은 안 막음)
  try {
    return dayList(p.from, p.to, p.exclude_weekdays ?? [], gapDays(p.ranges)); // 48차: 구간 사이 빈 날은 안 막음
  } catch {
    return []; // 저장된 params가 틀린 날짜면 막지 않는다(화면이 멈추지 않게)
  }
}

/** 조사기간 {from, to, label} | null — 13차(사용자 2026-11-05): 메인도로·골목길 함께 도시 조사기간 하나(main_period_*는 안 씀). */
export function kindPeriod(dash) {
  return dash.period_from ? { from: dash.period_from, to: dash.period_to, label: '조사기간' } : null;
}

/**
 * 사람 한 명의 기본 기간. 우선순위(Task 20b): 지난 배분의 params(그 종류의 마지막 미취소 run = last_assign[kind],
 * dash.kind가 없으면 assign_defaults)에 그 이름이 있으면 그 값 > 그 종류의 조사기간(kindPeriod)이 있으면
 * 시작=max(오늘, from)·종료=to > 시작=오늘·종료=비움.
 * 12-18(사용자 「달력에서 일정 넣을 때 기본 휴무도 같이 체크돼 — 도시별로 설정된 것만」): exclude = 그 사람 제외 요일만(휴무 요일은 안 담는다 —
 * 화면은 그 도시 휴무 요일(OFF)을 잠긴 체크로 따로 보이고, 근무일 계산도 OFF를 늘 뺀다). 지난 params의 exclude_weekdays가 모든 도시 기본 휴무
 * 요일(holidays_default, 없으면 일·월)을 통째로 담고 있으면 그건 예전 기본이 딸려 온 것이라 빼고, 그 도시 휴무 요일도 뺀다.
 */
export function ownExclude(dash, saved = []) {
  const def = validHolidays(dash?.holidays_default) ? dash.holidays_default.weekly : [0, 1];
  const carried = def.length > 0 && def.every((i) => saved.includes(i));
  return new Set(saved.filter((i) => !OFF.weekly.includes(i) && !(carried && def.includes(i))));
}

export function defaultPeriod(dash, name) {
  const last = dash.kind && dash.last_assign ? dash.last_assign[dash.kind] : dash.assign_defaults;
  const d = (last?.people ?? []).find((p) => p.name === name);
  // 진행 중인 기간을 다시 배분하면 지난 날은 못 쓴다 — 시작 = 오늘(리뷰 I3)
  if (d) return { from: d.from < dash.today && d.to >= dash.today ? dash.today : d.from, to: d.to, exclude: ownExclude(dash, d.exclude_weekdays ?? []) };
  const period = kindPeriod(dash);
  if (period) {
    return { from: period.from > dash.today ? period.from : dash.today, to: period.to, exclude: new Set() };
  }
  return { from: dash.today, to: '', exclude: new Set() };
}

/** 대화상자의 대상(mode)에서 그 사람이 막힌 날 — '함께'는 메인도로를 처음부터 다시 짜므로 지난 메인 run으로 막지 않는다(리뷰 I1). */
export function blockedFor(fullDash, mode, name) {
  return mode === 'both' ? [] : mainDays(dashOfKind(fullDash, mode), name);
}

/** 19차: 지난 함께 배분에서 그 사람이 고른 메인도로 날. */
// 리뷰 M2: 메인 run을 먼저 — 그 사람이 있는데 main_days가 없으면 그 뒤에 '메인도로만' 배분이 있었던 것이라 옛 선택을 버린다([]).
export function prevMainDays(dash, name) {
  const m = (dash.last_assign?.main?.people ?? []).find((x) => x.name === name);
  if (m) return Array.isArray(m.main_days) ? m.main_days : [];
  const a = (dash.last_assign?.alley?.people ?? []).find((x) => x.name === name);
  return Array.isArray(a?.main_days) ? a.main_days : [];
}

export function defaultRows(dash) {
  return dash.surveyors.map((name) => {
    const p = defaultPeriod(dash, name);
    return syncSpan({ name, include: true, ...p, ranges: defaultRanges(dash, name, p), blocked: mainDays(dash, name), mainDays: new Set(prevMainDays(dash, name)) });
  });
}

/** 입력 오류 문구(있으면 [미리보기] 비활성). 우선순위: 포함 0명 → 시작일 비움 → 종료<시작(종료 비움 포함)
 * → 시작일이 오늘보다 앞(today가 있고 그 사람 기간이 진행 중일 때) → 조사기간 밖(Task 20b, cityPeriod = kindPeriod() {from,to,label?} | null — 조사기간이 설정돼 있을 때만) →
 * 근무일수 0 → 대상 0개. */
export function formError(rows, targetCount, cityPeriod = null, today = null) {
  const included = rows.filter((r) => r.include);
  if (included.length === 0) return '배분할 사람을 고르세요';
  // 49차: 달력에서 구간을 다 뺐다
  for (const r of included) {
    if (r.ranges && !r.ranges.length) return '달력에서 근무 구간을 고르세요';
  }
  // 48차: 구간마다 본다(구간 하나면 예전과 같다). 오늘 검사는 전체 첫날~끝날(r.from·r.to, syncSpan)로.
  for (const r of included) {
    if (rangesOf(r).some((g) => !g.from)) return '시작일을 넣으세요';
  }
  for (const r of included) {
    if (rangesOf(r).some((g) => !g.to || g.from > g.to)) return '종료일이 시작일보다 앞입니다';
  }
  // 재리뷰 N2: 진행 중인 기간(시작 < 오늘 ≤ 종료)에 지난 날은 배분할 수 없다 — 이미 끝난 기간은 막지 않는다
  if (today) {
    for (const r of included) {
      if (r.from < today && r.to >= today) return '시작일이 오늘보다 앞입니다';
    }
  }
  if (cityPeriod) {
    for (const r of included) {
      if (rangesOf(r).some((g) => g.from < cityPeriod.from || g.to > cityPeriod.to)) {
        return `${cityPeriod.label ?? '조사기간'}(${mmdd(cityPeriod.from)}~${mmdd(cityPeriod.to)}) 밖입니다`;
      }
    }
  }
  for (const r of included) {
    if (rowWorkdays(r.from, r.to, r.exclude, rowBlocked(r)) === 0) return '근무일이 없습니다(제외 요일 확인)';
    // 리뷰 M6: 구간이 여럿이면 구간마다도 — 일·월이나 휴무일만 든 구간을 말없이 받지 않게
    const rs = rangesOf(r);
    if (rs.length > 1) {
      const i = rs.findIndex((g) => rowWorkdays(g.from, g.to, r.exclude, r.blocked ?? []) === 0);
      if (i >= 0) return `구간 ${i + 1}에 근무일이 없습니다(제외 요일 확인)`;
    }
  }
  if (targetCount === 0) return '진행예정 바운더리가 없습니다';
  return null;
}

// ---- 76차: 투입 계획표 기준(sched = Map(이름 → {main, alley}), lib/workplan.js daysByName) ----
// 그 사람 근무일 = 계획표의 그 종류 날(제외 요일·메인도로 막힌 날은 안 뺀다 — 계획표가 대신) 중 오늘 이후 · 조사기간 안.
// 12-18(사용자 「조사자 스케줄 넣을 때는 휴무 적용이 안돼」): 그 도시 휴무일(휴무 요일·지정 휴무일 — [도시 설정])은 계획표 날이어도 뺀다.
/** 계획표 날 중 배분에 쓸 날. */
export function scheduleDaysFor(dash, list = []) {
  const p = kindPeriod(dash);
  const lo = [dash.today, p?.from].filter(Boolean).sort().at(-1);
  const off = holidaysOf(dash);
  return list.filter((d) => (!lo || d >= lo) && (!p?.to || d <= p.to) && !isOffDay(d, off));
}

/** 12-18: 계획표 날 중 도시 휴무일이라 뺀 날 수(사람마다, 오늘 이후·조사기간 안) — [{name, n}] 많은 순. 계획표가 휴무 요일에도 근무를
 * 넣어 둔 도시(휴무 설정이 계획표와 어긋남)를 관리자가 바로 알아채게. */
export function schedOffDropped(dash, sched) {
  if (!sched) return [];
  const p = kindPeriod(dash);
  const lo = [dash.today, p?.from].filter(Boolean).sort().at(-1);
  const off = holidaysOf(dash);
  const out = [];
  for (const [name, s] of sched) {
    const n = [...(s.main ?? []), ...(s.alley ?? [])].filter((d) => (!lo || d >= lo) && (!p?.to || d <= p.to) && isOffDay(d, off)).length;
    if (n) out.push({ name, n });
  }
  return out.sort((a, b) => b.n - a.n || (a.name < b.name ? -1 : 1));
}

/** 그 사람이 쓸 계획표 날 {main, alley}. */
export function schedDays(dash, sched, name) {
  const s = sched?.get(name);
  return { main: scheduleDaysFor(dash, s?.main), alley: scheduleDaysFor(dash, s?.alley) };
}

/** rows → 그 종류 계획표 날을 입힌 사본(days · 막힌 날 없음). 그 종류 날이 없으면 빠진다(include false).
 * from~to = 두 종류 계획표 날 전체의 첫날~끝날 — params의 main_days(메인도로 날)가 그 사람 from~to 안이어야 한다(서버 검사). */
// 109차(사용자 11-24 「투입 계획표에 없는 조사자가 있고 체크를 하면 날짜를 정할 수 있게 — 기존 달력처럼」): 계획표에 이름이 없는 사람은
// 계획표 기준이어도 손으로 정한 기간·제외 요일·메인도로 날(예전 달력)로 — 그 줄은 그대로(r 사본) 돌려준다.
export const unsched = (sched, name) => !!sched && !sched.has(name);

export function schedRows(dash, rows, sched, kind) {
  return rows.map((r) => {
    if (unsched(sched, r.name)) return { ...r };
    const d = schedDays(dash, sched, r.name);
    const all = [...d.main, ...d.alley].sort();
    const days = d[kind];
    return { ...r, include: r.include && days.length > 0, days, from: all[0] ?? '', to: all.at(-1) ?? '', ranges: all.length ? [{ from: all[0], to: all.at(-1) }] : [], blocked: [] };
  });
}

const KIND_KO = { main: '메인도로', alley: '골목길' };

/** 계획표 기준일 때의 입력 오류(formError 대신) — 포함 0명 · 포함했는데 그 대상의 계획표 날이 없는 사람. */
export function schedFormError(dash, rows, mode, sched) {
  const included = rows.filter((r) => r.include);
  if (!included.length) return '배분할 사람을 고르세요';
  for (const r of included) {
    if (unsched(sched, r.name)) { // 109차: 계획표에 없는 사람 = 예전처럼 기간·구간 검사
      const e = formError([r], 1, kindPeriod(dash), dash.today);
      if (e) return `${r.name}(계획표에 없음): ${e}`;
      continue;
    }
    const d = schedDays(dash, sched, r.name);
    const n = mode === 'both' ? d.main.length + d.alley.length : d[mode].length;
    if (!n) return `${r.name}: 계획표에 ${mode === 'both' ? '' : `${KIND_KO[mode]} `}근무일이 없습니다(오늘 이후·조사기간 안) — 빼거나 계획표를 고치세요`;
  }
  return null;
}

/** 대화상자를 열 때·계획표를 켤 때·대상을 바꿀 때 — 계획표에 그 대상 날이 있는 사람만 포함(끄면 손으로 고른 포함으로 되돌린다). */
export function schedInclude(dash, rows, mode, sched) {
  for (const r of rows) {
    if (!sched) {
      if (r.manualInclude !== undefined) r.include = r.manualInclude;
      delete r.manualInclude;
      continue;
    }
    if (unsched(sched, r.name)) { // 109차: 처음 켤 때만 빼 둔다 — 그 뒤엔 관리자가 체크한 대로(체크하면 달력으로 날짜)
      if (r.manualInclude === undefined) {
        r.manualInclude = r.include;
        r.include = false;
      }
      continue;
    }
    r.manualInclude ??= r.include;
    const d = schedDays(dash, sched, r.name);
    r.include = (mode === 'both' ? d.main.length + d.alley.length : d[mode].length) > 0;
  }
}

const WEEK_ERRORS = {
  dup_person: '같은 이름이 두 번 있습니다',
  no_workdays: '근무일이 하루도 없습니다 — 기간·제외 요일을 확인하세요',
};

/** 대시보드에서 한 종류(alley|main) 바운더리만 남긴 사본(+ kind) — 대상·이월량은 그 종류만(서버도 한 번에 한 종류). */
export function dashOfKind(fullDash, kind) {
  return { ...fullDash, kind, boundaries: fullDash.boundaries.filter((b) => (b.kind ?? 'alley') === kind) };
}

/**
 * 미리보기 계산(순수) — 대상 = dash.boundaries 중 status '진행예정'. rows는 formError가 null인 상태여야
 * 한다(호출하는 쪽에서 보장). 기간 = 포함된 사람들의 min(from)~max(to), 사람마다 자기 기간·제외요일·이월량·
 * 막힌 날(r.blocked = defaultRows의 mainDays — 골목길이면 메인도로 근무일).
 * 폴리곤 없는 바운더리는 clusterSweep에 넣지 않는다(bbox가 NaN이라 덩어리 중심을 망친다) — 마지막 주 마지막
 * 사람에게 붙인다. 반환: { items: [{bid,name,week}], weeks(assignByWeeks 모양), total_m } 또는 { error }.
 */
// ---- 12-18 배분 지시(Claude가 읽은 조건 — 서버 assign_instruct): 사람별 제외 기간 · 선호 방향 ----
const inAny = (d, ex) => ex.some((e) => d >= e.from && d <= e.to);
/** 구간들에서 제외 기간을 뺀다(양 끝 포함, 날짜 문자열). */
export function subtractRanges(ranges, ex) {
  let out = mergeRanges(ranges);
  for (const e of ex) {
    out = out.flatMap((g) => {
      if (e.to < g.from || e.from > g.to) return [g];
      const parts = [];
      if (e.from > g.from) parts.push({ from: g.from, to: isoDay(parseUTCDate(e.from) - DAY_MS) });
      if (e.to < g.to) parts.push({ from: isoDay(parseUTCDate(e.to) + DAY_MS), to: g.to });
      return parts;
    });
  }
  return out;
}
/** rows에 제외 기간을 입힌 사본 — 구간에 빈 날로(확정 params에도 남는다), 고른 메인도로 날도 뺀다. 남는 날이 없으면 빠짐. */
export function applyInstr(rows, instr) {
  if (!instr) return rows;
  return rows.map((r) => {
    const ex = instr.people.find((p) => p.name === r.name)?.exclude ?? [];
    if (!ex.length) return r;
    const ranges = subtractRanges(rangesOf(r), ex);
    const r2 = syncSpan({ ...r, ranges, mainDays: new Set([...(r.mainDays ?? [])].filter((d) => !inAny(d, ex))) });
    if (!ranges.length) r2.include = false;
    return r2;
  });
}
/** 계획표 기준이면 계획표 날에서도 제외 기간을 뺀 사본(Map 이름 → {main, alley}). */
export function applyInstrSched(sched, instr) {
  if (!sched || !instr) return sched;
  const out = new Map(sched);
  for (const p of instr.people) {
    const s = sched.get(p.name);
    if (s && p.exclude.length) out.set(p.name, { main: (s.main ?? []).filter((d) => !inAny(d, p.exclude)), alley: (s.alley ?? []).filter((d) => !inAny(d, p.exclude)) });
  }
  return out;
}
export const preferOf = (instr) => new Map((instr?.people ?? []).filter((p) => p.prefer).map((p) => [p.name, p.prefer]));
/** 지시 글에 넘길 주차 목록 — from~to를 덮는 주(주 시작 = 도시 휴무 다음 요일, lib/weeks weekStartDow). 근무일이 없는 주는 빼고 번호를 다시 —
 * 미리보기 주차(planWeeks)와 같게. start/end = 그 주 첫·끝 근무일. */
export function weekList(from, to) {
  const out = [];
  const a = parseUTCDate(from);
  const b = parseUTCDate(to);
  const off = new Set(OFF.weekly);
  for (let ws = weekStartOf(a, weekStartDow(OFF.weekly)); ws <= b && out.length < 60; ws += 7 * DAY_MS) {
    const days = [];
    for (let t = Math.max(ws, a); t <= Math.min(ws + 6 * DAY_MS, b); t += DAY_MS) if (!off.has(new Date(t).getUTCDay())) days.push(t);
    if (days.length) out.push({ week: out.length + 1, start: isoDay(days[0]), end: isoDay(days.at(-1)) });
  }
  return out;
}
const DIR_KO = { N: '북쪽', S: '남쪽', E: '동쪽', W: '서쪽', NE: '북동쪽', NW: '북서쪽', SE: '남동쪽', SW: '남서쪽', C: '가운데(시내)' };
/** 읽은 조건 한 줄씩(화면 표시용). */
export function instrLines(instr) {
  const out = [];
  for (const p of instr.people) {
    for (const e of p.exclude) out.push(`${p.name}: ${mmdd(e.from)}~${mmdd(e.to)} 빼기`);
    if (p.prefer) out.push(`${p.name}: ${DIR_KO[p.prefer]} 위주`);
  }
  return out;
}

// group: 'person'(조사자별로 붙게, 기본) | 'week'(주차별로 붙게 — 한 바퀴, lib/assignweeks weekLoop)
// prefer: Map(이름 → 방향) — 12-18 배분 지시
export function buildPreview(dash, rows, pins = new Map(), group = 'person', prefer = new Map()) {
  const target = dash.boundaries.filter((b) => b.status === '진행예정');
  const included = rows.filter((r) => r.include);
  // 64차: 고정 — 이 종류(dash.boundaries)의 bid만 본다(다른 종류 고정은 그 종류 배분 몫). 진행예정이 아니면 받지 않는다.
  const kindBids = new Set(dash.boundaries.map((b) => b.bid));
  const { free, byName, outside } = applyPins(target, [...pins].filter(([bid]) => kindBids.has(bid)));
  if (outside.length) return { error: pinOutsideText(outside) };
  const err = pinPersonError(included, byName.keys());
  if (err) return { error: err };
  const people = included.map((r) => ({
    name: r.name,
    from: r.from,
    to: r.to,
    ranges: mergeRanges(rangesOf(r)),
    exclude_weekdays: [...r.exclude],
    carry_m: carryOf(dash.boundaries, r.name),
    blocked_days: [...(r.blocked ?? []), ...offDates()],
    ...(r.days && { days: r.days }), // 76차 계획표 날(schedRows) — planWeeks가 이 날만 쓴다
  }));
  const from = included.reduce((m, r) => (r.from < m ? r.from : m), included[0].from);
  const to = included.reduce((m, r) => (r.to > m ? r.to : m), included[0].to);
  const hasPoly = (b) => shapeOf(b).length > 0; // 63차: 메인 링크 묶음(폴리곤 없음)은 링크 범위 네모로
  const unit = (b) => ({ bid: b.bid, polygon: shapeOf(b), length_m: b.length_m });
  // 108차: 각자 하던 곳(진행중, 없으면 완료 — 이 종류·폴리곤 있는 것)을 씨앗으로 — 새 덩어리가 그 옆에서부터
  const anchorOf = (name) => {
    const mine = (st) => dash.boundaries.filter((b) => b.assignee === name && b.status === st && hasPoly(b)).map(unit);
    const on = mine('진행중');
    return on.length ? on : mine('완료');
  };
  const anchors = new Map(included.map((r) => [r.name, anchorOf(r.name)]));
  let res;
  try {
    res = assignByWeeks(free.filter(hasPoly).map(unit), people, from, to, OFF.weekly, new Map([...byName].map(([n, us]) => [n, us.map(unit)])), anchors, { group, prefer });
  } catch (e) {
    if (WEEK_ERRORS[e.message]) return { error: WEEK_ERRORS[e.message] };
    if (e.message === 'pin_no_days') return { error: `${e.person}에게 고정한 바운더리가 있는데 근무일이 없습니다 — 기간·메인도로 날을 확인하세요` };
    throw e;
  }
  const { items, weeks, shares, over } = res;
  const noPoly = free.filter((b) => !hasPoly(b));
  if (noPoly.length) {
    const lastWeek = weeks.at(-1);
    const p = lastWeek.people.at(-1);
    for (const b of noPoly) {
      items.push({ bid: b.bid, name: p.name, week: lastWeek.week });
      p.bids.push(b.bid);
      p.count += 1;
      p.assigned_m += b.length_m;
      lastWeek.assigned_m += b.length_m;
    }
    p.per_day_m = (p.carry_m + p.assigned_m) / p.days;
  }
  // 64차 미리보기 표: 사람마다 고정 / 자동 / 합계 · 근무일(예상 일수) · 몫보다 고정이 많으면 over
  const summary = included.map((r) => {
    const ps = weeks.flatMap((w) => w.people.filter((p) => p.name === r.name));
    const sum = (f) => ps.reduce((s, p) => s + f(p), 0);
    const pinned_m = sum((p) => p.pinned_m ?? 0);
    const pin_count = sum((p) => p.pin_count ?? 0);
    const total_m = sum((p) => p.assigned_m);
    return { name: r.name, days: sum((p) => p.days), carry_m: sum((p) => p.carry_m), pin_count, pinned_m, auto_count: sum((p) => p.count) - pin_count, auto_m: total_m - pinned_m,
      total_m, share_m: shares[r.name] ?? 0, over: over.includes(r.name) };
  });
  return { items, weeks, total_m: target.reduce((s, b) => s + b.length_m, 0), noPolyCount: noPoly.length, people: summary, over };
}

// ---- 64차: 고정 배분(관리자가 지도·목록에서 바운더리를 사람에게 고정) — pins = Map(bid → 이름), 화면 상태 ----
const pinOutsideText = (bids) => `고정한 바운더리 ${bids.length}개(${bids.slice(0, 3).join(', ')}${bids.length > 3 ? ' 등' : ''})는 이번 배분 대상(진행예정)이 아닙니다 — 고정을 풀어 주세요`;

/** 고정이 있는 이름 중 포함되지 않은 사람 → 문구 | null. */
function pinPersonError(included, names) {
  const inc = new Set(included.map((r) => r.name));
  for (const n of names) if (!inc.has(n)) return `${n}에게 고정한 바운더리가 있는데 배분할 사람에서 빠져 있습니다 — 포함하거나 고정을 풀어 주세요`;
  return null;
}

const kindOfB = (b) => b.kind ?? 'alley';

/** 지금 대상(mode)에 쓰는 고정 — use = 대상 종류의 고정(Map), otherKind = 다른 종류라 이번엔 안 쓰는 고정 수(화면이 알린다). */
export function pinsInScope(fullDash, pins, mode) {
  const kindOf = new Map(fullDash.boundaries.map((b) => [b.bid, kindOfB(b)]));
  const use = new Map();
  let otherKind = 0;
  for (const [bid, name] of pins) {
    if (mode === 'both' || kindOf.get(bid) === mode) use.set(bid, name);
    else otherKind += 1;
  }
  return { use, otherKind };
}

/** 그 사람에게 고정한 수·연장(m) — 사람 줄 "고정 N개 · X km". */
export function pinSummary(fullDash, pins, name) {
  const len = new Map(fullDash.boundaries.map((b) => [b.bid, b.length_m ?? 0]));
  let count = 0;
  let m = 0;
  for (const [bid, n] of pins) {
    if (n !== name) continue;
    count += 1;
    m += len.get(bid) ?? 0;
  }
  return { count, m };
}

/** 대화상자를 열 때의 고정 — 종류마다 마지막 배분 params의 people[].pins 중 지금도 진행예정 · 그 종류 · 그 사람 담당(재분배로 넘어갔으면 뺌) ·
 * 명단에 있는 사람. 옛 params(pins 없음)면 빈 Map. */
export function defaultPins(fullDash) {
  const byBid = new Map(fullDash.boundaries.map((b) => [b.bid, b]));
  const names = new Set(fullDash.surveyors ?? []);
  const out = new Map();
  for (const k of ['main', 'alley']) {
    for (const p of fullDash.last_assign?.[k]?.people ?? []) {
      if (!names.has(p.name) || !Array.isArray(p.pins)) continue;
      for (const bid of p.pins) {
        const b = byBid.get(bid);
        if (b && kindOfB(b) === k && b.status === '진행예정' && b.assignee === p.name && !out.has(bid)) out.set(bid, p.name);
      }
    }
  }
  return out;
}

/** 19차 도우미 [자동(고르게)]: future(오름차순) 중 k일을 기간 전체에 고르게 — i번째 = ⌊(i+0.5)·n/k⌋. */
export function pickMainDays(future, k) {
  return Array.from({ length: k }, (_, i) => future[Math.floor(((i + 0.5) * future.length) / k)]);
}

/** 그 사람이 고른 메인도로 날(r.mainDays: Set) 중 지금 기간·제외요일 안이고 오늘 이후인 날(리뷰 I3 — 지난 날은 메인 불가), 오름차순.
 * 날짜가 틀리면 [](폼 오류가 먼저 막는다). */
export function chosenMainDays(r, today) {
  if (!r.mainDays?.size || !r.from || !r.to || r.from > r.to) return [];
  try {
    return dayList(r.from, r.to, r.exclude, gapDays(r.ranges)).filter((d) => r.mainDays.has(d) && (!today || d >= today));
  } catch {
    return [];
  }
}

/** [자동(고르게)]: 두 종류 진행예정 연장 비율만큼(최소 1일, 골목길에 1일 남김) 오늘 이후 근무일에 고르게. */
export function autoMainDays(fullDash, r) {
  const load = (k) => fullDash.boundaries.filter((b) => (b.kind ?? 'alley') === k && b.status === '진행예정').reduce((s, b) => s + b.length_m, 0);
  const share = load('main') / (load('main') + load('alley') || 1);
  // ponytail: 연장(km)을 일의 양으로 본다 — 메인도로가 km당 더 빠르면 몫이 과하다(도우미일 뿐, 관리자가 고쳐 쓴다).
  const days = dayList(r.from, r.to, r.exclude, gapDays(r.ranges));
  const future = days.filter((d) => !fullDash.today || d >= fullDash.today);
  const k = days.length < 2 ? future.length : Math.min(days.length - 1, future.length, Math.max(1, Math.round(days.length * share)));
  return pickMainDays(future, k);
}

export const NO_MAIN_DAYS = '메인도로 날을 정한 사람이 없습니다 — 사람 줄에서 메인도로 날을 골라 주세요';
export const NO_MAIN_BOUNDARY = '메인도로 바운더리가 없습니다 — [도시 설정]에서 추가하면 배분됩니다';
export const NO_ALLEY_BOUNDARY = '골목길 바운더리가 없습니다 — [도시 설정]에서 추가하면 배분됩니다';
export const NO_BOUNDARY = '배분할 바운더리가 없습니다';
export const SKIP_NOTE = { main: '메인도로 배분할 바운더리가 없어 메인도로 날은 비워 둡니다', alley: '골목길 배분할 바운더리가 없습니다' };
const EMPTY_PLAN = () => ({ items: [], weeks: [], total_m: 0, noPolyCount: 0 });
const openCount = (fullDash, k) => fullDash.boundaries.filter((b) => (b.kind ?? 'alley') === k && b.status === '진행예정').length;

/** 22차: 대화상자 [미리보기]를 막는 문구(순수) | null. 함께에서 한 종류만 진행예정이 0이면 막지 않는다 — 그 종류 run만 건너뛴다
 * (메인이 0이면 고른 메인도로 날은 골목길에서 비워 두기만, 메인 날을 안 골라도 된다). */
// 76차: sched(Map 이름 → {main, alley})를 주면 계획표 기준 — 입력 검사는 schedFormError, 함께의 메인도로 날 = 계획표 메인도로 날.
export function assignError(fullDash, rows, mode, pins = new Map(), sched = null) {
  if (!fullDash.boundaries.length) return NO_BOUNDARY;
  const has = (k) => fullDash.boundaries.some((b) => (b.kind ?? 'alley') === k);
  const n = { main: openCount(fullDash, 'main'), alley: openCount(fullDash, 'alley') };
  const none = (k) => (has(k) ? `${k === 'main' ? '메인도로' : '골목길'} 진행예정 바운더리가 없습니다` : k === 'main' ? NO_MAIN_BOUNDARY : NO_ALLEY_BOUNDARY);
  // targetCount = 1: 대상 0개는 아래에서 종류별 문구로 직접 판정한다(formError의 일반 문구를 안 쓰게)
  const form = sched ? schedFormError(fullDash, rows, mode, sched) : formError(rows, 1, kindPeriod(fullDash), fullDash.today);
  const err = form ?? pinPersonError(rows.filter((r) => r.include), new Set(pinsInScope(fullDash, pins, mode).use.values()));
  if (err) return err;
  if (mode !== 'both') return n[mode] ? null : none(mode);
  if (!n.main && !n.alley) return '진행예정 바운더리가 없습니다';
  if (sched) {
    for (const k of ['main', 'alley']) {
      const hasDays = (r) => (unsched(sched, r.name) ? k === 'alley' || chosenMainDays(r, fullDash.today).length > 0 : schedDays(fullDash, sched, r.name)[k].length > 0);
      if (n[k] && !rows.some((r) => r.include && hasDays(r))) return `계획표에 ${KIND_KO[k]} 날이 있는 사람이 없습니다(오늘 이후·조사기간 안)`;
    }
    return null;
  }
  if (!n.main) return null;
  return rows.some((r) => r.include && chosenMainDays(r, fullDash.today).length) ? null : NO_MAIN_DAYS;
}

/**
 * 메인도로+골목길 함께 배분(순수). 19차(사용자 2026-11-06): 관리자가 사람마다 메인도로 날(r.mainDays: Set 'YYYY-MM-DD')을
 * 고른다 — 메인도로는 그 날에만(그 외 날은 막고), 골목길은 나머지 근무일에(메인 날은 막고) 짠다. 같은 사람 같은 날 두 종류는
 * 구조상 없다. 메인 날이 없는 사람은 골목길만. 반환: { main, alley(buildPreview 모양), mainDays·alleyDays: Map(name → 날짜[]), weekBase }
 * 또는 { error }. mainDays = 고른 메인 날 전부(그 주에 메인 배분이 0개여도 — 관리자가 정한 날), alleyDays = 골목 배분이 있는 주의 근무일.
 */
// 76차: sched를 주면 계획표 기준 — 메인도로 run = 계획표 메인도로 날, 골목길 run = 계획표 골목길 날(계획표 칸은 하루 한 종류라 겹치지 않는다).
// 반환에 alleyRows(골목길 params를 만들 줄)를 더한다.
export function buildCombinedPreview(fullDash, rows, pins = new Map(), sched = null, group = 'person', prefer = new Map()) {
  const mainDash = dashOfKind(fullDash, 'main');
  const alleyDash = dashOfKind(fullDash, 'alley');
  const mainDays = new Map();
  const manualMain = (r) => {
    if (!r.include) return r;
    const mine = chosenMainDays(r, fullDash.today);
    if (mine.length) mainDays.set(r.name, mine);
    const set = new Set(mine);
    return { ...r, blocked: dayList(r.from, r.to, r.exclude).filter((d) => !set.has(d)) };
  };
  // 109차: 계획표 기준이어도 계획표에 없는 사람은 손으로 고른 메인도로 날(manualMain)
  const mainRows = sched
    ? schedRows(fullDash, rows, sched, 'main').map((r) => (unsched(sched, r.name) ? manualMain(r) : r))
    : rows.map(manualMain);
  if (sched) for (const r of mainRows) if (r.include && !unsched(sched, r.name)) mainDays.set(r.name, r.days);
  // 22차: 한 종류 진행예정이 0이면 그 계획은 빈 것(run도 안 보냄) — 고른 메인도로 날은 그래도 골목길에서 비워 둔다
  const hasOpen = (k) => openCount(fullDash, k) > 0;
  if (hasOpen('main') && !mainDays.size) return { error: NO_MAIN_DAYS };
  const main = hasOpen('main') ? buildPreview(mainDash, mainRows, pins, group, prefer) : EMPTY_PLAN();
  if (main.error) return { error: `메인도로: ${main.error}` };
  const daysOf = (res, rs) => {
    const out = new Map();
    for (const w of res.weeks) {
      for (const p of w.people) {
        if (!p.count) continue;
        const r = rs.find((x) => x.name === p.name);
        const ds = sched && !unsched(sched, p.name) ? p.dates : dayList(w.start > r.from ? w.start : r.from, w.end < r.to ? w.end : r.to, r.exclude, rowBlocked(r));
        out.set(p.name, [...(out.get(p.name) ?? []), ...ds]);
      }
    }
    return out;
  };
  const alleyRows = sched
    ? schedRows(fullDash, rows, sched, 'alley').map((r) => (unsched(sched, r.name) ? { ...r, blocked: mainDays.get(r.name) ?? [] } : r))
    : rows.map((r) => ({ ...r, blocked: mainDays.get(r.name) ?? [] }));
  if (sched && hasOpen('alley') && !alleyRows.some((r) => r.include)) return { error: '계획표에 골목길 날이 있는 사람이 없습니다(오늘 이후·조사기간 안)' };
  const alley = hasOpen('alley') ? buildPreview(alleyDash, alleyRows, pins, group, prefer) : EMPTY_PLAN();
  if (alley.error === WEEK_ERRORS.no_workdays) return { error: '메인도로 날을 빼면 골목길에 쓸 근무일이 남지 않습니다 — 메인도로 날을 줄이거나 사람을 더 넣으세요' };
  if (alley.error) return { error: `골목길: ${alley.error}` };
  const alleyDays = daysOf(alley, alleyRows);
  // 리뷰 I2: 주차 번호를 두 결과의 첫 실제 주(화요일)부터 센 달력 주로 — 1주차가 두 종류에서 같은 주.
  // 재리뷰 N1: 시작일이 일·월이면 그 주는 비어 빠지므로 시작일이 아니라 첫 실제 주가 기준(한 종류 배분과 같은 번호).
  // 12-18: 주 시작 = 도시 휴무 다음 요일(금·토 휴무면 일요일)
  const sd = weekStartDow(OFF.weekly);
  const tue = (d) => weekStartOf(parseUTCDate(d), sd);
  const base = Math.min(...[...main.weeks, ...alley.weeks].map((w) => tue(w.start)));
  for (const res of [main, alley]) {
    const map = new Map(res.weeks.map((w) => [w.week, 1 + Math.round((tue(w.start) - base) / (7 * DAY_MS))]));
    for (const w of res.weeks) w.week = map.get(w.week);
    for (const it of res.items) it.week = map.get(it.week);
  }
  return { main, alley, mainDays, alleyDays, weekBase: base, alleyRows };
}

/** 미리보기용 한 사람 날짜 배치 — 달력 주마다 '메'/'골' 글자(날짜순). 예: "1주 메골골메골 · 2주 골메골골골". */
export function dayPattern(md = [], ad = [], base) {
  const mark = new Map([...md.map((d) => [d, '메']), ...ad.map((d) => [d, '골'])]);
  const weeks = new Map();
  for (const d of [...mark.keys()].sort()) {
    const t = parseUTCDate(d);
    const w = 1 + Math.round((weekStartOf(t, weekStartDow(OFF.weekly)) - base) / (7 * DAY_MS));
    weeks.set(w, (weeks.get(w) ?? '') + mark.get(d));
  }
  return [...weeks].map(([w, s]) => `${w}주 ${s}`).join(' · ');
}

/** 48차: 미리보기 결과(buildPreview 모양)의 주차 계획 — params.weeks로 남겨 [계획 보기](lib/plan.js)가 그대로 쓴다(휴무일을 나중에
 * 바꿔도 확정한 계획은 그대로). 사람마다 근무일(dates)·clusterSweep 순서 bids·이월(carry_m, m 정수). */
export function planOf(res) {
  return res.weeks.map((w) => ({
    week: w.week, start: w.start, end: w.end,
    people: w.people.map((p) => ({ name: p.name, carry_m: Math.round(p.carry_m), dates: p.dates ?? [], bids: p.bids ?? [] })),
  }));
}

/** mainDays(Map, 함께 배분일 때만) — 사람마다 고른 메인도로 날을 main_days로 남긴다(다음에 열 때 미리 채움, 19차).
 * 48차: 구간이 둘 이상이면 ranges(합친 뒤), weeks(planOf)를 주면 그것도. 구간 하나면 예전 모양 그대로(from·to). */
// 64차: pins(Map bid → 이름, 그 run 종류의 고정만)를 주면 사람마다 pins(bid 정렬) — 고정이 없는 사람은 키도 없다(옛 모양 그대로).
export function assignParams(rows, mainDays = null, weeks = null, pins = null) {
  const pinsOf = (name) => (pins ? [...pins].filter(([, n]) => n === name).map(([b]) => b).sort() : []);
  return {
    mode: 'weeks',
    people: rows
      .filter((r) => r.include)
      .map((r) => {
        const rs = mergeRanges(rangesOf(r));
        const ps = pinsOf(r.name);
        return {
          name: r.name, from: r.from, to: r.to, exclude_weekdays: [...r.exclude].sort((a, b) => a - b),
          ...(rs.length > 1 && { ranges: rs }),
          ...(mainDays && { main_days: mainDays.get(r.name) ?? [] }),
          ...(ps.length && { pins: ps }),
        };
      }),
    ...(weeks && { weeks }),
  };
}

/** 함께 배분의 메인도로 run params — 사람마다 실제 메인 근무 첫날~마지막날(나중에 골목길만 배분할 때 mainDays가 그 범위만
 * 막게). 메인 근무일이 없는 사람은 뺀다. */
// 19차: main_days = 고른 메인 날 — 첫날~마지막날 사이에 골목길 날이 끼므로 범위만으론 틀린다(mainDays()가 이걸 먼저 본다).
export function mainParams(rows, mainDays, weeks = null, pins = null) {
  const people = assignParams(rows, mainDays, null, pins).people.filter((p) => p.main_days.length);
  // 48차: 메인도로 날은 main_days가 정한다 — 구간(ranges)은 골목길 run에만
  return { mode: 'weeks', people: people.map(({ ranges, ...p }) => ({ ...p, from: p.main_days[0], to: p.main_days.at(-1) })), ...(weeks && { weeks }) };
}

// ---- 사람 한 줄 ----
function rowEl(r, onChange) {
  const row = el('div', 'assign-row');
  const main = el('div', 'assign-row-main');

  const nameLabel = el('label', 'assign-name');
  const includeCb = document.createElement('input');
  includeCb.type = 'checkbox';
  includeCb.className = 'assign-include';
  includeCb.checked = r.include;
  includeCb.addEventListener('change', () => {
    r.include = includeCb.checked;
    onChange();
  });
  nameLabel.append(includeCb, document.createTextNode(' ' + r.name));

  // 49차: 근무 구간은 위 달력(rangecal.js)에서 끌어 고른다 — 줄에는 구간 칩("12/01–12/05 · 4일 ×")만. ×로 그 구간을 뺀다.
  // 48차 [+ 구간 추가]가 남긴 빈 구간·겹친 구간은 처음에 합친다(mergeRanges).
  r.ranges = mergeRanges(rangesOf(r));
  syncSpan(r);
  const rangesEl = el('span', 'assign-ranges');
  const drawChips = () => {
    if (!r.ranges.length) return rangesEl.replaceChildren(el('span', 'assign-range-empty', '달력에서 구간을 끌어 고르세요'));
    rangesEl.replaceChildren(...r.ranges.map((g) => {
      const label = `${mmdd(g.from)}–${mmdd(g.to)}`;
      const chip = el('span', 'assign-range', `${label} · ${rowWorkdays(g.from, g.to, r.exclude, r.blocked ?? [])}일`);
      chip.dataset.from = g.from;
      chip.dataset.to = g.to;
      const del = button('×', () => {
        r.ranges = r.ranges.filter((x) => x !== g);
        syncSpan(r);
        drawChips();
        onChange();
        (rangesEl.querySelector('.assign-range-del') ?? rangesEl.closest('.assign-row')?.querySelector('.assign-include'))?.focus();
      }, 'btn sm assign-range-del');
      del.setAttribute('aria-label', `${r.name} ${label} 구간 빼기`);
      chip.append(del);
      return chip;
    }));
  };
  drawChips();

  const daysEl = el('span', 'assign-days-count');
  const offEl = el('span', 'assign-main-off'); // 골목길: "메인도로 n일 제외"(refreshForm이 채움)
  const pinEl = el('span', 'assign-pin-count'); // 64차: "고정 N개 · X km"(refreshForm이 채움, 0개면 비움)
  main.append(nameLabel, rangesEl, daysEl, offEl, pinEl);

  const weekdays = el('div', 'assign-weekdays');
  WEEKDAY_LABELS.forEach((label, i) => {
    const wlab = el('label', 'assign-wd');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.day = String(i);
    const offDay = OFF.weekly.includes(i); // 휴무 요일([설정] 휴무일) — 체크된 채로 못 바꾼다
    cb.checked = offDay || r.exclude.has(i);
    cb.disabled = offDay;
    cb.addEventListener('change', () => {
      if (cb.checked) r.exclude.add(i);
      else r.exclude.delete(i);
      onChange();
    });
    wlab.append(cb, document.createTextNode(label));
    weekdays.append(wlab);
  });
  if (OFF.weekly.length) weekdays.append(el('span', 'assign-wd-note', `${OFF.weekly.map((i) => WEEKDAY_LABELS[i]).join('·')}은 휴무`));

  row.append(main, weekdays);
  return { row, daysEl, offEl, pinEl, drawChips };
}

// ---- 미리보기: 주차 블록(표) ----
function dayLabel(dateStr) {
  const [, m, d] = dateStr.split('-');
  return `${+m}/${+d}(${WEEKDAY_LABELS[new Date(parseUTCDate(dateStr)).getUTCDay()]})`;
}

function weekBlock(w) {
  const block = el('div', 'assign-week');
  block.append(el('h3', 'assign-week-head', `${w.week}주차 · ${dayLabel(w.start)}~${dayLabel(w.end)} · 구역 ${distLabel(w.assigned_m)}`));
  const scroll = el('div', 'scroll');
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const [text, cls] of [
    ['이름', null],
    ['근무일', 'num'],
    ['이월', 'num'],
    ['배분 개수', 'num'],
    ['배분 km', 'num'],
    ['하루 필요 km', 'num'],
  ]) {
    headRow.append(el('th', cls, text));
  }
  thead.append(headRow);
  const tbody = document.createElement('tbody');
  for (const p of w.people) {
    const tr = el('tr');
    tr.append(
      el('td', null, p.name),
      el('td', 'num', `${p.days}일`),
      el('td', 'num', p.carry_m ? distLabel(p.carry_m) : '–'),
      el('td', 'num', `${p.count}개`),
      el('td', 'num', distLabel(p.assigned_m)),
      el('td', 'num', distLabel(p.per_day_m)),
    );
    tbody.append(tr);
  }
  table.append(thead, tbody);
  scroll.append(table);
  block.append(scroll);
  return block;
}

// ---- 미리보기: 작은 지도(주차별 색 / 사람별 색) ----
const colorAt = (i) => PERSON_PALETTE[i % PERSON_PALETTE.length];

/** 미리보기 지도(DOM)와, 문서에 붙은 뒤 부를 start() — start()가 Leaflet을 (없으면) 받아 지도를 만들고 정리 함수를 돌려준다.
 * ringToLatLngs는 map.js에서 — 동적 import(map.js는 로드 시 document 리스너를 걸어 node 단위 테스트에서 못 불러온다). */
function previewMap(dash, items) {
  const wrap = el('div', 'assign-map-wrap');
  const modeBar = el('div', 'assign-map-modes');
  const canvas = el('div', 'assign-map');
  const legend = el('div', 'assign-map-legend');
  wrap.append(modeBar, canvas, legend);
  const byBid = new Map(dash.boundaries.map((b) => [b.bid, b]));
  const names = [...new Set(items.map((it) => it.name))];
  const weekNos = [...new Set(items.map((it) => it.week))].sort((a, b) => a - b);
  const pColors = personColors(names); // 108차: 메인 지도 [조사자별 색]과 같은 색(이름 순서)
  const personColor = (n) => pColors.get(n) ?? '#9CA3AF';
  // 108차: 각자 하던 곳(진행중·완료) — 옅게 같은 사람 색으로(새 덩어리가 그 옆인지 보이게). 주차별 색에선 회색.
  const newBids = new Set(items.map((it) => it.bid));
  const existing = dash.boundaries.filter((b) => !newBids.has(b.bid) && names.includes(b.assignee) && (b.status === '진행중' || b.status === '완료'));
  const oldLayers = [];
  const weekColor = (w) => colorAt(weekNos.indexOf(w));
  let mode = 'week';
  const layers = [];

  // 주차별: 채움 = 주차 색, 선 = 사람 색. 사람별: 반대로.
  function restyle() {
    for (const { layer, it } of layers) {
      const fill = mode === 'week' ? weekColor(it.week) : personColor(it.name);
      const line = mode === 'week' ? personColor(it.name) : weekColor(it.week);
      layer.setStyle({ color: line, weight: 2, fillColor: fill, fillOpacity: 0.45 });
    }
    for (const { layer, b } of oldLayers) {
      const c = mode === 'person' ? personColor(b.assignee) : '#9CA3AF';
      layer.setStyle({ color: c, weight: 1, dashArray: '2 4', fillColor: c, fillOpacity: 0.12 });
    }
    const entries = mode === 'week' ? weekNos.map((w) => [`${w}주차`, weekColor(w)]) : names.map((n) => [n, personColor(n)]);
    if (existing.length) entries.push([mode === 'person' ? '옅은 칸 = 하던 곳(진행중·완료)' : '회색 칸 = 하던 곳', '#E5E7EB']);
    legend.replaceChildren(...entries.map(([label, c]) => {
      const item = el('span', 'map-legend-item');
      const sw = el('i');
      sw.style.background = c;
      item.append(sw, document.createTextNode(label));
      return item;
    }));
    for (const b of modeBar.children) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  }
  for (const [m, label] of [['week', '주차별 색'], ['person', '사람별 색']]) {
    const b = button(label, () => {
      mode = m;
      restyle();
    }, 'btn sm');
    b.dataset.mode = m;
    modeBar.append(b);
  }

  async function start() {
    const { ringToLatLngs, TILE_URL, TILE_ATTR } = await import('./map.js');
    await (await import('./map_leaflet.js')).loadLeaflet(); // 36차: Leaflet은 처음 쓸 때 받는다 — 못 받으면 던져 fail()
    const map = L.map(canvas);
    L.tileLayer(TILE_URL, { attribution: TILE_ATTR, maxZoom: 19 }).addTo(map);
    const pts = [];
    // 108차: 하던 곳을 먼저(아래에) 그리고 지도 범위에도 넣는다 — 새 덩어리가 그 옆인지 한눈에
    for (const b of existing) {
      for (const ring of shapeOf(b)) {
        if (!ring?.length) continue;
        const ll = ringToLatLngs(ring);
        pts.push(...ll);
        const layer = L.polygon(ll).bindTooltip(`${b.bid} · ${b.assignee} · ${b.status}(하던 곳)`, { sticky: true }).addTo(map);
        oldLayers.push({ layer, b });
      }
    }
    for (const it of items) {
      for (const ring of shapeOf(byBid.get(it.bid))) {
        if (!ring?.length) continue;
        const ll = ringToLatLngs(ring);
        pts.push(...ll);
        const layer = L.polygon(ll).bindTooltip(`${it.bid} · ${it.name} · ${it.week}주차`, { sticky: true }).addTo(map);
        layers.push({ layer, it });
      }
    }
    if (pts.length) map.fitBounds(pts, { padding: [12, 12] });
    else map.setView([24.7, 46.7], 10);
    restyle();
    return () => map.remove();
  }
  const fail = () => wrap.replaceChildren(el('p', 'map-fail', '지도를 불러오지 못했습니다'));
  return { wrap, start, fail };
}

const MODE_LABEL = { both: '메인도로+골목길', main: '메인도로', alley: '골목길' };

/** 대화상자를 연다. dash = app_dashboard 응답(그 시점 값, 다시 열면 최신값으로 새로). onDone()은 확정이
 * 끝까지 성공해 닫힐 때 부른다(main.js의 refresh — 대시보드 다시 불러오기). kind = 'alley'|'main' — 누른 표의 종류.
 * 13차: 대상 = 메인도로+골목길(두 종류 다 미배정 진행예정이 있으면 기본) / 메인도로만 / 골목길만. 서버 assign_apply는 한 번에
 * 한 종류만 받으므로 함께면 메인 run → 골목길 run 두 번 보낸다. */
export function openAssignDialog(fullDash, onDone, kind = 'alley') {
  OFF = holidaysOf(fullDash); // 43차: 이 대화상자 동안의 휴무일
  const counts = { main: openCount(fullDash, 'main'), alley: openCount(fullDash, 'alley') };
  const hasMain = fullDash.boundaries.some((b) => b.kind === 'main');
  const unassigned = (k) => fullDash.boundaries.some((b) => (b.kind ?? 'alley') === k && b.status === '진행예정' && !b.assignee);
  let mode = unassigned('main') && unassigned('alley') ? 'both' : kind;
  const dashOf = () => dashOfKind(fullDash, mode === 'both' ? 'alley' : mode);

  const dlg = el('dialog', 'dlg assign-dlg');
  dlg.setAttribute('aria-labelledby', 'assign-title');
  const title = el('h2');
  title.id = 'assign-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  // 76차: [투입 계획표 올리기] — 저장하면 계획표를 다시 받아 바로 쓴다
  const schedBtn = button('투입 계획표 올리기', () => import('./workplan.js').then((m) => m.openWorkPlanUpload(fullDash, () => loadSched())), 'btn');
  head.append(title, schedBtn, closeBtn);
  const body = el('div', 'dlg-body');
  dlg.append(head, body);
  // 64차: 왼쪽(폰은 위) 고정 배분 지도 패널은 단계(입력 ↔ 미리보기)를 바꿔도 그대로 — 단계는 오른쪽 stepHost만 바꾼다
  const split = el('div', 'assign-split');
  const pinHost = el('section', 'assign-pin-pane');
  pinHost.setAttribute('aria-label', '고정 배분');
  pinHost.append(el('p', 'assign-note', '지도를 불러오는 중…'));
  const stepHost = el('div', 'assign-step-host');
  split.append(pinHost, stepHost);
  body.append(split);
  const pins = defaultPins(fullDash); // Map(bid → 이름) — 지도·목록이 바꾼다
  let pinPane = null;
  let previewCtl = null; // 미리보기를 띄운 동안 { stale() } — 고정을 바꾸면 [다시 계산]까지 확정을 막는다

  let applied = false;
  let removeMap = null; // 미리보기 지도 정리(Leaflet map.remove) — 다시 고르기·닫기 때
  let removePinMap = null;
  const dropMap = () => {
    removeMap?.();
    removeMap = null;
  };
  dlg.addEventListener('close', () => {
    dropMap();
    removePinMap?.();
    dlg.remove();
    if (applied) onDone();
  });

  const rows = defaultRows(dashOf()); // 사람·기간·제외요일은 대상을 바꿔도 그대로(막힌 날만 다시)
  for (const r of rows) r.blocked = blockedFor(fullDash, mode, r.name);

  // 76차 투입 계획표 — 열 때 받는다. 있으면 기본으로 켠다(끄면 오늘처럼 손으로 정한 기간).
  let sched = null; // {uploaded_at, file_name, rows, byName, rev, summary} | null
  let schedOn = true;
  let schedState = 'loading'; // loading | none | ok | fail
  const activeSched = () => (schedOn && sched ? sched.byName : null);
  const schedTag = () => (activeSched() ? { schedule: true, schedule_rev: sched.rev } : {});
  const schedBox = el('div', 'assign-sched');
  function drawSched() {
    if (schedState !== 'ok') {
      const p = el('p', 'assign-note', schedState === 'loading' ? '투입 계획표 확인 중…' : schedState === 'none'
        ? '투입 계획표가 없습니다 — [투입 계획표 올리기]로 올리면 그 날짜대로 배분합니다'
        : '투입 계획표를 불러오지 못했습니다 — 손으로 정한 기간으로 배분합니다 ');
      if (schedState === 'fail') p.append(button('다시 시도', () => loadSched(), 'btn sm'));
      return schedBox.replaceChildren(p);
    }
    const lab = el('label', 'assign-sched-on');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = 'assign-sched-on';
    cb.checked = schedOn;
    cb.addEventListener('change', () => {
      schedOn = cb.checked;
      schedInclude(fullDash, rows, mode, activeSched());
      refreshForm();
      cal?.refresh();
    });
    lab.append(cb, document.createTextNode(' 투입 계획표 기준'));
    const s = sched.summary;
    const info = el('span', 'assign-sched-info', `${mmdd(riyadhToday(new Date(sched.uploaded_at)))} 올림 · ${s.people}명 · 메인도로 ${s.main}칸 · 골목길 ${s.alley}칸 · ${mmdd(s.from)}~${mmdd(s.to)}`);
    const parts = [lab, info];
    if (schedOn) {
      parts.push(el('p', 'assign-note', '사람마다 계획표의 그 종류 날이 근무일입니다 — 제외 요일과 관계없이 계획표가 기준(오늘 이후·조사기간 안의 날만). 도시 휴무일([도시 설정])은 계획표 날이어도 쉽니다. 그 날이 없는 사람은 빠집니다.'));
      const dropped = schedOffDropped(fullDash, sched.byName);
      if (dropped.length) {
        const total = dropped.reduce((s, x) => s + x.n, 0);
        parts.push(el('p', 'assign-note assign-instr-warn', `휴무일이라 계획표에서 뺀 날 ${total}일 — ${dropped.map((x) => `${x.name} ${x.n}일`).join(' · ')}. 계획표대로 일하는 날이면 [도시 설정] 휴무일을 고치세요.`));
      }
    }
    schedBox.replaceChildren(...parts);
  }
  async function loadSched() {
    schedState = 'loading';
    drawSched();
    try {
      const [s, wp] = await Promise.all([call('work_schedule_get', { city_id: fullDash.city_id }), import('../lib/workplan.js')]);
      sched = s?.rows?.length ? { ...s, byName: wp.daysByName(s.rows), rev: wp.scheduleRev(s.rows), summary: wp.scheduleSummary(s.rows) } : null;
      schedState = sched ? 'ok' : 'none';
    } catch {
      sched = null;
      schedState = 'fail';
    }
    if (!dlg.isConnected) return;
    schedInclude(fullDash, rows, mode, activeSched());
    refreshForm();
    cal?.refresh();
  }

  // ---- 1단계: 대상 · 사람·기간 입력 ----
  const form = el('div', 'dlg-step');
  const modeBar = el('div', 'assign-mode');
  modeBar.setAttribute('role', 'radiogroup');
  modeBar.setAttribute('aria-label', '대상');
  modeBar.append(el('span', null, '대상'));
  for (const m of ['both', 'main', 'alley']) {
    const lab = el('label', 'assign-mode-opt');
    const rb = document.createElement('input');
    rb.type = 'radio';
    rb.name = 'assign-mode';
    rb.value = m;
    rb.checked = m === mode;
    rb.addEventListener('change', () => {
      mode = m;
      for (const r of rows) r.blocked = blockedFor(fullDash, mode, r.name);
      if (activeSched()) schedInclude(fullDash, rows, mode, activeSched());
      refreshForm();
      cal?.refresh(); // 메인도로 날 줄무늬
    });
    lab.append(rb, document.createTextNode(` ${MODE_LABEL[m]}${m === 'both' ? '' : '만'}`));
    modeBar.append(lab);
  }
  const groupBar = el('div', 'assign-mode');
  groupBar.setAttribute('role', 'radiogroup');
  groupBar.setAttribute('aria-label', '묶는 방법');
  groupBar.append(el('span', null, '묶기'));
  for (const g of ['person', 'week']) {
    const lab = el('label', 'assign-mode-opt');
    const rb = document.createElement('input');
    rb.type = 'radio';
    rb.name = 'assign-group';
    rb.value = g;
    rb.checked = g === GROUP;
    rb.addEventListener('change', () => {
      GROUP = g;
      groupNote.textContent = GROUP_NOTE[g];
    });
    lab.append(rb, document.createTextNode(` ${GROUP_LABEL[g]}`));
    groupBar.append(lab);
  }
  const GROUP_NOTE = {
    person: '조사자마다 기간 전체 구역이 한 덩어리 — 주차는 바운더리 이름 순서',
    week: '주차마다 한 덩어리 — 1주차 옆에 2주차, 그 옆에 3주차…로 도시를 한 바퀴. 하던 곳 옆에서 시작, 주 안에서 조사자끼리 나눔',
  };
  const groupNote = el('p', 'assign-note', GROUP_NOTE[GROUP]);
  // 12-18 배분 지시 — 글을 Claude가 조건으로 읽고(서버 assign_instruct), 미리보기가 그 조건으로 계산한다
  let instr = null;
  const instrBox = el('div', 'assign-instr');
  const instrText = document.createElement('textarea');
  instrText.rows = 2;
  instrText.maxLength = 1000;
  instrText.placeholder = '지시 (선택) — 예: 배준호는 북쪽 위주로, 김택한은 이번 주 빼';
  instrText.setAttribute('aria-label', '배분 지시');
  const instrOut = el('div', 'assign-instr-out');
  instrOut.setAttribute('role', 'status');
  const instrBtn = button('지시 읽기', () => readInstr(), 'btn sm');
  const instrClear = button('지시 지우기', () => {
    instr = null;
    instrText.value = '';
    drawInstr();
  }, 'btn sm');
  function drawInstr(msg = '') {
    const parts = [];
    if (msg) parts.push(el('p', 'assign-note', msg));
    if (instr) {
      const lines = instrLines(instr);
      parts.push(el('p', 'assign-note', lines.length ? `읽은 조건 — ${lines.join(' · ')} (미리보기에 반영)` : '반영할 조건이 없습니다'));
      if (instr.unknown.length) parts.push(el('p', 'assign-note assign-instr-warn', `반영 못 함: ${instr.unknown.join(' · ')} — 고정·기간으로 직접 정하세요`));
    }
    instrClear.hidden = !instr;
    instrOut.replaceChildren(...parts);
  }
  async function readInstr() {
    const text = instrText.value.trim();
    const inc = rows.filter((r) => r.include && r.from && r.to);
    if (!text) return drawInstr('지시를 적으세요');
    if (!inc.length) return drawInstr('먼저 배분할 사람과 기간을 고르세요');
    const from = inc.map((r) => r.from).sort()[0];
    const to = inc.map((r) => r.to).sort().at(-1);
    instrBtn.disabled = true;
    drawInstr('읽는 중… (10~30초)');
    try {
      instr = await call('assign_instruct', { text, names: rows.map((r) => r.name), period: { from, to }, weeks: weekList(from, to), today: fullDash.today });
      drawInstr();
    } catch (e) {
      instr = null;
      drawInstr(apiErrorText(e, { ai_unavailable: '지시를 읽지 못했습니다(AI 연결 문제) — 잠시 뒤 다시, 또는 지시 없이 배분하세요', ai_refused: '이 지시는 읽지 못했습니다 — 말을 바꿔 다시', ai_bad_answer: '지시를 읽지 못했습니다 — 다시 눌러 보세요', forbidden: '권한이 없습니다', bad_request: '지시가 너무 길거나 기간이 비었습니다' }));
    } finally {
      instrBtn.disabled = false;
    }
  }
  const instrBar = el('div', 'assign-instr-bar');
  instrBar.append(instrBtn, instrClear);
  instrBox.append(instrText, instrBar, instrOut);
  drawInstr();
  const rowsWrap = el('div', 'assign-rows');
  const pinOtherEl = el('p', 'assign-note assign-pin-other');
  const formMsg = el('p', 'dlg-msg');
  formMsg.setAttribute('role', 'alert');
  const previewBtn = button('미리보기', () => showPreview(), 'btn primary');
  const formActions = el('div', 'dlg-actions');
  formActions.append(previewBtn);
  // 22차(사용자 2026-11-06): 메인도로 바운더리가 없어도 대상·메인도로 날은 보여 주고 없다고만 알린다
  form.append(schedBox, modeBar, groupBar, groupNote, instrBox);
  if (fullDash.boundaries.length) {
    if (!hasMain) form.append(el('p', 'assign-note', NO_MAIN_BOUNDARY));
    else if (!fullDash.boundaries.some((b) => (b.kind ?? 'alley') === 'alley')) form.append(el('p', 'assign-note', NO_ALLEY_BOUNDARY));
  }
  form.append(rowsWrap, pinOtherEl, formMsg, formActions);

  const currentError = () => assignError(fullDash, rows, mode, pins, activeSched());
  // 이번 대상 = 진행예정 · 고른 종류(함께면 둘 다)
  const pinScope = () => new Set(fullDash.boundaries.filter((b) => b.status === '진행예정' && (mode === 'both' || (b.kind ?? 'alley') === mode)).map((b) => b.bid));
  const scopedPins = () => pinsInScope(fullDash, pins, mode).use;
  const pinsOfKind = (k) => new Map([...scopedPins()].filter(([bid]) => (fullDash.boundaries.find((b) => b.bid === bid)?.kind ?? 'alley') === k));

  let lastManualKey = null; // 109차
  function refreshForm() {
    title.textContent = `구역 자동 배분 · ${MODE_LABEL[mode]}`;
    dlg.classList.toggle('wide', mode === 'both'); // 리뷰 I1: 메인도로 날 줄이 들어가게 넓게
    // 다시 그린 뒤 누른 날짜 버튼·도우미 버튼에 초점을 되돌린다(리뷰 M3)
    const { mainDay, mainAction } = document.activeElement?.dataset ?? {};
    const focusSel = mainDay ? `[data-main-day="${mainDay}"]` : mainAction ? `[data-main-action="${mainAction}"]` : null;
    const focusRow = document.activeElement?.closest?.('.assign-row');
    const use = scopedPins();
    const sd = activeSched();
    dlg.classList.toggle('sched', !!sd); // 76차: 계획표 기준이면 달력·구간·요일·메인도로 날 줄을 숨긴다(CSS)
    // 109차: 계획표에 없는 사람을 체크했으면 달력은 보인다(그 사람들만 고르기 버튼에)
    const manualKey = sd ? rows.filter((r) => r.include && unsched(sd, r.name)).map((r) => r.name).join('|') : '*';
    dlg.classList.toggle('sched-manual', !!sd && manualKey !== '');
    if (manualKey !== lastManualKey) { // 고르기 버튼에 보일 사람이 바뀔 때만 다시 그림(끌기 중 refreshForm마다 그리지 않게)
      lastManualKey = manualKey;
      cal?.refresh();
    }
    drawSched();
    for (const { r, row, daysEl, offEl, pinEl, stripEl, drawChips } of refs) {
      const ps = pinSummary(fullDash, use, r.name);
      pinEl.textContent = ps.count ? `고정 ${ps.count}개 · ${distLabel(ps.m)}` : '';
      row.querySelector('.assign-include').checked = r.include; // 계획표를 켜고 끄면 포함이 바뀐다
      // 109차: 계획표에 없는 사람을 체크하면 그 줄은 예전 달력·구간·요일·메인도로 날
      const manual = unsched(sd, r.name) && r.include;
      row.classList.toggle('unsched', manual);
      if (sd && !manual && unsched(sd, r.name)) {
        daysEl.textContent = '계획표에 없음 — 체크하면 날짜를 정합니다';
        offEl.textContent = '';
        stripEl.hidden = true;
        continue;
      }
      if (sd && !manual) {
        const d = schedDays(fullDash, sd, r.name);
        daysEl.textContent = mode === 'both' ? `계획표 메인도로 ${d.main.length}일 · 골목길 ${d.alley.length}일` : `계획표 ${d[mode].length}일`;
        offEl.textContent = '';
        stripEl.hidden = true;
        continue;
      }
      drawChips(); // 49차: 칩의 근무일 수(제외 요일·메인도로 날이 바뀌면)
      mainStrip(r, stripEl, mode === 'both' && r.include);
      if (focusSel && row === focusRow) stripEl.querySelector(focusSel)?.focus();
      const n = rowWorkdays(r.from, r.to, r.exclude, rowBlocked(r));
      const off = rowWorkdays(r.from, r.to, r.exclude, gapDays(r.ranges)) - n;
      daysEl.textContent = `${n}일`;
      offEl.textContent = off > 0 ? `메인도로 ${off}일 제외` : '';
    }
    const err = currentError();
    formMsg.textContent = err ?? '';
    previewBtn.disabled = !!err;
    const other = pinsInScope(fullDash, pins, mode).otherKind;
    pinOtherEl.textContent = other ? `다른 종류에 고정한 ${other}개는 이번 배분(${MODE_LABEL[mode]}만)에 쓰지 않습니다` : '';
    pinPane?.refresh();
  }

  // 19차: 함께일 때 사람 줄 아래 '메인도로 날' — 그 사람 근무일(주마다 묶음)을 눌러 골목길 ↔ 메인도로. 기본 = 전부 골목길.
  function mainStrip(r, wrap, show) {
    wrap.hidden = !show;
    if (!show) return wrap.replaceChildren();
    let days = [];
    try { days = dayList(r.from, r.to, r.exclude, gapDays(r.ranges)); } catch { /* 날짜 오류는 폼 메시지가 알린다 */ }
    // 리뷰 M4: 기간·제외요일을 줄이면 밖으로 밀린 선택은 버린다(다시 넓혀도 말없이 되살아나지 않게) — 날짜가 맞을 때만
    if (r.from && r.to && r.from <= r.to) r.mainDays = new Set(chosenMainDays(r, null));
    const n = chosenMainDays(r, fullDash.today).length;
    const head = el('div', 'assign-main-head');
    const helper = (text, action, fn) => {
      const b = button(text, () => {
        fn();
        refreshForm();
      }, 'btn sm');
      b.dataset.mainAction = action;
      return b;
    };
    head.append(
      el('span', 'assign-main-label', '메인도로 날'),
      el('span', 'assign-main-count', `메인도로 ${n}일 · 골목길 ${days.length - n}일`),
      helper('자동(고르게)', 'auto', () => {
        try { r.mainDays = new Set(autoMainDays(fullDash, r)); } catch { /* 날짜 오류 — 폼 메시지가 알린다 */ }
      }),
      helper('모두 지우기', 'clear', () => { r.mainDays = new Set(); }),
    );
    const weeksEl = el('div', 'assign-main-weeks');
    let wk = null;
    let prevTue = null;
    let prevMonth = null;
    for (const d of days) {
      const t = parseUTCDate(d);
      const tueT = weekStartOf(t, weekStartDow(OFF.weekly)); // 12-18: 주 시작 = 도시 휴무 다음 요일
      if (tueT !== prevTue) {
        // 리뷰 I1: 주 묶음 앞에 그 주 시작 날짜 — "12/1~"
        const row = el('div', 'assign-main-week');
        row.append(el('span', 'assign-main-wk', `${dayLabel(new Date(tueT).toISOString().slice(0, 10)).split('(')[0]}~`));
        wk = el('span', 'assign-main-btns');
        row.append(wk);
        weeksEl.append(row);
        prevTue = tueT;
      }
      const on = r.mainDays.has(d);
      const past = !!fullDash.today && d < fullDash.today;
      const label = dayLabel(d);
      const month = d.slice(0, 7);
      const text = month === prevMonth ? label.slice(label.indexOf('/') + 1) : label; // 달이 바뀐 첫 버튼엔 달까지
      prevMonth = month;
      const b = button(text, () => {
        if (r.mainDays.has(d)) r.mainDays.delete(d);
        else r.mainDays.add(d);
        refreshForm();
      }, `assign-day${on && !past ? ' main' : ''}`);
      b.dataset.mainDay = d;
      b.setAttribute('aria-pressed', String(on && !past));
      b.setAttribute('aria-label', `${label} 메인도로`); // 눌림(aria-pressed) = 메인도로, 안 눌림 = 골목길
      b.title = past ? `${label} — 지난 날은 메인도로로 못 정합니다` : `${label} — 눌러서 메인도로/골목길 바꾸기`;
      b.disabled = past;
      wk.append(b);
    }
    wrap.replaceChildren(head, weeksEl);
  }

  // 49차: 달력이 바꾼 구간 → 칩·N일·오류는 바로가 아니라 끌기를 끝낸 뒤 잠깐 모아서(연달아 끌 때 한 번만)
  let refreshTimer = 0;
  const refreshSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshForm, 120);
  };
  const refs = rows.map((r) => {
    // 리뷰 M2: 포함·제외 요일·칩 ×는 예전처럼 바로(미리보기 버튼·메인도로 날 정리가 늦지 않게) — 모으는 건 달력 끌기(onCommit)만
    const { row, daysEl, offEl, pinEl, drawChips } = rowEl(r, () => {
      refreshForm();
      cal?.refresh();
    });
    const stripEl = el('div', 'assign-main-days');
    row.append(stripEl);
    rowsWrap.append(row);
    return { r, row, daysEl, offEl, pinEl, stripEl, drawChips };
  });

  // 49차 A: 달력은 대화상자를 열 때만 받는다(첫 화면 무게 그대로). 고를 수 있는 날 = 조사기간 ∩ 오늘부터.
  let cal = null;
  const calHost = el('div', 'assign-cal');
  calHost.append(el('p', 'assign-note', '달력을 불러오는 중…'));
  rowsWrap.before(calHost);
  const loadCal = () => import('./rangecal.js').then(({ mountRangeCalendar }) => {
    if (!dlg.isConnected) return;
    cal = mountRangeCalendar(calHost, {
      rows,
      shown: (r) => { const sd = activeSched(); return !sd || (unsched(sd, r.name) && r.include); }, // 109차
      bounds: () => {
        const p = kindPeriod(dashOf());
        const today = fullDash.today ?? null;
        return { lo: p && (!today || p.from > today) ? p.from : today, hi: p?.to ?? null };
      },
      offOf: (r, d) => {
        const wd = new Date(parseUTCDate(d)).getUTCDay();
        if (OFF.weekly.includes(wd) || offDates().includes(d)) return '휴무';
        if (r.exclude.has(wd)) return '제외 요일';
        return (r.blocked ?? []).includes(d) ? '메인도로' : '';
      },
      onCommit: (r) => {
        syncSpan(r);
        refreshSoon();
      },
    });
  }).catch(() => {
    const retry = button('다시 시도', () => {
      calHost.replaceChildren(el('p', 'assign-note', '달력을 불러오는 중…'));
      loadCal();
    }, 'btn sm');
    const p = el('p', 'assign-note', '달력을 불러오지 못했습니다 ');
    p.append(retry);
    calHost.replaceChildren(p);
  });
  loadCal();
  refreshForm();
  loadSched();

  // ---- 2단계: 미리보기 ----
  async function showPreview() {
    const err = currentError(); // previewBtn이 비활성이라 보통 못 들어옴 — [다시 계산]은 미리보기 단계에서 부른다
    // 76차: 계획표 기준이면 사람마다 계획표 날(schedRows) — 확정 params도 그 줄로, 계획표 판(schedTag)을 미리보기 때 값으로 붙든다
    // 12-18 배분 지시: 제외 기간은 줄·계획표 날에서 빼고, 선호 방향은 계산에 넘긴다
    const sd = applyInstrSched(activeSched(), instr);
    const iRows = applyInstr(rows, instr);
    const used = sd && mode !== 'both' ? schedRows(dashOf(), iRows, sd, mode) : iRows;
    const pref = preferOf(instr);
    const nobody = !(mode === 'both' ? iRows : used).some((r) => r.include);
    const res = err ? { error: err } : nobody ? { error: '지시대로 빼면 배분할 사람이 없습니다' }
      : mode === 'both' ? buildCombinedPreview(fullDash, iRows, scopedPins(), sd, GROUP, pref) : buildPreview(dashOf(), used, scopedPins(), GROUP, pref);
    Object.assign(res, { usedRows: used, tag: schedTag() });
    if (res.error) {
      if (previewCtl) return previewCtl.say(res.error); // [다시 계산]이 막힘 — 미리보기 단계에 그대로 알린다
      formMsg.textContent = res.error;
      return;
    }
    dropMap();
    const { step, start, fail } = mode === 'both' ? previewStepBoth(res) : previewStep(res);
    pinPane?.setPlan(mode === 'both' ? [...res.main.items, ...res.alley.items] : res.items);
    stepHost.replaceChildren(step);
    let remove;
    try {
      remove = await start(); // 문서에 붙은 뒤에 L.map(붙기 전이면 크기 0으로 초기화돼 타일이 틀어진다)
    } catch {
      fail(); // 지도만 실패 — 표·확정은 그대로 쓸 수 있다
      return;
    }
    if (dlg.open && stepHost.contains(step)) removeMap = remove;
    else remove(); // 지도를 만드는 사이 닫혔거나 다시 고르기
  }

  function stepActions(step, onConfirm) {
    const applyMsg = el('p', 'dlg-msg');
    applyMsg.setAttribute('role', 'alert');
    const staleMsg = el('p', 'assign-note assign-pin-stale');
    staleMsg.setAttribute('role', 'status');
    const confirmBtn = button('확정', () => onConfirm(confirmBtn, applyMsg), 'btn primary');
    const actions = el('div', 'dlg-actions');
    actions.append(button('다시 고르기', () => {
      dropMap();
      previewCtl = null;
      pinPane?.setPlan(null);
      stepHost.replaceChildren(form);
      refreshForm();
    }), button('다시 계산', () => showPreview(), 'btn'), confirmBtn);
    step.append(staleMsg, applyMsg, actions);
    // 64차: 미리보기 뒤 고정을 바꾸면 이 결과는 옛것 — [다시 계산]까지 확정을 막는다
    previewCtl = {
      stale() {
        staleMsg.textContent = '고정을 바꿨습니다 — [다시 계산]을 누르면 반영됩니다';
        confirmBtn.disabled = true;
        confirmBtn.dataset.stale = '1';
      },
      say(text) {
        applyMsg.textContent = text;
      },
    };
  }

  // 64차: 사람마다 고정 / 자동 / 합계 · 근무일 · 하루 km(이월 포함) — 고정이 몫보다 많으면 줄 아래 경고
  function pinTable(res) {
    const wrap = el('div', 'assign-pin-result');
    const scroll = el('div', 'scroll');
    const table = document.createElement('table');
    table.className = 'assign-pin-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const [t, cls] of [['이름', null], ['고정', 'num'], ['자동', 'num'], ['합계', 'num'], ['근무일', 'num'], ['하루 km', 'num']]) hr.append(el('th', cls, t));
    thead.append(hr);
    const tbody = document.createElement('tbody');
    for (const p of res.people ?? []) {
      const tr = el('tr');
      tr.dataset.name = p.name;
      tr.append(el('td', null, p.name), el('td', 'num', p.pinned_m ? distLabel(p.pinned_m) : '–'), el('td', 'num', distLabel(p.auto_m)),
        el('td', 'num', distLabel(p.total_m)), el('td', 'num', `${p.days}일`), el('td', 'num', p.days ? distLabel((p.total_m + p.carry_m) / p.days) : '–'));
      tbody.append(tr);
    }
    table.append(thead, tbody);
    scroll.append(table);
    wrap.append(scroll);
    for (const p of (res.people ?? []).filter((x) => x.over)) {
      wrap.append(el('p', 'assign-nopoly assign-pin-over', `${p.name}: 고정(${distLabel(p.pinned_m)})이 몫(${distLabel(Math.max(0, p.share_m))})보다 많아 자동 배분이 없습니다`));
    }
    return wrap;
  }

  function previewStep(res) {
    const { items, weeks, total_m, noPolyCount } = res;
    const step = el('div', 'dlg-step');
    const { wrap, start, fail } = previewMap(fullDash, items);
    step.append(el('p', 'imp-summary', `배분 대상 ${items.length}개 · 총 ${distLabel(total_m)} · ${weeks.length}주`));
    if (noPolyCount) step.append(el('p', 'assign-nopoly', `지도에 없는 구역 ${noPolyCount}개(모양 정보 없음)`));
    step.append(pinTable(res), wrap, ...weeks.map(weekBlock));
    const k = mode;
    const params = { ...assignParams(res.usedRows, null, planOf({ weeks }), pinsOfKind(k)), ...res.tag };
    stepActions(step, (btn, msg) => applyOne(k, items, btn, msg, params));
    return { step, start, fail };
  }

  // 사람마다 메인도로 a개·날짜 / 골목길 b개·날짜 — 두 종류 날짜가 안 겹치는 걸 바로 보이게
  function personTable({ main, alley, mainDays: md, alleyDays: ad, weekBase }) {
    const scroll = el('div', 'scroll');
    const table = document.createElement('table');
    table.className = 'assign-people';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const t of ['이름', '메인도로', '골목길', '날짜 배치']) hr.append(el('th', null, t));
    thead.append(hr);
    const tbody = document.createElement('tbody');
    const cell = (items, days, name) => {
      const n = items.filter((it) => it.name === name).length;
      const ds = days.get(name) ?? [];
      return el('td', null, n ? `${n}개 · ${ds.length}일 · ${ds.map(mmdd).join(', ')}` : '–');
    };
    for (const r of rows.filter((x) => x.include)) {
      const tr = el('tr');
      tr.dataset.name = r.name;
      tr.append(el('td', null, r.name), cell(main.items, md, r.name), cell(alley.items, ad, r.name),
        el('td', 'assign-pattern', dayPattern(md.get(r.name), ad.get(r.name), weekBase)));
      tbody.append(tr);
    }
    table.append(thead, tbody);
    scroll.append(table);
    return scroll;
  }

  function previewStepBoth(res) {
    const { main, alley } = res;
    const step = el('div', 'dlg-step');
    const { wrap, start, fail } = previewMap(fullDash, [...main.items, ...alley.items]);
    step.append(el('p', 'imp-summary',
      `메인도로 ${main.items.length}개 · ${distLabel(main.total_m)} · 골목길 ${alley.items.length}개 · ${distLabel(alley.total_m)} — 같은 사람은 메인도로·골목길 날짜가 겹치지 않습니다`));
    for (const k of ['main', 'alley']) if (!counts[k]) step.append(el('p', 'assign-note', SKIP_NOTE[k]));
    const noPoly = main.noPolyCount + alley.noPolyCount;
    if (noPoly) step.append(el('p', 'assign-nopoly', `지도에 없는 구역 ${noPoly}개(모양 정보 없음)`));
    const sec = (label, r) => {
      const s = el('section', 'assign-kind');
      s.append(el('h3', null, `${label} · ${r.weeks.length}주`), ...(r.people?.length ? [pinTable(r)] : []), ...r.weeks.map(weekBlock));
      return s;
    };
    step.append(personTable(res), wrap, sec('메인도로', main), sec('골목길', alley));
    stepActions(step, (btn, msg) => applyBoth(res, btn, msg));
    return { step, start, fail };
  }

  // ---- 3단계: 확정 ----
  const send = (items, params) => call('assign_apply', { city_id: fullDash.city_id, items, params }, { key: 'assign_apply' });

  async function applyOne(k, items, confirmBtn, applyMsg, params = assignParams(rows)) {
    applyMsg.textContent = '';
    confirmBtn.disabled = true;
    try {
      const r = await send(items, params);
      setToast(fullDash.city_id, k, `${items.length}개 배분했습니다`, [r.run_id]);
      applied = true;
      dlg.close();
    } catch (e) {
      applyMsg.textContent = apiErrorMessage(e);
    } finally {
      confirmBtn.disabled = !!confirmBtn.dataset.stale;
    }
  }

  // 메인 run → 골목길 run. 골목길이 실패하면 메인 run을 되돌린다(그것도 실패하면 닫고 토스트에 메인 되돌리기를 남긴다).
  async function applyBoth({ main, alley, mainDays: md, alleyRows, tag, usedRows = rows }, confirmBtn, applyMsg) {
    // 22차: 한 종류가 비면 그 run은 건너뛴다(되돌리기도 그 run 하나) — 고른 메인도로 날은 params(main_days)에 남는다
    const pm = pinsOfKind('main');
    const pa = pinsOfKind('alley');
    if (!counts.main) return applyOne('alley', alley.items, confirmBtn, applyMsg, { ...assignParams(alleyRows, md, planOf(alley), pa), ...tag });
    if (!counts.alley) return applyOne('main', main.items, confirmBtn, applyMsg, { ...mainParams(usedRows, md, planOf(main), pm), ...tag });
    applyMsg.textContent = '';
    confirmBtn.disabled = true;
    let m;
    try {
      m = await send(main.items, { ...mainParams(usedRows, md, planOf(main), pm), ...tag });
    } catch (e) {
      applyMsg.textContent = apiErrorMessage(e);
      confirmBtn.disabled = false;
      return;
    }
    try {
      const a = await send(alley.items, { ...assignParams(alleyRows, md, planOf(alley), pa), ...tag });
      setToast(fullDash.city_id, 'both', `메인도로 ${main.items.length}개 · 골목길 ${alley.items.length}개 배분했습니다`, [a.run_id, m.run_id]);
      applied = true;
      dlg.close();
    } catch (e) {
      const why = apiErrorMessage(e);
      try {
        await call('assign_undo', { city_id: fullDash.city_id, run_id: m.run_id }, { key: 'assign_undo' });
        applyMsg.textContent = `골목길 배분에 실패해 메인도로 배분도 되돌렸습니다 — ${why}`;
        confirmBtn.disabled = false;
      } catch (undoErr) {
        // 골목길이 서버에선 들어갔는데 응답만 못 받은 경우(시간 초과 등) — 메인 되돌리기는 stale. 결과를 모르니 새로고침만.
        if (undoErr.code === 'stale') {
          setToast(fullDash.city_id, 'both', '결과를 확인하지 못했습니다 — 새로고침해 확인하세요', null);
          applied = true;
          dlg.close();
          return;
        }
        setToast(fullDash.city_id, 'main', `메인도로 ${main.items.length}개만 배분됐습니다(골목길 실패: ${why})`, [m.run_id]);
        applied = true;
        dlg.close();
      }
    }
  }

  stepHost.append(form);
  document.body.append(dlg);
  dlg.showModal();

  // 64차: 고정 배분 패널(목록은 바로, 지도는 Leaflet을 받은 뒤) — 대화상자를 열 때만 받는다(첫 화면 무게 그대로)
  const loadPins = () => import('./assignmap.js').then(async ({ mountPinPane }) => {
    if (!dlg.isConnected) return;
    pinPane = mountPinPane(pinHost, {
      fullDash, rows, pins, scope: pinScope,
      onChange: () => {
        refreshForm();
        previewCtl?.stale();
      },
    });
    refreshForm();
    try {
      const remove = await pinPane.start();
      if (dlg.isConnected) removePinMap = remove;
      else remove();
    } catch {
      pinPane.fail(); // 지도만 실패 — 목록으로 고르기·배분은 그대로
    }
  }).catch(() => {
    const retry = button('다시 시도', () => {
      pinHost.replaceChildren(el('p', 'assign-note', '지도를 불러오는 중…'));
      loadPins();
    }, 'btn sm');
    const p = el('p', 'assign-note', '고정 배분 패널을 불러오지 못했습니다 ');
    p.append(retry);
    pinHost.replaceChildren(p);
  });
  loadPins();
}

// ---- 리스트 카드 쪽 버튼·토스트(main.js가 renderList 뒤에 매번 부른다) ----
// undoRuns = 되돌릴 run_id 배열(assign_apply 응답, 늦게 만든 것부터) | null(되돌리기 없음). 서버는 그 run이 도시의 마지막
// 미취소 run일 때만 되돌린다(리뷰 I1 — 연타·다른 종류 배분이 그 뒤에 있으면 'stale') — 함께 배분은 골목길 → 메인 순.
let toastState = null; // { cityId, kind, message, undoRuns } | null — 닫거나 도시를 바꾸면 비운다

function setToast(cityId, kind, message, undoRuns) {
  toastState = { cityId, kind, message, undoRuns };
}

function toastBar(dash, onDone) {
  const bar = el('div', 'assign-toast');
  bar.setAttribute('role', 'status');
  bar.append(el('span', null, toastState.message));
  if (toastState.undoRuns?.length) {
    const { kind, undoRuns } = toastState;
    const err = el('span', 'assign-toast-err');
    err.setAttribute('role', 'alert');
    const undoBtn = button('되돌리기', async () => {
      undoBtn.disabled = true; // 연타 막기 — 응답 뒤 재렌더 전까지 옛 버튼이 살아 있다
      err.textContent = '';
      const left = [...undoRuns];
      let restored = 0;
      let skipped = 0;
      let gone = 0;
      try {
        while (left.length) {
          const r = await call('assign_undo', { city_id: dash.city_id, run_id: left[0] }, { key: 'assign_undo' });
          left.shift();
          restored += r.restored;
          skipped += r.skipped ?? 0;
          gone += r.unassigned_deleted ?? 0;
        }
        setToast(dash.city_id, kind, `${restored}개 되돌렸습니다${skipped ? ` · ${skipped}개는 건너뜀` : ''}${undoGoneText(gone)}`, null);
        onDone();
      } catch (e) {
        const msg = apiErrorText(e, {
          forbidden: '권한이 없습니다',
          stale: '다른 배분이 그 뒤에 있어 되돌릴 수 없습니다',
        });
        if (left.length < undoRuns.length) { // 일부는 되돌렸다 — 남은 run만 들고 다시 그린다
          setToast(dash.city_id, kind, `${restored}개 되돌렸습니다 · 나머지 실패: ${msg}`, e.code === 'stale' ? null : left);
          onDone();
          return;
        }
        err.textContent = ' ' + msg;
        if (e.code !== 'stale') undoBtn.disabled = false; // stale은 다시 눌러도 같다
      }
    }, 'btn sm');
    bar.append(document.createTextNode(' · '), undoBtn, err);
  }
  // 닫기는 순수 화면 동작(서버 상태를 바꾸지 않음) — onDone()으로 대시보드를 다시 불러올 필요 없이
  // 이 바를 바로 지운다(되돌리기는 실제로 배정을 바꾸니 onDone()이 맞다, 위).
  bar.append(button('닫기', () => {
    toastState = null;
    bar.remove();
  }, 'btn sm'));
  return bar;
}

/** listTarget에 renderList(list.js)를 부른 바로 뒤 호출. 20차: 표마다가 아니라 메인도로 현황 카드 위(두 표 위) 한 줄 —
 * 관리자면 [구역 자동 배분](기본 대상 = 두 종류 다 미배정 진행예정이 있으면 함께, 아니면 있는 쪽), 토스트가 있으면(그 도시일 때만)
 * 같은 줄에. list.js render의 decorate로 불린다(필터 재렌더 포함). */
export function mountAssignBar(listTarget, dash, { onDone }) {
  if (toastState && toastState.cityId !== dash.city_id) toastState = null;
  const parts = assignBarParts(dash.me, !!listTarget.querySelector('.card.list-kind'), toastState != null);
  // 26차: [저장 폴더 선택] 줄(list.js가 표 위에 먼저 그린다)에 붙인다 — 배분 버튼은 맨 앞(바로 옆), 토스트는 끝.
  let bar = listTarget.querySelector('.assign-bar');
  if (!bar) {
    if (parts.length === 0) return;
    bar = el('div', 'assign-bar');
    listTarget.querySelector('.card.list-kind, .card.list-main-empty')?.before(bar);
  }
  // 48차: [계획 보기](주차별·일일 계획) — [구역 자동 배분] 바로 옆, 그 도시에 미취소 배분이 있을 때
  if ((parts.includes('assign') || parts.includes('plan')) && hasAnyRun(dash)) bar.prepend(button('계획 보기', () => openPlanDialog(dash), 'btn')); // 172차: 열람자도
  if (parts.includes('assign')) bar.prepend(button('구역 자동 배분', () => openAssignDialog(dash, onDone, defaultAssignKind(dash.boundaries)), 'btn primary')); // 46차: 현황 표 구역의 주 액션(관리자)
  if (parts.includes('toast')) bar.append(toastBar(dash, onDone));
}

/** 26차 표 위 한 줄에 assign.js가 더하는 것 — 'assign'(관리자, 바운더리 표가 있을 때)·'toast'(배분 직후). [저장 폴더 선택]은
 * list.js가 누구에게나 먼저 그려 둔다(조사자 = 저장 폴더만, 관리자 = 둘 다 나란히). */
export function assignBarParts(me, hasList, hasToast) {
  if (!hasList) return [];
  const parts = me?.is_admin ? ['assign'] : me?.is_viewer ? ['plan'] : []; // 172차 열람자 = [계획 보기]만
  if (hasToast) parts.push('toast');
  return parts;
}

/** [구역 자동 배분]의 기본 종류 — 미배정 진행예정이 있는 쪽(골목길 먼저; 둘 다면 openAssignDialog가 함께로), 없으면 바운더리가 있는 쪽. */
export function defaultAssignKind(boundaries) {
  const has = (k, open) => boundaries.some((b) => (b.kind ?? 'alley') === k && (!open || (b.status === '진행예정' && !b.assignee)));
  if (has('alley', true)) return 'alley';
  if (has('main', true) || (has('main', false) && !has('alley', false))) return 'main'; // 리뷰 M2: 메인 바운더리가 있을 때만
  return 'alley';
}
