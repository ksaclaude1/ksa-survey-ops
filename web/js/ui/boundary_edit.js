// 16차: 바운더리 현황 [편집](관리자만). 표(종류)마다 [편집] ↔ [편집 끝]. 편집 중이면 행마다 [이름 수정]·[삭제](삭제 확인은
// 대화상자 "B-12 삭제할까요?" — 40차), [이 표 전체 삭제](도시 이름을 쳐야 하는 대화상자). list.js는 여기 함수만 부른다.
// 28차: 편집 칸은 왼쪽(체크박스 · ID · [이름 수정][삭제]) — 오른쪽 끝이면 좁은 화면에서 가로 스크롤해야 보여 "삭제가 없다"로 보였다.
// 제목 줄 "골목길 현황 [편집]", 그 아래 편집 줄 "선택 n개 [선택 삭제] [선택 해제] [이 표 전체 삭제]".
// 상태(편집 중인 표·행별 이름 입력값·확인 줄)는 모듈 전역 — 60초 새로고침(main.js가 dash를 새로 받아 다시 그림)에도,
// [편집 끝]을 눌렀다 다시 켜도 쓰던 이름 입력값이 남는다. 도시를 바꾸면 resetEdit()로 비운다.
import { call } from '../api.js';
import { checkNewBid } from '../lib/bidrule.js';
import { el, button, askDialog, lineIcon, notice as noticeDlg } from './dom.js';
import { apiErrorText } from './errors.js';
import { REFRESH_EVENT } from './dashboard.js';
import { invalidateTxtLists } from './list.js';

const editing = { main: false, alley: false };
const rows = new Map(); // bid -> {mode: 'rename', value, saving} | {mode: 'deleting'} — 40차: 오류는 대화상자, 삭제 확인도 대화상자
const notice = { main: '', alley: '' }; // 표 제목 줄의 마지막 결과 한 줄
// 28차: 고른 행(bid) — 60초 새로고침·필터·창 그리기(15차)에도 남게 모듈 전역에 bid로. 편집을 끝내면 비운다.
const selected = { main: new Set(), alley: new Set() };
const bulk = { main: null, alley: null }; // [선택 삭제] 확인 줄 — null | {saving, error}

const kindOf = (b) => b.kind ?? 'alley';
const refresh = () => document.dispatchEvent(new CustomEvent(REFRESH_EVENT));

export function resetEdit() {
  for (const k of ['main', 'alley']) setEditing(k, false);
  rows.clear();
}

export const isEditing = (kind) => editing[kind];
export const selectionOf = (kind) => selected[kind];
const bulkSaving = (kind) => !!bulk[kind]?.saving;

/** [선택 삭제] 호출 키 — 고른 bid(정렬)까지 넣어 다른 선택이 이전 호출에 묶이지 않게(리뷰 I1). */
export const bulkDeleteKey = (kind, bids) => `edit:${kind}:bulk-delete:${[...bids].sort().join('\u0000')}`;

/** [편집] 켜기/끄기. 끄면 고른 행·[선택 삭제] 확인을 비운다. */
export function setEditing(kind, on) {
  editing[kind] = on;
  notice[kind] = '';
  if (!on) {
    selected[kind].clear();
    bulk[kind] = null;
  }
}

/** 머리 체크박스: 보이는(필터된) bid가 전부 골라져 있으면 그것만 풀고, 아니면 전부 고른다. 안 보이는 고른 행은 그대로. */
export function toggleAll(sel, bids) {
  const all = bids.length > 0 && bids.every((b) => sel.has(b));
  for (const b of bids) all ? sel.delete(b) : sel.add(b);
  return sel;
}

/** 지금 없는 bid(지움·이름 바꿈 — 다른 창에서 한 것도)는 고른 것에서 뺀다. render마다 부른다. */
export function pruneSelection(boundaries) {
  const have = new Set(boundaries.map((b) => b.bid));
  for (const sel of Object.values(selected)) for (const b of sel) if (!have.has(b)) sel.delete(b);
}

