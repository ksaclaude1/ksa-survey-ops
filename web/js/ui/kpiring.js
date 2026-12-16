// 61차(사용자 "조사 진행률 다이어그램으로 직관적으로 … 총연장이랑 진행률만"): KPI = 진행률 고리 하나 + 완료/총 연장 + 메인도로·RK4·골목길
// 줄(완료/총) + 상태 비율 막대. 도시와 [전체]가 같이 쓴다 — 60차 지도 중심 화면이 그대로 다시 붙일 수 있게 이 모듈 하나에 둔다.
// 숫자는 46·49·51·56차 규칙 그대로(combinedKpi·overviewTotals·kpiSplit — 부르는 쪽이 넘긴다).
import { km, pct, splitKm } from '../lib/format.js';
import { el, reducedMotion } from './dom.js';

const R = 52; // viewBox 120 안 반지름(선 굵기 12)

/** 고리 둘레와 채울 길이 — p = 0..100(밖은 자름, NaN은 0). offset = 안 채운 길이(stroke-dashoffset). */
export function ringDash(p, r = R) {
  const c = 2 * Math.PI * r;
  const v = Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 0;
  return { c, offset: c * (1 - v / 100) };
}

/** 상태별 바운더리 수 — 모르는 상태는 진행예정(지도 색 규칙과 같다). */
export function statusCounts(boundaries) {
  const n = { 완료: 0, 진행중: 0, 진행예정: 0 };
  for (const b of boundaries) n[b.status in n ? b.status : '진행예정']++;
  return n;
}

const STATUS_KEYS = [['완료', 'done'], ['진행중', 'doing'], ['진행예정', 'planned']];

/**
 * 60차 Amendment 2(사용자 "진행률 바 프로그레스는 빼주고 다이어그램에 색으로 표시 해줘. 완료, 진행중, 진행예정"): 상태마다 연장(m).
 * 바운더리 하나 = 제 상태 칸에 연장 전부(완료 바운더리는 연장 전부 — kpiSplit·kpi와 같은 규칙), 모르는 상태 = 진행예정.
 * 고리 조각 = 이 연장들의 비율(합 100 %). 가운데 % = 진행률(완료 연장 / 총 연장)이라 초록 조각과 같지 않을 수 있다(진행중 바운더리의 끝난 부분).
 */
export function statusLengths(boundaries) {
  const m = { 완료: 0, 진행중: 0, 진행예정: 0 };
  for (const b of boundaries) m[b.status in m ? b.status : '진행예정'] += Math.max(0, Number(b.length_m) || 0);
  return m;
}

/** 고리 조각 [{key, cls, from, len}] — 둘레 c 위 시작·길이. 연장이 모두 0이면 개수(counts)로 나눈다, 그것도 0이면 빈 고리. gap = 조각 사이 틈. */
export function ringSegments(lengths, counts, c = 2 * Math.PI * R, gap = 1.5) {
  const by = Object.values(lengths).some((v) => v > 0) ? lengths : counts ?? {};
  const sum = STATUS_KEYS.reduce((a, [k]) => a + (by[k] ?? 0), 0);
  if (!(sum > 0)) return [];
  const parts = STATUS_KEYS.filter(([k]) => (by[k] ?? 0) > 0);
  const out = [];
  let from = 0;
  for (const [k, cls] of parts) {
    const len = (by[k] / sum) * c;
    out.push({ key: k, cls, from, len, draw: parts.length > 1 ? Math.max(0.5, len - gap) : len });
    from += len;
  }
  return out;
}

/** 고리 옆 작은 범례 — 상태마다 사각 칩 · 개수(<b>) · 연장 km. 46차 상태 비율 막대는 없앴다(Amendment 2). */
function statusLegend(n, lengths) {
  const wrap = el('div', 'status-share');
  const legend = el('div', 'status-legend');
  for (const [k, cls] of STATUS_KEYS) {
    const row = el('span', `status-pill status-${cls}`, k);
    row.append(el('b', null, String(n[k])));
    if (lengths) row.append(el('small', 'status-km', `${km(lengths[k])} km`));
    legend.append(row);
  }
  wrap.append(legend);
  return wrap;
}

