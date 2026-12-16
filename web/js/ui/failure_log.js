// 170차 [설정] → [실패 로그](관리자, 사용자 11-28 「무슨 오류 창이 뜨는지랑 iwizard 로그창에 어떤 오류가 떴는지 … 설정에 실패로그 창 …
// 다른 모든 종류의 오류도」): 최근 실패를 한 목록으로 — iWizard 작업(오류 창 글·iWizard 로그 끝부분은 펼쳐 보기) · 계산 · ETC 병합 ·
// 통제정보 · API 웹훅(서버 app_failure_log). 스타일은 이 모듈이 한 번 넣는다.
import { el, button } from './dom.js';
import { call } from '../api.js';
import { apiErrorText } from './errors.js';

const CSS = `
.fail-log { display: grid; gap: 8px; max-height: min(70vh, 640px); overflow: auto; }
.fail-item { padding: 10px 0; border-top: 1px solid var(--hair, #e3e7ee); font-size: 13px; display: grid; gap: 4px; }
.fail-item .fail-head { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
.fail-item .fail-src { font-weight: 600; color: var(--wait, #b4540a); }
.fail-item .fail-at { color: var(--muted, #6b7280); font-size: 12px; }
.fail-item .fail-msg { overflow-wrap: anywhere; }
.fail-item pre { margin: 4px 0 0; padding: 8px; max-height: 280px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
  background: var(--bg, #f4f6f9); border-radius: 6px; font-size: 12px; }
.fail-filter { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
`;

function injectCss() {
  if (document.getElementById('failure-log-css')) return;
  const s = el('style');
  s.id = 'failure-log-css';
  s.textContent = CSS;
  document.head.append(s);
}

/** 서버 시각(UTC ISO) → 리야드 'YYYY-MM-DD HH:mm'. */
export function riyadhTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const t = new Date(d.getTime() + 3 * 3600_000).toISOString();
  return `${t.slice(0, 10)} ${t.slice(11, 16)}`;
}

/** 종류 고르기(''=전체) — 목록에 있는 종류만. */
export const failureSources = (rows) => [...new Set(rows.map((r) => r.source))].sort();

function item(r) {
  const li = el('li', 'fail-item');
  const head = el('div', 'fail-head');
  head.append(el('span', 'fail-src', r.source), el('span', null, r.title ?? ''), el('span', 'fail-at', riyadhTime(r.at)));
  li.append(head, el('div', 'fail-msg', r.message || '(오류 문구 없음)'));
  if (r.detail) {
    const det = el('details');
    det.append(el('summary', null, '오류 창·로그 보기'), el('pre', null, r.detail));
    li.append(det);
  }
  return li;
}

export function openFailureLog() {
  injectCss();
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-label', '실패 로그');
  const head = el('div', 'dlg-head');
  head.append(el('h2', null, '실패 로그'), button('닫기', () => dlg.close()));
  const body = el('div', 'dlg-body');
  const days = el('select');
  days.setAttribute('aria-label', '기간');
  for (const [v, t] of [[7, '최근 7일'], [30, '최근 30일'], [90, '최근 90일']]) days.append(new Option(t, String(v), v === 30, v === 30));
  const src = el('select');
  src.setAttribute('aria-label', '종류');
  const list = el('ul', 'fail-log');
  list.setAttribute('aria-live', 'polite');
  let rows = [];
  const show = () => {
    const shown = rows.filter((r) => !src.value || r.source === src.value);
    list.replaceChildren(...(shown.length ? shown.map(item) : [el('li', 'muted', '이 기간에 실패가 없습니다')]));
  };
  const load = async () => {
    list.replaceChildren(el('li', 'muted', '불러오는 중…'));
    try {
      rows = await call('failure_log', { days: Number(days.value) });
    } catch (e) {
      rows = [];
      list.replaceChildren(el('li', 'muted', `불러오지 못했습니다 — ${apiErrorText(e, { forbidden: '관리자만 볼 수 있습니다', fallback: '다시 시도하세요' })}`));
      return;
    }
    const keep = src.value;
    src.replaceChildren(new Option('전체', ''), ...failureSources(rows).map((s) => new Option(s, s)));
    src.value = failureSources(rows).includes(keep) ? keep : '';
    show();
  };
  days.addEventListener('change', load);
  src.addEventListener('change', show);
  const filter = el('div', 'fail-filter');
  filter.append(days, src, button('새로고침', load, 'btn sm'));
  body.append(filter, list);
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  load();
  return dlg;
}

/** [설정] 안 한 줄 — [실패 로그 보기]. */
export function failureLogField() {
  const box = el('div', 'field');
  box.append(el('label', null, '실패 로그'), button('실패 로그 보기', () => openFailureLog(), 'btn sm'),
    el('p', 'field-note', 'iWizard 작업(오류 창·iWizard 로그 포함)·계산·ETC 병합·통제정보·API 웹훅 실패를 모아 봅니다'));
  return box;
}
