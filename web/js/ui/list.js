// 바운더리 현황 리스트: 위 = 메인도로 칸(kind 'main', 있을 때만), 아래 = 골목길 — 표마다 따로 검색·조사자·상태·
// 완료일 기간·[오늘 완료] 필터·합계 + 행별 수정(배정·상태 고르기·날짜). 골목길 표는 예전 id(list-search 등) 그대로,
// 메인도로 표는 'main-' 접두어.
// 필터 상태와 저장 중/실패 상태는 모듈 전역에 둔다 — main.js가 60초마다 fresh dash로 다시 render()를
// 불러도(설계서 §4·§5·§7, task-16-brief) 사라지지 않는다. 데이터는 매번 dash.boundaries에서 새로 그린다.
import { call, callBytes } from '../api.js';
import { linkStaleText, isLinkGroup } from '../lib/linkgroup.js';
import { mainShpFiles } from '../lib/mainshp.js';
import { zipStore } from '../lib/zip.js';
import { safeSeg, bulkFailText } from '../lib/bulktxt.js';
import { applyFilter, colOptions, summary, todayDoneDay, todayDoneLabel, doneIdsText } from '../lib/filter.js';
import { km, mmdd } from '../lib/format.js';
import { dlTxtFor, txtName, POLY_ONLY_NOTE } from '../lib/txtfile.js';
import { boundaryTxt, boundaryTxtAuto } from '../lib/mapgeo.js';
import { dirSupported, savedDir, dirName, pickDir, readyDir, saveFile, PICK_HINT } from './savedir.js';
import { el, button, captureFocus, restoreFocus, fitCols, lineIcon, notice, enter, reducedMotion } from './dom.js';
import { apiErrorText } from './errors.js';
import { editBar, editCell, editToggle, isEditing, pruneSelection, resetEdit, selectAllHead, selectCell } from './boundary_edit.js';
import { planBoundaryComplete, rerenderVideo, VIDEO_CHANGED } from './video.js';
import { bulkTools, setSelectCtx } from './bulktxt.js';
export { selectTools, setSelectKind } from './bulktxt.js'; // 77차: main.js 서랍 탭 줄

function editErrorMessage(e) {
  return apiErrorText(e, {
    forbidden: '권한이 없습니다',
    stale: '그사이 바뀌었습니다. 새로고침 후 다시 해 주세요',
    conflict: '그사이 바뀌었습니다. 새로고침 후 다시 해 주세요',
    fallback: '저장하지 못했습니다',
  });
}

const KINDS = [['main', '메인도로'], ['alley', '골목길']];
const freshFilter = () => ({ q: '', assignee: '', status: '', from: '', to: '', doneOn: null, week: '', len: '', start: '', end: '', note: '' });
let filterStates = { main: freshFilter(), alley: freshFilter() };
const kindOf = (b) => b.kind ?? 'alley';
const idOf = (kind, id) => (kind === 'main' ? `main-${id}` : id);
const pending = new Map(); // `${bid}:${칸}` -> {state:'saving', value(고른 값)} — 40차: 실패는 칸 밑 줄 대신 대화상자
let lastTarget = null;
let lastDash = null;
let lastCityId;
let selectedBid = null; // 지도·행 클릭('boundary:focus')으로 고른 바운더리 — 그 행을 강조한다
// 7차: 표 칸(.scroll, max-height 360px) 스크롤 위치 — 표마다(kind). 다시 그리기는 .scroll을 새로 만들어 scrollTop이 0이 되므로
// (수정 한 번마다 "맨 위로" — 사용자 보고 2026-11-05) 스크롤할 때마다 여기 적어 두고 그린 뒤 되돌린다. main.js가 target을
// 통째로 새로 만드는 경로(60초 폴링·dashboard:refresh)도 모듈 전역이라 같이 산다. 도시를 바꾸면 비운다.
let scrollPos = {};
let scrollFilter = {}; // kind -> 마지막으로 그린 필터(JSON) — 필터·검색이 바뀌면 표를 맨 위부터(7차 리뷰)
// [내려받기] 버튼용 그 도시 txt 이름 목록(txt_files). 다시 가져오기로 바뀔 수 있어 60초 지나면 다음 그리기 때 새로 받는다
// (받는 동안은 이전 목록 그대로). ponytail: 60초 안에 가져오기를 마치면 그사이 새 txt 버튼이 잠깐 꺼져 있다.
let txtState = { cityId: undefined, lists: null, error: false, at: 0, loading: false };
const TXT_TTL_MS = 60_000;

// 16차 리뷰 M1: 이름 바꾸기·삭제 뒤 txt 목록을 다음 그리기 때 바로 다시 받게(60초 기다리지 않게).
export function invalidateTxtLists() {
  txtState.at = 0;
}

function loadTxtLists(cityId) {
  if (cityId == null) return;
  if (txtState.cityId !== cityId) txtState = { cityId, lists: null, error: false, at: 0, loading: false };
  if (txtState.loading || Date.now() - txtState.at < TXT_TTL_MS) return;
  txtState.loading = true;
  const mine = txtState;
  const before = JSON.stringify([mine.lists, mine.error]);
  call('txt_files', { city_id: cityId }, { timeout: 60_000 })
    .then((lists) => Object.assign(mine, { lists, error: false }))
    .catch(() => Object.assign(mine, { error: mine.lists == null }))
    .finally(() => {
      Object.assign(mine, { loading: false, at: Date.now() });
      const changed = JSON.stringify([mine.lists, mine.error]) !== before; // 같으면 안 그린다(매 분 다시 그리지 않게)
      if (changed && mine === txtState && lastTarget && lastDash?.city_id === cityId) render(lastTarget, lastDash);
    });
}

/** 15차: main.js가 같은 값이라 리스트를 다시 안 그릴 때도 txt 목록은 TTL마다 다시 받는다(실패 재시도·새로 올린 txt). */
export function refreshTxt(cityId) {
  if (lastDash?.city_id === cityId) loadTxtLists(cityId);
}

function cellKey(bid, field) {
  return `${bid}:${field}`;
}

function mergeBoundaryRow(dash, row) {
  const idx = dash.boundaries.findIndex((x) => x.bid === row.bid);
  if (idx >= 0) dash.boundaries[idx] = row;
}