/** 제목 줄 [편집]/[편집 끝] + 마지막 결과 한 줄. */
export function editToggle(kind, rerender) {
  const wrap = el('span', 'edit-tools');
  const btn = button(editing[kind] ? '편집 끝' : '편집', () => {
    setEditing(kind, !editing[kind]);
    rerender();
  }, `btn edit-toggle${editing[kind] ? ' on' : ''}`);
  btn.disabled = bulkSaving(kind); // 지우는 중에 [편집 끝]으로 확인 상태를 비우지 않게
  btn.setAttribute('aria-pressed', String(editing[kind]));
  wrap.append(btn);
  if (notice[kind]) wrap.append(el('span', 'edit-notice', notice[kind]));
  return wrap;
}

function checkbox(id, label, checked, onChange, disabled) {
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.id = id; // 고정 id — 다시 그려도 포커스가 돌아온다
  box.checked = checked;
  box.disabled = disabled;
  box.setAttribute('aria-label', label);
  box.addEventListener('change', () => onChange(box.checked));
  return box;
}

/** 79차: 고르기를 바꾼 표 = 지금 탭(main.js가 탭을 켜고 [선택 내려받기]가 그 표를 센다) — 스크롤 따라가기는 서랍이 다시
 * 그려지면 끊기고 위 표 끝이 걸려 '메인도로'로 남아, 조사자로 거른 뒤 골목길에서 골라도 단추가 0으로 꺼져 있었다. */
export const SELECT_KIND_EVENT = 'select:kind';
const pickedIn = (kind) => document.dispatchEvent(new CustomEvent(SELECT_KIND_EVENT, { detail: kind }));

/** 편집 중인 표의 맨 앞 칸(행 체크박스). */
export function selectCell(kind, b, rerender) {
  const td = el('td', 'sel-cell');
  td.append(checkbox(`sel-${b.bid}`, `${b.bid} 선택`, selected[kind].has(b.bid), (on) => {
    on ? selected[kind].add(b.bid) : selected[kind].delete(b.bid);
    bulk[kind] = null;
    pickedIn(kind);
    rerender();
  }, bulkSaving(kind)));
  return td;
}

/** 편집 중인 표 머리 맨 앞 칸 — 보이는(필터된) 행 전체 고르기. */
export function selectAllHead(kind, filtered, rerender) {
  const th = el('th', 'sel-cell');
  const bids = filtered.map((b) => b.bid);
  const n = bids.filter((b) => selected[kind].has(b)).length;
  const box = checkbox(`${kind}-sel-all`, '보이는 행 전체 선택', n > 0 && n === bids.length, () => {
    toggleAll(selected[kind], bids);
    bulk[kind] = null;
    pickedIn(kind);
    rerender();
  }, bids.length === 0 || bulkSaving(kind));
  box.indeterminate = n > 0 && n < bids.length;
  th.append(box);
  return th;
}

/** 편집 중인 표 제목 아래 한 줄: "선택 n개 [선택 삭제] [선택 해제]" + [이 표 전체 삭제]. [선택 삭제]는 이 줄에서 확인. */
export function editBar(dash, kind, label, filtered, rerender) {
  const bar = el('div', 'edit-bar');
  const sel = selected[kind];
  const st = bulk[kind];
  if (st && sel.size > 0) {
    const bids = [...sel];
    const shown = new Set(filtered.map((b) => b.bid));
    const hidden = bids.filter((b) => !shown.has(b)).length; // 필터 기준 — 창 그리기(15차)로 스크롤 밖인 행은 안 셈(리뷰 M2: 문구로 구분)
    const names = bids.slice(0, 5).join(', ') + (bids.length > 5 ? ` 외 ${bids.length - 5}개` : '');
    const go = button(st.saving ? '삭제 중' : '삭제', () => removeSelected(dash, kind, rerender), 'btn sm danger');
    go.disabled = !!st.saving;
    const no = button('취소', () => {
      bulk[kind] = null;
      rerender();
    }, 'btn sm');
    no.disabled = !!st.saving;
    bar.append(el('span', 'edit-ask', `${bids.length}개 삭제할까요? (${names}${hidden ? ` · 검색·필터로 숨겨진 ${hidden}개 포함` : ''}) 되돌릴 수 없습니다`), go, no);
    if (st.error) bar.append(el('div', 'cell-error', st.error));
  } else {
    const del = button('선택 삭제', () => {
      bulk[kind] = { saving: false, error: '' };
      rerender();
    }, 'btn sm danger');
    del.disabled = sel.size === 0 || bulkSaving(kind);
    const clear = button('선택 해제', () => {
      sel.clear();
      rerender();
    }, 'btn sm');
    clear.disabled = sel.size === 0 || bulkSaving(kind);
    bar.append(el('span', 'sel-count', `선택 ${sel.size}개`), del, clear, kindDeleteButton(dash, kind, label));
  }
  return bar;
}

