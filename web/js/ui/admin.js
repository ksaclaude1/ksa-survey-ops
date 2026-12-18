// 사용자 관리·설정 대화상자(설계서 §5, Task 21). 헤더 [사용자 관리]/[설정](header.js의 onUsersClick/
// onSettingsClick, main.js가 연다)에서 연다. city_import.js/sheet_import.js/dashboard.js의 조사기간
// 대화상자와 같은 이유로 document.body에 붙는다(main.js가 60초마다 #app-header·#app를 다시 그려도 영향 없음).
import { el, button, captureFocus, restoreFocus, notice } from './dom.js';
import { call, reportError, errDetail } from '../api.js';
import { apiErrorText } from './errors.js';
import { riyadhTime } from './failure_log.js';
import { REFRESH_EVENT } from './dashboard.js';
import { parseNames } from '../lib/names.js';
import { installerAdminField, etcBaseAdminField } from './installer.js';
import { etcImportField } from './etc_import.js';
import { driveFoldersField } from './drive_folders.js';
import { apiSettingsButton } from './api_settings.js';
import { controlInfoAdminField, n1ParAdminField } from './control_info.js';
import { holidaysAdminField } from './holidays.js';
import { failureLogField } from './failure_log.js';

// app.ts userNameArg와 같다(brief): / \ : * ? " < > | 금지, 끝 마침표 금지, 1~20자. 호출 쪽(addUser)이 먼저
// trim()하므로 앞뒤 공백 검사는 여기선 항상 통과해 의미가 없다(리뷰 fix round 1) — 뺐다. 기기 이름·방향 문자
// 같은 나머지 validSegment 예외는 서버가 다시 막는다(bad_request) — 화면은 자주 쓰는 실수만 미리 막는다.
const BAD_NAME = /[/\\:*?"<>|]/;
const PIN_RE = /^\d{1,6}$/;

function validUserName(name) {
  return name.length >= 1 && name.length <= 20 && !BAD_NAME.test(name) && !name.endsWith('.');
}

function field(label, id, ...children) {
  const wrap = el('div', 'field');
  const lab = el('label', null, label);
  lab.htmlFor = id;
  wrap.append(lab, ...children);
  return wrap;
}

function pinInput(id) {
  const input = el('input');
  input.type = 'password';
  input.inputMode = 'numeric';
  input.maxLength = 6;
  input.id = id;
  input.autocomplete = 'off';
  return input;
}

function notifyRefresh() {
  document.dispatchEvent(new CustomEvent(REFRESH_EVENT));
}

// SQL(app_user_save, 20261103000400_admin.sql)은 자기 자신의 관리자 해제·비활성화와 마지막 활성 관리자의
// 관리자 해제·비활성화를 똑같이 'conflict'로 돌린다 — 실제로는 자기 자신 쪽만 도달한다(다른 사람을 바꿀 땐
// 부르는 사람 자신이 늘 "다른 활성 관리자" 하나로 잡혀 마지막일 수 없다, SQL 주석 참고). 화면은 그 사정과
// 무관하게 지금 명단에 이 사람 말고 활성 관리자가 남아 있는지로 문구를 고른다: 없으면 진짜 마지막 관리자,
// 있으면 "자기 자신은 못 바꾼다"는 규칙에 걸린 것.
function conflictMessage(row, users) {
  const otherActiveAdmin = users.some((u) => u.name !== row.name && u.active && u.is_admin);
  return otherActiveAdmin ? '자기 자신의 관리자 권한·사용 여부는 바꿀 수 없습니다' : '마지막 관리자는 해제할 수 없습니다';
}

// forbidden(20261104000400_owner.sql): 소유자 화면이면 소유자 행의 관리자 해제·비활성화(체크는 막아 두지만 방어),
// 소유자 아닌 관리자 화면이면 그사이 대상이 관리자가 된 경우(오래된 명단).
function saveErrorMessage(e, row, users, owner) {
  if (e?.code === 'conflict') return conflictMessage(row, users);
  return apiErrorText(e, {
    forbidden: owner ? '소유자의 관리자 권한·사용 여부는 바꿀 수 없습니다' : '관리자 계정은 소유자만 바꿀 수 있습니다',
    bad_request: '값을 다시 확인해 주세요',
  });
}

// 37차 역할(관리자 체크와 따로): 값 → is_surveyor·is_field. 현장 조사자 = 조사자 + [현장 완료] 체크(114차: 완료는 남들과 같고 완료되면 현장 완료도 체크 — 서버가 같은 규칙).
export const ROLES = [['none', '조사 안 함'], ['surveyor', '조사자'], ['field', '현장 조사자']];
const ROLE_LABEL = Object.fromEntries(ROLES);
export const roleOf = (u) => (!u.is_surveyor ? 'none' : u.is_field ? 'field' : 'surveyor');
export const roleFields = (v) => ({ is_surveyor: v !== 'none', is_field: v === 'field' });
const fieldsOf = (row) => ({ is_admin: row.is_admin, is_surveyor: row.is_surveyor, active: row.active, is_field: !!row.is_field, is_viewer: !!row.is_viewer });

// 74차 이름 바꾸기 — 서버(app_user_rename_check)와 같은 규칙: 이름 규칙 · 지금 이름과 다름 · 다른 사람과 같은 이름 아님(대소문자·공백 무시).
// '' = 통과. 숨은 계정·지운 사람(이름표)과 겹치는 건 화면이 모른다 — 서버가 400·409로 다시 막는다.
const nameKey = (n) => n.normalize('NFC').toLowerCase().replace(/\s/g, '');
export function renameError(name, oldName, users) {
  if (!validUserName(name)) return '이름을 다시 확인해 주세요 (1~20자, / \\ : * ? " < > | 금지, 끝 마침표 금지)';
  if (name === oldName) return '지금 이름과 같습니다';
  if (users.some((u) => u.name !== oldName && nameKey(u.name) === nameKey(name))) return '이미 있는 이름입니다';
  return '';
}

const leftOf = (e) => Number(/^left_(\d+)$/.exec(e?.detail ?? '')?.[1] ?? 0);
/** user_rename 실패 문구. */
export function renameFailText(e) {
  if (e?.code === 'drive_rename_failed') {
    const n = leftOf(e);
    return n ? `Drive 이름을 바꾸다 멈췄습니다 — ${n}개가 새 이름으로 남았습니다. 같은 이름으로 다시 하면 이어서 맞춥니다`
      : 'Drive 폴더 이름을 바꾸지 못해 아무것도 바꾸지 않았습니다 — 잠시 뒤 다시 해 주세요';
  }
  if (e?.code === 'rename_split') {
    return `이름은 바뀌지 않았는데 Drive ${leftOf(e)}개가 새 이름으로 남았습니다 — 같은 이름으로 다시 하면 맞춰집니다`;
  }
  return apiErrorText(e, {
    conflict: '이미 있는 이름입니다(지운 사람의 기록 이름 포함)',
    drive_conflict: 'Drive에 새 이름의 조사 폴더가 이미 있습니다 — Drive에서 정리한 뒤 다시 해 주세요',
    forbidden: '바꿀 수 없는 사람입니다(본인·소유자, 관리자 계정은 소유자만)',
    not_found: '사용자를 찾을 수 없습니다',
    bad_request: '쓸 수 없는 이름입니다',
  });
}

/** 74차 삭제 확인 글 — user_delete_info 응답. */
export function deleteSummary(info) {
  return `배분된 진행예정 바운더리 ${info.planned}개는 미배정으로 돌아갑니다 · 진행중 ${info.doing}개·완료 ${info.done}개는 기록으로 이름이 남습니다 · 일일 기록과 올린 조사 파일은 그대로 남습니다`;
}

/**
 * 대화상자를 연다. dash = main.js의 current(app_dashboard 응답) — me.name(본인 PIN 변경 뒤 로그인 화면으로
 * 보내는 판단)과 me.owner만 쓴다. 소유자가 아닌 관리자는 관리자 체크를 못 보고, 관리자 행은 읽기 전용(SQL이
 * 같은 규칙을 'forbidden'으로 다시 막는다).
 */
export function openUsers(dash) {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'users-title');
  const title = el('h2', null, '사용자 관리');
  title.id = 'users-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);
  const body = el('div', 'dlg-body');
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();

  const owner = dash.me.owner === true;
  let users = [];
  const pending = new Map(); // name -> {state:'saving', fields} — 40차: 실패는 표 밑 줄 대신 대화상자
  const pinOpen = new Set(); // 지금 PIN 바꾸기 폼이 열려 있는 이름들
  let bulkResult = ''; // 마지막 [여러 명 추가] 결과 문구 — load()로 다시 그려도 남긴다
  let bulkLeft = ''; // 그때 실패한 이름들(칸에 다시 채운다)

  async function load() {
    body.replaceChildren(el('p', 'dlg-msg', '불러오는 중'));
    try {
      ({ users } = await call('users', {}, { key: 'users' }));
      render();
    } catch (e) {
      body.replaceChildren(el('p', 'dlg-msg', apiErrorText(e, { forbidden: '관리자만 할 수 있습니다' })));
    }
  }

  // pending.fields = 저장 중인 값 그대로(클릭한 체크 포함) — row는 성공해야만 갈아 끼우므로, 저장 중엔
  // checkboxCell이 이걸로 그려야 막 클릭한 체크가 응답 오기 전까지 잠깐 옛 값으로 되돌아가 보이지 않는다
  // (리뷰 fix round 1: row[name] 그대로 쓰면 disabled=true인 채 옛 값이 보였다가 성공 시에만 바뀌어 깜빡였다).
  async function saveUser(row, fields) {
    pending.set(row.name, { state: 'saving', fields });
    render();
    try {
      // 요청 필드명은 'admin' — Cloudflare WAF가 "is_admin":false를 요청 바디에서 막는다(app.ts 참고).
      // fields는 항상 {is_admin, is_surveyor, active, is_field}(checkboxCell·roleCell이 그 모양으로 만든다) — is_admin은 admin,
      // is_field는 field로 바꿔 보낸다(37차 현장 조사자).
      const { is_admin, is_field, is_viewer, ...rest } = fields; // 171차 열람자 = viewer
      const updated = await call('user_save', { name: row.name, admin: is_admin, field: !!is_field, viewer: !!is_viewer, ...rest }, { key: `user_save:${row.name}` });
      const idx = users.findIndex((u) => u.name === row.name);
      if (idx >= 0) users[idx] = updated;
      pending.delete(row.name);
      notifyRefresh();
    } catch (e) {
      pending.delete(row.name);
      render();
      return notice('저장하지 못했습니다', `${row.name} — ${saveErrorMessage(e, row, users, owner)}`, { error: true });
    }
    render();
  }

  function checkboxCell(row, name, p) {
    const td = el('td');
    const input = el('input');
    input.type = 'checkbox';
    const saving = p?.state === 'saving';
    input.checked = saving ? p.fields[name] : row[name];
    // 소유자 본인 행의 관리자·사용 중은 서버가 늘 막는다(forbidden) — 누를 수 없게 둔다.
    const ownerSelf = owner && row.name === dash.me.name && (name === 'is_admin' || name === 'active');
    input.disabled = saving || ownerSelf;
    input.setAttribute('aria-label', `${row.name} ${{ is_admin: '관리자', is_viewer: '열람자', is_surveyor: '조사자', active: '사용 중' }[name]}`);
    input.addEventListener('change', () => {
      saveUser(row, { ...fieldsOf(row), [name]: input.checked });
    });
    td.append(input);
    return td;
  }

  // 37차 역할: 관리자(위 체크, 소유자 규칙 그대로)와 따로 — 조사 안 함 / 조사자 / 현장 조사자 하나 고르기(is_surveyor·is_field).
  function roleCell(row, p) {
    const td = el('td');
    const select = document.createElement('select');
    select.className = 'role-select';
    select.setAttribute('aria-label', `${row.name} 역할`);
    for (const [v, label] of ROLES) select.append(new Option(label, v));
    const saving = p?.state === 'saving';
    select.value = roleOf(saving ? p.fields : row);
    select.disabled = saving;
    select.addEventListener('change', () => saveUser(row, { ...fieldsOf(row), ...roleFields(select.value) }));
    td.append(select);
    return td;
  }

  function pinForm(row) {
    const wrap = el('span', 'pin-change');
    const pin1 = pinInput(`pin-${row.name}-1`);
    const pin2 = pinInput(`pin-${row.name}-2`);
    pin1.setAttribute('aria-label', `${row.name} 새 PIN`);
    pin2.setAttribute('aria-label', `${row.name} 새 PIN 확인`);
    // 40차: 칸 안 한 줄 — 위 안내 줄은 입력 툴팁(+ 접근 가능한 설명), 오류는 대화상자
    for (const pin of [pin1, pin2]) pin.title = '바꾸면 그 사람은 모든 기기에서 다시 로그인해야 합니다';
    const ok = button('확인', () => change(), 'btn sm primary');
    const cancel = button('취소', () => {
      pinOpen.delete(row.name);
      render();
    }, 'btn sm');
    wrap.append(pin1, pin2, ok, cancel);
    const fail = (text) => notice('PIN을 바꾸지 못했습니다', text, { error: true });

    async function change() {
      if (!PIN_RE.test(pin1.value) || pin1.value !== pin2.value) return fail('PIN 숫자 1~6자리를 두 번 같게 넣어 주세요');
      ok.disabled = true;
      cancel.disabled = true;
      try {
        await call('user_set_pin', { name: row.name, pin: pin1.value }, { key: `user_set_pin:${row.name}` });
        pinOpen.delete(row.name);
        notifyRefresh();
        if (row.name === dash.me.name) {
          // 내 PIN이 바뀌어 지금 들고 있는 토큰이 끝났다 — 다음 API 호출(방금 쏜 REFRESH_EVENT가 main.js의
          // refresh()를 돌려 그 dashboard 호출)이 401을 받아 onUnauthorized(login)로 자동 전환된다.
          body.replaceChildren(el('p', 'dlg-msg', 'PIN이 바뀌어 다시 로그인합니다'));
          return;
        }
        render();
      } catch (e) {
        ok.disabled = false;
        cancel.disabled = false;
        fail(apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '사용자를 찾을 수 없습니다', bad_request: 'PIN을 다시 확인해 주세요' }));
      }
    }
    return wrap;
  }

  // 소유자가 아닌 관리자의 화면: 관리자 칸은 글자로만, 관리자 행은 체크 없이 읽기 전용(PIN 버튼은 자기 행만 — 자기
  // PIN은 누구나 바꾼다, 리뷰 1차 판정).
  function readOnlyCell(row, name) {
    return el('td', null, row[name] ? '예' : '–');
  }

  function userRow(row) {
    const tr = el('tr');
    const p = pending.get(row.name);
    const saving = p?.state === 'saving';
    const nameTd = el('td', null, row.name);
    if (saving) { // 40차: 이름 옆 '저장 중' 글자 대신 행을 흐리게(칸 크기 그대로)
      tr.classList.add('saving');
      tr.setAttribute('aria-busy', 'true');
    }
    const locked = !owner && row.is_admin;
    const cell = (name) => (locked ? readOnlyCell(row, name) : checkboxCell(row, name, p));
    const role = locked ? el('td', null, ROLE_LABEL[roleOf(row)]) : roleCell(row, p);
    // 171차 열람자: 관리자는 이미 다 가져 칸을 비운다(–)
    const viewer = row.is_admin ? el('td', null, '–') : cell('is_viewer');
    tr.append(nameTd, owner ? checkboxCell(row, 'is_admin', p) : readOnlyCell(row, 'is_admin'), viewer, role, cell('active'));
    const pinTd = el('td');
    if (locked && row.name !== dash.me.name) {
      // 읽기 전용 — PIN 버튼 없음
    } else if (pinOpen.has(row.name)) {
      pinTd.append(pinForm(row));
    } else {
      const pinBtn = button('PIN 바꾸기', () => {
        pinOpen.add(row.name);
        render();
      }, 'btn sm');
      pinBtn.disabled = saving;
      pinTd.append(pinBtn);
    }
    tr.append(pinTd);
    // 74차: 이름 바꾸기·삭제 — 본인은 안 됨(토큰이 끝난다), 관리자 계정은 소유자만(SQL이 같은 규칙)
    const manageTd = el('td', 'user-manage');
    if (!locked && row.name !== dash.me.name) {
      const renameBtn = button('이름 바꾸기', () => openRename(row), 'btn sm');
      const deleteBtn = button('삭제', () => openDelete(row), 'btn sm danger');
      renameBtn.disabled = deleteBtn.disabled = saving;
      renameBtn.setAttribute('aria-label', `${row.name} 이름 바꾸기`);
      deleteBtn.setAttribute('aria-label', `${row.name} 삭제`);
      manageTd.append(renameBtn, deleteBtn);
    }
    tr.append(manageTd);
    return tr;
  }

  // 74차 [이름 바꾸기]: 화면 안 대화상자 — 새 이름 → user_rename(서버: Drive 먼저, 그다음 DB 한 번에). 결과는 대화상자로.
  function openRename(row) {
    const d = el('dialog', 'dlg user-rename-dlg');
    d.setAttribute('aria-label', `${row.name} 이름 바꾸기`);
    const head = el('div', 'dlg-head');
    head.append(el('h2', null, '이름 바꾸기'), button('닫기', () => d.close()));
    const input = el('input');
    input.id = 'user-rename-name';
    input.maxLength = 20;
    input.autocomplete = 'off';
    input.value = row.name;
    const msg = el('p', 'dlg-msg');
    msg.setAttribute('role', 'alert');
    const go = button('바꾸기', () => run(), 'btn primary');
    const actions = el('div', 'dlg-actions');
    actions.append(go, button('취소', () => d.close()));
    const b = el('div', 'dlg-body');
    b.append(el('p', 'dlg-text', `${row.name}의 이름을 모든 기록·배정·Drive 조사 폴더에서 함께 바꿉니다`), field('새 이름', 'user-rename-name', input), msg, actions);
    d.append(head, b);
    d.addEventListener('close', () => d.remove());
    document.body.append(d);
    d.showModal();
    input.select();

    async function run() {
      const name = input.value.trim();
      msg.textContent = renameError(name, row.name, users);
      if (msg.textContent) return;
      go.disabled = true;
      msg.textContent = '바꾸는 중';
      let r;
      try {
        r = await call('user_rename', { name: row.name, new_name: name }, { key: `user_rename:${row.name}` });
      } catch (e) {
        go.disabled = false;
        msg.textContent = renameFailText(e);
        return;
      }
      d.close();
      notifyRefresh();
      await load();
      notice('이름을 바꿨습니다', [
        `${row.name} → ${r.name}`,
        `Drive 조사 폴더·파일 ${r.drive_renamed ?? 0}개 이름도 바꿨습니다`,
        '업로더에서 새 이름으로 다시 로그인해야 합니다',
      ]);
    }
  }

  // 74차 [삭제]: 개수 보여 주기(user_delete_info) → 이름을 그대로 쳐야 [삭제](되돌릴 수 없음, 44차 도시 삭제와 같은 방식).
  async function openDelete(row) {
    let info;
    try {
      info = await call('user_delete_info', { name: row.name }, { key: `user_delete_info:${row.name}` });
    } catch (e) {
      return notice('삭제할 수 없습니다', apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '사용자를 찾을 수 없습니다' }), { error: true });
    }
    const d = el('dialog', 'dlg user-delete-dlg');
    d.setAttribute('aria-label', `${row.name} 삭제`);
    const head = el('div', 'dlg-head');
    head.append(el('h2', null, `${row.name} 삭제`), button('닫기', () => d.close()));
    const input = el('input');
    input.id = 'user-delete-confirm';
    input.autocomplete = 'off';
    const msg = el('p', 'dlg-msg');
    msg.setAttribute('role', 'alert');
    const go = button('삭제', () => run(), 'btn danger');
    go.disabled = true;
    input.addEventListener('input', () => (go.disabled = input.value.normalize('NFC') !== row.name));
    const actions = el('div', 'dlg-actions');
    actions.append(go, button('취소', () => d.close()));
    const b = el('div', 'dlg-body');
    b.append(
      el('p', 'dlg-text', deleteSummary(info)),
      el('p', 'dlg-text', '로그인·PIN도 없어집니다. 되돌릴 수 없습니다.'),
      field('확인하려면 이름을 그대로 입력', 'user-delete-confirm', input),
      msg, actions,
    );
    d.append(head, b);
    d.addEventListener('close', () => d.remove());
    document.body.append(d);
    d.showModal();

    async function run() {
      go.disabled = true;
      msg.textContent = '';
      let r;
      try {
        r = await call('user_delete', { name: row.name, confirm_name: input.value }, { key: `user_delete:${row.name}` });
      } catch (e) {
        go.disabled = false;
        msg.textContent = apiErrorText(e, {
          forbidden: '지울 수 없는 사람입니다(소유자, 관리자 계정은 소유자만)',
          conflict: '자기 자신·마지막 관리자는 지울 수 없습니다',
          not_found: '사용자를 찾을 수 없습니다',
          bad_request: '이름이 맞지 않습니다',
        });
        return;
      }
      d.close();
      notifyRefresh();
      await load();
      notice('삭제했습니다', `${r.deleted} — 진행예정 ${r.unassigned}개 미배정, 기록은 그대로 남았습니다`);
    }
  }

  function addForm() {
    const nameInput = el('input');
    nameInput.id = 'user-add-name';
    nameInput.maxLength = 20;
    nameInput.autocomplete = 'off';
    const pin1 = pinInput('user-add-pin1');
    const pin2 = pinInput('user-add-pin2');
    const msg = el('p', 'dlg-msg');
    msg.setAttribute('role', 'alert');
    const roleSel = document.createElement('select');
    roleSel.id = 'user-add-role';
    for (const [v, label] of ROLES.filter(([v]) => v !== 'none')) roleSel.append(new Option(label, v));
    const addBtn = button('추가', () => addUser(), 'btn primary');
    const actions = el('div', 'dlg-actions');
    actions.append(addBtn);

    async function addUser() {
      msg.textContent = '';
      const name = nameInput.value.trim();
      if (!validUserName(name)) {
        msg.textContent = '이름을 다시 확인해 주세요 (1~20자, / \\ : * ? " < > | 금지, 끝 마침표 금지)';
        return;
      }
      if (!PIN_RE.test(pin1.value) || pin1.value !== pin2.value) {
        msg.textContent = 'PIN 숫자 1~6자리를 두 번 같게 넣어 주세요';
        return;
      }
      addBtn.disabled = true;
      try {
        // create: true = 만들기 전용 — 이미 있는 이름이면 서버가 덮어쓰지 않고 conflict.
        const r = roleFields(roleSel.value);
        await call('user_save', { name, admin: false, is_surveyor: r.is_surveyor, field: r.is_field, active: true, pin: pin1.value, create: true }, { key: 'user_add' });
        notifyRefresh();
        await load(); // 정렬된 전체 명단으로 다시 — 새 행 포함, 폼도 비워진 채로 다시 그려진다
      } catch (e) {
        msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', conflict: '이미 있는 이름입니다', bad_request: '이름·PIN을 다시 확인해 주세요' });
        addBtn.disabled = false;
      }
    }

    const step = el('div', 'dlg-step');
    step.append(el('h3', null, '사람 추가'), field('이름', 'user-add-name', nameInput), field('역할', 'user-add-role', roleSel), field('PIN (숫자 1~6자리)', 'user-add-pin1', pin1), field('PIN 확인', 'user-add-pin2', pin2), msg, actions);
    return step;
  }

  // [조사자 여러 명 추가]: 이름 여러 개(줄바꿈·쉼표) + PIN 하나 → 한 명씩 차례로 user_save(조사자, 관리자 아님).
  // 이미 있는 이름은 덮어쓰지 않고 건너뛴다(명단에 있거나 서버가 conflict).
  function bulkForm() {
    const text = el('textarea');
    text.id = 'user-bulk-names';
    text.rows = 4;
    const pin = pinInput('user-bulk-pin');
    const msg = el('p', 'imp-line'); // 결과 요약 — 빨간 오류색(dlg-msg) 대신 보통 글자색
    msg.setAttribute('role', 'status');
    const addBtn = button('모두 등록', () => addAll(), 'btn primary');
    const actions = el('div', 'dlg-actions');
    actions.append(addBtn);

    async function addAll() {
      const names = parseNames(text.value);
      if (names.length === 0) {
        msg.textContent = '이름을 한 줄에 하나씩(또는 쉼표로) 넣어 주세요';
        return;
      }
      if (!PIN_RE.test(pin.value)) {
        msg.textContent = 'PIN 숫자 1~6자리를 넣어 주세요';
        return;
      }
      addBtn.disabled = true;
      msg.textContent = '추가하는 중';
      const have = new Set(users.map((u) => u.name.normalize('NFC')));
      const added = [];
      const existing = [];
      const failed = [];
      const failedNames = [];
      for (const name of names) {
        if (have.has(name)) {
          existing.push(name);
          continue;
        }
        if (!validUserName(name)) {
          failed.push(`${name}(이름 규칙)`);
          failedNames.push(name);
          continue;
        }
        try {
          await call('user_save', { name, admin: false, is_surveyor: true, active: true, pin: pin.value, create: true }, { key: `user_add:${name}` });
          added.push(name);
        } catch (e) {
          if (e?.code === 'conflict') existing.push(name);
          else {
            failed.push(`${name}(${apiErrorText(e, { forbidden: '권한 없음', bad_request: '이름·PIN 확인', placeholder_name: '시트 이름표로 쓰이는 이름입니다' })})`);
            failedNames.push(name);
          }
        }
      }
      const parts = [`${added.length}명 추가`, `이미 있음 ${existing.length}명`, `실패 ${failed.length}명`];
      let summary = parts.join(' · ');
      if (existing.length) summary += ` — 이미 있음: ${existing.join(', ')}`;
      if (failed.length) summary += ` — 실패: ${failed.join(', ')}`;
      bulkResult = summary;
      bulkLeft = failedNames.join('\n'); // 실패한 이름만 칸에 남겨 고쳐서 다시 누르게
      if (added.length) notifyRefresh();
      await load(); // 새 행 포함 명단으로 다시 그리며 결과 문구(bulkResult)를 그대로 보여준다
    }

    msg.textContent = bulkResult;
    text.value = bulkLeft;
    const step = el('div', 'dlg-step');
    step.append(el('h3', null, '조사자 여러 명 추가'), field('명단 (한 줄에 한 명, 또는 쉼표로)', 'user-bulk-names', text), field('공통 PIN, 숫자 1~6자리', 'user-bulk-pin', pin), msg, actions);
    return step;
  }

  function render() {
    const captured = captureFocus(body);
    const step = el('div', 'dlg-step');
    const scroll = el('div', 'scroll');
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const text of ['이름', '관리자', '열람자', '역할', '사용 중', 'PIN', '관리']) headRow.append(el('th', null, text));
    thead.append(headRow);
    const tbody = document.createElement('tbody');
    for (const row of users) tbody.append(userRow(row));
    table.append(thead, tbody);
    scroll.append(table);
    step.append(scroll, addForm(), bulkForm());
    body.replaceChildren(step);
    restoreFocus(body, captured);
  }

  load();
}