// 바꾸자마자 그 칸 컨트롤만 '저장 중'(고른 값 그대로, 꺼지고 흐리게 — 40차: 글자 줄 없음, 칸 크기 그대로) → 성공하면 서버가
// 돌려준 행으로 교체, 실패하면 이전 값(= 안 바뀐 dash)으로 되돌아가고 대화상자(39차 A2 규칙). 반환 = 성공 여부.
// api.call의 key=edit:<bid>:<칸>이 같은 칸 연타를 막는다.
async function saveEdit(bid, field, action, body, value) {
  const key = cellKey(bid, field);
  pending.set(key, { state: 'saving', value });
  render(lastTarget, lastDash);
  let fail = null;
  try {
    const row = await call(action, body, { key: `edit:${bid}:${field}` });
    mergeBoundaryRow(lastDash, row);
  } catch (e) {
    fail = editErrorMessage(e);
  }
  pending.delete(key);
  render(lastTarget, lastDash);
  rerenderVideo(); // 38차: 받은 행(담당 바꿈 → 현장 완료 풀림 등)으로 영상 조사 현황도 바로
  if (fail) notice('저장하지 못했습니다', `${bid} — ${fail}`, { error: true });
  return !fail;
}

const saving = (p) => p?.state === 'saving';

// 40차: 저장 중 = 컨트롤을 끄고 흐리게(app.css .saving) + 툴팁·aria-busy — 칸 안 글자 줄 없음.
function markSaving(ctrl, p) {
  if (!saving(p)) return;
  ctrl.disabled = true;
  ctrl.classList.add('saving');
  ctrl.title = '저장 중';
  ctrl.setAttribute('aria-busy', 'true');
}

function statusClass(status) {
  if (status === '완료') return 'status-done';
  if (status === '진행중') return 'status-doing';
  return 'status-planned';
}

// 23차: 조사자 이름 선택지 = 활성 조사자 + 이 표에 배정된 다른 이름(시트 도시의 이름표·비활성 조사자). 활성 명단만 쓰면
// 그 이름이 선택 상자에 없어 '미배정'으로 보였다(리야드 1차·2차). 덧붙는 이름은 끝에 글자 순서로.
export function assigneeNames(dash, boundaries = dash.boundaries ?? []) {
  const known = new Set(dash.surveyors);
  const extra = [...new Set(boundaries.map((b) => b.assignee).filter((n) => n && !known.has(n)))].sort();
  return [...dash.surveyors, ...extra];
}

// 리뷰 M4: 시트 도시에서 활성 명단 밖 이름(시트 이름표·비활성 조사자)은 글자로만 — 선택 상자면 다른 사람을 실수로 고르는 순간
// 바로 저장되고 그 이름은 선택지에서 사라져 화면에선 되돌릴 수 없다([다시 맞추기]로만). 보통 도시는 선택 상자 그대로.
export function assigneeLocked(dash, b) {
  return Boolean(dash.sheet_only && b.assignee && !dash.surveyors.includes(b.assignee));
}

function assigneeCell(dash, b) {
  const td = el('td');
  const p = pending.get(cellKey(b.bid, 'assignee'));
  if (dash.me.is_admin && !assigneeLocked(dash, b)) {
    const select = document.createElement('select');
    select.id = `assignee-${b.bid}`;
    select.append(new Option('미배정', ''));
    for (const name of assigneeNames(dash, [b])) select.append(new Option(name, name));
    select.value = saving(p) ? p.value : b.assignee ?? '';
    markSaving(select, p);
    select.addEventListener('change', () => {
      saveEdit(b.bid, 'assignee', 'set_assignee', { city_id: dash.city_id, bid: b.bid, name: select.value || null }, select.value);
    });
    td.append(select);
  } else {
    td.append(document.createTextNode(b.assignee ?? '미배정'));
  }
  return td;
}

// 상태 고르기(T2b): 진행예정·진행중·완료. 완료 = 예전 [완료 처리](빈 날짜 오늘로), 내리면 완료 처리가 채운 날짜를 지우고
// 완료 연장은 RK4 센 연장만 남는다(서버). 그 뒤 날짜를 넣거나 계산 값이 바뀌면 다시 날짜·자동 규칙.
export const STATUS_CHOICES = ['진행예정', '진행중', '완료'];

// 고른 상태 → set_status 본문. 지금 보이는 상태와 같으면 null(저장 안 함).
export function statusEditBody(dash, b, status) {
  if (!STATUS_CHOICES.includes(status) || status === b.status) return null;
  return { city_id: dash.city_id, bid: b.bid, status };
}

function statusCell(dash, b, canEdit) {
  const td = el('td');
  // 35차: 칩(지도 범례 기호) + 글자. 38차(사용자 "작은 글씨 별로"): '· 수동' 글자 없이 — 사람이 고른 상태는 툴팁(title)과
  // 고르기 테두리 색(app.css .by-hand)으로만. 고르기가 있으면 칩만(글자는 고르기가 보여 준다).
  const pill = el('span', `status-pill ${statusClass(b.status)}${b.status_by_hand ? ' by-hand' : ''}`, b.status);
  if (b.status_by_hand) pill.title = BY_HAND_TITLE;
  td.append(pill);
  const p = pending.get(cellKey(b.bid, 'status'));
  if (canEdit) {
    const select = document.createElement('select');
    select.id = `status-${b.bid}`;
    select.className = `row-status${b.status_by_hand ? ' by-hand' : ''}`;
    if (b.status_by_hand) select.title = BY_HAND_TITLE;
    select.setAttribute('aria-label', `${b.bid} 상태 바꾸기`);
    for (const s of STATUS_CHOICES) select.append(new Option(s, s));
    select.value = saving(p) ? p.value : b.status;
    markSaving(select, p);
    select.addEventListener('change', async () => {
      const body = statusEditBody(dash, b, select.value);
      if (!body) return;
      if (body.status !== '완료') return saveEdit(b.bid, 'status', 'set_status', body, body.status);
      // 37차 A2-3: 영상 조사 목록에 있고 안 끝났으면 "영상 조사도 완료 처리할까요?" — 닫으면 아무것도 안 함(고른 값 되돌림)
      const plan = await planBoundaryComplete(dash, b);
      if (!plan.go) return render(lastTarget, lastDash);
      if (!(await saveEdit(b.bid, 'status', 'set_status', body, body.status))) return; // 바운더리 완료 실패 — 영상 조사도 안 함(대화상자)
      const note = await plan.after((row) => mergeBoundaryRow(lastDash, row));
      render(lastTarget, lastDash);
      rerenderVideo(); // 영상 조사 현황도 새 값으로
      if (note) notice('하지 못했습니다', note, { error: true }); // 40차: 칸 밑 줄 대신 대화상자
    });
    td.append(select);
  }
  return td;
}

export const BY_HAND_TITLE = '사람이 고른 상태';
export const EST_TITLE = '추정 날짜';
export const MANUAL_DATE_TITLE = '손으로 고친 날짜';
export const REVERT_LABEL = '자동 날짜로 되돌리기';
const REVERT_ICON = 'M2 8a6 6 0 1 0 6-6 6.5 6.5 0 0 0-4.49 1.83L2 5.33M2 2v3.33h3.33'; // ↺ 선 아이콘(16px, 1.5 — 일일 칸 화살표와 같은 모양)

