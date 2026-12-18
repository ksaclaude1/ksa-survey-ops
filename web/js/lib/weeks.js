// 배분 주차 — 휴무 요일 다음 날에 시작하는 7일 중 휴무 요일(offWeekly, 기본 일·월 = 화~토)을 뺀 날. 순수 함수.
// 43차: 휴무 요일은 관리자 [설정](lib/holidays.js) — 12-18부터 도시마다 [도시 설정]. 12-18(사용자 「일~목으로 — 날짜 별로 5일 나누지 말고」):
// 주는 화요일 고정이 아니라 휴무 요일 다음 날에 끊는다(weekStartDow — 금·토 휴무면 일~목). 날짜는 days.js처럼 'YYYY-MM-DD'(UTC로만 계산).
import { parseUTCDate } from './days.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);

/** 12-18(사용자 「주차를 요일별로 — 일~목으로」): 주 시작 요일 = 휴무 요일 바로 다음 근무 요일(일·월 휴무 → 화, 금·토 휴무 → 일).
 * 휴무 묶음이 여럿이면 가장 긴 묶음 다음(같으면 앞 요일). 휴무 요일이 없으면 일요일. */
export function weekStartDow(offWeekly = [0, 1]) {
  const off = new Set(offWeekly);
  let best = 0;
  let bestRun = 0;
  for (let d = 0; d < 7; d++) {
    if (off.has(d) || !off.has((d + 6) % 7)) continue;
    let run = 0;
    while (run < 7 && off.has((d + 6 - run) % 7)) run++;
    if (run > bestRun) [best, bestRun] = [d, run];
  }
  return best;
}

/** 그 날(ms)이 든 주의 시작 날(ms) — 주 시작 요일 startDow 기준. */
export const weekStartOf = (t, startDow) => t - ((new Date(t).getUTCDay() - startDow + 7) % 7) * DAY_MS;

/**
 * [from, to]를 화요일 시작 주로 끊는다. 주마다 start/end = 그 주(화~월) ∩ [from, to] 중 휴무 요일이 아닌 첫날·끝날.
 * 사람별 근무일 = 그 주 start~end 중 휴무 요일 아닌 날 · 그 사람 from~to(없으면 기간 전체) 안 + exclude_weekdays(0=일…6=토)에 없는 날
 *   + blocked_days('YYYY-MM-DD' 배열 — 메인도로 배분과 겹친 날 등)에 없는 날.
 * 48차: ranges [{from, to}]가 있으면 from~to 대신 그 구간들(합집합) 안의 날만 — 중간에 비는 사람(휴가 등).
 * 76차: days('YYYY-MM-DD' 배열 — 투입 계획표)가 있으면 그 사람 근무일 = 그 날 중 [from, to] 안인 날(ranges·제외 요일은 안 봄 — 계획표가 대신).
 *   12-18(사용자 「조사자 스케줄 넣을 때는 휴무 적용이 안돼」): 계획표 날이어도 도시 휴무(휴무 요일 · blocked_days의 지정 휴무일)면 쉰다.
 * 총 근무일 0인 주는 빼고 week = 1부터 다시 번호. from > to면 []. 날짜가 틀리면 Error('bad_date'), 같은 이름이 두 번이면
 * Error('dup_person') (perPerson이 이름 키라 조용히 합쳐지지 않게).
 * @returns [{week, start, end, perPerson: {name: days}, dates: {name: ['YYYY-MM-DD']}, totalDays}] — dates = 그 사람 그 주 근무일(48차 일일 계획)
 */
export function planWeeks(from, to, people, offWeekly = [0, 1]) {
  if (new Set(people.map((p) => p.name)).size !== people.length) throw new Error('dup_person');
  const a = parseUTCDate(from);
  const b = parseUTCDate(to);
  const ps = people.map((p) => ({
    name: p.name,
    rs: (p.ranges ?? [{ from: p.from, to: p.to }]).map((r) => [r.from ? Math.max(a, parseUTCDate(r.from)) : a, r.to ? Math.min(b, parseUTCDate(r.to)) : b]),
    ex: new Set(p.exclude_weekdays ?? []),
    blocked: new Set((p.blocked_days ?? []).map(parseUTCDate)),
    days: p.days ? new Set(p.days.map(parseUTCDate)) : null,
  }));
  const off = new Set(offWeekly);
  const work = (t) => !off.has(new Date(t).getUTCDay());
  const weeks = [];
  // 기간 첫날이 든 주의 시작 날(주 시작 요일 = 휴무 다음 날 — 일·월 휴무면 화, 금·토 휴무면 일. 휴무 날이면 지난 주 — 잘려서 비고 빠진다)
  const sd = weekStartDow(offWeekly);
  for (let tue = weekStartOf(a, sd); tue <= b; tue += 7 * DAY_MS) {
    const s0 = Math.max(tue, a);
    const e0 = Math.min(tue + 6 * DAY_MS, b);
    let s = s0;
    let e = e0;
    while (s <= e && !work(s)) s += DAY_MS;
    while (e >= s && !work(e)) e -= DAY_MS;
    const perPerson = {};
    const dates = {};
    let totalDays = 0;
    let lo = s <= e ? s : Infinity;
    let hi = s <= e ? e : -Infinity;
    for (const p of ps) {
      const ds = [];
      for (let t = s0; t <= e0; t += DAY_MS) {
        const ok = p.days ? p.days.has(t) && work(t) && !p.blocked.has(t) : t >= s && t <= e && p.rs.some(([x, y]) => t >= x && t <= y) && work(t) && !p.ex.has(new Date(t).getUTCDay()) && !p.blocked.has(t);
        if (!ok) continue;
        ds.push(iso(t));
        lo = Math.min(lo, t);
        hi = Math.max(hi, t);
      }
      perPerson[p.name] = ds.length;
      dates[p.name] = ds;
      totalDays += ds.length;
    }
    if (totalDays > 0) weeks.push({ week: weeks.length + 1, start: iso(lo), end: iso(hi), perPerson, dates, totalDays });
  }
  return weeks;
}
