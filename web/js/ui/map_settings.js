// 6차 B [지도 설정](관리자): 바운더리·링크 색·굵기·채움 + 이름 색 + 구글 지도 키. 바꾸는 동안 지도에 바로 보이고
// (onPreview), [저장]하면 settings_set(map_style·maps_api_key) — 모두에게 적용. 저장 없이 닫으면 저장된 값으로 되돌린다.
// 다른 대화상자처럼 document.body에 붙는다(60초 폴링의 영향을 안 받음).
import { el, button } from './dom.js';
import { call } from '../api.js';
import { apiErrorText } from './errors.js';
import { DEFAULT_MAP_STYLE, mergeMapStyle, LABEL_CHOICES } from '../lib/mapstyle.js';

const STATES = [['planned', '진행예정'], ['doing', '진행중'], ['done', '완료']];
// [제목, 경로, 채움 칸 있음]
const ROWS = [
  ...STATES.map(([k, t]) => [`골목길 · ${t}`, ['alley', k], true]),
  ...STATES.map(([k, t]) => [`메인도로 · ${t}`, ['main', k], true]),
  ['메인 링크', ['link', 'main'], false],
  ['골목 링크', ['link', 'alley'], false],
];
const KEY_RE = /^[A-Za-z0-9_-]{0,100}$/;
const clone = (x) => JSON.parse(JSON.stringify(x));