/**
 * [내 PIN 바꾸기] — 관리자가 아닌 사람(조사자)용. 관리자는 [사용자 관리]의 자기 행에서 바꾼다. 바뀌면 지금
 * 토큰이 끝나므로 REFRESH_EVENT → dashboard 401 → main.js가 로그인 화면으로 보낸다(본인 PIN 변경과 같은 경로).
 */
export function openMyPin(dash) {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'my-pin-title');
  const title = el('h2', null, '내 PIN 바꾸기');
  title.id = 'my-pin-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);
  const pin1 = pinInput('my-pin-1');
  const pin2 = pinInput('my-pin-2');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const saveBtn = button('바꾸기', () => save(), 'btn primary');
  const actions = el('div', 'dlg-actions');
  actions.append(saveBtn);
  const body = el('div', 'dlg-body');
  body.append(el('p', 'field-note', '바꾸면 모든 기기에서 다시 로그인해야 합니다'), field('새 PIN (숫자 1~6자리)', 'my-pin-1', pin1), field('새 PIN 확인', 'my-pin-2', pin2), msg, actions);
  dlg.append(head, body);

  async function save() {
    msg.textContent = '';
    if (!PIN_RE.test(pin1.value) || pin1.value !== pin2.value) {
      msg.textContent = 'PIN 숫자 1~6자리를 두 번 같게 넣어 주세요';
      return;
    }
    saveBtn.disabled = true;
    try {
      await call('user_set_pin', { name: dash.me.name, pin: pin1.value }, { key: 'user_set_pin:me' });
      body.replaceChildren(el('p', 'imp-line', 'PIN이 바뀌어 다시 로그인합니다'));
      notifyRefresh();
    } catch (e) {
      msg.textContent = apiErrorText(e, { bad_request: 'PIN을 다시 확인해 주세요' });
      saveBtn.disabled = false;
    }
  }

  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