// ponytail: 한 번에 최대 2000개(서버 MAX_DELETE) — 표 하나가 그보다 크면 나눠 보내야 한다(리야드 ≈1,200개).
async function removeSelected(dash, kind, rerender) {
  const bids = [...selected[kind]];
  if (bids.length === 0) return;
  bulk[kind] = { saving: true, error: '' };
  rerender();
  try {
    const res = await call('boundary_delete', { city_id: dash.city_id, bids }, { key: bulkDeleteKey(kind, bids) });
    const gone = new Set(res?.bids ?? bids);
    for (const b of bids) {
      selected[kind].delete(b);
      rows.delete(b);
    }
    invalidateTxtLists();
    dash.boundaries = dash.boundaries.filter((x) => !gone.has(x.bid));
    bulk[kind] = null;
    notice[kind] = `${res?.deleted ?? gone.size}개 삭제함`;
    rerender();
    refresh(); // KPI·지도
  } catch (e) {
    bulk[kind] = { saving: false, error: apiErrorText(e, { ...ERR, too_large: '한 번에 2000개까지 지울 수 있습니다' }) };
    rerender();
  }
}

const ERR = { forbidden: '관리자만 할 수 있습니다', compute_running: '계산 중입니다 — 잠시 뒤 다시 해 주세요', fallback: '저장하지 못했습니다' };
const SHP_NOTE = '옛 SHP로 [다시 가져오기]하면 지운 바운더리·옛 이름이 다시 생깁니다';

// 40차(사용자 "표에서 값 밑 작은 글씨 전부 없애줘"): 이름 수정·삭제의 오류·안내는 칸 밑 줄 대신 — 오류 = 대화상자(39차 A2),
// 안내 두 줄 = 이름 입력의 툴팁(접근 가능한 설명), 한 줄 삭제 확인 = 화면 안 대화상자(39차 "한 번 더 확인은 모달창으로").
const RENAME_ERR = { ...ERR, conflict: '이미 있는 이름입니다', not_found: '그사이 지워졌습니다 — 새로고침해 주세요', bad_request: '쓸 수 없는 이름입니다' };
export const RENAME_NOTE = `시트의 바운더리 이름은 직접 바꿔 주세요 · ${SHP_NOTE}`;

async function rename(dash, b, rerender) {
  const st = rows.get(b.bid);
  if (st.saving) return;
  const { value, error } = checkNewBid(st.value, b, dash.boundaries);
  if (error) return noticeDlg('이름을 바꾸지 못했습니다', error, { error: true });
  if (value === b.bid) {
    rows.delete(b.bid);
    return rerender();
  }
  st.saving = true;
  rerender();
  try {
    const res = await call('boundary_rename', { city_id: dash.city_id, bid: b.bid, new_bid: value }, { key: `edit:${b.bid}:rename` });
    rows.delete(b.bid);
    selected[kindOf(b)].delete(b.bid);
    invalidateTxtLists();
    const { renamed_from, drive_ok, ...row } = res;
    const i = dash.boundaries.findIndex((x) => x.bid === b.bid);
    if (i >= 0) dash.boundaries[i] = { ...dash.boundaries[i], ...row };
    notice[kindOf(b)] = `${renamed_from} → ${row.bid} 바꿈 · 시트의 바운더리 이름은 직접 바꿔 주세요`
      + (drive_ok === false ? ' · Drive txt 이름은 바꾸지 못했습니다 — Drive에서 직접 바꿔 주세요' : '');
    rerender();
    refresh(); // 지도 이름표·[전체] 등 다른 곳도 새 이름으로
  } catch (e) {
    st.saving = false;
    rerender();
    noticeDlg('이름을 바꾸지 못했습니다', apiErrorText(e, RENAME_ERR), { error: true });
  }
}