// 60차 Amendment 3: stroke = map.js의 바운더리 선 칸(색·굵기·[기본으로] — 고르면 바로 저장), strokeOnly = 그 구역만(관리자 아닌 사람)
export function openMapSettings({ style, mapsKey, onPreview, onSaved, onClose = () => {}, stroke = null, strokeOnly = false }) {
  if (strokeOnly) return strokeDialog(stroke, onClose);
  let draft = clone(style);
  let base = style; // 저장 없이 닫으면 이걸로 — 스타일만 저장되고 키 저장이 실패해도 서버 값과 맞게
  let saved = false;
  const inputs = []; // [input, path, field]

  const dlg = el('dialog', 'dlg map-style-dlg');
  dlg.setAttribute('aria-labelledby', 'map-style-title');
  const title = el('h2', null, '지도 설정');
  title.id = 'map-style-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));

  const id = (path, f) => `ms-${path.join('-')}-${f}`;
  function input(path, f, label) {
    const i = el('input');
    i.id = id(path, f);
    i.setAttribute('aria-label', `${label} ${{ color: '색', width: '굵기', fill: '채움' }[f]}`);
    if (f === 'color') i.type = 'color';
    else Object.assign(i, { type: 'number', inputMode: 'decimal', step: 'any', ...(f === 'width' ? { min: 0.5, max: 12 } : { min: 0, max: 1 }) }); // 기본값(1.2·0.225)이 칸 눈금에 안 맞아도 되게
    i.addEventListener('input', () => {
      const node = path.reduce((o, k) => o[k], draft);
      node[f] = f === 'color' ? i.value : i.value === '' ? NaN : Number(i.value);
      onPreview(mergeMapStyle(draft)); // 틀린 칸은 미리보기에서만 기본값
    });
    inputs.push([i, path, f]);
    return i;
  }
  function fill() {
    for (const [i, path, f] of inputs) {
      const v = path.reduce((o, k) => o[k], draft)[f];
      i.value = f === 'color' ? v.toLowerCase() : String(v);
    }
  }

  const table = el('table', 'map-style-table');
  const thead = el('thead');
  const hr = el('tr');
  for (const t of ['', '색', '굵기', '채움']) hr.append(el('th', null, t));
  thead.append(hr);
  const tbody = el('tbody');
  for (const [label, path, hasFill] of ROWS) {
    const tr = el('tr');
    const cells = [input(path, 'color', label), input(path, 'width', label), hasFill ? input(path, 'fill', label) : null];
    tr.append(el('th', null, label), ...cells.map((c) => {
      const td = el('td');
      if (c) td.append(c);
      return td;
    }));
    tbody.append(tr);
  }
  // 색만 있는 줄: 완료 링크(굵기 = 그 종류 굵기), 이름
  for (const [label, path] of [['완료 링크 (굵기는 메인/골목 그대로)', ['link', 'done']], ['바운더리 이름', ['label']]]) {
    const tr = el('tr');
    const td = el('td');
    td.append(input(path, 'color', label));
    tr.append(el('th', null, label), td, el('td'), el('td'));
    tbody.append(tr);
  }
  // 27차: 이름 크기(모두의 기본값 — 사람마다 지도의 [이름]으로 바꾸면 그게 먼저). 0 = 숨김.
  const size = el('select');
  size.id = 'ms-label-size';
  size.setAttribute('aria-label', '바운더리 이름 크기 기본값');
  const sizes = new Map(LABEL_CHOICES);
  if (!sizes.has(style.label.size)) sizes.set(style.label.size, `${style.label.size}px`);
  for (const [px, text] of sizes) size.append(new Option(text, String(px)));
  size.addEventListener('input', () => {
    draft.label.size = Number(size.value);
    onPreview(mergeMapStyle(draft));
  });
  inputs.push([size, ['label'], 'size']);
  const sizeTr = el('tr');
  const sizeTd = el('td');
  sizeTd.colSpan = 3;
  sizeTd.append(size);
  sizeTr.append(el('th', null, '바운더리 이름 크기 (각자 바꾼 값이 먼저)'), sizeTd);
  tbody.append(sizeTr);
  table.append(thead, tbody);

  const keyInput = el('input');
  keyInput.id = 'ms-maps-key';
  keyInput.type = 'text';
  keyInput.autocomplete = 'off';
  keyInput.spellcheck = false;
  keyInput.placeholder = 'AIza…';
  keyInput.value = mapsKey;
  const keyField = el('div', 'field');
  const keyLab = el('label', null, '구글 지도 키');
  keyLab.htmlFor = keyInput.id;
  keyField.append(keyLab, keyInput, el('p', 'field-note', '비우면 기본 지도(OSM). 키 만드는 법: docs/google-maps-key.md — https://ksa-survey.pages.dev/* 에서만 쓰게 묶은 브라우저 키'));

  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const resetBtn = button('기본값으로', () => {
    draft = clone(DEFAULT_MAP_STYLE);
    fill();
    onPreview(mergeMapStyle(draft));
  });
  const saveBtn = button('저장', () => save(), 'btn primary');
  const actions = el('div', 'dlg-actions');
  actions.append(resetBtn, saveBtn);

  const body = el('div', 'dlg-body dlg-step');
  body.append(el('p', 'field-note', '모두에게 똑같이 보입니다. 바꾸는 동안 지도에 바로 보이고, [저장]해야 남습니다. 바운더리 선은 아래 [바운더리 선]이 “상태 색”(기본)일 때 이 색이고, 다른 색을 고르면 채움에만 쓰입니다.'), table, keyField, msg, actions);
  if (stroke) body.append(strokeSection(stroke));
  dlg.append(head, body);
  fill();

  async function save() {
    msg.textContent = '';
    const style = mergeMapStyle(draft);
    if (JSON.stringify(style) !== JSON.stringify(draft)) {
      msg.textContent = '굵기는 0.5~12, 채움은 0~1 사이로 넣어 주세요';
      return;
    }
    const key = keyInput.value.trim();
    if (!KEY_RE.test(key)) {
      msg.textContent = '구글 지도 키는 영문·숫자·-·_ 만 됩니다';
      return;
    }
    saveBtn.disabled = true;
    try {
      await call('settings_set', { key: 'map_style', value: style }, { key: 'settings_set:map_style' });
      base = style;
      if (key !== mapsKey) {
        onSaved(style, mapsKey);
        await call('settings_set', { key: 'maps_api_key', value: key }, { key: 'settings_set:maps_api_key' });
      }
      saved = true;
      onSaved(style, key);
      dlg.close();
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', bad_request: '값을 다시 확인해 주세요' });
      saveBtn.disabled = false;
    }
  }

  dlg.addEventListener('close', () => {
    if (!saved) onPreview(base); // 저장 안 하고 닫음 → 원래대로
    dlg.remove();
    onClose();
  });
  document.body.append(dlg);
  dlg.showModal();
}

// 60차 Amendment 3: '바운더리 선' 구역 — 고르면 바로(관리자 = 이 도시 모두에게, 그 밖 = 이 브라우저) 저장. [저장]과 따로.
function strokeSection(stroke) {
  const sec = el('section', 'map-stroke-section');
  sec.append(el('h3', null, '바운더리 선'), el('p', 'field-note', '상태마다 선 색과 굵기 — 고르면 바로 지도에 보이고 저장됩니다(아래 [저장]과 따로).'), stroke);
  return sec;
}

function strokeDialog(stroke, onClose) {
  const dlg = el('dialog', 'dlg map-style-dlg map-stroke-dlg');
  dlg.setAttribute('aria-labelledby', 'map-stroke-title');
  const title = el('h2', null, '바운더리 선');
  title.id = 'map-stroke-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));
  const body = el('div', 'dlg-body dlg-step');
  body.append(strokeSection(stroke));
  dlg.append(head, body);
  dlg.addEventListener('close', () => {
    dlg.remove();
    onClose();
  });
  document.body.append(dlg);
  dlg.showModal();
}
