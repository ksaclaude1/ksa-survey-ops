// 71차 [계획표 올리기](관리자, 도시마다) — 엑셀(.xlsx)·CSV를 브라우저에서 읽고, 시트·날짜 칸·연장 칸·단위를 고른 뒤 [저장] = plan_set
// (그 도시 계획을 통째로 바꾼다). 표 모양을 몰라서 56차 속성 칸 고르기처럼 고르는 단계 — 칸 이름으로 먼저 짐작(lib/planfile.js).
// 76차: 엑셀 읽기는 앱의 lib/xlsx.js(zip + DecompressionStream — SheetJS CDN을 받지 않는다). CSV는 앱의 parseCsv.
// 78차: N1 일정표(도시마다 시트, B 날짜 · C 메인도로 누적 · G 골목길 누적)는 알아보면 도시 이름 시트를 골라 칸 고르기 없이 읽는다
// — 하루 계획 = (메인도로 + 골목길) 누적이 그날 늘어난 만큼(lib/planfile.js planFromCumulative). 못 알아보면 71차 칸 고르기 그대로.
import { readSheetsFrom } from '../lib/xlsx.js';
import { detectCumulative, guessColumns, planFromCumulative, planFromRows, sheetForCity, transpose } from '../lib/planfile.js';
import { km, mmdd } from '../lib/format.js';
import { call } from '../api.js';
import { el, button, askDialog } from './dom.js';
import { apiErrorText } from './errors.js';

/** 파일 읽기 오류 문구(76차 투입 계획표도 같이 쓴다). */
export const sheetReadError = (e) => (e.code === 'empty' ? '빈 파일입니다' : e.message === 'xlsx_xls' ? '옛 엑셀(.xls)은 읽지 못합니다 — 엑셀에서 .xlsx로 저장해 올려 주세요' : '파일을 읽지 못했습니다 — 엑셀(.xlsx) 또는 CSV인지 확인해 주세요');