/** 12-17 사용자 「최대한 텔레그램 인증 최소한으로」: 누구나 [텔레그램 연결] → 한 번 쓰는 링크(10분) → 텔레그램에서 [시작] = 연결. */
export function openTgLink() {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-label', '텔레그램 연결');
  const head = el('div', 'dlg-head');
  head.append(el('h2', null, 'AI agents 비서 — 텔레그램 연결'), button('닫기', () => dlg.close()));
  const body = el('div', 'dlg-body');
  // 12-18 사용자 「텔레그램 연결 모달 창에 사용방법 ppt 내려 받을 수 있게」: 사용자용 설명서(개요 + 2부 사용자만 —
  // 1부 서버 준비는 보고서 폴더 전체판에만). 링크를 못 만들어도 받을 수 있게 늘 보인다.
  // 파일은 git에 없다(.gitignore docs/ — 공개 저장소에 문서 안 올림): 보고서\build_telegram_guide_deck.js <스킬> web\docs\telegram-guide.pptx user
  const guide = el('a', 'btn', '사용법 PPT 받기');
  guide.href = new URL('../../docs/telegram-guide.pptx', import.meta.url).href;
  guide.download = '텔레그램_비서_사용법.pptx';
  const actions = el('div', 'dlg-actions');
  actions.append(guide);
  body.append(el('p', 'imp-line', '링크 만드는 중…'), actions);
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  call('bot_link', {}, { key: 'bot_link' }).then(({ url }) => {
    const go = el('a', 'btn primary', '텔레그램 열기');
    go.href = url;
    go.target = '_blank';
    go.rel = 'noopener';
    actions.append(go);
    body.replaceChildren(
      el('p', null, '① [텔레그램 열기] → ② 텔레그램에서 [시작](START)을 누르면 끝입니다. 이름·PIN 입력 없음.'),
      el('p', 'field-note', '휴대폰에서 이 웹을 열고 누르는 게 가장 쉽습니다(PC에 텔레그램이 깔려 있으면 PC에서 눌러도 같은 계정이라 휴대폰에서도 됩니다). 링크는 10분 안에 한 번만 쓸 수 있습니다.'),
      actions);
  }, (e) => {
    body.replaceChildren(el('p', 'dlg-msg', apiErrorText(e, { bot_not_configured: '텔레그램 봇 설정이 아직 없습니다 — 관리자에게 알려 주세요' })), actions);
  });
}

