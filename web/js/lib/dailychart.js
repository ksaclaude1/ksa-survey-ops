// 65차 일일 조사 연장 그래프 — 순수 함수(DOM 없음). 그리기는 ui/dailychart.js.
// x = 조사기간 모든 날(기간이 없으면 오늘까지 30일), y = 그날 조사자 합(daily_totals.done_m — 나눈 줄은 3구분 합, 옛 줄은 done_m).
import { shiftDay } from './days.js';
import { isOffDay, holidayNote } from './holidays.js';
import { km, mmdd } from './format.js';

export const MAX_DAYS = 366; // 서버 daily_totals 상한과 같다
export const NO_PERIOD_DAYS = 30;

/** {period_from, period_to}(도시 또는 unionPeriod) → 그릴 범위. 366일보다 길면 끝에서 366일. */
export function chartRange({ period_from, period_to }, today) {
  if (!period_from || !period_to || period_from > period_to) return { from: shiftDay(today, 1 - NO_PERIOD_DAYS), to: today, period: false };
  const min = shiftDay(period_to, 1 - MAX_DAYS);
  return { from: period_from < min ? min : period_from, to: period_to, period: true };
}

/** [전체] 탭: 기간이 있는 도시들의 가장 이른 시작 ~ 가장 늦은 끝. 하나도 없으면 둘 다 null. */
export function unionPeriod(rows) {
  let period_from = null;
  let period_to = null;
  for (const r of rows) {
    if (!r.period_from || !r.period_to) continue;
    if (!period_from || r.period_from < period_from) period_from = r.period_from;
    if (!period_to || r.period_to > period_to) period_to = r.period_to;
  }
  return { period_from, period_to };
}

/** 70차: daily_totals 응답 → {days, end_cities}. 65차 서버(배열)도 읽는다 — 웹을 먼저 배포해도 된다.
 * end_cities = '완료일 기준'(그래프 범위에 daily_done이 없어 완료 바운더리 연장을 완료일에 센) 도시 이름. */
export function totalsOf(res) {
  return Array.isArray(res) ? { days: res, end_cities: [] } : { days: res?.days ?? [], end_cities: res?.end_cities ?? [] };
}

/** 70차: 그래프 머리 한 줄 — 도시 탭은 '완료일 기준', [전체]는 '완료일 기준 n곳'(이름은 title). 없으면 null. */
export function endLabel(endCities, all) {
  if (!endCities.length) return null;
  return { text: all ? `완료일 기준 ${endCities.length}곳` : '완료일 기준', title: `${endCities.join(' · ')} — 일일 기록이 없어 바운더리 완료일에 연장을 셉니다` };
}

/** 날마다 한 점: m = 그날 합(미래는 null), main/rk4/alley = 나눈 줄 합, other_m = 구분 없는 몫, off·note = 휴무, today, future.
 * 71차: plan_m = 그날 계획(m) — plans(plan_get [{day, plan_m}])를 주면 모든 날(미래도) 0 이상, 안 주면 null. */
export function chartSeries({ from, to, today, holidays, totals, plans = null }) {
  const by = new Map(totals.map((t) => [t.day, t]));
  const pm = plans && new Map(plans.map((p) => [p.day, p]));
  const out = [];
  for (let day = from; day <= to; day = shiftDay(day, 1)) {
    const t = by.get(day);
    const future = day > today;
    const parts = t ? (t.main_m ?? 0) + (t.rk4_m ?? 0) + (t.alley_m ?? 0) : 0; // 80차: 나뉘지 않은 옛 줄(null)은 전부 구분 없음(전엔 NaN)
    out.push({
      day, future, today: day === today,
      m: future ? null : (t?.done_m ?? 0),
      main_m: t?.main_m ?? 0, rk4_m: t?.rk4_m ?? 0, alley_m: t?.alley_m ?? 0,
      other_m: t ? Math.max(0, t.done_m - parts) : 0,
      off: isOffDay(day, holidays), note: holidayNote(day, holidays),
      plan_m: pm ? (pm.get(day)?.plan_m ?? 0) : null,
      // 80차: 메인도로·골목길 몫(N1 누적 계획표로 올린 계획만 — 나누지 않은 계획이면 null)
      plan_main_m: pm?.get(day)?.main_m ?? null,
      plan_alley_m: pm?.get(day)?.alley_m ?? null,
    });
  }
  return out;
}

/** 목표 일 평균(m) = 총 연장 ÷ 기간 근무일. 조사기간이 없거나 총 연장·근무일이 0이면 null(선 안 그림). */
export function targetPerDay(total_m, series, hasPeriod) {
  const work = series.filter((p) => !p.off).length;
  return hasPeriod && total_m > 0 && work > 0 ? total_m / work : null;
}

/** 71차: 계획이 그래프 범위 안에 하루라도 있나(없으면 '계획표가 없습니다'). */
export const hasPlan = (series) => series.some((p) => p.plan_m > 0);