async function remove(dash, b, rerender) {
  const yes = await askDialog(`${b.bid} 삭제할까요?`, [['삭제', true, 'btn danger'], ['취소', null, 'btn']],
    ['배정·상태·날짜·비고·센 링크 기록도 같이 지워지고 되돌릴 수 없습니다.', SHP_NOTE], 'ask-delete');
  if (!yes) return;
  rows.set(b.bid, { mode: 'deleting' });
  rerender();
  try {
    await call('boundary_delete', { city_id: dash.city_id, bids: [b.bid] }, { key: `edit:${b.bid}:delete` });
    rows.delete(b.bid);
    selected[kindOf(b)].delete(b.bid);
    invalidateTxtLists();
    dash.boundaries = dash.boundaries.filter((x) => x.bid !== b.bid);
    notice[kindOf(b)] = `${b.bid} 삭제함`;
    rerender();
    refresh(); // KPI·지도
  } catch (e) {
    rows.delete(b.bid);
    rerender();
    noticeDlg('삭제하지 못했습니다', `${b.bid} — ${apiErrorText(e, ERR)}`, { error: true });
  }
}

// 한 줄: [입력][✓][✕] — 저장 중엔 입력·버튼을 끄고 흐리게(글자 바꿈 없음 → 칸 폭 그대로).
const SAVE_ICON = 'M3 8.5l3.2 3L13 4.5';
const CANCEL_ICON = 'M4 4l8 8M12 4l-8 8';

function renameControls(dash, b, st, rerender) {
  const wrap = el('div', 'edit-rename');
  const input = document.createElement('input');
  input.type = 'text';
  input.id = `rename-${b.bid}`; // 고정 id — 다시 그려도 포커스·커서가 돌아온다(dom.js captureFocus)
  input.className = 'rename-input';
  input.value = st.value;
  input.maxLength = 80;
  input.setAttribute('aria-label', `${b.bid} 새 이름`);
  input.title = RENAME_NOTE; // 예전 입력 밑 안내 두 줄
  input.addEventListener('input', () => {
    st.value = input.value;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault(); // 규칙 오류 대화상자가 이 keydown 안에서 바로 열린다 — 같은 Enter의 keypress가 그 [확인]을 눌러 닫지 않게
      rename(dash, b, rerender);
    } else if (e.key === 'Escape') {
      rows.delete(b.bid);
      rerender();
    }
  });
  const save = button('', () => rename(dash, b, rerender), 'icon-btn');
  save.append(lineIcon(SAVE_ICON));
  save.title = '저장 (Enter)';
  save.setAttribute('aria-label', `${b.bid} 이름 저장`);
  const cancel = button('', () => {
    rows.delete(b.bid);
    rerender();
  }, 'icon-btn');
  cancel.append(lineIcon(CANCEL_ICON));
  cancel.title = '취소 (Esc)';
  cancel.setAttribute('aria-label', `${b.bid} 이름 수정 취소`);
  for (const c of [input, save, cancel]) {
    c.disabled = !!st.saving;
    if (st.saving) c.classList.add('saving');
  }
  wrap.append(input, save, cancel);
  return wrap;
}