/** 12-08 사용자 「iwizard 업로드 완료 … 지정한 사람한테만」: 체크한 사람의 업로더에만 완료 알림(10분마다 공지와 같이 묻는다). */
function iwizardNotifyField() {
  return pickNamesField({ label: 'iWizard 완료 알림', aria: 'iWizard 완료 알림 받을 사람', action: 'iwizard_notify',
    save: '알림 받을 사람 저장', note: '체크한 사람의 업로더에만 「iWizard 업로드 완료」 알림이 뜹니다(10분 안에)' });
}

/** 12-15 사용자 「배준호 계정으로 로그인 했을 때만 … 현황」 → 체크한 관리자의 업로더에만 [현황] 탭(현황·iWizard 요청·ETC 병합 요청·실시간 로그). */
function statusTabField() {
  return pickNamesField({ label: '업로더 현황 탭', aria: '업로더 현황 탭을 볼 사람', action: 'status_tab',
    save: '현황 탭 볼 사람 저장', note: '체크한 관리자의 업로더에만 [현황] 탭이 보입니다(업로더를 다시 켜면 반영)' });
}

/** 12-16 사용자 「사용할 수 있는 사람 체크해서 정하게 해줘」: 텔레그램 비서(사용자 「텔레그램으로 하자」) — 사람마다 [사용]·텔레그램 ID·[명령 가능](관리자만).
 * 목록에 없거나 [사용]이 꺼진 사람은 비서가 답하지 않는다. 저장 = 통째로(bot_users_set). */
