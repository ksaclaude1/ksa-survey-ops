// 12-17 사용자 「항상 연장 계산은 위클리에 나오는 수치 계산법으로 통일」 · 「오늘 실적은 골목길은 오늘 바운더리 완료연장, 메인도로는 도시별
// 메인도로 연장 계산 방법 따르기」 · RK4는 위클리처럼 메인 쪽 · km 소수 2자리 · 계산 전이면 「전체 계산 미완료」.
// AI가 바운더리를 직접 더하지 않게 코드가 계산한다. 식은 web/js/lib/format.js·mapreport.js와 같다(test/report.test.ts가 웹 함수와 맞춰 본다).
// 기준 문서: docs/domain/연장.md

export type Bnd = {
  bid?: string; kind?: string; status?: string; length_m?: number | null; done_m?: number | null; done_rk4_m?: number | null;
  rk4_length_m?: number | null; rk4_total_m?: number | null; alley_length_m?: number | null; length_src?: string | null;
  assignee?: string | null; assignee_field?: boolean | null; start_date?: string | null; end_date?: string | null;
};
export type DoneRow = { name: string; main_m?: number | null };
export type CityDash = { city_id: number; boundaries: Bnd[]; total_m?: number | null; total_src?: string | null; cities?: { id: number; name: string }[] };

const RANK: Record<string, number> = { 진행예정: 0, 진행중: 1, 완료: 2 };

export function cityDoneOf(b: Bnd): number {
  const len = b.length_m ?? 0;
  if (b.status === '완료') return len;
  if (b.kind !== 'main') return 0;
  const d = Math.min(b.done_m ?? 0, len);
  return b.assignee_field ? Math.min(b.done_rk4_m ?? 0, d) : d;
}
export function rk4Of(b: Bnd): number | null {
  const v = b.rk4_length_m ?? b.rk4_total_m;
  return v == null ? null : Math.min(v, b.length_m ?? 0);
}
export function rk4SurveyOf(b: Bnd): number {
  if (b.kind === 'main') return 0;
  const len = b.length_m ?? 0;
  const counted = Math.max(0, Math.min(b.done_rk4_m ?? 0, len));
  if (b.status !== '완료') return counted;
  if (b.length_src === 'attr' && b.rk4_length_m == null && b.alley_length_m != null) return Math.max(0, len - b.alley_length_m);
  return rk4Of(b) ?? counted;
}
export function statusAsOf(b: Bnd, day: string, today: string): string | undefined {
  if (!day || day >= today || !(String(b.status) in RANK)) return b.status;
  const byDate = b.end_date && b.end_date <= day ? '완료' : b.start_date && b.start_date <= day ? '진행중' : '진행예정';
  return RANK[byDate] < RANK[b.status!] ? byDate : b.status;
}

/** km 소수 2자리(사용자 12-17 「2로 해줘」) */
export const km2 = (m: number) => (Math.round(m / 10) / 100).toFixed(2);

export type CityReport = {
  city: string; day: string; computed: boolean;
  누적: { 메인도로_km: string; 골목길_km: string; 완료_km: string; 총연장_km: string; 진행률: string };
  그날: { 메인도로_km: string; 골목길_km: string; 합계_km: string; 조사자: { 이름: string; 메인도로_km: string; 골목길_km: string; 합계_km: string }[]; 완료_구역: string[] };
};

/** dash = 대시보드 응답, done = 그날 daily_done(도시 메인도로 계산 방법대로 엔진이 센 메인 링크), today = 리야드 오늘. */
export function cityReport(dash: CityDash, day: string, today: string, done: DoneRow[], computed: boolean): CityReport {
  const bs = dash.boundaries ?? [];
  // 누적 = 위클리(mainDoneKm + alleyDoneKm) = 대시보드 완료 연장
  let main = 0, alley = 0, alleyTotal = 0, mainTotal = 0;
  for (const b of bs) {
    const st = statusAsOf(b, day, today);
    if (b.kind === 'main') { main += cityDoneOf({ ...b, status: st }); mainTotal += b.length_m ?? 0; continue; }
    alleyTotal += b.length_m ?? 0;
    if (st === '완료') { const r = rk4SurveyOf(b); main += r; alley += Math.max(0, (b.length_m ?? 0) - r); }
  }
  const total = (dash.total_m ?? alleyTotal) + (dash.total_src === '시트' ? 0 : mainTotal);
  const doneAll = main + alley;
  const pct = total > 0 ? Math.min(100, (doneAll / total) * 100) : 0;
  // 그날: 골목 = 그날 완료된 골목(완료일 = 그날)의 골목 몫, RK4 몫은 메인으로(위클리) · 메인 = daily_done.main_m
  const people = new Map<string, { main: number; alley: number }>();
  const add = (name: string, k: 'main' | 'alley', m: number) => {
    const p = people.get(name) ?? { main: 0, alley: 0 };
    p[k] += m;
    people.set(name, p);
  };
  const doneBids: string[] = [];
  let dMain = 0, dAlley = 0;
  for (const b of bs) {
    if (b.kind === 'main' || b.end_date !== day || statusAsOf(b, day, today) !== '완료') continue;
    const r = rk4SurveyOf(b);
    const a = Math.max(0, (b.length_m ?? 0) - r);
    dMain += r;
    dAlley += a;
    const who = b.assignee || '미배정';
    add(who, 'main', r);
    add(who, 'alley', a);
    if (b.bid) doneBids.push(b.bid);
  }
  for (const d of done) {
    const m = d.main_m ?? 0;
    if (m > 0) { dMain += m; add(d.name, 'main', m); }
  }
  const city = dash.cities?.find((c) => c.id === dash.city_id)?.name ?? String(dash.city_id);
  return {
    city, day, computed,
    누적: { 메인도로_km: km2(main), 골목길_km: km2(alley), 완료_km: km2(doneAll), 총연장_km: km2(total), 진행률: `${pct.toFixed(1)}%` },
    그날: {
      메인도로_km: km2(dMain), 골목길_km: km2(dAlley), 합계_km: km2(dMain + dAlley),
      조사자: [...people].sort(([a], [b]) => a.localeCompare(b)).map(([이름, p]) => ({ 이름, 메인도로_km: km2(p.main), 골목길_km: km2(p.alley), 합계_km: km2(p.main + p.alley) })),
      완료_구역: doneBids.sort(),
    },
  };
}
