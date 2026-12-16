// 65차(사용자 "전체 연장 오른쪽에 그래프를 넣어서 x축은 조사기간 일일 별로 y축은 일일조사연장 km 으로"): 일일 조사 연장 막대 그래프.
// 혼자 서는 부품 — 60차 지도 중심 화면이 그대로 다시 붙인다. renderDailyChart = 그리기만(인라인 SVG, 차트 라이브러리 없음),
// mountDailyChart = 첫 그리기 뒤에 daily_totals를 받아 그린다(도시·범위마다 캐시, last_run이 바뀌면 다시 받음).
// 강조색 하나(막대 남색) · 머리카락 격자 · 같은 폭 숫자 눈금 · 휴무 칸 음영 · 오늘 칸 표시 · 점선 = 목표 일 평균.
import { chartRange, chartSeries, targetPerDay, yTicks, labelStep, tipText, totalsOf, endLabel, hasPlan, chartMax, planTip, cumulativeSeries, cumulativePct, pctMax, pctTicks, cumulativeTip } from '../lib/dailychart.js';
import { km, mmdd } from '../lib/format.js';
import { call } from '../api.js';
import { el, button } from './dom.js';
import { apiErrorText } from './errors.js';

const NS = 'http://www.w3.org/2000/svg';
const H0 = 140; // SVG 높이(px) — 71차: 계획 그래프와 둘이면 opts.h(작게)
const PAD = { l: 32, r: 8, t: 14, b: 18 };

function svgEl(tag, attrs, text) {
  const n = document.createElementNS(NS, tag);
  for (const k in attrs) n.setAttribute(k, String(attrs[k]));
  if (text != null) n.textContent = text;
  return n;
}

/**
 * target 안에 그래프를 그린다. data = {series(chartSeries), target_m(목표 일 평균 m 또는 null)}.
 * opts.onPick(day) = 막대를 누르면(미래 날 빼고). target 폭(clientWidth)에 맞춰 그린다.
 * 71차 opts: plan(막대 = plan_m, 미래 날도 · 툴팁 planTip) · max(두 그래프 같은 y, km) · h(높이) · onHover(i | -1, 다른 그래프 칸 맞추기).
 * 돌려주는 값 = {mark(i), hide()} — 다른 그래프가 같은 날 칸을 칠한다(툴팁 없이).
 */