export function botUsersField() {
  const box = el('div', 'field');
  const table = el('div', 'bot-users');
  table.setAttribute('role', 'group');
  table.setAttribute('aria-label', '텔레그램 비서 쓸 사람');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const saveBtn = button('텔레그램 비서 저장', () => save(), 'btn sm');
  saveBtn.disabled = true;
  box.append(el('label', null, '텔레그램 비서'), table, saveBtn, msg,
    el('p', 'field-note', 'ID = 텔레그램에서 봇에게 /start 를 보내면 나오는 숫자. 단톡방에서는 @봇이름 또는 /로 시작해 부릅니다. [명령 가능] = 계산 다시·ETC 병합·iWizard·N1 요청을 시킬 수 있음(관리자만, 실행 전 "예" 확인)'));
  const rows = [];
  let keep = []; // 리뷰: 목록에 안 보이는 사람(숨김 등)의 저장 줄은 그대로 둔다(통째 저장에서 지워지지 않게)
  loadList(msg, () => call('bot_users_get'), ({ rows: saved, users }) => {
    table.replaceChildren();
    rows.length = 0;
    const by = new Map(saved.map((r) => [r.name, r]));
    const shown = new Set(users.map((u) => u.name));
    keep = saved.filter((r) => !shown.has(r.name));
    for (const u of users) {
      const r = by.get(u.name);
      const line = el('div', 'bot-user');
      const on = el('input');
      on.type = 'checkbox';
      on.checked = Boolean(r?.enabled);
      on.setAttribute('aria-label', `${u.name} 사용`);
      const tg = el('input');
      tg.inputMode = 'numeric';
      tg.value = r?.tg_id ?? '';
      tg.placeholder = '텔레그램 ID';
      tg.setAttribute('aria-label', `${u.name} 텔레그램 ID`);
      const cmd = el('input');
      cmd.type = 'checkbox';
      cmd.checked = Boolean(r?.can_command);
      cmd.disabled = !u.is_admin;
      cmd.setAttribute('aria-label', `${u.name} 명령 가능`);
      const useLab = el('label');
      useLab.append(on, ` ${u.name}`);
      const cmdLab = el('label');
      cmdLab.append(cmd, ' 명령 가능');
      line.append(useLab, tg, cmdLab);
      table.append(line);
      rows.push({ name: u.name, on, tg, cmd });
    }
    saveBtn.disabled = false;
  });

  async function save() {
    msg.textContent = '';
    // ID를 넣은 사람만 저장(꺼 둔 사람도 ID는 남긴다 — 다시 켜기 쉽게)
    const picked = rows.filter((r) => r.tg.value.trim())
      .map((r) => ({ name: r.name, tg_id: r.tg.value.trim(), enabled: r.on.checked, can_command: r.cmd.checked && !r.cmd.disabled }));
    if (rows.some((r) => r.on.checked && !r.tg.value.trim())) {
      msg.textContent = '[사용]을 켠 사람은 텔레그램 ID를 넣어 주세요';
      return;
    }
    saveBtn.disabled = true;
    try {
      await call('bot_users_set', { rows: [...picked, ...keep] }, { key: 'bot_users_set' });
      msg.textContent = `저장했습니다 (${picked.filter((r) => r.enabled).length}명 사용)`;
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', bad_request: 'ID는 숫자만, 같은 ID가 두 번 있으면 안 됩니다',
        fallback: '저장하지 못했습니다 — 다시 시도해 주세요' });
    } finally {
      saveBtn.disabled = false;
    }
  }
  return box;
}

