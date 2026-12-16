// 76차 [투입 계획표 올리기](관리자, 도시마다) — 엑셀(.xlsx)·CSV '제다' 시트 모양(1줄 날짜, A칸 조사자, 칸 = 주요도로 | 골목길 | 그 밖 = 쉼)을
// 브라우저에서 읽고(lib/xlsx.js · lib/workplan.js) 미리보기(칸 칠함) → [저장] = work_schedule_set(그 도시 계획표를 통째로, 원본은 Drive).
// 이름은 그 도시 조사자와 글자 그대로 맞춘다(공백 정리만) — 없는 이름은 건너뛰고 알린다(사람을 만들지 않는다).
// 조사기간 밖 날도 저장한다(계획표가 조사기간보다 먼저 올 수 있다) — 알리기만, 배분은 조사기간 안의 날만 쓴다.
import { readSheetsFrom } from '../lib/xlsx.js';
import { parseSchedule, matchNames, pickSheet, scheduleRows, dateCount } from '../lib/workplan.js';
import { mmdd } from '../lib/format.js';
import { call } from '../api.js';
import { el, button, askDialog } from './dom.js';
import { apiErrorText } from './errors.js';
import { sheetReadError } from './planupload.js';

// ponytail: 원본은 base64로 같은 요청에 — 요청 본문 상한(256 KB) 안. 더 큰 파일은 계획표만 저장하고 원본은 Drive에 안 올린다(알린다).
export const MAX_FILE_BYTES = 140_000;
const KIND_MARK = { main: '메', alley: '골' };