export function renderDailyChart(target, { series, target_m }, opts = {}) {
  const H = opts.h ?? H0;
  const W = Math.max(200, target.clientWidth || 480);
  const pw = W - PAD.l - PAD.r;
  const ph = H - PAD.t - PAD.b;
  const val = opts.plan ? (p) => p.plan_m : (p) => p.m;
  const max = opts.max ?? chartMax(series, target_m);
  const ticks = yTicks(max);
  const top = ticks[ticks.length - 1];
  const y = (kmv) => PAD.t + ph - (kmv / top) * ph;
  const cw = pw / Math.max(1, series.length);
  const bw = Math.max(1, Math.min(24, cw * 0.66));
  const x = (i) => PAD.l + i * cw;

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'dc-svg', tabindex: 0, role: 'group', 'data-days': series.length });
  const last = series.filter((p) => !p.future && p.m > 0);
  if (opts.plan) svg.classList.add('dc-plan');
  svg.setAttribute('aria-label', opts.plan ? `계획 그래프 ${series.length ? `${mmdd(series[0].day)} ~ ${mmdd(series[series.length - 1].day)}` : ''} · 계획한 날 ${series.filter((p) => p.plan_m > 0).length}일 · 화살표로 날짜 이동` : `일일 조사 완료 그래프 ${series.length ? `${mmdd(series[0].day)} ~ ${mmdd(series[series.length - 1].day)}` : ''} · 조사한 날 ${last.length}일 · 화살표로 날짜 이동`);

  series.forEach((p, i) => {
    if (p.off) svg.append(svgEl('rect', { class: 'dc-off', x: x(i), y: PAD.t, width: cw, height: ph }));
    if (p.today) svg.append(svgEl('rect', { class: 'dc-today', x: x(i), y: PAD.t, width: cw, height: ph }));
  });
  for (const t of ticks) {
    svg.append(svgEl('line', { class: 'dc-grid', x1: PAD.l, x2: W - PAD.r, y1: y(t), y2: y(t) }));
    svg.append(svgEl('text', { class: 'dc-y', x: PAD.l - 6, y: y(t) + 4 }, String(t)));
  }
  const bars = svgEl('g', { class: 'dc-bars' });
  series.forEach((p, i) => {
    const v = val(p);
    if (!(v > 0)) return;
    const h = Math.max(1, ph - (y(v / 1000) - PAD.t));
    bars.append(svgEl('rect', { class: opts.plan ? 'dc-pbar' : 'dc-bar', x: x(i) + (cw - bw) / 2, y: PAD.t + ph - h, width: bw, height: h, rx: 1, 'data-day': p.day }));
  });
  svg.append(bars);
  if (target_m != null) {
    const ty = y(target_m / 1000);
    svg.append(svgEl('line', { class: 'dc-target', x1: PAD.l, x2: W - PAD.r, y1: ty, y2: ty }));
    svg.append(svgEl('text', { class: 'dc-target-lab', x: W - PAD.r, y: ty - 4 }, `목표 일 평균 ${km(target_m)} km`));
  }
  // 날짜 글자는 솎아서(labelStep) — 오늘은 늘 적고, 오늘과 겹칠 이웃 글자는 뺀다
  const step = labelStep(series.length, pw);
  const ti = series.findIndex((p) => p.today);
  series.forEach((p, i) => {
    if (!p.today && (i % step || (ti >= 0 && Math.abs(i - ti) * cw < 40))) return;
    svg.append(svgEl('text', { class: p.today ? 'dc-x on' : 'dc-x', x: x(i) + cw / 2, y: H - 4 }, mmdd(p.day)));
  });

  // 툴팁·누르기 — 칸 전체(높이 다)가 누르는 자리(폰 손가락). 키보드 ← →로 칸 이동, Enter = 그 날 고르기.
  const tip = el('div', 'dc-tip');
  tip.hidden = true;
  let at = -1;
  const mark = (i) => {
    svg.querySelector('.dc-hover')?.remove();
    if (i >= 0 && i < series.length) svg.insertBefore(svgEl('rect', { class: 'dc-hover', x: x(i), y: PAD.t, width: cw, height: ph }), bars);
  };
  const show = (i) => {
    at = i;
    const p = series[i];
    tip.textContent = opts.plan ? planTip(p) : tipText(p);
    tip.hidden = false;
    const cx = x(i) + cw / 2;
    tip.style.left = `${Math.min(Math.max(cx, 80), W - 80)}px`;
    mark(i);
    opts.onHover?.(i);
  };
  const hide = () => {
    tip.hidden = true;
    at = -1;
    mark(-1);
    opts.onHover?.(-1);
  };
  const index = (e) => {
    const r = svg.getBoundingClientRect();
    const i = Math.floor(((e.clientX - r.left) * (W / r.width) - PAD.l) / cw);
    return i >= 0 && i < series.length ? i : -1;
  };
  const pick = (i) => {
    if (i >= 0 && !series[i].future) opts.onPick?.(series[i].day);
  };
  svg.addEventListener('pointermove', (e) => {
    const i = index(e);
    if (i < 0) hide();
    else if (i !== at) show(i);
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('click', (e) => {
    const i = index(e);
    if (i >= 0) {
      show(i);
      pick(i);
    }
  });
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (k) {
      e.preventDefault();
      const start = at < 0 ? Math.max(0, series.findIndex((p) => p.today)) : at + k;
      show(Math.min(series.length - 1, Math.max(0, start)));
    } else if (e.key === 'Enter' && at >= 0) pick(at);
  });
  target.replaceChildren(svg, tip);
  return { mark, hide: () => mark(-1) };
}

/**
 * 80차: 계획 대비 누적 — 한 그래프에 누적 계획 선(메인도로 청록 · 골목길 주황, 나누지 않은 계획이면 선 하나)과
 * 누적 조사 막대(오늘까지, 메인 · 골목(RK4 포함) · 구분 없음 쌓기, 선과 같은 색 옅게). 같은 km 눈금이라 막대 끝이 선 위면 앞섬.
 * 툴팁·키보드·누르기(onPick)는 renderDailyChart와 같다.
 */