/** 12-16 사용자 「단톡방에 있으면 텔래그램 id 없어도 돼?」 → 허가한 단톡방: 봇이 불린 단톡방 목록(봇이 기억) — 켠 방에서는 등록 안 한 사람도
 * 보기 기능(질문·현황·/weekly). 명령·PC로 받기·올리기·/저장은 등록된 사람만. 저장 = 켠 방 id 통째로(bot_groups_set). */
export function botGroupsField() {
  const box = el('div', 'field');
  const list = el('div', 'bot-users');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', '허가한 단톡방');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const saveBtn = button('허가한 단톡방 저장', () => save(), 'btn sm');
  saveBtn.disabled = true;
  box.append(el('label', null, '허가한 단톡방'), list, saveBtn, msg,
    el('p', 'field-note', '단톡방에서 봇에게 /start 를 보내면 여기 나타납니다. 켠 방은 등록 안 한 사람도 질문·현황·/weekly를 쓸 수 있습니다(데이터 읽기 — 외부 사람이 없는 방만 켜세요). 명령·PC로 받기·올리기는 등록된 사람만.'));
  const rows = [];
  loadList(msg, () => call('bot_groups_get'), (groups) => {
    list.replaceChildren();
    rows.length = 0;
    if (!groups.length) list.append(el('p', 'field-note', '아직 봇이 불린 단톡방이 없습니다'));
    for (const g of groups) {
      const on = el('input');
      on.type = 'checkbox';
      on.checked = !!g.enabled;
      on.setAttribute('aria-label', `${g.title || g.chat_id} 허가`);
      const lab = el('label', 'bot-user');
      lab.append(on, ` ${g.title || '(이름 없음)'} `, el('span', 'field-note', String(g.chat_id)));
      list.append(lab);
      rows.push({ id: Number(g.chat_id), on });
    }
    saveBtn.disabled = false;
  });

  async function save() {
    msg.textContent = '';
    saveBtn.disabled = true;
    try {
      await call('bot_groups_set', { enabled: rows.filter((r) => r.on.checked).map((r) => r.id) }, { key: 'bot_groups_set' });
      msg.textContent = `저장했습니다 (${rows.filter((r) => r.on.checked).length}곳 허가)`;
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', fallback: '저장하지 못했습니다 — 다시 시도해 주세요' });
    } finally {
      saveBtn.disabled = false;
    }
  }
  return box;
}