/** 71차: 두 그래프 같은 y — 실제·계획·목표선 중 가장 큰 값(km). */
export function chartMax(series, target_m = null) {
  return Math.max(0, ...series.map((p) => Math.max(p.m ?? 0, p.plan_m ?? 0)), target_m ?? 0) / 1000;
}

/** 71차: 계획 그래프 툴팁 — "11/12 · 계획 3.20 km" + 휴무. */
export function planTip(p) {
  return `${mmdd(p.day)} · 계획 ${km(p.plan_m ?? 0)} km${p.off ? (p.note ? ` · 휴무 ${p.note}` : ' · 휴무') : ''}`;
}

/** y 눈금(km) — 0부터 1·2·5×10ⁿ 간격(최대/4 이상 가장 작은 것)으로 최대를 덮는다. */
export function yTicks(max) {
  if (!(max > 0)) return [0, 1];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw - 1e-12);
  const dec = Math.max(0, -Math.floor(Math.log10(step)));
  const n = Math.ceil(max / step - 1e-9);
  return Array.from({ length: n + 1 }, (_, i) => Number((i * step).toFixed(dec)));
}

/** 날짜 글자 솎기 — n칸을 plot 폭 px에 그릴 때 몇 칸마다 하나(글자 하나 ≈ 40px). */
export function labelStep(n, width, px = 40) {
  return Math.max(1, Math.ceil(n / Math.max(1, Math.floor(width / px))));
}

/** 툴팁 한 줄 — "11/09 · 4.34 km (메인 0.38 · RK4 1.77 · 골목 2.19)" + 휴무. */
export function tipText(p) {
  let s = `${mmdd(p.day)} · `;
  if (p.future) s += '예정';
  else {
    s += `${km(p.m)} km`;
    const parts = p.main_m + p.rk4_m + p.alley_m;
    const other = p.other_m >= 5 ? p.other_m : 0; // 0.01 km 밑 자투리는 안 적는다
    if (parts > 0) s += ` (메인 ${km(p.main_m)} · RK4 ${km(p.rk4_m)} · 골목 ${km(p.alley_m)}${other ? ` · 구분 없음 ${km(other)}` : ''})`;
    else if (other) s += ' (구분 없음)';
  }
  if (p.off) s += p.note ? ` · 휴무 ${p.note}` : ' · 휴무';
  return s;
}


/**
 * 80차(사용자 "메인도로 계획과 골목길 계획을 다른 색으로 선그래프로 … 일일조사현황은 막대그래프로 … 같은 그래프 안에", 누적 계획 · 누적 조사):
 * 날마다 누적(m) — plan.main/alley(나눈 계획일 때) · plan.total · done.main(메인 + RK4 — 164차) / done.alley(골목) / done.other(구분 없음).
 * 조사 누적은 오늘까지만(미래 null). split = 계획이 메인·골목으로 나뉘어 있나(하루라도). → {points, split}
 */
export function cumulativeSeries(series, alleyDone = null, mainDone = null) {
  const split = series.some((p) => p.plan_main_m != null);
  let pt = 0, pmn = 0, pal = 0, dm = 0, da = 0, dot = 0;
  // 84차(사용자 "골목길 연장은 골목길 바운더리 완료 되면 그만큼 막대그래프가 올라 가야돼"): alleyDone = 골목 바운더리
  // [{end_date, length_m}](완료만) — 주면 골목 몫 = 완료일까지 끝난 바운더리 연장 합(그래프 첫날 전에 끝난 것은 첫날에 이미 들어간다).
  // 164차(사용자 11-27 「rk4가 완료처리되면 그래프에서는 메인도로 연장으로 올라가야 돼」): 완료 골목 바운더리의 RK4 몫(rk4_m)은
  // 메인 막대로(dr), 나머지만 골목 막대로. 일일 실적으로 셀 때(alleyDone 없음)도 RK4는 메인 몫.
  let dr = 0;
  const byDay = alleyDone && new Map();
  const rk4By = new Map();
  if (byDay) {
    for (const b of alleyDone) {
      if (!b.end_date) continue;
      const len = b.length_m ?? 0;
      const r = Math.max(0, Math.min(b.rk4_m ?? 0, len));
      byDay.set(b.end_date, (byDay.get(b.end_date) ?? 0) + len - r);
      rk4By.set(b.end_date, (rk4By.get(b.end_date) ?? 0) + r);
    }
  }
  if (byDay && series.length) {
    for (const [d, m] of byDay) if (d < series[0].day) da += m;
    for (const [d, m] of rk4By) if (d < series[0].day) dr += m;
  }
  // 89차(사용자 "메인도로 조사DB 기반으로 적용하다가 바운더리 완료 처리되면 남은 연장 한번에 적용되게"): mainDone = 메인 바운더리
  // [{end_date, length_m}](완료만). 메인 막대 = max(조사DB 일일 실적 누적, 완료일까지 끝난 메인 바운더리 연장 합) — 바운더리별 실적 몫은
  // 없어서(일일 실적은 조사자 주행거리) 남은 연장 = 완료 합이 실적 누적을 넘는 만큼으로 본다. 막대는 내려가지 않는다.
  const mainBy = mainDone && new Map();
  let mc = 0;
  if (mainBy) for (const b of mainDone) if (b.end_date) mainBy.set(b.end_date, (mainBy.get(b.end_date) ?? 0) + (b.length_m ?? 0));
  if (mainBy && series.length) for (const [d, m] of mainBy) if (d < series[0].day) mc += m;
  const points = series.map((p) => {
    pt += p.plan_m ?? 0;
    pmn += p.plan_main_m ?? 0;
    pal += p.plan_alley_m ?? 0;
    if (!p.future) {
      dm += p.main_m;
      if (mainBy) mc += mainBy.get(p.day) ?? 0;
      da += byDay ? (byDay.get(p.day) ?? 0) : p.alley_m;
      dr += byDay ? (rk4By.get(p.day) ?? 0) : p.rk4_m;
      dot += byDay ? 0 : p.other_m; // 골목을 완료 기준으로 세면 구분 없는 GPS 몫은 더하지 않는다(겹쳐 셈)
    }
    return {
      plan: { total: pt, main: pmn, alley: pal },
      done: p.future ? null : { main: Math.max(dm, mc) + dr, alley: da, other: dot, total: Math.max(dm, mc) + dr + da + dot },
    };
  });
  return { points, split };
}