export function renderCumulativeChart(target, series, opts = {}) {
  // 84차: 더 높게(사용자) · x 글자 날마다 세로로 기울여 — 밑 여백을 그만큼
  const H = opts.h ?? 300;
  const PB = 40;
  const W = Math.max(200, target.clientWidth || 480);
  const pw = W - PAD.l - PAD.r;
  const ph = H - PAD.t - PB;
  const cum = cumulativeSeries(series, opts.alleyDone ?? null, opts.mainDone ?? null);
  const pc = cumulativePct(cum); // 83차: y = % (100 = 계획표 마지막 누적)
  const ticks = pctTicks(pctMax(pc)); // 84차: 10%마다
  const top = ticks[ticks.length - 1];
  const y = (v) => PAD.t + ph - (v / top) * ph;
  const cw = pw / Math.max(1, series.length);
  const bw = Math.max(1, Math.min(24, cw * 0.66));
  const x = (i) => PAD.l + i * cw;
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'dc-svg dc-cum', tabindex: 0, role: 'group', 'data-days': series.length });
  const range = series.length ? `${mmdd(series[0].day)} ~ ${mmdd(series[series.length - 1].day)}` : '';
  svg.setAttribute('aria-label', `계획 대비 누적 그래프(%, 100% = 계획 끝) ${range} · ${cum.split ? '선 = 메인도로·골목길 누적 계획' : '선 = 누적 계획'} · 막대 = 누적 조사 · 화살표로 날짜 이동`);
  series.forEach((p, i) => {
    if (p.off) svg.append(svgEl('rect', { class: 'dc-off', x: x(i), y: PAD.t, width: cw, height: ph }));
    if (p.today) svg.append(svgEl('rect', { class: 'dc-today', x: x(i), y: PAD.t, width: cw, height: ph }));
  });
  for (const t of ticks) {
    const ty = PAD.t + ph - (t / top) * ph;
    svg.append(svgEl('line', { class: 'dc-grid', x1: PAD.l, x2: W - PAD.r, y1: ty, y2: ty }));
    svg.append(svgEl('text', { class: 'dc-y', x: PAD.l - 6, y: ty + 4 }, `${t}%`));
  }
  // 83차: 나눈 계획이면 메인·골목 막대를 나란히(각자 %라 쌓지 않는다), 아니면 합 하나
  const bars = svgEl('g', { class: 'dc-bars' });
  const kinds = cum.split ? [['main', 'main'], ['alley', 'alley']] : [['total', 'total']];
  const sub = bw / kinds.length;
  pc.points.forEach((c, i) => {
    if (!c.done) return;
    kinds.forEach(([cls, k], j) => {
      const v = c.done[k];
      if (!(v > 0)) return;
      const y1 = y(v);
      bars.append(svgEl('rect', { class: `dc-cbar dc-cbar-${cls}`, x: x(i) + (cw - bw) / 2 + j * sub, y: y1, width: Math.max(1, sub - (kinds.length > 1 ? 0.5 : 0)), height: Math.max(0.5, PAD.t + ph - y1), 'data-day': series[i].day }));
    });
  });
  svg.append(bars);
  const line = (k, get) => {
    const pts = cum.points.map((c, i) => `${(x(i) + cw / 2).toFixed(1)},${y(get(i)).toFixed(1)}`).join(' ');
    svg.append(svgEl('polyline', { class: `dc-line dc-line-${k}`, points: pts, fill: 'none' }));
  };
  if (cum.split) {
    if (pc.base.main > 0) line('main', (i) => pc.points[i].plan.main);
    if (pc.base.alley > 0) line('alley', (i) => pc.points[i].plan.alley);
  } else line('total', (i) => pc.points[i].plan.total);
  // 84차(사용자 "x축도 하루단위로"): 날마다 글자(솎지 않음) — 세로로 세우고, 칸이 좁으면 글자를 칸 폭에 맞춰 줄인다(겹치지 않게)
  const fs = Math.max(6, Math.min(10, cw * 0.95));
  const rot = cw >= 14 ? -60 : -90;
  series.forEach((p, i) => {
    const cx = x(i) + cw / 2 + (rot === -90 ? fs * 0.35 : 0);
    const ty = PAD.t + ph + 6;
    svg.append(svgEl('text', { class: p.today ? 'dc-x dc-xr on' : 'dc-x dc-xr', x: cx, y: ty, style: `font-size:${fs.toFixed(1)}px`, transform: `rotate(${rot} ${cx.toFixed(1)} ${ty})` }, mmdd(p.day)));
  });
  const tip = el('div', 'dc-tip');
  tip.hidden = true;
  let at = -1;
  const mark = (i) => {
    svg.querySelector('.dc-hover')?.remove();
    if (i >= 0 && i < series.length) svg.insertBefore(svgEl('rect', { class: 'dc-hover', x: x(i), y: PAD.t, width: cw, height: ph }), bars);
  };
  const show = (i) => {
    at = i;
    tip.textContent = cumulativeTip(series[i], cum.points[i], pc.points[i], cum.split, !!opts.alleyDone);
    tip.hidden = false;
    tip.style.left = `${Math.min(Math.max(x(i) + cw / 2, 80), W - 80)}px`;
    mark(i);
  };
  const hide = () => {
    tip.hidden = true;
    at = -1;
    mark(-1);
  };
  const index = (e) => {
    const r = svg.getBoundingClientRect();
    const i = Math.floor(((e.clientX - r.left) * (W / r.width) - PAD.l) / cw);
    return i >= 0 && i < series.length ? i : -1;
  };
  const pick = (i) => {
    if (i >= 0 && !series[i].future) opts.onPick?.(series[i].day);
  };
  svg.addEventListener('pointermove', (e) => {
    const i = index(e);
    if (i < 0) hide();
    else if (i !== at) show(i);
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('click', (e) => {
    const i = index(e);
    if (i >= 0) {
      show(i);
      pick(i);
    }
  });
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (k) {
      e.preventDefault();
      const start = at < 0 ? Math.max(0, series.findIndex((p) => p.today)) : at + k;
      show(Math.min(series.length - 1, Math.max(0, start)));
    } else if (e.key === 'Enter' && at >= 0) pick(at);
  });
  target.replaceChildren(svg, tip);
  return { split: cum.split };
}