// 12-17 점검: 목록 불러오기 — 받은 뒤 그리다 난 오류도 잡고(.then(ok, err)는 ok 안의 오류를 놓쳤다), 실패하면 [다시 불러오기].
// draw는 다시 불러도 되게 자기 칸을 먼저 비운다. 코드 없는 오류(그리기 버그)는 관리자에게도 알린다.
// always = [다시 불러오기]를 늘 보인다(문제 기록).
export function loadList(msg, get, draw, always = false) {
  const again = button('다시 불러오기', () => go(), 'btn sm');
  again.hidden = !always;
  msg.after(again);
  async function go() {
    again.hidden = !always;
    msg.textContent = '';
    try {
      draw(await get());
    } catch (e) {
      if (!e?.code) reportError('설정 — 목록 그리기', '설정 목록을 그리지 못했습니다', errDetail(e));
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', fallback: '목록을 못 읽었습니다' });
      again.hidden = false;
    }
  }
  go();
}

/** 12-17 「문제 기록」: 웹·업로더 등이 error_report로 알린 오류(서버가 30분 묶음) — 최근 것 먼저, 안 푼 줄엔 [풀었음]. */
export function errorsField() {
  const box = el('div', 'field');
  const list = el('div', 'bot-users');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  box.append(el('label', null, '문제 기록'), msg, list,
    el('p', 'field-note', '화면·업로더에서 저절로 알린 오류입니다(같은 오류는 30분에 한 번 텔레그램으로). 고친 뒤 [풀었음]을 누르세요'));
  loadList(msg, () => call('errors_get'), (rows) => {
    list.replaceChildren();
    if (!rows.length) list.append(el('p', 'field-note', '알린 오류가 없습니다'));
    for (const r of [...rows].sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)))) {
      const line = el('div', 'bot-user');
      const head = [r.source, r.who, r.place].filter(Boolean).join(' · ');
      line.append(el('div', null, `${head} — ${r.message ?? ''}${r.count > 1 ? ` ×${r.count}` : ''} (${riyadhTime(r.last_at)})`));
      if (r.detail) line.append(el('div', 'field-note', r.detail));
      if (r.resolved) line.append(el('span', 'field-note', '풀었음'));
      else {
        const done = button('풀었음', async () => {
          done.disabled = true;
          try {
            await call('errors_resolve', { id: r.id }, { key: `errors_resolve:${r.id}` });
            done.replaceWith(el('span', 'field-note', '풀었음'));
          } catch (e) {
            msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', fallback: '[풀었음]을 저장하지 못했습니다 — 다시 눌러 주세요' });
            done.disabled = false;
          }
        }, 'btn sm');
        line.append(done);
      }
      list.append(line);
    }
  }, true);
  return box;
}