/** 날짜 칸 저장 본문. 178차(사용자 「자동으로 완료 되어버리면 날짜 삭제가 안되네」): 완료일 칸을 비우면 clear — 자동 완료일도 숨기고
 *  완료면 진행중으로(서버). ↺(되돌리기)는 clear 없이 = 자동 날짜로. */
export function dateBody(dash, b, which, value) {
  return { city_id: dash.city_id, bid: b.bid, which, date: value || null, ...(which === 'end' && !value ? { clear: true } : {}) };
}

// which = 'start'|'end'. 38차(사용자 "작은 글씨 별로"): 날짜 밑 덧줄 없음 — 추정 = 툴팁 + 흐린 글자, 수정됨 = 툴팁 + 입력 옆
// ↺ 아이콘 버튼(예전 [되돌리기]와 같은 일). 아이콘 자리는 늘 비워 둬(칸 폭에 포함) 생겼다 없어져도 칸이 흔들리지 않는다.
function dateCell(dash, b, which, canEdit) {
  const date = which === 'start' ? b.start_date : b.end_date;
  const kind = which === 'start' ? b.start_kind : b.end_kind;
  const td = el('td', 'date-cell');
  const p = pending.get(cellKey(b.bid, which));
  const title = kind === '추정' ? EST_TITLE : kind === '수정됨' ? MANUAL_DATE_TITLE : null;
  if (canEdit) {
    const wrap = el('div', 'date-wrap');
    const input = document.createElement('input');
    input.type = 'date';
    input.className = `row-date${kind === '추정' ? ' est' : ''}`; // 1280px에서 비고 칸이 안 밀리도록 좁게 고정(app.css)
    input.id = `date-${b.bid}-${which}`;
    input.defaultValue = saving(p) ? p.value : date ?? ''; // value도 같이 — 창 그리기가 '저장 전 값'(value ≠ defaultValue)을 알아보게
    if (title) input.title = title;
    markSaving(input, p);
    input.addEventListener('change', () => {
      saveEdit(b.bid, which, 'set_dates', dateBody(dash, b, which, input.value), input.value);
    });
    wrap.append(input);
    if (kind === '수정됨' && !saving(p)) {
      const reset = button('', () => saveEdit(b.bid, which, 'set_dates', { city_id: dash.city_id, bid: b.bid, which, date: null }, ''), 'icon-btn date-revert');
      reset.append(lineIcon(REVERT_ICON));
      reset.title = REVERT_LABEL;
      reset.setAttribute('aria-label', `${b.bid} ${which === 'start' ? '시작일' : '완료일'} ${REVERT_LABEL}`);
      wrap.append(reset);
    } else wrap.append(el('span', 'date-revert-slot')); // 아이콘 자리
    td.append(wrap);
  } else {
    const v = el('span', kind === '추정' ? 'date-text est' : 'date-text', date ? mmdd(date) : '–');
    if (title) v.title = title;
    td.append(v);
  }
  return td;
}

// 비고는 칸 폭 안에서 줄바꿈해 글자가 잘리지 않게(사용자 2026-11-07) — 칸 폭은 고정, 줄 수만 늘어난다.
// 37차: 담당자가 현장 조사자면 [현장 완료] 체크(누구나 보고, 관리자·담당자만 바꿈 — 다른 효과 없음). 40차: 비고 밑 줄이 아니라
// 비고 글 앞 같은 줄(행 높이 그대로 — 비고 글이 길 때만 줄바꿈).
export function noteCell(dash, b, canEdit) {
  const td = el('td', 'note');
  if (b.note) td.title = b.note;
  if (b.assignee_field) {
    const p = pending.get(cellKey(b.bid, 'field_done'));
    const label = el('label', 'field-done');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.id = `field-done-${b.bid}`;
    box.checked = saving(p) ? p.value : !!b.field_done;
    box.disabled = !canEdit;
    markSaving(box, p);
    box.addEventListener('change', () => {
      saveEdit(b.bid, 'field_done', 'set_field_done', { city_id: dash.city_id, bid: b.bid, done: box.checked }, box.checked); // 영상 조사 현황도 saveEdit가
    });
    label.append(box, '현장 완료');
    td.append(label);
  }
  if (b.note) td.append(b.note);
  return td;
}

// [내려받기]: 올린 txt가 있으면 원래 이름 그대로, 없으면 {bid}.txt(txtName) — 88차: 엔진이 만든 링크 txt(txt_auto/, [SelectedLinkOffsets]
// 채움)가 지금 폴리곤 것이면 그것, 아니면(없음·낡음·못 받음 — 받기는 실패하지 않는다) 바운더리 폴리곤만 담아 만든다. 저장 폴더를 골라 뒀으면 그 폴더에 덮어쓰고, 아니면 보통 내려받기. 결과·실패는 39차부터 대화상자
// (사용자 "txt 내려받기 누르면 밑에 driving_area에 저장 글자 없애고 모달창으로 완료").
async function download(dash, b, file) {
  const key = cellKey(b.bid, 'txt');
  pending.delete(key);
  const dir = await readyDir(); // 누른 직후 — 권한 요청은 사용자 동작 안에서만 된다
  pending.set(key, { state: 'saving' });
  render(lastTarget, lastDash);
  let name;
  let data;
  let type;
  let polyOnly = false; // 88차: 링크 목록 없이 폴리곤만 — 저장 대화상자에 한 줄
  try {
    if (isLinkGroup(b)) {
      // 81차: 링크 묶음 = 그 링크 SHP 다섯 파일을 {bid}.zip 하나로(42차: 둘 이상이면 zip)
      const r = (await mainShpFiles(dash.city_id, dash.boundaries ?? [b], [b], { call, callBytes })).get(b.bid);
      if (!r?.files) throw Object.assign(new Error('shp'), { shp: r?.fail ?? 'shp_error' });
      name = `${safeSeg(b.bid, 'main')}.zip`;
      data = zipStore(r.files);
      type = 'application/zip';
    } else if (file?.auto) {
      name = txtName(b);
      let auto = null;
      try {
        auto = new TextDecoder().decode(await callBytes('asset_get', { city_id: dash.city_id, kind: file.kind, name: file.name }, { timeout: 60_000 }));
      } catch {} // 못 받으면 폴리곤만(받기는 계속)
      const r = boundaryTxtAuto(b.polygon, auto);
      data = r.text;
      polyOnly = !r.links;
    } else if (file) {
      name = file.name;
      data = await callBytes('asset_get', { city_id: dash.city_id, kind: file.kind, name: file.name }, { timeout: 60_000 });
    } else {
      name = txtName(b);
      data = boundaryTxt(b.polygon);
      polyOnly = true;
    }
  } catch (e) {
    pending.delete(key);
    render(lastTarget, lastDash);
    const why = e?.shp ? `${b.bid} 링크 SHP — ${bulkFailText(e.shp)}` : apiErrorText(e, { not_found: 'txt가 없습니다 — 새로고침해 주세요', fallback: '내려받지 못했습니다' });
    await notice('내려받지 못했습니다', why, { error: true });
    return false; // 77차: 성공 여부 — [선택 내려받기] 한 개 길이 성공일 때만 고른 것을 비운다
  }
  let where = null;
  try {
    where = await saveFile(dir, name, data, type);
  } catch {}
  pending.delete(key);
  render(lastTarget, lastDash);
  if (!where) {
    await notice('저장하지 못했습니다', '폴더에 저장하지 못했습니다 — 저장 폴더를 다시 골라 주세요', { error: true });
    return false;
  }
  // 폴더에 쓴 것만 알린다(예전 "…에 저장" 줄 자리) — 보통 내려받기는 브라우저가 알린다(여러 개 받을 때 창이 쌓이지 않게).
  if (where === 'folder') await notice('저장했습니다', [`${name}${type ? ' (링크 SHP)' : ''} → ${dir.name} 폴더`, ...(polyOnly ? [POLY_ONLY_NOTE] : [])]);
  return true;
}