/** 80차 범례 — 선(계획)·칸(누적 조사). split이 아니면 계획 선 하나. */
function cumLegend(split) {
  const wrap = el('span', 'dc-legend');
  const item = (cls, text) => {
    const s = el('span', `dc-lg ${cls}`);
    s.append(el('i'), text);
    wrap.append(s);
  };
  if (split) {
    item('lg-line-main', '메인도로 계획');
    item('lg-line-alley', '골목길 계획');
    item('lg-bar-main', '메인도로 조사');
    item('lg-bar-alley', '골목길 조사');
  } else {
    item('lg-line-total', '계획');
    item('lg-bar-total', '조사');
  }
  return wrap;
}

// `${scope}|${from}|${to}` → {stamp, rows}. stamp = last_run(day·status·finished_at) — 계산이 새로 끝나면 다시 받는다.
const cache = new Map();
/** 67차: 쓰기 뒤 강제 새로고침 — 받아 둔 값은 그대로 그리고(깜박임 없음) 다음 그리기에서 다시 받는다(계산 밖 daily_done 변경: 시트 가져오기 등). */
export function staleCharts() {
  for (const v of cache.values()) v.stamp = null;
}
export const runStamp = (run) => (run ? `${run.day}|${run.status}|${run.finished_at ?? ''}` : '');

/**
 * 그래프 칸(.daily-chart)을 만들어 돌려준다 — 붙인 뒤 다음 프레임에 그린다(받아 둔 게 있으면 바로, 아니면 첫 그리기 뒤 daily_totals·plan_get).
 * {scope, query({city_id}|{all:true}), period({period_from, period_to}), today, holidays, total_m, run, onPick, onPlanUpload}.
 * 71차: 위 = 계획(조사기간 끝까지), 밑 = 일일 조사 완료(오늘까지). 같은 x·같은 y, 한쪽에 올린 날은 다른 쪽도 칠한다.
 * 계획이 없으면 '계획표가 없습니다'(+ onPlanUpload가 있으면 [계획표 올리기]) · 실제 그래프에 목표 일 평균 점선.
 */
