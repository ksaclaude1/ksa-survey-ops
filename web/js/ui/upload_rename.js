// 104차(사용자 「업로드 된 것들 폴더 이름을 바꿔야 될 상황이 … 페이지에서 바꿀 수 있는 방법도 … 관리자나 admin만」): 제출 날짜 줄의
// [이름 바꾸기] — 그날 한 사람의 업로드(Drive 조사DB·계산용 rst·ETC 파일 + 제출)를 다른 조사자 이름으로(upload_rename), 끝나면 그날 다시 계산.
import { el, button, notice } from './dom.js';
import { call } from '../api.js';
import { apiErrorText } from './errors.js';

const leftOf = (e) => Number(/^left_(\d+)$/.exec(e?.detail ?? '')?.[1] ?? 0);

/** 성공 결과 → 알림 줄들. */
export function renameResultLines(r) {
  const compute = {
    requested: '그날 다시 계산을 요청했습니다',
    bad_request: '7일 지난 날이라 다시 계산은 하지 않았습니다(그날 실적은 그대로)',
    compute_running: '계산이 도는 중이라 다시 계산을 못 보냈습니다 — 끝나면 [다시 계산]을 눌러 주세요',
    github_not_configured: 'GitHub 연결 전이라 다시 계산은 하지 않았습니다',
  }[r.compute] ?? '다시 계산 요청을 보내지 못했습니다 — [다시 계산]을 눌러 주세요';
  return [
    `${r.day} ${r.name} → ${r.new_name}`,
    r.drive_renamed ? `Drive 조사 폴더·파일 ${r.drive_renamed}개 이름을 바꿨습니다` : 'Drive는 이미 새 이름이라 제출 기록만 옮겼습니다',
    compute,
  ];
}

export function renameFailText(e) {
  if (e?.code === 'rename_split' && e.detail === 'unknown') {
    return 'Drive는 새 이름으로 바꿨는데 제출 기록이 바뀌었는지 확인하지 못했습니다 — 새로고침해서 배지가 옛 이름이면 같은 이름으로 다시 해 주세요';
  }
  const n = leftOf(e);
  if ((e?.code === 'drive_rename_failed' || e?.code === 'rename_split') && n) {
    return `바꾸다 멈췄고 Drive ${n}개가 새 이름으로 남았습니다 — Drive에서 옛 이름으로 맞춘 뒤 다시 해 주세요`;
  }
  if (e?.code === 'drive_rename_failed') return 'Drive 이름을 바꾸지 못해 아무것도 바꾸지 않았습니다 — 잠시 뒤 다시 해 주세요';
  return apiErrorText(e, {
    conflict: '새 이름의 조사자가 그날 이미 제출했거나 다른 도시로 올리는 중이거나, 지금 같은 이름을 바꾸는 중입니다 — 바꾸지 않았습니다',
    drive_conflict: 'Drive에 그날 새 이름의 조사 폴더·rst·ETC 파일이 이미 있습니다 — Drive에서 정리한 뒤 다시 해 주세요',
    not_found: '그날 그 이름으로 올린 것이 없거나 새 이름이 조사자 목록에 없습니다',
    forbidden: '관리자만 할 수 있습니다',
    bad_request: '최근 7일 안의 날만 바꿀 수 있습니다(그보다 앞은 rst가 지워져 다시 계산할 수 없음)',
  });
}

function pick(id, names) {
  const s = el('select');
  s.id = id;
  for (const n of names) s.append(new Option(n, n));
  return s;
}

function labeled(text, input) {
  const wrap = el('div', 'field');
  const lab = el('label', null, text);
  lab.htmlFor = input.id;
  wrap.append(lab, input);
  return wrap;
}

/** view = dayView(그 날 제출·조사자). 옛 이름 = 그날 제출한 사람, 새 이름 = 그날 제출이 없는 조사자. */
export function openUploadRename(view) {
  const day = view.today;
  const from = pick('upload-rename-from', view.submissions.map((s) => s.name));
  const taken = new Set(view.submissions.map((s) => s.name));
  const to = pick('upload-rename-to', view.surveyors.filter((n) => !taken.has(n)));
  if (!from.options.length || !to.options.length) {
    return notice('바꿀 수 없습니다', from.options.length ? '그날 제출하지 않은 조사자가 없습니다' : '그날 제출한 업로드가 없습니다', { error: true });
  }
  const d = el('dialog', 'dlg upload-rename-dlg');
  d.setAttribute('aria-label', '업로드 이름 바꾸기');
  const head = el('div', 'dlg-head');
  head.append(el('h2', null, '업로드 이름 바꾸기'), button('닫기', () => d.close()));
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const go = button('바꾸기', run, 'btn primary');
  const actions = el('div', 'dlg-actions');
  actions.append(go, button('취소', () => d.close()));
  const b = el('div', 'dlg-body');
  b.append(el('p', 'dlg-text', `${day}에 올린 조사DB·rst·ETC 폴더 이름과 제출 기록을 새 이름으로 바꾸고, 그날을 다시 계산합니다`),
    labeled('올린 이름', from), labeled('새 이름', to), msg, actions);
  d.append(head, b);
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();

  async function run() {
    go.disabled = true;
    msg.textContent = '바꾸는 중';
    let r;
    try {
      r = await call('upload_rename', { day, name: from.value, new_name: to.value }, { key: `upload_rename:${day}` });
    } catch (e) {
      go.disabled = false;
      msg.textContent = renameFailText(e);
      return;
    }
    d.close();
    notice('업로드 이름을 바꿨습니다', renameResultLines(r));
  }
}