// 53차(사용자 "txt 내려 받기 버튼을 빼고 ID 누르면 내려 받아지게"): txt 칸 대신 ID 칸이 버튼. 받을 수 있을 때만(올린 txt가 있거나
// 폴리곤이 있음 — 만들어 받음, 예전 [내려받기]와 같은 규칙) 버튼, 아니면 글자 ID. txt 목록을 아직 못 받았거나 못 받으면 글자 —
// 올린 txt가 있는데 만든 txt를 받는 일이 없게. 행 클릭(지도 강조)으로 번지지 않게 막는다.
function idCell(dash, b) {
  const td = el('td', 'bid');
  const file = dlTxtFor(b, txtState.lists); // 88차: 올린 txt → 엔진 링크 txt → (없으면 폴리곤으로 만든다)
  const p = pending.get(cellKey(b.bid, 'txt'));
  const shp = isLinkGroup(b); // 81차: 링크 묶음은 txt 목록과 무관하게 링크 SHP
  if (!shp && (!txtState.lists || !(file || b.polygon?.some((r) => r?.length > 2)))) {
    td.append(b.bid);
    if (!txtState.lists) td.title = txtState.error ? 'txt 목록을 불러오지 못했습니다' : 'txt 목록 불러오는 중';
    return td;
  }
  const btn = button(b.bid, (e) => {
    e.stopPropagation();
    download(dash, b, file);
  }, 'bid-dl');
  btn.setAttribute('aria-label', `${b.bid} ${shp ? '링크 SHP' : 'txt'} 내려받기`);
  btn.title = shp ? '누르면 그 묶음 링크 SHP(zip)를 내려받습니다' : '누르면 txt를 내려받습니다';
  if (p?.state === 'saving') {
    btn.disabled = true;
    btn.title = '내려받는 중';
  }
  td.append(btn);
  return td;
}

// 표 위 한 줄(.assign-bar) — [저장 폴더 선택]은 누구나(지원 안 하는 브라우저는 안내 한 줄). 26차: 관리자의 [구역 자동 배분]·
// 배분 토스트는 decorate(assign.js mountAssignBar)가 이 줄에 붙인다(사용자 2026-11-06 "구역자동배분 옆으로").
// 41차: 현황 표 묶음의 머리줄 — '바운더리 현황' + 오른쪽 알약([구역 자동 배분]은 assign.js가 앞에 더한다·[저장 폴더 선택]).
// 저장 폴더 안내('내려받기 → … 폴더')는 버튼 툴팁(40차 덧글자 없음).
// 62차: 그 옆에 txt 일괄 내려받기([진행예정 내려받기]·[전체 내려받기] — bulktxt.js). 77차: [선택 내려받기]·[선택 해제]는 서랍 탭 줄(main.js).
function saveDirBar(dash) {
  const bar = el('div', 'assign-bar savedir-bar');
  bar.append(el('h2', 'list-title', '바운더리 현황'));
  const bulk = () => bulkTools(dash, { single: (b, file) => download(lastDash, b, file), rerender }); // 62차 — 26차 순서([구역 자동 배분]·[계획 보기]·[저장 폴더 선택]) 뒤에
  if (!dirSupported()) {
    bar.append(el('span', 'savedir-hint', '이 브라우저는 폴더 지정이 안 돼 기본 다운로드 폴더로 받습니다'), ...bulk(), el('div', 'map-dock'));
    return bar;
  }
  const pick = button('저장 폴더 선택', async () => {
    try {
      if (!(await pickDir())) return; // 취소
    } catch {
      return notice('저장 폴더를 고르지 못했습니다', '폴더에 쓸 권한이 없습니다 — 다시 눌러 폴더를 고르고 허용해 주세요', { error: true });
    }
    render(lastTarget, lastDash);
  }, 'btn savedir-pick');
  const name = dirName();
  pick.title = `${name ? `내려받기 → ${name} 폴더` : '내려받기 → 기본 다운로드 폴더'}\n${PICK_HINT}`; // 41차 저장 위치 + 42차 C드라이브 안내
  if (name) pick.append(el('span', 'savedir-name', ` · ${name}`)); // 고른 폴더 이름은 버튼 안 같은 줄
  bar.append(pick, ...bulk(), el('div', 'map-dock')); // 50차: [지도 보기] 알약은 지도가 나타날 자리 위(이 줄 오른쪽 끝)
  return bar;
}

