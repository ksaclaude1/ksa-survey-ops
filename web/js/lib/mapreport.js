// 168차 [보고서] 지도(주간 보고 PPT 「DMP_Survey Weekly」 캡처용) — 색·문구·연장 규칙(순수).
// 메인 = 메인 등급 링크 + 완료된 RK4(바운더리 안 RK4도 메인으로). 색은 PPT 그림에서 뽑은 값: 메인 = 완료 링크 빨강·미완료 링크 파랑·메쉬 연두(반투명), 골목 = PPT 범례(Completed 초록 · In Progress 주황(12-06 사용자: Next Week 대신) · Planned 회색).
import { statusAsOf } from './mapdaily.js';
import { rk4SurveyOf, cityDoneOf } from './format.js';

export const REPORT = {
  linkDone: '#EC0000',
  linkTodo: '#070FBE',
  mesh: '#B4F020',
  meshEdge: '#96DF2B',
  alley: { done: '#33A02C', doing: '#FF7F00', planned: '#BFBCAF' },
  alleyEdge: '#96DF2B',
  legendTitle: '#0070C0',
};

export const REPORT_LEGEND = {
  main: [['line', REPORT.linkDone, 'Completed'], ['line', REPORT.linkTodo, 'Not Completed'], ['mesh', REPORT.mesh, 'Mesh']],
  alley: [['box', REPORT.alley.done, 'Completed'], ['box', REPORT.alley.doing, 'In Progress'], ['box', REPORT.alley.planned, 'Planned']],
};

/** 바운더리 모양(엔진 style) — 그 탭에서 안 그리면 null. st = done|doing|planned(그날 기준). */
export function reportStyle(tab, kind, st) {
  if (tab === 'main') return kind === 'main' ? { color: REPORT.mesh, stroke: REPORT.meshEdge, width: 1, fill: 0.45, dash: null } : null;
  if (kind === 'main') return null;
  return { color: REPORT.alley[st] ?? REPORT.alley.planned, stroke: REPORT.alleyEdge, width: 1, fill: 1, dash: null };
}

/** 1902 → '1,902', 2979.66 → '2,979.7' (PPT처럼 소수 한 자리까지) */
export const reportKm = (km) => km.toLocaleString('en-US', { maximumFractionDigits: 1 });

export function reportTitle(tab, km) {
  const v = km == null ? '…' : reportKm(km);
  return tab === 'main' ? `Main Road – ${v}km completed.` : `Residential Roads – ${v}km completed.`;
}

/** 메인도로 = 대시보드 「조사 완료 · 메인도로」(cityDoneOf, 그날 기준 상태) + 그날까지 완료된 골목의 RK4(골목길 제목에서 뺀 몫).
 * 12-06 사용자: 지도 링크 길이로 세던 것이 대시보드와 안 맞음 → 「메인도로 + RK4」. 메인 + 골목 = 대시보드 조사 완료 합.
 * ponytail: 지난 날짜의 미완료 메인은 지금 done_m을 쓴다(그날 값은 따로 안 남는다). */
export function mainDoneKm(boundaries, day, today) {
  let m = 0;
  for (const b of boundaries) {
    const st = statusAsOf(b, day, today);
    if (b.kind === 'main') m += cityDoneOf({ ...b, status: st });
    else if (st === '완료') m += rk4SurveyOf(b);
  }
  return m / 1000;
}

/** 점(x, y)이 폴리곤(rings, 짝홀 — 구멍 포함) 안인가. */
function inRings(x, y, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** 12-09(사용자 「ZD_002·010·015는 완료인데 위클리 메인도로엔 미완료」 — 지난 날짜로 사람 완료하면 계산이 그날을 다시 안 돌아
 * 센 링크가 0): 그날 기준 완료된 골목 바운더리 안 RK4 링크(가운데 점이 폴리곤 안)의 지도 번호. 제목 km(mainDoneKm)처럼 상태를 따른다.
 * data = packLinks(roadK·ends·bbox). ponytail: 가운데 점 하나로 판정 — 엔진은 길이 2/3, 그림용이라 이걸로. */
export function doneRk4Links(data, boundaries, day, today, rk4 = 4) {
  const rk = [];
  for (let i = 0; i < data.n; i++) if (data.roadK[i] === rk4) rk.push(i);
  const out = [];
  for (const b of boundaries) {
    if (b.kind === 'main' || !b.polygon?.length || statusAsOf(b, day, today) !== '완료') continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const ring of b.polygon) for (const [x, y] of ring) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const { ends } = data;
    for (const i of rk) {
      const x = (ends[i * 4] + ends[i * 4 + 2]) / 2;
      const y = (ends[i * 4 + 1] + ends[i * 4 + 3]) / 2;
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && inRings(x, y, b.polygon)) out.push(i);
    }
  }
  return out;
}

/** 골목길 = 그날 기준 완료 바운더리 연장 합(km) — RK4는 빼고(메인도로 쪽에 든다). */
export function alleyDoneKm(boundaries, day, today) {
  let m = 0;
  for (const b of boundaries) if (b.kind !== 'main' && statusAsOf(b, day, today) === '완료') m += Math.max(0, (b.length_m ?? 0) - rk4SurveyOf(b));
  return m / 1000;
}