/**
 * 83차(사용자 "그래프 y축을 백분율로 해줘. 일일조사는 각각 누적으로 막대그래프가 올라가니까"): 100% = 계획표 마지막 누적.
 * 나눈 계획이면 메인도로·골목길 각자(선 둘 다 0 → 100%, 막대도 각자 몫 — 메인 조사 ÷ 메인 계획, 골목(RK4 포함) ÷ 골목 계획),
 * 나누지 않은 계획이면 합 하나(조사 = 구분 없음까지 합). 기준이 0인 몫은 null(그리지 않음).
 * → {points:[{plan:{main,alley,total}, done:{main,alley,total}|null}](%), base:{main,alley,total}(m)}
 */
export function cumulativePct({ points, split }) {
  const last = points[points.length - 1]?.plan ?? { main: 0, alley: 0, total: 0 };
  const base = split ? { main: last.main, alley: last.alley, total: 0 } : { main: 0, alley: 0, total: last.total };
  const pct = (v, b) => (b > 0 ? (v / b) * 100 : null);
  return {
    base,
    points: points.map((c) => ({
      plan: { main: pct(c.plan.main, base.main), alley: pct(c.plan.alley, base.alley), total: pct(c.plan.total, base.total) },
      done: c.done && { main: pct(c.done.main, base.main), alley: pct(c.done.alley, base.alley), total: pct(c.done.total, base.total) },
    })),
  };
}

/** 84차(사용자 "그래프 y축 10%단위로"): 0부터 10%마다, 최대를 덮는 데까지. */
export function pctTicks(max) {
  const n = Math.max(1, Math.ceil(max / 10 - 1e-9));
  return Array.from({ length: n + 1 }, (_, i) => i * 10);
}

/** 83차: % 그래프 y 최대 — 100(계획 끝)과 앞선 조사 막대 중 큰 값. */
export function pctMax(pc) {
  const vals = pc.points.flatMap((c) => [c.plan.main, c.plan.alley, c.plan.total, c.done?.main, c.done?.alley, c.done?.total]);
  return Math.max(100, ...vals.filter((v) => v != null));
}

const pk = (v, m) => `${v == null ? '–' : `${Math.round(v * 10) / 10}%`} (${km(m)} km)`;
/** 83차 툴팁 — "11/20 · 계획 메인 15.4% (500.00 km) · 골목 18.1% (2,975.00 km) · 조사 메인 … · 골목 …" (+ 휴무). 미래는 계획만. */
export function cumulativeTip(p, c, pc, split, alleyByDone = false) {
  let s = `${mmdd(p.day)} · 계획 `;
  s += split ? `메인 ${pk(pc.plan.main, c.plan.main)} · 골목 ${pk(pc.plan.alley, c.plan.alley)}` : pk(pc.plan.total, c.plan.total);
  if (c.done) {
    s += ' · 조사 ';
    s += split ? `메인 ${pk(pc.done.main, c.done.main)} · 골목 ${pk(pc.done.alley, c.done.alley)}${alleyByDone ? '(완료 바운더리)' : ''}` : pk(pc.done.total, c.done.total);
    if (split && c.done.other >= 5) s += ` · 구분 없음 ${km(c.done.other)} km`;
  }
  if (p.off) s += p.note ? ` · 휴무 ${p.note}` : ' · 휴무';
  return s;
}