// 28차: 편집 중이면 칸 둘이 앞에 붙는다 — [체크박스] ID [이름 수정][삭제] … (좁은 화면에서 가로 스크롤 없이 보이게)
// 62차: [체크박스] 칸은 편집이 아닐 때도 맨 앞(일괄 내려받기 고르기 — 편집과 같은 선택). 편집이면 [이름 수정][삭제] 칸만 더 붙는다.
const colCount = (editing) => (editing ? 10 : 9);
// 열 폭(px) — ID·조사자·주차·연장·상태·시작일·완료일·비고(53차: txt 칸 없음 — ID를 누르면 받는다). 36차: 표가 전체 폭이 되며 비고도 고정 폭(사용자 "비고칸이 너무
// 넓어") — 표 폭 = 칸 폭의 합(왼쪽 정렬, 남는 폭을 비고가 먹지 않는다). 긴 비고는 그 폭 안에서 줄바꿈. 편집 중이면 고르기·편집
// 칸이 붙는다(관리자 1184 — 1280px에서 칸 안, 그보다 좁으면 표 안 가로 스크롤). 조사자 칸은 이름이 글자라 좁다(자기 행은 날짜·상태 고르기).
// 38차: 이 값은 최소 폭 — 넓은 카드에선 표가 카드를 채우고 남는 폭은 칸마다 이 비율대로(fitCols, 비고 혼자 먹지 않음).
// 38차: 날짜 칸 +20(↺ 아이콘 자리 — 늘 비워 둠).
// 46차 fix(I1): 1440에서 지도가 옆이면 표 칸이 ≈747px(세로 스크롤바면 ≈732) — 완료일 날짜 입력까지(ID~완료일 합 ≤ 732)는
// 잘리지 않게 ID·조사자·연장·상태·날짜를 조금씩 줄였다. 그 뒤(비고·txt)는 종이 안 가로 스크롤 + 오른쪽 끝 신호, ID 칸은 붙어 있다.
// 62차: 맨 앞 고르기 칸(40)이 늘 붙는다 — 합·ID~완료일은 그대로 두려고 ID(첫 칸이 아니라 왼쪽 여백 20 → 8, 글자 자리 같음)·조사자·주차·연장·상태를 줄였다.
// 날짜 칸은 그대로(입력이 잘리지 않게). 편집을 켜고 꺼도 고르기 칸 폭은 같아 표가 흔들리지 않는다.
const COLS_ADMIN = [116, 80, 40, 56, 116, 142, 142, 184]; // + 고르기 40 = 합 916 · 고르기~완료일 732
const COLS_VIEW = [116, 72, 40, 56, 116, 142, 142, 184]; // + 고르기 40 = 합 908 · 고르기~완료일 724
export function colWidths(editing, admin = true) {
  const c = admin ? COLS_ADMIN : COLS_VIEW;
  return editing ? [40, c[0], 140, ...c.slice(1)] : [40, ...c];
}

function boundaryRow(dash, b, editing, kind) {
  const canEdit = dash.me.is_admin || (dash.me.is_surveyor && b.assignee === dash.me.name);
  const tr = el('tr', b.bid === selectedBid ? 'selected' : null);
  tr.dataset.bid = b.bid;
  tr.append(selectCell(kind, b, rerender)); // 62차: 늘(편집이 아니면 일괄 내려받기 고르기 — 같은 선택)
  tr.append(idCell(dash, b));
  if (editing) tr.append(editCell(dash, b, rerender)); // 16차 [편집]
  tr.append(
    assigneeCell(dash, b),
    el('td', 'num', b.week == null ? '' : String(b.week)),
    el('td', 'num', km(b.length_m)),
    statusCell(dash, b, canEdit),
    dateCell(dash, b, 'start', canEdit),
    dateCell(dash, b, 'end', canEdit),
    noteCell(dash, b, canEdit),
  );
  // 수정 컨트롤(select·input·button) 클릭은 지도 강조로 안 번진다.
  tr.addEventListener('click', (e) => {
    if (e.target.closest('select, input, button')) return;
    document.dispatchEvent(new CustomEvent('boundary:focus', { detail: { bid: b.bid } }));
  });
  return tr;
}

// 38차: 영상 조사 현황이 행을 바꾸면([삭제] → 비고 [현장 완료] 풀림) 표도 받은 행(같은 dash)으로 다시
document.addEventListener(VIDEO_CHANGED, () => lastTarget?.isConnected && render(lastTarget, lastDash));

// 지도에서 바운더리를 누르면(map.js가 쏜다) 그 행을 강조만 한다(스크롤 없음). 행 클릭도 같은 이벤트라 강조만 옮겨진다.
document.addEventListener('boundary:focus', (e) => {
  selectedBid = e.detail.bid;
  if (!lastTarget) return;
  for (const tr of lastTarget.querySelectorAll('tbody tr.selected')) tr.classList.remove('selected');
  const find = () => [...lastTarget.querySelectorAll('tbody tr')].find((r) => r.dataset.bid === selectedBid);
  let tr = find();
  // 15차: 긴 표에서 아직 안 그린 행이면 그 표가 거기까지 스크롤해 그린다(행이 그려질 때 selected는 boundaryRow가 붙인다).
  // 사용자: "지도에서 바운더리 눌러도 바운더리 현황으로 이동 안되게" — 지도에서 누르면 강조만(스크롤·표 이동 없음, 안 그린 행은 그려질 때 강조)
  const fromMap = e.detail.from === 'map';
  if (!tr && !fromMap) for (const sc of lastTarget.querySelectorAll('.list-kind .scroll')) if (sc.showBid?.(selectedBid)) tr = find();
  if (!tr) return;
  tr.classList.add('selected');
  if (!fromMap) enter(tr); // 46차 A2: 고른 행이 한 번 짧게 떠오름(app.css tr.enter)
});

// 46차 A2: 상태 거르기를 누르면 켜짐 표시가 누른 칸으로 미끄러진다 — 다시 그린 뒤 옛 자리에서 새 자리로(transform만, 180 ms).
function slideFilter(kind, from) {
  const wrap = lastTarget?.querySelector(`.list-kind[data-kind="${kind}"] .status-filters`);
  const on = wrap?.querySelector('.status-filter.on');
  if (!on || !from || reducedMotion()) return;
  const w = on.offsetWidth;
  const ghost = el('i', 'seg-ghost');
  ghost.style.cssText = `width:${w}px;transform:translateX(${from.x}px) scaleX(${from.w / w})`;
  wrap.append(ghost);
  wrap.classList.add('sliding');
  ghost.getBoundingClientRect(); // 옛 자리를 먼저 그리게
  ghost.style.transform = `translateX(${on.offsetLeft}px)`;
  const done = () => {
    ghost.remove();
    wrap.classList.remove('sliding');
  };
  ghost.addEventListener('transitionend', done, { once: true });
  setTimeout(done, 300); // 탭이 숨겨져 transitionend가 안 와도
}

function statusButtons(rows, filterState, kind) {
  const wrap = el('span', 'status-filters');
  for (const [value, label] of [
    ['', '전체'],
    ['완료', '완료'],
    ['진행중', '진행중'],
    ['진행예정', '진행예정'],
  ]) {
    const count = applyFilter(rows, { ...filterState, status: value }).length;
    const on = filterState.status === value;
    wrap.append(
      button(
        `${label} ${count}`,
        () => {
          filterState.status = value;
          const was = wrap.querySelector('.status-filter.on');
          const from = was && { x: was.offsetLeft, w: was.offsetWidth };
          render(lastTarget, lastDash);
          slideFilter(kind, from);
        },
        `btn status-filter${on ? ' on' : ''}`,
      ),
    );
  }
  return wrap;
}