export function dailyChart({ scope, query, period, today, holidays, total_m, run, onPick, onPlanUpload, alleyDone = null, mainDone = null }) {
  const host = el('div', 'daily-chart');
  const legend = el('span', 'dc-key', '휴무');
  legend.prepend(el('i'));
  const planHead = el('div', 'dc-head');
  planHead.append(el('span', 'dc-title', '계획'), el('span', 'dc-unit', 'km'), legend);
  const planPlot = el('div', 'dc-plot dc-plan-plot');
  const head = el('div', 'dc-head');
  const title = el('span', 'dc-title', '일일 조사 완료');
  const legendSlot = el('span', 'dc-legend-slot'); // 80차: 누적 그래프 범례
  const unit = el('span', 'dc-unit', 'km');
  head.append(title, unit, legendSlot);
  const plot = el('div', 'dc-plot');
  host.append(planHead, planPlot, head, plot);
  const range = chartRange(period, today);
  const key = `${scope}|${range.from}|${range.to}`;
  const stamp = runStamp(run);
  let width = 0;
  const mode = el('span', 'dc-mode');
  mode.hidden = true;
  head.append(mode);
  const planUp = onPlanUpload ? button('계획표 바꾸기', onPlanUpload, 'btn sm dc-up') : null; // 계획이 있을 때 — 없으면 빈 칸 안에 [계획표 올리기]
  if (planUp) {
    planUp.hidden = true;
    planHead.insertBefore(planUp, legend);
  }
  const draw = ({ rows, plans }) => {
    width = plot.clientWidth;
    const { days, end_cities } = totalsOf(rows);
    const lab = endLabel(end_cities, !!query.all); // 70차: daily_done 없는 도시는 완료일 기준(서버 app_daily_totals)
    mode.hidden = !lab;
    mode.textContent = lab?.text ?? '';
    if (lab) mode.title = lab.title;
    else mode.removeAttribute('title');
    const series = chartSeries({ ...range, today, holidays, totals: days, plans: plans ?? [] });
    const planned = hasPlan(series);
    // 80차: 계획이 있으면 한 그래프 — 누적 계획 선 + 누적 조사 막대(위 계획 칸은 숨김). 없으면 65차 일일 막대 + 목표 점선.
    host.classList.toggle('cum', planned);
    planHead.hidden = planned;
    planPlot.hidden = planned;
    if (planUp) planUp.hidden = !planned;
    title.textContent = planned ? '계획 대비 누적' : '일일 조사 완료';
    unit.textContent = planned ? '%' : 'km'; // 83차
    legendSlot.replaceChildren();
    if (planned) {
      const r = renderCumulativeChart(plot, series, { onPick, alleyDone, mainDone });
      legendSlot.append(cumLegend(r.split));
      if (planUp) head.append(planUp);
      return;
    }
    const target_m = targetPerDay(total_m, series, range.period);
    const empty = el('div', 'dc-empty', plans ? '계획표가 없습니다' : '계획을 받지 못했습니다 ');
    if (!plans) empty.append(button('다시 시도', load, 'btn sm'));
    else if (onPlanUpload) empty.append(button('계획표 올리기', onPlanUpload, 'btn sm'));
    planPlot.replaceChildren(empty);
    renderDailyChart(plot, { series, target_m }, { onPick, max: chartMax(series, target_m) });
  };
  const load = () => {
    // 계획을 못 받아도(서버가 아직 71차 전 등) 실제 그래프는 그린다 — plans null = '계획을 받지 못했습니다'
    const plans = call('plan_get', query, { key: `plan_get:${scope}` }).catch(() => null);
    call('daily_totals', { ...query, from: range.from, to: range.to }, { key: `daily_totals:${key}` }).then(async (rows) => {
      const v = { stamp, rows, plans: await plans };
      cache.set(key, v);
      if (host.isConnected) draw(v);
    }, (e) => {
      if (!host.isConnected || cache.has(key)) return; // 옛 값이 있으면 그대로 둔다
      const line = el('div', 'load-error dc-error', `${apiErrorText(e)} `);
      line.append(button('다시 시도', load, 'btn sm'));
      plot.replaceChildren(line);
    });
  };
  requestAnimationFrame(() => {
    if (!host.isConnected) return;
    const hit = cache.get(key);
    if (hit) draw(hit);
    if (!hit || hit.stamp !== stamp) setTimeout(load, 0); // 첫 그리기 뒤에 받는다
    // 폭이 바뀌면(창 크기·폰 돌림) 다시 그린다. 칸이 화면에서 빠지면 그만 본다.
    const ro = new ResizeObserver(() => {
      if (!host.isConnected) return ro.disconnect();
      const c = cache.get(key);
      if (c && Math.abs(plot.clientWidth - width) >= 8) draw(c);
    });
    ro.observe(plot);
  });
  return host;
}