/** 편집 중인 표의 ID 바로 옆 칸 — [이름 수정] [삭제]. */
export function editCell(dash, b, rerender) {
  const td = el('td', 'edit-cell');
  const st = rows.get(b.bid);
  if (st?.mode === 'rename') {
    td.append(renameControls(dash, b, st, rerender));
    return td;
  }
  const ren = button('이름 수정', () => {
    rows.set(b.bid, { mode: 'rename', value: b.bid });
    rerender();
    document.getElementById(`rename-${b.bid}`)?.select();
  }, 'btn sm');
  ren.setAttribute('aria-label', `${b.bid} 이름 수정`);
  const del = button('삭제', () => remove(dash, b, rerender), 'btn sm');
  del.setAttribute('aria-label', `${b.bid} 삭제`);
  if (st?.mode === 'deleting') {
    for (const c of [ren, del]) {
      c.disabled = true;
      c.classList.add('saving');
    }
  }
  td.append(ren, del);
  return td;
}

/** 편집 줄의 [이 표 전체 삭제]. */
export function kindDeleteButton(dash, kind, label) {
  return button('이 표 전체 삭제', () => openKindDelete(dash, kind, label), 'btn sm danger kind-delete');
}

function openKindDelete(dash, kind, label) {
  const city = dash.cities.find((c) => c.id === dash.city_id)?.name ?? '';
  const list = dash.boundaries.filter((b) => kindOf(b) === kind);
  const done = list.filter((b) => b.status === '완료').length;
  const withRecord = list.filter((b) => (b.done_m ?? 0) > 0).length;

  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'kind-delete-title');
  const title = el('h2', null, `${label} 바운더리 전체 삭제`);
  title.id = 'kind-delete-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));

  const input = document.createElement('input');
  input.type = 'text';
  input.id = 'kind-delete-confirm';
  input.autocomplete = 'off';
  const lab = document.createElement('label');
  lab.htmlFor = input.id;
  lab.textContent = '확인하려면 도시 이름을 그대로 입력';
  const field = el('div', 'field');
  field.append(lab, input);
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const go = button('전체 삭제', run, 'btn danger');
  go.disabled = true;
  input.addEventListener('input', () => (go.disabled = input.value.normalize('NFC') !== city));
  const actions = el('div', 'dlg-actions');
  actions.append(go);

  const body = el('section', 'dlg-body dlg-step danger');
  body.append(
    el('p', 'imp-line', `${city}의 ${label} 바운더리 ${list.length}개가 지워집니다 — 완료 ${done}개, 조사 연장(일일 계산) 기록이 있는 것 ${withRecord}개.`),
    el('p', 'imp-line', '배정·상태·날짜·비고·센 링크 기록도 같이 지워지고 되돌릴 수 없습니다. 조사자별 일일 조사거리·완료 현황과 Drive 파일은 남습니다.'),
    el('p', 'imp-line', SHP_NOTE),
    // KPI 총 연장 = 설정값(골목, 시트면 메인도 포함)이라 이 삭제로 안 줄어든다(format.js combinedKpi)
    ...(dash.total_m != null && (kind === 'alley' || dash.total_src === '시트') ? [el('p', 'imp-line', '도시 총 연장(설정값)은 그대로입니다')] : []),
    field,
    msg,
    actions,
  );
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();

  async function run() {
    msg.textContent = '';
    go.disabled = true;
    try {
      const res = await call('boundary_delete_kind', { city_id: dash.city_id, kind, confirm_name: input.value }, { key: 'boundary_delete_kind' });
      setEditing(kind, false);
      notice[kind] = `${label} 바운더리 ${res.deleted}개 삭제함`;
      for (const b of list) rows.delete(b.bid);
      invalidateTxtLists();
    } catch (e) {
      go.disabled = false;
      msg.textContent = apiErrorText(e, { ...ERR, bad_request: '도시 이름이 맞지 않습니다', not_found: '도시를 찾을 수 없습니다', fallback: '지우지 못했습니다' });
      return;
    }
    dlg.close();
    refresh();
  }
}