function dateRangeInput(id, value, onChange) {
  const input = document.createElement('input');
  input.type = 'date';
  input.id = id;
  input.value = value || '';
  input.addEventListener('change', () => onChange(input.value));
  return input;
}

// 순서는 brief 고정: [오늘 완료] 토글 · 검색 · 조사자 · 상태 버튼 묶음 · 완료일 기간.
function tools(dash, kind, rows) {
  const filterState = filterStates[kind];
  const wrap = el('div', 'tools');

  const day = todayDoneDay(dash);
  const toggle = button(
    todayDoneLabel(day, dash.today) ?? '오늘 완료',
    () => {
      filterState.doneOn = filterState.doneOn ? null : day;
      render(lastTarget, lastDash);
    },
    `btn today-toggle${filterState.doneOn ? ' on' : ''}`,
  );
  toggle.disabled = day == null;
  toggle.setAttribute('aria-pressed', String(Boolean(filterState.doneOn)));
  wrap.append(toggle, el('span', 'sep'));

  const search = document.createElement('input');
  search.id = idOf(kind, 'list-search');
  search.type = 'search';
  search.className = 'search';
  search.placeholder = 'ID 검색';
  search.value = filterState.q;
  search.addEventListener('input', () => {
    filterState.q = search.value;
    render(lastTarget, lastDash);
  });
  wrap.append(search);

  const assigneeSelect = document.createElement('select');
  assigneeSelect.id = idOf(kind, 'list-assignee-filter');
  assigneeSelect.append(new Option('조사자 전체', ''), new Option('미배정', '__none__'));
  for (const name of assigneeNames(dash, rows)) assigneeSelect.append(new Option(name, name));
  assigneeSelect.value = filterState.assignee;
  assigneeSelect.addEventListener('change', () => {
    filterState.assignee = assigneeSelect.value;
    render(lastTarget, lastDash);
  });
  wrap.append(assigneeSelect, statusButtons(rows, filterState, kind), el('span', 'sep'));

  const dates = el('span', 'dates');
  dates.append(
    document.createTextNode('완료일'),
    dateRangeInput(idOf(kind, 'list-from'), filterState.from, (v) => {
      filterState.from = v;
      render(lastTarget, lastDash);
    }),
    document.createTextNode('~'),
    dateRangeInput(idOf(kind, 'list-to'), filterState.to, (v) => {
      filterState.to = v;
      render(lastTarget, lastDash);
    }),
  );
  // 102차: [오늘 보기] 뺌(사용자 「오늘보기 버튼 빼」 — [오늘 완료]와 같은 것). 골목길만 [완료 바운더리](93차).
  wrap.append(dates);
  if (kind === 'alley') {
    const doneBtn = button('완료 바운더리', () => doneIdsDialog(rows));
    doneBtn.id = idOf(kind, 'list-done-ids');
    wrap.append(doneBtn);
  }

  return wrap;
}

function doneIdsDialog(rows) {
  const text = doneIdsText(rows);
  const n = rows.filter((b) => b.status === '완료').length;
  const area = el('textarea', 'done-ids');
  area.readOnly = true;
  area.rows = 6;
  area.value = text;
  area.setAttribute('aria-label', '완료 바운더리 ID');
  area.addEventListener('focus', () => area.select());
  const copy = button('복사', async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = '복사됨';
    } catch {
      area.select(); // 클립보드가 막힌 브라우저 — 골라 두면 Ctrl+C
    }
  }, 'btn sm');
  copy.disabled = !n;
  const line = el('div', 'done-ids-copy');
  line.append(el('span', 'lab', n ? `${n}개` : '완료된 바운더리가 없습니다'), copy);
  notice('완료 바운더리', [area, line]);
}

function head(label, total, filteredCount, toggle) {
  const h = el('div', 'card-head');
  h.append(el('h2', null, `${label} 현황`), ...(toggle ? [toggle] : []), el('span', 'count', `${total}개 중 ${filteredCount}개 · 지도도 같이 걸러짐`));
  return h;
}

const rerender = () => render(lastTarget, lastDash);

// 15차(속도): 행이 많은 표(리야드 ≈1,200개)는 보이는 데 + 앞뒤 여유만 그리고 나머지는 높이만 채운 빈 행 — 다 그리면
// 행마다 날짜 입력 2개·select가 있어 그리기 한 번에 3초가 넘었다(60초 새로고침·수정 한 번마다). WINDOW_MIN 이하면 전부 그린다.
// ponytail: 행 높이는 그린 행의 평균으로 어림 — 긴 비고로 줄바꿈된 행이 많으면 빈 행 높이가 조금 어긋난다(스크롤하면 다시 맞춘다).
const WINDOW_MIN = 150;
const WINDOW_ROWS = 60; // 한 번에 그리는 행(360px 칸 ≈ 11행)
const WINDOW_LEAD = 20; // 보이는 첫 행 앞에 미리 그려 두는 행
const rowHs = {}; // kind -> 그린 행 높이(px). 표마다(메인 ID는 줄바꿈돼 더 높다) — 화면에 붙은 뒤 실제 값으로 고친다

function padRow(h, editing) {
  const tr = el('tr', 'row-pad');
  tr.setAttribute('aria-hidden', 'true');
  const td = el('td');
  td.colSpan = colCount(editing);
  td.style.cssText = `height:${h}px;padding:0;border:0`;
  tr.append(td);
  return tr;
}

/** 101차(사용자 「끝까지 내렸다가 다시 올라오면 젤 위 행들이 안 보여」): 창을 옮길지 — 15행 미만 움직임은 안 옮기지만, 맨 위(0)·맨 끝에
 * 닿았는데 창이 거기 아니면 옮긴다(안 옮기면 0..start-1 행·끝 행이 빈 행으로 남았다). */
export function windowMoves(want, start, total) {
  if (start < 0) return true;
  const last = Math.max(0, total - WINDOW_ROWS);
  return Math.abs(want - start) >= 15 || (want === 0 && start !== 0) || (want === last && start !== last);
}

