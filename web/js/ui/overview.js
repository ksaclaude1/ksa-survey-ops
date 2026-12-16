// 11차 A: [전체] 탭 — 모든 도시 KPI·도시별 표·한 지도. ov = app_overview 응답(me·cities·rows·last_run…).
// 지도는 같은 map.js 카드(같은 엔진·스타일·[지도 전체 보기])에 모든 도시 바운더리를 넘긴다 — 링크는 처음엔 안 불러온다(가볍게).
// 27차: [링크 보기]를 누르면 고른 한 도시의 경량 파일(.ksl)만(map.js overviewLinks). main.js가 60초마다 main 전체를 이걸로 다시 그린다.
import { km, pct, mmdd, overviewTotals, kpiSplitOverview } from '../lib/format.js';
import { el } from './dom.js';
import { kpiRing, statusLengths } from './kpiring.js';
import { dailyChart } from './dailychart.js';
import { unionPeriod } from '../lib/dailychart.js';
import { holidaysOf } from '../lib/holidays.js';
import { riyadhToday } from '../lib/days.js';
import { ALL } from '../lib/hash.js';

const RUN_LABEL = { ok: '성공', failed: '실패', queued: '대기', running: '계산 중' };

// 61차: 도시와 같은 진행률 고리 블록(kpiring.js). 49차 D: 도시마다 나눠 더한다 — 나눌 수 없는 도시는 빼고 그 수를 적는다.
function kpiSection(ov) {
  const t = overviewTotals(ov.rows);
  const run = ov.last_run;
  const split = kpiSplitOverview(ov.rows);
  const section = kpiRing({
    done_m: t.done_m, total_m: t.total_m, label: `전체 진행률 · 도시 ${ov.rows.length}개`, split, counts: t.counts, scope: 'all', className: 'ov-kpi',
    lengths: statusLengths(ov.rows.flatMap((r) => r.boundaries ?? [])), // 60차 Amendment 2
    lines: [
      split.left && split.mode !== 'empty' ? el('div', 'kpi-split-note', `RK4 나눔에서 빠진 도시 ${split.left}곳`) : null,
      run ? el('div', 'lab', `마지막 계산 ${mmdd(run.day)} · ${RUN_LABEL[run.status] ?? run.status ?? '–'}`) : null,
    ],
  });
  // 65차: 모든 도시 합 그래프 — 기간 = 기간 있는 도시들의 처음~끝(없으면 오늘까지 30일). 목표선 = 전체 총 연장 ÷ 그 기간 근무일.
  // ponytail: overview 응답엔 휴무 설정이 없어 ov.holidays가 없으면 기본(일·월) — 서버가 holidays를 붙이면 그대로 쓴다.
  const chart = dailyChart({
    scope: 'all', query: { all: true }, period: unionPeriod(ov.rows), today: riyadhToday(), holidays: holidaysOf(ov),
    total_m: t.total_m, run,
  });
  chart.prepend(section.querySelector('.status-share')); // 86차: 상태 줄 = 그래프 위(도시 탭과 같이)
  section.querySelector('.kpi-main').append(chart);
  return section;
}

function periodText(r) {
  return r.period_from && r.period_to ? `${mmdd(r.period_from)} ~ ${mmdd(r.period_to)}` : '–';
}

function lastCalcText(r) {
  if (r.sheet_only) return '시트';
  return r.last_processed_day ? mmdd(r.last_processed_day) : '계산 전';
}

function pctCell(done, total) {
  const td = el('td', 'ov-pct');
  const bar = el('span', 'ov-bar');
  const fill = el('i');
  fill.style.width = `${total > 0 ? Math.min(100, (done / total) * 100) : 0}%`;
  bar.append(fill);
  td.append(el('span', null, pct(done, total)), bar);
  return td;
}

function row(cells) {
  const tr = el('tr');
  for (const c of cells) tr.append(typeof c === 'string' ? el('td', null, c) : c);
  return tr;
}