/** Drive에 쓸 원본 이름 — 서버 validSegment와 같은 규칙에 맞으면 그대로, 아니면 '투입계획표.확장자'. */
export function driveName(name) {
  const ext = /\.(xlsx|csv)$/i.exec(name)?.[0].toLowerCase() ?? '.xlsx';
  const ok = [...name].length <= 100 && !/[/\\:*?"<>|\x00-\x1f]|\p{Cf}/u.test(name) && !/^\s|[.\s]$/.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name);
  return ok && /\.(xlsx|csv)$/i.test(name) ? name : `투입계획표${ext}`;
}

function b64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 미리보기 표 — 사람 줄 × 날짜 칸, 메인도로·골목길 칸만 칠한다(쉼은 빈 칸). */
function grid(days, people) {
  const t = el('table', 'wp-grid');
  const hr = el('tr');
  hr.append(el('th', null, '이름'), ...days.map((d) => el('th', null, mmdd(d))));
  t.append(hr);
  for (const p of people) {
    const tr = el('tr');
    tr.dataset.name = p.name;
    const by = new Map([...p.main.map((d) => [d, 'main']), ...p.alley.map((d) => [d, 'alley'])]);
    tr.append(el('th', p.unknown ? 'wp-unknown' : null, p.name), ...days.map((d) => {
      const k = by.get(d);
      const td = el('td', k ? `wp-${k}` : 'wp-off', k ? KIND_MARK[k] : '');
      td.title = `${p.name} ${mmdd(d)} ${k === 'main' ? '메인도로' : k === 'alley' ? '골목길' : '쉼'}`;
      return td;
    }));
    t.append(tr);
  }
  return t;
}

/** dash = 그 도시 대시보드(관리자). onSaved() = 저장이 끝나면(구역 자동 배분 대화상자가 계획표를 다시 받는다). */
export function openWorkPlanUpload(dash, onSaved = () => {}) {
  const city = dash.cities?.find((c) => c.id === dash.city_id)?.name ?? '';
  const period = dash.period_from && dash.period_to ? { from: dash.period_from, to: dash.period_to } : null;
  const surveyors = dash.surveyors ?? [];
  const dlg = el('dialog', 'dlg wp-up');
  dlg.setAttribute('aria-labelledby', 'wp-up-title');
  const title = el('h2', null, `투입 계획표 올리기${city ? ` — ${city}` : ''}`);
  title.id = 'wp-up-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);
  const body = el('div', 'dlg-body');
  dlg.append(head, body);
  const input = el('input');
  input.type = 'file';
  input.id = 'wp-up-file';
  input.accept = '.xlsx,.csv';
  const pick = el('div', 'plan-up-map');
  const legend = el('p', 'wp-legend');
  legend.append(el('span', 'wp-main', '메 = 메인도로(주요도로)'), el('span', 'wp-alley', '골 = 골목길'), el('span', 'wp-off', '빈 칸 = 쉼'));
  legend.hidden = true;
  const prev = el('div', 'wp-prev');
  const line = el('p', 'imp-line');
  const warn = el('div', 'wp-warn');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const saveBtn = button('저장', () => save(), 'btn primary');
  saveBtn.hidden = true;
  const actions = el('div', 'dlg-actions');
  actions.append(saveBtn);
  body.append(
    el('p', 'imp-line', '엑셀(.xlsx) 또는 CSV — 1줄 = 날짜, A칸 = 조사자 이름, 칸 = 주요도로 · 골목길(그 밖의 글·빈 칸은 쉬는 날). 저장하면 이 도시 투입 계획표를 통째로 바꿉니다.'),
    input, pick, legend, prev, line, warn, msg, actions,
  );

  let file = null;
  let bytes = null;
  let sheets = [];
  let sheet = 0;
  let rows = [];

  function render() {
    if (sheets.length > 1) {
      const wrap = el('label', null, '시트');
      const s = el('select');
      s.id = 'wp-up-sheet';
      sheets.forEach((x, i) => {
        const o = el('option', null, `${x.name}${dateCount(x.rows) ? ` · 날짜 ${dateCount(x.rows)}칸` : ''}`);
        o.value = String(i);
        s.append(o);
      });
      s.value = String(sheet);
      s.onchange = () => ((sheet = Number(s.value)), render());
      wrap.append(s);
      pick.replaceChildren(wrap);
    } else pick.replaceChildren();
    const { days, people, dupNames } = parseSchedule(sheets[sheet]?.rows ?? []);
    const { matched, unknown } = matchNames(people, surveyors);
    rows = scheduleRows(matched);
    const unk = new Set(unknown);
    legend.hidden = !people.length;
    prev.replaceChildren(...(people.length ? [grid(days, people.map((p) => ({ ...p, unknown: unk.has(p.name) })))] : []));
    const ws = [];
    if (unknown.length) ws.push(`등록되지 않은 조사자 — 건너뜀: ${unknown.join(', ')}`);
    if (dupNames.length) ws.push(`같은 이름이 두 줄 — 첫 줄만: ${dupNames.join(', ')}`);
    const outside = period ? new Set(rows.filter((r) => r.day < period.from || r.day > period.to).map((r) => r.day)) : new Set();
    if (outside.size) ws.push(`조사기간(${mmdd(period.from)} ~ ${mmdd(period.to)}) 밖의 날 ${outside.size}일 — 저장은 하지만 자동 배분에는 쓰지 않습니다`);
    if (bytes && bytes.length > MAX_FILE_BYTES) ws.push('파일이 커서 원본은 Drive에 올리지 않고 계획표만 저장합니다');
    warn.replaceChildren(...ws.map((w) => el('p', 'assign-note', w)));
    saveBtn.hidden = !rows.length;
    if (!days.length) line.textContent = '1줄에서 날짜를 찾지 못했습니다 — 시트를 확인하세요';
    else if (!rows.length) line.textContent = people.length ? '이 도시 조사자와 맞는 이름이 없습니다' : '주요도로·골목길 칸이 있는 사람 줄이 없습니다';
    else {
      const n = (k) => rows.filter((r) => r.kind === k).length;
      line.textContent = `${matched.length}명 · 메인도로 ${n('main')}칸 · 골목길 ${n('alley')}칸 · ${mmdd(days[0])} ~ ${mmdd(days.at(-1))}`;
    }
  }

  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    if (!f) return;
    msg.textContent = '';
    line.textContent = '읽는 중…';
    saveBtn.hidden = true;
    try {
      const buf = await f.arrayBuffer();
      sheets = (await readSheetsFrom(f.name, buf)).filter((s) => s.rows.length);
      if (!sheets.length) throw Object.assign(new Error('empty'), { code: 'empty' });
      file = f;
      bytes = new Uint8Array(buf);
      sheet = pickSheet(sheets, city);
      render();
    } catch (e) {
      sheets = [];
      file = null;
      bytes = null;
      pick.replaceChildren();
      prev.replaceChildren();
      warn.replaceChildren();
      legend.hidden = true;
      line.textContent = '';
      msg.textContent = sheetReadError(e);
    }
  });

  async function save() {
    if (!rows.length) return;
    const ok = await askDialog('투입 계획표를 바꿀까요?', [['취소', false, 'btn'], ['바꾸기', true, 'btn primary']],
      `${city || '이 도시'} 투입 계획표를 이 파일의 ${new Set(rows.map((r) => r.name)).size}명 · ${rows.length}칸으로 바꿉니다. 지금 계획표는 지워집니다.`, 'ask-both', true);
    if (!ok) return;
    saveBtn.disabled = true;
    closeBtn.disabled = true;
    msg.textContent = '';
    try {
      const withFile = bytes.length <= MAX_FILE_BYTES;
      const r = await call('work_schedule_set', { city_id: dash.city_id, rows, ...(withFile && { file: { name: driveName(file.name), data: b64(bytes) } }) });
      onSaved();
      if (r?.drive === 'failed') {
        saveBtn.hidden = true;
        msg.textContent = '계획표는 저장했습니다 — 원본 파일은 Drive에 올리지 못했습니다(나중에 다시 올리면 함께 올라갑니다)';
        return;
      }
      dlg.close();
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', too_large: '파일이 너무 큽니다', fallback: '저장하지 못했습니다 — 다시 눌러 주세요' });
    } finally {
      saveBtn.disabled = false;
      closeBtn.disabled = false;
    }
  }

  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}