function windowRows(scroll, tbody, dash, filtered, top, kind, editing) {
  let start = -1;
  const fill = (force) => {
    let rowH = rowHs[kind] ?? 33;
    const drawn = tbody.querySelectorAll('tr:not(.row-pad)');
    if (scroll.isConnected && drawn.length) {
      const h = (drawn[drawn.length - 1].getBoundingClientRect().bottom - drawn[0].getBoundingClientRect().top) / drawn.length;
      if (h > 0 && Math.abs(h - rowH) > 2) { // 2px 미만 차이로는 다시 안 잰다(높이가 섞인 구간에서 튀지 않게)
        rowH = rowHs[kind] = h;
        force = true;
      }
    }
    const scrollTop = scroll.isConnected ? scroll.scrollTop : top;
    const want = Math.max(0, Math.min(filtered.length - WINDOW_ROWS, Math.floor(scrollTop / rowH) - WINDOW_LEAD));
    if (!force && !windowMoves(want, start, filtered.length)) return;
    // 저장 전(change 전) 값이 든 날짜 입력에 포커스가 있으면 그 행이 창 밖으로 나가는 동안은 창을 안 옮긴다 — 값이 사라진다(M3).
    // select·[내려받기]·값 그대로인 날짜에 포커스가 있을 뿐이면 창은 스크롤을 따라간다(fix round 2 N1).
    const active = tbody.contains(document.activeElement) ? document.activeElement : null;
    const unsaved = active?.matches('input.row-date') && (active.value !== active.defaultValue || active.validity.badInput); // 반만 친 날짜(value '')도 저장 전
    const focused = unsaved ? active.closest('tr')?.dataset.bid : null;
    if (focused && start >= 0) {
      const i = filtered.findIndex((b) => b.bid === focused);
      if (i >= 0 && (i < want || i >= want + WINDOW_ROWS)) return;
    }
    start = want;
    const end = Math.min(filtered.length, start + WINDOW_ROWS);
    const captured = captureFocus(tbody);
    const rows = filtered.slice(start, end).map((b) => boundaryRow(dash, b, editing, kind));
    if (start > 0) rows.unshift(padRow(start * rowH, editing));
    if (end < filtered.length) rows.push(padRow((filtered.length - end) * rowH, editing));
    tbody.replaceChildren(...rows);
    restoreFocus(tbody, captured);
  };
  fill(true);
  scroll.addEventListener('scroll', () => fill(false), { passive: true });
  scroll.refill = () => fill(false); // render()가 붙이고 스크롤을 되돌린 뒤 — 실제 위치·행 높이로 다시
  // 지도에서 고른 바운더리가 아직 안 그린 행이면 그 행까지 스크롤해 그린다(boundary:focus).
  scroll.showBid = (bid) => {
    const i = filtered.findIndex((b) => b.bid === bid);
    if (i < 0) return false;
    scroll.scrollTop = Math.max(0, i * (rowHs[kind] ?? 33) - scroll.clientHeight / 2);
    fill(true);
    return true;
  };
}

// 103차(사용자 「각 바운더리 속성별로 필터할 수 있게 해줘. 속성 줄에 만들어줘」): 머리 칸 = 고르기 상자(첫 줄 = 칸 이름 = 전체).
// 조사자·상태는 위 줄 필터와 같은 값(filterState) — 어느 쪽에서 골라도 둘 다 바뀐다.
const COL_FILTER = { 조사자: 'assignee', 주차: 'week', '연장 km': 'len', 상태: 'status', 시작일: 'start', 완료일: 'end', 비고: 'note' };
function colFilterHead(kind, rows, text, key) {
  const f = filterStates[kind];
  const sel = document.createElement('select');
  sel.id = idOf(kind, `col-${key}`);
  sel.className = `col-filter${f[key] ? ' on' : ''}`;
  sel.setAttribute('aria-label', `${text} 거르기`);
  sel.append(new Option(text, ''));
  const opts = colOptions(rows, key);
  if (f[key] && !opts.some(([v]) => v === f[key])) opts.unshift([f[key], f[key], 0]); // 고른 값이 사라져도 보이게
  for (const [v, t, n] of opts) sel.append(new Option(`${t} (${n})`, v));
  sel.value = f[key];
  sel.addEventListener('change', () => {
    f[key] = sel.value;
    if (key === 'end' && sel.value) Object.assign(f, { from: '', to: '', doneOn: null }); // 완료일 하루 고르기 = 기간·[오늘 완료] 풂
    render(lastTarget, lastDash);
  });
  return sel;
}

function scrollTable(dash, filtered, editing = false, top = 0, kind = 'alley', rows = filtered) {
  const scroll = el('div', 'scroll');
  const table = document.createElement('table');
  if (editing) table.className = 'editing'; // 46차: 편집 중엔 ID 칸을 붙이지 않는다(앞에 고르기 칸)
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.append(selectAllHead(kind, filtered, rerender)); // 보이는(필터된) 행 전체
  for (const [text, cls] of [['ID', 'bid'], ...(editing ? [['편집', null]] : []), ['조사자', null], ['주차', 'num'], ['연장 km', 'num'], ['상태', 'st'], ['시작일', null], ['완료일', null], ['비고', null]]) {
    const th = el('th', cls, COL_FILTER[text] ? null : text);
    if (COL_FILTER[text]) th.append(colFilterHead(kind, rows, text, COL_FILTER[text]));
    headRow.append(th);
  }
  thead.append(headRow);
  // 칸 폭 고정(table-layout: fixed) — 버튼·안내가 생기고 없어져도 표가 흔들리지 않는다(사용자 2026-11-07). 38차: 카드 폭을
  // 채운다(빈 띠 없음) — 칸은 px 폭의 비율, 표 최소 폭 = px 폭의 합(그보다 좁으면 카드 안 가로 스크롤).
  fitCols(table, colWidths(editing, !!dash.me?.is_admin));

  const tbody = document.createElement('tbody');
  if (filtered.length === 0) {
    const tr = el('tr');
    const td = el('td', 'list-empty', '조건에 맞는 바운더리가 없습니다');
    td.colSpan = colCount(editing);
    tr.append(td);
    tbody.append(tr);
  } else if (filtered.length > WINDOW_MIN) {
    windowRows(scroll, tbody, dash, filtered, top, kind, editing);
  } else {
    for (const b of filtered) tbody.append(boundaryRow(dash, b, editing, kind));
  }
  table.append(thead, tbody);
  scroll.append(table);
  hoverRows(tbody);
  return scroll;
}

// 46차 fix(I2): 행에 올리거나(포인터) 행 안에 포커스가 들어오면 지도에서 그 바운더리 테두리만 굵게(map.js 'boundary:hover' —
// 옮기기·확대 없음). 60 ms 모아 한 번만, 벗어나면 지운다. 누르기(boundary:focus)는 그대로.
let hoverTimer = 0;
let hoverSent = null;
function hoverTo(bid) {
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (bid === hoverSent) return;
    hoverSent = bid;
    document.dispatchEvent(new CustomEvent('boundary:hover', { detail: { bid } }));
  }, 60);
}
function hoverRows(tbody) {
  const rowBid = (e) => e.target.closest?.('tr[data-bid]')?.dataset.bid ?? null;
  tbody.addEventListener('pointerover', (e) => hoverTo(rowBid(e)));
  tbody.addEventListener('pointerleave', () => hoverTo(null));
  tbody.addEventListener('focusin', (e) => hoverTo(rowBid(e)));
  tbody.addEventListener('focusout', () => hoverTo(null));
}

