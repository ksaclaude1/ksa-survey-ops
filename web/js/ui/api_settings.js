// 10차 [설정] → [외부 API](관리자): 조회 API 키와 웹훅. 키·웹훅 비밀값은 만든 그 자리에서 한 번만 보인다(서버도 다시 안 준다).
// 다른 대화상자처럼 document.body에 붙는다. 확인 창(confirm) 대신 [삭제]는 한 번 더 눌러야 지운다.
// 스타일은 이 모듈이 한 번 넣는다(app.css를 다른 작업과 같이 고치지 않게).
import { el, button } from './dom.js';
import { call } from '../api.js';
import { API_URL } from '../config.js';
import { apiErrorText } from './errors.js';

export const EVENTS = [
  ['compute.finished', '매일 계산 끝남'],
  ['boundary.changed', '바운더리 하나 고침(상태·날짜·완료·조사자·이름)'],
  ['boundaries.changed', '바운더리 일괄 변경(배정·되돌리기·시트 가져오기·삭제)'],
  ['daily.updated', '일일 거리 가져옴(시트)'],
];

const CSS = `
.api-sec { display: grid; gap: 8px; margin-top: 16px; }
.api-sec h3 { margin: 0; font-size: 14px; font-weight: 600; }
.api-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 8px 0; border-top: 1px solid var(--hair, #e3e7ee); font-size: 13px; }
.api-row .grow { flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
.api-row .btn.sm { margin-left: 0; }
.api-row.off { opacity: .6; }
.api-once { display: grid; gap: 8px; padding: 12px; border-radius: 8px; background: var(--bg, #f4f6f9); }
.api-once input { width: 100%; font-family: ui-monospace, monospace; font-size: 12px; }
.api-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; }
.api-form .field { flex: 1 1 180px; }
.api-events { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 13px; }
.api-log-head { display: flex; align-items: center; gap: 8px; }
.api-log-wrap { max-height: 260px; overflow: auto; border-top: 1px solid var(--hair, #e3e7ee); }
.api-log { width: 100%; font-size: 12px; }
.api-log th, .api-log td { padding: 4px 8px; text-align: left; white-space: nowrap; }
.api-log td.q { white-space: normal; overflow-wrap: anywhere; min-width: 160px; }
.api-log .bad { color: var(--wait, #b4540a); font-weight: 600; }
`;

function injectCss() {
  if (document.getElementById('api-settings-css')) return;
  const s = el('style');
  s.id = 'api-settings-css';
  s.textContent = CSS;
  document.head.append(s);
}

