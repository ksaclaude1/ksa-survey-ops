// 48차 [계획 보기] — 확정한 자동 배분(종류마다 마지막 미취소 run)의 주차별 계획·일일 계획 대화상자. 탭 [주차별] [일일], 표 한 줄
// 행(40차), 아래 [주차별 계획 CSV] [일일 계획 CSV](파일 하나씩 — 42차 규칙상 둘을 한 번에 받으면 zip이라 버튼을 둘로).
// 계산은 lib/plan.js. assign.js 대화상자처럼 document.body에 붙는다(60초 재렌더와 무관).
import { weeklyPlan, dailyPlan, weeklyRows, dailyRows, WEEKLY_HEAD, DAILY_HEAD, toCsv, planFileName } from '../lib/plan.js';
import { km } from '../lib/format.js';
import { el, button } from './dom.js';
import { saveFile } from './savedir.js';
import { call } from '../api.js';

export const NO_PLAN = '확정한 배분에 계획 정보가 없습니다 — [구역 자동 배분]을 다시 확정하면 볼 수 있습니다';

/** 계획 run들 — plan = assign_plan 응답 {main, alley}(weeks | null). 리뷰 M1: 대시보드에는 weeks가 없다(has_plan만) — 열 때 받는다. */
export function planRuns(plan) {
  return ['main', 'alley'].filter((k) => Array.isArray(plan?.[k])).map((k) => ({ kind: k, weeks: plan[k] }));
}

/** [계획 보기]를 보일까 — 관리자이고 그 도시에 미취소 배분이 하나라도 있으면(계획 정보가 없으면 대화상자가 알린다). */
export function hasAnyRun(dash) {
  return !!(dash.last_assign?.main || dash.last_assign?.alley);
}

function table(head, rows, num) {
  const scroll = el('div', 'scroll');
  const t = document.createElement('table');
  t.className = 'plan-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  head.forEach((h, i) => hr.append(el('th', num.includes(i) ? 'num' : null, h)));
  thead.append(hr);
  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = el('tr', head === WEEKLY_HEAD && r[3] === '합계' ? 'plan-total' : null);
    r.forEach((v, i) => tr.append(el('td', num.includes(i) ? 'num' : null, v)));
    tbody.append(tr);
  }
  t.append(thead, tbody);
  scroll.append(t);
  return scroll;
}

export function openPlanDialog(dash) {
  const city = dash.cities?.find((c) => c.id === dash.city_id)?.name ?? '';
  const dlg = el('dialog', 'dlg wide plan-dlg');
  dlg.setAttribute('aria-labelledby', 'plan-title');
  const title = el('h2', null, `배분 계획${city ? ` · ${city}` : ''}`);
  title.id = 'plan-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));
  const body = el('div', 'dlg-step');
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();

  async function load() {
    const wait = el('p', 'dlg-msg', '불러오는 중…');
    wait.setAttribute('role', 'status');
    body.replaceChildren(wait);
    let plan;
    try {
      plan = await call('assign_plan', { city_id: dash.city_id });
    } catch {
      const fail = el('p', 'dlg-msg', '계획을 불러오지 못했습니다 — 다시 시도해 주세요');
      fail.setAttribute('role', 'alert');
      const actions = el('div', 'dlg-actions');
      actions.append(button('다시 시도', load, 'btn'));
      body.replaceChildren(fail, actions);
      return;
    }
    if (dlg.open) fill(body, dash, city, plan);
  }
  load();
}

function fill(body, dash, city, plan) {
  const runs = planRuns(plan);
  const weeklyPlans = runs.map((r) => weeklyPlan(r, dash));
  const dailyPlans = runs.map((r) => dailyPlan(r, dash));
  // 화면 표 = 공유 km()(쉼표), CSV = kmPlain(쉼표 없는 숫자)
  const weekly = weeklyRows(weeklyPlans);
  const daily = dailyRows(dailyPlans);
  body.replaceChildren();

  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'status');
  const save = (which, rows, headRow) => async () => {
    msg.textContent = '';
    try {
      await saveFile(null, planFileName(city, which, dash.today), toCsv([headRow, ...rows]), 'text/csv;charset=utf-8');
    } catch {
      msg.textContent = '파일을 만들지 못했습니다 — 다시 시도해 주세요';
    }
  };
  const csvW = button('주차별 계획 CSV', save('weekly', weekly, WEEKLY_HEAD), 'btn');
  const csvD = button('일일 계획 CSV', save('daily', daily, DAILY_HEAD), 'btn');
  const actions = el('div', 'dlg-actions');
  actions.append(csvW, csvD);

  if (!runs.length) {
    csvW.disabled = true;
    csvD.disabled = true;
    body.append(el('p', 'assign-note', NO_PLAN), actions);
  } else {
    const tabs = el('div', 'plan-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '계획 종류');
    const panel = el('div', 'plan-panel');
    panel.setAttribute('role', 'tabpanel');
    panel.id = 'plan-panel';
    const views = { weekly: () => table(WEEKLY_HEAD, weeklyRows(weeklyPlans, km), [4, 6, 7]), daily: () => table(DAILY_HEAD, dailyRows(dailyPlans, km), [5, 6]) };
    const tabBtns = [['weekly', '주차별'], ['daily', '일일']].map(([k, label]) => {
      const b = button(label, () => show(k), 'btn sm plan-tab');
      b.setAttribute('role', 'tab');
      b.dataset.tab = k;
      b.setAttribute('aria-controls', 'plan-panel');
      return b;
    });
    function show(k) {
      for (const b of tabBtns) b.setAttribute('aria-selected', String(b.dataset.tab === k));
      panel.replaceChildren(views[k]());
    }
    tabs.append(...tabBtns);
    // 계획 정보가 없는 종류(48차 전 run)가 섞여 있으면 알린다
    const old = ['main', 'alley'].filter((k) => dash.last_assign?.[k] && !runs.some((r) => r.kind === k));
    if (old.length) body.append(el('p', 'assign-note', `${old.map((k) => (k === 'main' ? '메인도로' : '골목길')).join('·')}: ${NO_PLAN}`));
    body.append(tabs, panel, msg, actions);
    show('weekly');
  }
}