function foot(sum) {
  return el('div', 'foot', `필터 결과 합계: ${sum.count}개 · ${km(sum.length_m)} km`);
}

// target(빈 컨테이너)에 바운더리 현황 카드를 그린다. main.js가 대시보드 전체 새로고침마다(60초 폴링 포함)
// 매번 다시 부른다 — filterState·pending은 모듈 전역이라 그대로 남고, 행은 dash.boundaries로 새로 그린다.
// decorate(target, dash) = 그린 뒤 덧붙이기(main.js → assign.js의 [구역 자동 배분]·토스트). 필터를 바꿔 list.js가 스스로 다시
// 그릴 때도 마지막 decorate를 다시 부른다 — 안 그러면 필터 뒤 버튼이 사라진다.
let lastDecorate = null;
export function render(target, dash, decorate = lastDecorate) {
  lastDecorate = decorate;
  if (dash.city_id !== lastCityId) {
    lastCityId = dash.city_id; // 도시를 바꾸면 이전 도시의 필터·저장 상태를 들고 가지 않는다.
    filterStates = { main: freshFilter(), alley: freshFilter() };
    pending.clear();
    selectedBid = null;
    scrollPos = {};
    scrollFilter = {};
    resetEdit();
  }
  lastTarget = target;
  lastDash = dash;
  pruneSelection(dash.boundaries); // 28차: 지워졌거나 이름이 바뀐 bid는 고른 것에서 뺀다
  loadTxtLists(dash.city_id);
  if (dirName() == null && dirSupported()) savedDir().then((h) => h && lastTarget && render(lastTarget, lastDash)); // 저장해 둔 폴더 이름

  // 포커스된 컨트롤(검색창·행별 날짜·배정 select 등, 전부 안정적인 id가 있다)의 값·커서 위치는 통째로 다시
  // 그려도 유지한다 — list.js 자신이 부르는 재렌더(필터 변경·저장 완료)는 target이 그대로라 여기서 잡힌다.
  // main.js가 renderDashboard로 target 자체를 통째로 갈아 끼우는 경로(60초 폴링 등)는 그 전에 focus가 이미
  // body로 빠지므로 main.js가 자기 쪽에서 따로 captureFocus/restoreFocus를 부른다(main.js 참고).
  const captured = captureFocus(target);

  // 메인도로 바운더리가 없는 도시는 메인도로 칸을 비운다(제목 + 한 줄, 표·[자동 배분] 없음 — list-kind가 아니라
  // assign.js가 버튼을 안 붙인다). 지도에는 두 표의 필터 결과를 합쳐 보낸다.
  // 지금 붙어 있는 표의 위치가 가장 정확하다(scroll 이벤트는 다음 프레임에야 와서 방금 움직인 것은 아직 안 적혔을 수 있다).
  // 15차: 표를 만들기 전에 — 긴 표는 이 위치의 행부터 그린다.
  for (const sc of target.querySelectorAll('.list-kind .scroll')) scrollPos[sc.closest('.list-kind').dataset.kind] = [sc.scrollTop, sc.scrollLeft];
  for (const [kind] of KINDS) {
    const f = JSON.stringify(filterStates[kind]);
    if (scrollFilter[kind] !== undefined && scrollFilter[kind] !== f) delete scrollPos[kind];
    scrollFilter[kind] = f;
  }
  const sections = [];
  const shown = [];
  for (const [kind, label] of KINDS) {
    const rows = dash.boundaries.filter((b) => kindOf(b) === kind);
    if (kind === 'main' && rows.length === 0) {
      const empty = el('section', 'card list-main-empty');
      const h = el('div', 'card-head');
      h.append(el('h2', null, `${label} 현황`));
      empty.append(h, el('p', 'list-empty-line', '메인도로 바운더리가 없습니다'));
      sections.push(empty);
      continue;
    }
    const filtered = applyFilter(rows, filterStates[kind]);
    const section = el('section', `card list-kind ${kind === 'main' ? 'list-main' : 'list'}`);
    section.dataset.kind = kind;
    const editing = dash.me.is_admin && isEditing(kind);
    const table = scrollTable(dash, filtered, editing, scrollPos[kind]?.[0] ?? 0, kind, rows);
    table.addEventListener('scroll', () => (scrollPos[kind] = [table.scrollTop, table.scrollLeft]), { passive: true });
    const h = head(label, rows.length, filtered.length, dash.me.is_admin ? editToggle(kind, rerender) : null); // [편집] — 관리자만
    const tableWrap = el('div', 'scroll-wrap'); // 46차 fix(I1): 오른쪽 끝 '더 있음' 신호(app.css ::after, 스크롤 타임라인)
    tableWrap.append(table);
    const stale = kind === 'main' ? linkStaleText(dash.link_stale_main ?? 0) : null; // 63차 리뷰: 옛 링크 기준 묶음 — 표 위 한 줄만(행엔 없음)
    section.append(h, ...(stale ? [Object.assign(el('p', 'list-link-stale imp-warn', stale), { id: 'list-link-stale' })] : []),
      ...(editing ? [editBar(dash, kind, label, filtered, rerender)] : []), tools(dash, kind, rows), tableWrap, foot(summary(filtered)));
    sections.push(section);
    shown.push(...filtered);
  }
  const winY = window.scrollY;
  const pill = target.querySelector('.map-dock')?.firstChild; // 50차: 표만 다시 그릴 때도 [지도 ▸] 알약(main.js가 넣음)은 옮겨 붙인다
  const bar = saveDirBar(dash);
  if (pill) bar.querySelector('.map-dock').append(pill);
  target.replaceChildren(bar, ...sections);
  setSelectCtx({ dash, single: (b, file) => download(lastDash, b, file), rerender, assignee: (k) => filterStates[k].assignee }); // 77차 탭 줄 단추
  decorate?.(target, dash);
  for (const sc of target.querySelectorAll('.list-kind .scroll')) {
    const pos = scrollPos[sc.closest('.list-kind').dataset.kind];
    if (pos) [sc.scrollTop, sc.scrollLeft] = pos;
    sc.refill?.();
  }
  if (window.scrollY !== winY) window.scrollTo(window.scrollX, winY); // 잠깐 짧아진 문서가 창 스크롤을 끌어올렸으면 되돌린다

  restoreFocus(target, captured);

  document.dispatchEvent(new CustomEvent('filter:change', { detail: { list: shown } }));
}