const fmt = (iso) => (iso ? new Date(iso).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Riyadh' }) : '-');

/** 103차 로그 표의 결과 칸: 2xx = 숫자만, 그 밖 = 강조(웹훅은 오류 글). */
export function logResult(status, error = null) {
  const ok = status >= 200 && status < 300;
  return { text: ok ? String(status) : error ?? String(status ?? '실패'), ok };
}

function logTable(caption, heads, rows) {
  const wrap = el('div', 'api-log-wrap');
  if (!rows.length) {
    wrap.append(el('p', 'field-note', `${caption} 기록이 없습니다(최근 30일)`));
    return wrap;
  }
  const t = el('table', 'api-log');
  t.setAttribute('aria-label', caption);
  const hr = el('tr');
  for (const h of heads) hr.append(el('th', null, h));
  const head = el('thead');
  head.append(hr);
  const body = el('tbody');
  for (const cells of rows) {
    const tr = el('tr');
    for (const c of cells) tr.append(c instanceof Node ? c : el('td', null, c));
    body.append(tr);
  }
  t.append(head, body);
  wrap.append(t);
  return wrap;
}

function resultCell(status, error) {
  const r = logResult(status, error);
  return el('td', r.ok ? null : 'bad', r.text);
}

/** 웹훅 마지막 결과 한 줄. */
export function hookStatusText(h) {
  if (!h.last_sent_at) return '아직 보낸 적 없음';
  const ok = h.last_status >= 200 && h.last_status < 300;
  return `${fmt(h.last_sent_at)} ${h.last_event ?? ''} · ${ok ? `성공(${h.last_status})` : `실패: ${h.last_error ?? h.last_status}`}`;
}

export const eventsText = (events) => events.map((e) => EVENTS.find(([k]) => k === e)?.[1] ?? e).join(', ');

// 한 번만 보이는 값 + [복사].
function onceBox(label, value) {
  const box = el('div', 'api-once');
  const input = el('input');
  input.readOnly = true;
  input.value = value;
  input.setAttribute('aria-label', label);
  const note = el('p', 'field-note', '이 값은 지금 한 번만 보입니다 — 닫기 전에 복사해 두세요');
  const copy = button('복사', async () => {
    try {
      await navigator.clipboard.writeText(value);
      copy.textContent = '복사됨';
    } catch {
      input.select(); // 클립보드가 막힌 브라우저 — 선택해 두면 Ctrl+C
    }
  }, 'btn sm');
  box.append(el('strong', null, label), input, copy, note);
  return box;
}

// 한 번 누르면 '정말 삭제?'로 바뀌고 3초 안에 다시 눌러야 실행(confirm 대신).
function twoStep(text, sure, run) {
  let armed = null;
  const b = button(text, () => {
    if (!armed) {
      b.textContent = sure;
      armed = setTimeout(() => {
        armed = null;
        b.textContent = text;
      }, 3000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    run();
  }, 'btn sm');
  return b;
}

export function openApiSettings() {
  injectCss();
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'api-title');
  const title = el('h2', null, '외부 API');
  title.id = 'api-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const body = el('div', 'dlg-body');
  const base = `${API_URL.startsWith('/') ? location.origin + API_URL : API_URL}/api/v1/`;
  body.append(
    el('p', 'field-note', `조회 주소: ${base} (cities · boundaries · daily · summary) — 헤더 Authorization: Bearer <키>. 자세한 내용은 docs/external-api.md`),
    msg,
  );

  // ---- 키 ----
  const keySec = el('section', 'api-sec');
  keySec.setAttribute('aria-label', 'API 키');
  const keyList = el('div');
  const keyOnce = el('div');
  const keyLabel = el('input');
  keyLabel.id = 'api-key-label';
  keyLabel.maxLength = 40;
  keyLabel.placeholder = '예: 관리사이트 운영';
  const keyForm = el('div', 'api-form');
  const keyField = el('div', 'field');
  const kl = el('label', null, '새 키 이름');
  kl.htmlFor = 'api-key-label';
  keyField.append(kl, keyLabel);
  keyForm.append(keyField, button('새 키 만들기', () => createKey(), 'btn primary'));
  keySec.append(el('h3', null, 'API 키 (조회)'), keyList, keyOnce, keyForm);

  // ---- 웹훅 ----
  const hookSec = el('section', 'api-sec');
  hookSec.setAttribute('aria-label', '웹훅');
  const hookList = el('div');
  const hookOnce = el('div');
  const hookLabel = el('input');
  hookLabel.id = 'api-hook-label';
  hookLabel.maxLength = 40;
  const hookUrl = el('input');
  hookUrl.id = 'api-hook-url';
  hookUrl.type = 'url';
  hookUrl.placeholder = 'https://…';
  const evBoxes = EVENTS.map(([k, t]) => {
    const lab = el('label');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = k;
    cb.checked = true;
    lab.append(cb, ` ${t}`);
    return [cb, lab];
  });
  const evWrap = el('div', 'api-events');
  evWrap.setAttribute('role', 'group');
  evWrap.setAttribute('aria-label', '보낼 이벤트');
  evWrap.append(...evBoxes.map(([, l]) => l));
  const hookForm = el('div', 'api-form');
  for (const [id, text, input] of [['api-hook-label', '웹훅 이름', hookLabel], ['api-hook-url', '받는 주소 (https)', hookUrl]]) {
    const f = el('div', 'field');
    const l = el('label', null, text);
    l.htmlFor = id;
    f.append(l, input);
    hookForm.append(f);
  }
  hookForm.append(button('새 웹훅', () => createHook(), 'btn primary'));
  hookSec.append(el('h3', null, '웹훅 (자동 보내기)'), hookList, hookOnce, evWrap, hookForm);

  // ---- 103차 로그(사용자 「api, 웹훅 로그도 볼 수 있게 해줘」): 누를 때만 받는다(최근 200줄씩, 30일). ----
  const logSec = el('section', 'api-sec');
  logSec.setAttribute('aria-label', '로그');
  const logBody = el('div');
  const logBtn = button('로그 보기', () => loadLogs(), 'btn sm');
  const logHead = el('div', 'api-log-head');
  logHead.append(el('h3', null, '로그 (최근 30일)'), logBtn);
  logSec.append(logHead, logBody);

  async function loadLogs() {
    logBtn.disabled = true;
    try {
      const r = await call('api_logs', {}, { key: 'api_logs' });
      logBody.replaceChildren(
        el('strong', null, '조회 API 요청'),
        logTable('조회 API 요청', ['시각(리야드)', '키', '엔드포인트', '조건', '결과'], r.requests.map((x) => [
          fmt(x.at), x.key ? `${x.key} · …${x.key_tail}` : '(키 없음·틀림)', x.endpoint ?? '-', Object.assign(el('td', 'q', x.query || '-')), resultCell(x.status)])),
        el('strong', null, '웹훅 보내기'),
        logTable('웹훅 보내기', ['시각(리야드)', '웹훅', '이벤트', '결과'], r.webhooks.map((x) => [
          fmt(x.at), x.hook ?? '(지운 웹훅)', x.event ?? '-', resultCell(x.status, x.error)])),
      );
      logBtn.textContent = '새로고침';
    } catch (e) {
      fail(e);
    } finally {
      logBtn.disabled = false;
    }
  }

  body.append(keySec, hookSec, logSec);
  dlg.append(head, body);

  const fail = (e) => {
    msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', bad_request: '값을 다시 확인해 주세요', not_found: '이미 지워졌습니다 — 다시 열어 주세요' });
  };

  function render(data) {
    keyList.replaceChildren(...(data.keys.length ? data.keys.map((k) => {
      const row = el('div', `api-row${k.revoked_at ? ' off' : ''}`);
      row.append(el('span', 'grow', `${k.label} · …${k.tail} · 만든 날 ${fmt(k.created_at)} · 마지막 사용 ${fmt(k.last_used_at)}`));
      if (k.revoked_at) row.append(el('span', null, `끊김 ${fmt(k.revoked_at)}`));
      else row.append(twoStep('끊기', '정말 끊기?', () => act('api_key_revoke', { id: k.id })));
      return row;
    }) : [el('p', 'field-note', '아직 키가 없습니다')]));
    hookList.replaceChildren(...(data.webhooks.length ? data.webhooks.map((h) => {
      const row = el('div', `api-row${h.active ? '' : ' off'}`);
      row.append(el('span', 'grow', `${h.label} · ${h.url} · ${eventsText(h.events)} · ${hookStatusText(h)}${h.active ? '' : ' · 꺼짐'}`));
      const test = button('테스트 보내기', async () => {
        test.disabled = true;
        msg.textContent = '';
        try {
          const r = await call('api_webhook_test', { id: h.id }, { key: `api_webhook_test:${h.id}` });
          msg.textContent = r.error ? `테스트 실패: ${r.error}` : '';
          await load();
        } catch (e) {
          fail(e);
          test.disabled = false;
        }
      }, 'btn sm');
      row.append(test,
        button(h.active ? '끄기' : '켜기', () => act('api_webhook_set', { id: h.id, active: !h.active }), 'btn sm'),
        twoStep('삭제', '정말 삭제?', () => act('api_webhook_delete', { id: h.id })));
      return row;
    }) : [el('p', 'field-note', '아직 웹훅이 없습니다')]));
  }

  async function load() {
    render(await call('api_list', {}, { key: 'api_list' }));
  }

  async function act(action, data) {
    msg.textContent = '';
    try {
      await call(action, data, { key: `${action}:${data.id}` });
      await load();
    } catch (e) {
      fail(e);
    }
  }

  async function createKey() {
    msg.textContent = '';
    const label = keyLabel.value.trim();
    if (!label) {
      msg.textContent = '키 이름을 넣어 주세요';
      return;
    }
    try {
      const made = await call('api_key_create', { label }, { key: 'api_key_create' });
      keyOnce.replaceChildren(onceBox(`API 키 — ${made.label}`, made.key));
      keyLabel.value = '';
      await load();
    } catch (e) {
      fail(e);
    }
  }

  async function createHook() {
    msg.textContent = '';
    const events = evBoxes.filter(([cb]) => cb.checked).map(([cb]) => cb.value);
    if (!hookLabel.value.trim() || !/^https:\/\/\S+$/.test(hookUrl.value.trim()) || events.length === 0) {
      msg.textContent = '이름, https 주소, 이벤트(하나 이상)를 넣어 주세요';
      return;
    }
    try {
      const made = await call('api_webhook_create', { label: hookLabel.value.trim(), url: hookUrl.value.trim(), events }, { key: 'api_webhook_create' });
      hookOnce.replaceChildren(onceBox(`웹훅 서명 비밀값 — ${made.label}`, made.secret));
      hookLabel.value = '';
      hookUrl.value = '';
      await load();
    } catch (e) {
      fail(e);
    }
  }

  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  load().catch(fail);
}

/** [설정] 대화상자에 넣는 [외부 API] 버튼(admin.js가 한 줄로 붙인다). */
export const apiSettingsButton = () => button('외부 API', () => openApiSettings());