function tableSection(ov, onCity) {
  const section = el('section', 'card ov-table');
  const head = el('div', 'card-head');
  head.append(el('h2', null, '도시별 현황'), el('span', 'count', '줄을 누르면 그 도시로'));
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = el('tr');
  for (const h of ['도시', '종류', '총 연장(km)', '완료 연장(km)', '완료율', '진행예정', '진행중', '완료', '조사기간', '마지막 계산']) hr.append(el('th', null, h));
  thead.append(hr);
  const tbody = document.createElement('tbody');
  for (const r of ov.rows) {
    const name = el('button', 'ov-city', r.name); // 키보드로도 — 줄 클릭과 같은 동작
    name.type = 'button';
    const nameTd = el('td');
    nameTd.append(name);
    const tr = row([
      nameTd,
      r.sheet_only ? '시트' : '지도',
      km(r.total_m),
      km(r.done_m),
      pctCell(r.done_m, r.total_m),
      String(r.counts.진행예정),
      String(r.counts.진행중),
      String(r.counts.완료),
      periodText(r),
      lastCalcText(r),
    ]);
    tr.className = 'ov-row';
    tr.dataset.city = String(r.id);
    tr.addEventListener('click', () => onCity(r.id));
    tbody.append(tr);
  }
  const t = overviewTotals(ov.rows);
  const foot = document.createElement('tfoot');
  const total = row(['합계', '', km(t.total_m), km(t.done_m), pctCell(t.done_m, t.total_m), String(t.counts.진행예정), String(t.counts.진행중), String(t.counts.완료), '', '']);
  total.className = 'ov-total';
  foot.append(total);
  table.append(thead, tbody, foot);
  const scroll = el('div', 'scroll');
  scroll.append(table);
  section.append(head, scroll);
  return section;
}

/** app_overview 응답 → main.js의 current. 헤더 도시 목록에 sheet_only를 rows에서 옮긴다([시트에서 도시 만들기]의 '다시 맞추기'). */
export function asOverview(ov) {
  const sheet = new Set(ov.rows.filter((r) => r.sheet_only).map((r) => r.id));
  return { ...ov, cities: ov.cities.map((c) => ({ ...c, sheet_only: sheet.has(c.id) })), all: true, city_id: null, boundaries: [], sheet_only: false };
}

/** map.js render에 넘길 가짜 dash — 모든 도시 바운더리(key = 도시|bid, 도시 이름 붙임), city_id = 'all'(링크 안 불러옴).
 * 폴리곤 없는 바운더리(시트 도시)는 뺀다 — 지도엔 어차피 안 그려지고 '지도에 없는 바운더리 N개' 안내가 [전체]에선 헷갈린다. */
export function overviewMapDash(ov, goCity) {
  const boundaries = ov.rows.flatMap((r) =>
    r.boundaries.filter((b) => b.polygon?.length).map((b) => ({ ...b, key: `${r.id}|${b.bid}`, city_id: r.id, city: r.name })));
  // 27차 cities = [링크 보기] 고르기 목록(지도가 있는 도시만, 표 순서)
  const cities = ov.rows.filter((r) => r.boundaries.some((b) => b.polygon?.length)).map((r) => ({ id: r.id, name: r.name }));
  return { me: ov.me, city_id: ALL, boundaries, cities, main_road_k: null, sheet_only: false, goCity };
}

/** main(#app)에 위 칸(.top = KPI)·도시별 표·맨 밑 지도 자리(.ov-map)를 그리고 지도 자리를 돌려준다.
 * 53차(사용자 "전체 도시에서 지도보기는 제일 밑에 가로 채워서"): 지도는 표 옆이 아니라 맨 밑 전체 폭. 최소화 때 [지도 ▸] 알약은
 * 그 자리 위 얇은 줄(.map-dock — 50차 "지도가 나타날 자리 위")에. 도시 탭은 그대로(46차 표 옆). */
export function renderOverview(main, ov, { onCity }) {
  const left = main.querySelector('.ov-table .scroll')?.scrollLeft ?? 0; // ≤900px 가로 스크롤 — 60초 새로고침에도 그대로
  const table = tableSection(ov, onCity);
  const top = el('div', 'top ov-top');
  top.append(kpiSection(ov));
  const mapHost = el('div', 'ov-map');
  mapHost.append(el('div', 'map-dock'));
  main.replaceChildren(top, table, mapHost);
  table.querySelector('.scroll').scrollLeft = left;
  return mapHost;
}