const colName = (i) => (i < 26 ? String.fromCharCode(65 + i) : `${String.fromCharCode(64 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);
const cellText = (v) => (v == null ? '' : String(v));

function select(id, label, options, value) {
  const wrap = el('label', null, label);
  const s = el('select');
  s.id = id;
  for (const [v, t] of options) {
    const o = el('option', null, t);
    o.value = String(v);
    s.append(o);
  }
  s.value = String(value);
  wrap.append(s);
  return [wrap, s];
}

/** dash = 도시 대시보드(관리자) — city_id·이름·조사기간. 저장하면 WRITE_ACTIONS(plan_set)라 화면이 바로 새로 고쳐진다. */
export function openPlanUpload(dash) {
  const city = dash.cities?.find((c) => c.id === dash.city_id)?.name ?? '';
  const period = dash.period_from && dash.period_to ? { from: dash.period_from, to: dash.period_to } : null;
  const dlg = el('dialog', 'dlg plan-up');
  dlg.setAttribute('aria-labelledby', 'plan-up-title');
  const title = el('h2', null, `계획표 올리기${city ? ` — ${city}` : ''}`);
  title.id = 'plan-up-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);
  const body = el('div', 'dlg-body');
  dlg.append(head, body);
  const input = el('input');
  input.type = 'file';
  input.id = 'plan-up-file';
  input.accept = '.xlsx,.csv';
  const map = el('div', 'plan-up-map');
  const prev = el('div', 'plan-up-prev');
  const line = el('p', 'imp-line');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const saveBtn = button('저장', () => save(), 'btn primary');
  saveBtn.hidden = true;
  const actions = el('div', 'dlg-actions');
  actions.append(saveBtn);
  body.append(
    el('p', 'imp-line', `엑셀(.xlsx) 또는 CSV — 날짜 칸과 계획 연장 칸이 있는 표, 또는 N1 일정표(메인도로·골목길 누적, 도시 이름 시트). ${period ? `조사기간(${mmdd(period.from)} ~ ${mmdd(period.to)}) 밖의 날은 건너뜁니다.` : '조사기간이 없어 모든 날을 넣습니다.'}`),
    input, map, prev, line, msg, actions,
  );

  let sheets = [];
  let sel = { sheet: 0, wide: false, date: -1, km: -1, unit: 'km', cum: null, manual: false };
  let result = null;
  const table = () => {
    const rows = sheets[sel.sheet]?.rows ?? [];
    return sel.wide ? transpose(rows) : rows;
  };
  const guess = () => {
    sel.cum = sel.wide ? null : detectCumulative(table());
    Object.assign(sel, guessColumns(table()[0] ?? []));
  };
  const cumOn = () => sel.cum && !sel.manual;

  // 78차 누적 표: 시트 고르기 + '칸 직접 고르기'만, 미리보기는 데이터 첫 줄 앞뒤(날짜·메인·골목 칸 칠함)
  function renderCum() {
    const t = table();
    const { date, main, alley, start } = sel.cum;
    const [sw, ss] = select('plan-up-sheet', '시트', sheets.map((s, i) => [i, s.name]), sel.sheet);
    ss.onchange = () => ((sel.sheet = Number(ss.value)), guess(), render());
    const ml = el('label', null, '칸 직접 고르기');
    const mc = el('input');
    mc.type = 'checkbox';
    mc.id = 'plan-up-manual';
    ml.append(mc);
    mc.onchange = () => ((sel.manual = mc.checked), render());
    const how = el('p', 'imp-line plan-up-how',
      `누적 계획표로 읽습니다 — ${colName(date)} 날짜 · ${colName(main)} 메인도로 누적 · ${colName(alley)} 골목길 누적 (km). 하루 계획 = 두 누적이 그날 늘어난 만큼.`);
    map.replaceChildren(...(sheets.length > 1 ? [sw] : []), ml, how);
    const n = Math.max(main, alley) + 1;
    const tb = el('table');
    for (const r of t.slice(Math.max(0, start - 2), start + 4)) {
      const tr = el('tr');
      for (let i = 0; i < Math.min(n, 12); i++) tr.append(el('td', i === date || i === main || i === alley ? 'on' : null, cellText(r[i]).slice(0, 24)));
      tb.append(tr);
    }
    prev.replaceChildren(tb);
    result = planFromCumulative(t, sel.cum, period);
    saveBtn.hidden = !result.rows.length;
    const sum = result.rows.reduce((s, r) => s + r.plan_m, 0);
    const parts = [`${result.rows.length}일 · 합 ${km(sum)} km (메인도로 ${km(result.main_m)} · 골목길 ${km(result.alley_m)} km 누적)`];
    if (result.rows.length) parts.push(`${mmdd(result.rows[0].day)} ~ ${mmdd(result.rows[result.rows.length - 1].day)}`);
    if (result.outside) parts.push(`조사기간 밖 ${result.outside}일 건너뜀`);
    if (result.bad) parts.push(`읽지 못한 줄 ${result.bad}개 건너뜀`);
    if (result.down) parts.push(`누적이 줄어든 날 ${result.down}일은 0으로`);
    line.textContent = result.rows.length ? parts.join(' · ') : `넣을 날이 없습니다 — ${parts.slice(1).join(' · ') || '시트를 다시 고르세요'}`;
  }

  function render() {
    if (cumOn()) return renderCum();
    const t = table();
    const n = t.reduce((a, r) => Math.max(a, r.length), 0);
    const cols = Array.from({ length: n }, (_, i) => [i, `${colName(i)} · ${cellText(t[0]?.[i]).slice(0, 20) || '(이름 없음)'}`]);
    const [sw, ss] = select('plan-up-sheet', '시트', sheets.map((s, i) => [i, s.name]), sel.sheet);
    const [dw, ds] = select('plan-up-date', sel.wide ? '날짜 줄' : '날짜 칸', [[-1, '고르세요'], ...cols], sel.date);
    const [kw, ks] = select('plan-up-km', sel.wide ? '계획 연장 줄' : '계획 연장 칸', [[-1, '고르세요'], ...cols], sel.km);
    const [uw, us] = select('plan-up-unit', '단위', [['km', 'km'], ['m', 'm']], sel.unit);
    const wl = el('label', null, '가로 방향');
    const wc = el('input');
    wc.type = 'checkbox';
    wc.id = 'plan-up-wide';
    wc.checked = sel.wide;
    wl.title = '날짜가 한 줄에 옆으로 늘어선 표';
    wl.append(wc);
    // 78차: 누적 표로 알아본 시트에서 '칸 직접 고르기'를 켰으면 끌 수 있게
    const back = sel.cum ? button('누적 계획표로 읽기', () => ((sel.manual = false), render()), 'btn sm') : null;
    ss.onchange = () => ((sel.sheet = Number(ss.value)), (sel.manual = false), guess(), render());
    wc.onchange = () => ((sel.wide = wc.checked), guess(), render());
    ds.onchange = () => ((sel.date = Number(ds.value)), render());
    ks.onchange = () => ((sel.km = Number(ks.value)), render());
    us.onchange = () => ((sel.unit = us.value), render());
    map.replaceChildren(...(sheets.length > 1 ? [sw] : []), wl, dw, kw, uw, ...(back ? [back] : []));
    // 처음 몇 줄 그대로(고른 칸 칠함) — 가로 방향이면 뒤집은 모양으로
    const tb = el('table');
    for (const r of t.slice(0, 6)) {
      const tr = el('tr');
      for (let i = 0; i < Math.min(n, 12); i++) tr.append(el('td', i === sel.date || i === sel.km ? 'on' : null, cellText(r[i]).slice(0, 24)));
      tb.append(tr);
    }
    prev.replaceChildren(tb);
    result = sel.date >= 0 && sel.km >= 0 ? planFromRows(t, sel, period) : null;
    saveBtn.hidden = !result?.rows.length;
    if (!result) line.textContent = '날짜 칸과 계획 연장 칸을 고르세요';
    else {
      const sum = result.rows.reduce((s, r) => s + r.plan_m, 0);
      const parts = [`${result.rows.length}일 · 합 ${km(sum)} km`];
      if (result.rows.length) parts.push(`${mmdd(result.rows[0].day)} ~ ${mmdd(result.rows[result.rows.length - 1].day)}`);
      if (result.outside) parts.push(`조사기간 밖 ${result.outside}일 건너뜀`);
      if (result.bad) parts.push(`읽지 못한 줄 ${result.bad}개 건너뜀`);
      line.textContent = result.rows.length ? parts.join(' · ') : `넣을 날이 없습니다 — ${parts.slice(1).join(' · ') || '칸을 다시 고르세요'}`;
    }
  }

  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    if (!f) return;
    msg.textContent = '';
    line.textContent = '읽는 중…';
    saveBtn.hidden = true;
    try {
      sheets = (await readSheetsFrom(f.name, await f.arrayBuffer())).filter((s) => s.rows.length);
      if (!sheets.length) throw Object.assign(new Error('empty'), { code: 'empty' });
      sel = { sheet: 0, wide: false, date: -1, km: -1, unit: 'km', cum: null, manual: false };
      // 78차: 시트가 여럿이면 도시 이름 시트 먼저(N1 일정표 = 제다·담맘·코바르 시트)
      sel.sheet = Math.max(0, sheetForCity(sheets.map((x) => x.name), city));
      guess();
      render();
    } catch (e) {
      sheets = [];
      map.replaceChildren();
      prev.replaceChildren();
      line.textContent = '';
      msg.textContent = sheetReadError(e);
    }
  });

  async function save() {
    const rows = result?.rows ?? [];
    if (!rows.length) return;
    const ok = await askDialog('계획표를 바꿀까요?', [['취소', false, 'btn'], ['바꾸기', true, 'btn primary']],
      `${city || '이 도시'} 계획을 이 파일의 ${rows.length}일로 바꿉니다. 지금 계획은 지워집니다.`, 'ask-both', true);
    if (!ok) return;
    saveBtn.disabled = true;
    closeBtn.disabled = true;
    msg.textContent = '';
    try {
      await call('plan_set', { city_id: dash.city_id, rows });
      dlg.close();
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', fallback: '저장하지 못했습니다 — 다시 눌러 주세요' });
    } finally {
      saveBtn.disabled = false;
      closeBtn.disabled = false;
    }
  }

  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}