/** 이름 체크 칸 묶음 — {action}_get → {names, users}, 저장 = {action}_set {names}. */
function pickNamesField({ label, aria, action, save: saveLabel, note }) {
  const box = el('div', 'field');
  const group = el('div', 'api-events');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', aria);
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const saveBtn = button(saveLabel, () => save(), 'btn sm');
  saveBtn.disabled = true;
  box.append(el('label', null, label), group, saveBtn, msg, el('p', 'field-note', note));
  loadList(msg, () => call(`${action}_get`), ({ names, users }) => {
    group.replaceChildren();
    for (const u of users) {
      const lab = el('label');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.value = u;
      cb.checked = names.includes(u);
      lab.append(cb, ` ${u}`);
      group.append(lab);
    }
    saveBtn.disabled = false;
  });

  async function save() {
    msg.textContent = '';
    saveBtn.disabled = true;
    try {
      const picked = [...group.querySelectorAll('input:checked')].map((c) => c.value);
      await call(`${action}_set`, { names: picked }, { key: `${action}_set` });
      msg.textContent = `저장했습니다 (${picked.length}명)`;
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', fallback: '저장하지 못했습니다 — 다시 시도해 주세요' });
    } finally {
      saveBtn.disabled = false;
    }
  }
  return box;
}

/** 대화상자를 연다. dash = main.js의 current — deadline·sheet_id(관리자 응답에만, 6차 A 시트 내보내기 대상)를 기본값으로 쓴다. */
export function openSettings(dash) {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'settings-title');
  const title = el('h2', null, '설정');
  title.id = 'settings-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);

  const input = el('input');
  input.type = 'time';
  input.id = 'settings-deadline';
  input.value = dash.deadline ?? '';
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const saveBtn = button('저장', () => save(), 'btn primary');
  const actions = el('div', 'dlg-actions');
  actions.append(saveBtn);

  const sheet = el('input');
  sheet.id = 'settings-sheet-id';
  sheet.autocomplete = 'off';
  sheet.spellcheck = false;
  sheet.value = dash.sheet_id ?? '';

  const body = el('div', 'dlg-body');
  body.id = 'settings-body'; // 35차: 저장 뒤 독립 칸들을 머리카락 선으로 나눈다(app.css)
  body.append(
    field('마감 시각', 'settings-deadline', input),
    field('내보내기 시트 ID', 'settings-sheet-id', sheet),
    el('p', 'field-note', '시트 주소를 붙여 넣어도 됩니다 — 회사 Gmail 계정과 편집자로 공유해 두세요'),
    msg, actions,
    holidaysAdminField(dash), // 43차: 휴무일(요일·지정 날짜) — 자기 [휴무일 저장]으로 바로
    apiSettingsButton(),
    installerAdminField(), // 9차: 저장 버튼과 따로 바로 올라간다
    etcBaseAdminField(), // 30차 리뷰 m11: ETC 병합 처음 기준(ETC/ETC_병합/기준/)
    etcImportField(dash), // 32차: 업로더 이전 ETC 들여오기(대화상자)
    driveFoldersField(), // 14차: 다섯 폴더의 자리 + [시스템 폴더 만들기]
    controlInfoAdminField(), // 34차: 통제정보(OCI) PAR·마지막 받기·[지금 받기]
    n1ParAdminField(), // 12-09: N1 업로드(OCI) PAR — 관리자 업로더 [N1 업로드]용
    failureLogField(), // 170차: 실패 로그(iWizard 오류 창·로그 포함, 계산·ETC·통제정보·웹훅)
    iwizardNotifyField(), // 12-08: iWizard 업로드 완료 알림 받을 사람(업로더)
    statusTabField(), // 12-15: 업로더 [현황] 탭 볼 관리자
    botUsersField(), // 12-16: 텔레그램 비서 쓸 사람·ID·명령 가능
    botGroupsField(), // 12-16: 허가한 단톡방(등록 안 한 사람도 보기 기능)
    errorsField(), // 12-17: 문제 기록(error_report로 알린 오류)
  );
  dlg.append(head, body);

  async function save() {
    msg.textContent = '';
    if (!input.value) {
      msg.textContent = '마감 시각을 넣어 주세요';
      return;
    }
    const raw = sheet.value.trim();
    const sheetId = /\/d\/([A-Za-z0-9_-]+)/.exec(raw)?.[1] ?? raw; // 시트 주소를 통째로 붙여 넣어도 ID만
    if (sheetId && !/^[A-Za-z0-9_-]{20,100}$/.test(sheetId)) { // 비워 두면 시트 ID는 건너뛴다(마감 시각만 저장)
      msg.textContent = '시트 ID를 다시 확인해 주세요';
      return;
    }
    saveBtn.disabled = true;
    let deadlineSaved = false;
    try {
      await call('settings_set', { key: 'deadline', value: input.value }, { key: 'settings_set' });
      deadlineSaved = true;
      if (sheetId && sheetId !== (dash.sheet_id ?? '')) await call('sheet_id_set', { sheet_id: sheetId }, { key: 'sheet_id_set' });
      notifyRefresh();
      dlg.close();
    } catch (e) {
      // 12-17 점검: 마감 시각은 저장됐고 시트 ID만 실패했을 수 있다 — 그래도 화면을 새로 받고, 어느 쪽이 됐는지 말한다.
      if (deadlineSaved) notifyRefresh();
      const why = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', bad_request: '마감 시각·시트 ID를 다시 확인해 주세요' });
      msg.textContent = deadlineSaved ? `마감 시각은 저장했습니다 · 시트 ID는 저장하지 못했습니다: ${why}` : why;
      saveBtn.disabled = false;
    }
  }

  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}