// 46차 A2: 숫자가 새로고침 뒤 바뀌면 옛 값에서 200 ms 동안 따라 바뀐다 — 처음 그릴 땐 그대로(옛 값이 없다).
const lastFigure = new Map(); // `${scope}|${칸 이름}` → 수
const toNum = (t) => Number.parseFloat(t.replace(/,/g, ''));
export function tweenFigures(section, scope) {
  for (const fig of section.querySelectorAll('.ring-center .big, .kpi-fig .val')) {
    const node = fig.firstChild;
    if (node?.nodeType !== 3) continue;
    const key = `${scope}|${fig.previousElementSibling?.textContent}`;
    const final = node.data;
    const to = toNum(final);
    const from = lastFigure.get(key);
    lastFigure.set(key, to);
    if (!Number.isFinite(to) || !Number.isFinite(from) || from === to || reducedMotion()) continue;
    const dec = /\.(\d+)/.exec(final)?.[1].length ?? 0;
    const suffix = final.replace(/^[-\d.,]+/, '');
    const fmt = (v) => `${v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec, useGrouping: final.includes(',') })}${suffix}`;
    const t0 = performance.now();
    node.data = fmt(from);
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 200);
      node.data = k < 1 ? fmt(from + (to - from) * (1 - (1 - k) ** 3)) : final;
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

const RK4_PENDING = '계산 전 — 다음 계산 뒤 나옵니다';
const RK4_NONE_TIP = '도로망이 없어 RK4를 나눌 수 없습니다';
export const rk4MissingTip = (n) => `${n}개 바운더리는 RK4를 아직 못 나눴습니다 — [골목길 연장 다시 계산](SUM_LEN 출처는 체크해야 함) 또는 다음 계산 뒤`;
const CITY_TOTAL_TIP = '큰 숫자는 도시 총 연장(시트) 기준이라 세 값의 합과 다를 수 있습니다';
// 56차: SHP 속성의 RK4 + 골목길이 전체 연장과 안 맞는 바운더리 — 값은 SHP 그대로 쓰므로 세 값의 합이 큰 숫자와 다를 수 있다
export const attrOffTip = (n) => `바운더리 SHP 속성에서 RK4 연장 + 골목길 연장이 전체 연장과 맞지 않는 바운더리가 ${n}개 있습니다 — SHP 값을 그대로 써서 세 값의 합이 큰 숫자와 다를 수 있습니다`;

/**
 * 49차 D → 61차: 메인도로 / RK4 / 골목길 줄마다 "완료 / 총"(km 소수 2자리 — 세 글자 합 = 큰 숫자, splitKm) + 가는 막대.
 * split = kpiSplit·kpiSplitOverview 결과. 완료 값은 <b class="kd">, 총 값은 <b class="kt">.
 */
export function kpiSplitRows(split) {
  const list = el('div', 'kpi-split');
  if (split.mode === 'empty') {
    list.append(el('span', 'kpi-part', '구분 없음'));
    return list;
  }
  if (split.cityTotal || split.attrOff > 0) { // 조정자 재판정: 도시 총 연장이어도 바운더리로 나눠 보이되 그렇다고 적는다
    const basis = el('span', 'kpi-part kpi-basis', split.cityTotal ? '바운더리 합 기준' : 'SHP 속성 합 기준');
    basis.title = [split.cityTotal ? CITY_TOTAL_TIP : null, split.attrOff > 0 ? attrOffTip(split.attrOff) : null].filter(Boolean).join(' · ');
    list.append(basis);
  }
  const done = splitKm(split.done);
  const total = splitKm(split.total);
  const rk4Out = split.total.rk4_m == null; // 'none'(도로망 없음) 또는 총 연장 RK4를 하나도 모름
  const partial = split.missing > 0; // 51차: 일부 바운더리 RK4를 아직 못 나눔 — 아는 것만 부분 합
  const why = split.mode === 'none' ? RK4_NONE_TIP : partial ? rk4MissingTip(split.missing) : RK4_PENDING;
  for (const [label, k] of [['메인도로', 'main_m'], ['RK4', 'rk4_m'], [rk4Out || partial ? '골목길(RK4 포함)' : '골목길', 'alley_m']]) {
    const item = el('span', 'kpi-part');
    item.dataset.k = k;
    const vals = el('span', 'kv');
    const out = k === 'rk4_m' && rk4Out;
    if (out) vals.append(el('b', 'kt', split.mode === 'none' ? '—' : RK4_PENDING));
    else vals.append(el('b', 'kd', done[k]), document.createTextNode(' / '), el('b', 'kt', total[k]));
    item.append(el('span', 'k', label), vals);
    if (!out) {
      const t = split.total[k] ?? 0;
      const bar = el('i', 'kbar');
      bar.setAttribute('aria-hidden', 'true');
      const fill = el('i');
      fill.style.width = `${t > 0 ? Math.min(100, ((split.done[k] ?? 0) / t) * 100) : 0}%`;
      bar.append(fill);
      item.append(bar);
    }
    if ((rk4Out || partial) && k !== 'main_m') item.title = why;
    list.append(item);
  }
  return list;
}

/** 119차-2(「RK4는 따로 보여 주기」): RK4 조사 연장 한 줄 — 완료 전에 센 RK4까지(완료 연장·진행률에는 안 들어감). RK4를 못 나누는 곳은 null. */
export function rk4SurveyLine(split) {
  if (split?.rk4_survey_m == null) return null;
  const line = el('div', 'lab kpi-rk4-survey', `RK4 조사 연장 ${km(split.rk4_survey_m)} km`);
  line.title = 'RK4 조사 연장 = 완료 전 바운더리에서 이미 조사한 RK4까지 센 값 — 완료 연장·진행률에는 안 더합니다(완료 바운더리만 셈)';
  return line;
}

function fig(label, m) {
  const f = el('div', 'kpi-fig');
  const val = el('div', 'val', km(m));
  val.append(el('span', 'unit', 'km'));
  f.append(el('div', 'lab', label), val);
  return f;
}

let ringScope = null; // 그 화면(도시·[전체])을 처음 그릴 때 한 번만 고리가 차오른다 — 60초 새로고침엔 안 되풀이

/**
 * KPI 블록. {done_m, total_m, label, split, counts, scope, lines: [노드], className}.
 * 진행률 = done_m / total_m(pct 규칙 — 100% 상한, total 0이면 0.0%).
 */
export function kpiRing({ done_m, total_m, label = '진행률', split, counts, lengths = null, scope, lines = [], className = '' }) {
  const text = pct(done_m, total_m);
  const { c } = ringDash(0);
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 120 120');
  svg.setAttribute('class', 'kpi-ring');
  svg.setAttribute('aria-hidden', 'true');
  const circle = (cls) => {
    const k = document.createElementNS(NS, 'circle');
    for (const [a, v] of [['cx', 60], ['cy', 60], ['r', R], ['class', cls]]) k.setAttribute(a, String(v));
    return k;
  };
  const grow = scope !== ringScope;
  ringScope = scope;
  svg.append(circle('ring-track'));
  // Amendment 2: 고리 = 상태 조각(완료·진행중·진행예정 연장 비율). 가운데엔 % 하나만.
  for (const g of ringSegments(lengths ?? {}, counts, c)) {
    const seg = circle(`ring-seg seg-${g.cls}${grow ? ' grow' : ''}`);
    seg.dataset.status = g.key;
    seg.dataset.len = g.len.toFixed(3);
    seg.setAttribute('stroke-dasharray', `${g.draw.toFixed(2)} ${(c - g.draw).toFixed(2)}`);
    seg.setAttribute('stroke-dashoffset', (-g.from).toFixed(2));
    seg.style.setProperty('--c', c.toFixed(2));
    svg.append(seg);
  }
  const center = el('div', 'ring-center');
  const big = el('div', 'big', text);
  center.append(el('span', 'vh', `${label} `), big); // 고리 안에 보이는 건 %만 — 읽는 사람에겐 무엇의 %인지(화면엔 안 보임)
  const ring = el('div', 'ring-wrap');
  ring.title = label;
  ring.append(svg, center);

  const figs = el('div', 'kpi-figs');
  figs.append(fig('완료', done_m), el('span', 'kpi-slash', '/'), fig('총 연장', total_m));
  const side = el('div', 'kpi-side');
  side.append(figs, kpiSplitRows(split), ...[rk4SurveyLine(split), ...lines].filter(Boolean));
  const main = el('div', 'kpi-main');
  main.append(ring, side);

  const section = el('section', `kpi kpi-ring-block${className ? ` ${className}` : ''}`);
  section.append(main, statusLegend(counts, lengths));
  tweenFigures(section, scope);
  return section;
}
