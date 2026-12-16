// 로그인 화면: 이름 드롭다운 + PIN 1~6자리 + [들어가기]. 성공하면 토큰을 저장하고 onLoggedIn().
// [들어가기] 밑 작은 `admin 로그인` → PIN만 받는 화면(이름 'admin' 고정, 6차 A). 숨은 계정이라 이름 목록엔 없다 —
// 잠금·오답 문구는 보통 로그인과 같은 login 액션 그대로라, 계정이 있는지는 이 버튼 말고 아무것도 알려주지 않는다.
import { call, token } from './api.js';

const MESSAGES = {
  unauthorized: 'PIN이 맞지 않습니다.',
  locked: '여러 번 틀려 잠시 잠겼습니다. 잠시 뒤 다시 시도해 주세요.',
  offline: '인터넷 연결을 확인해 주세요.',
  // 12-17 점검: 와이파이 로그인 화면(200 HTML)·게이트웨이 멈춤
  bad_response: '서버 응답이 올바르지 않습니다 — 와이파이 로그인 화면이 떠 있는지 확인하고 새로고침해 주세요.',
  busy: '요청이 많습니다 — 잠시 뒤 다시 해 주세요.',
  unavailable: '서버 점검 중이거나 잠시 멈췄습니다 — 몇 분 뒤 다시 해 주세요.',
  upstream_busy: '서버 점검 중이거나 잠시 멈췄습니다 — 몇 분 뒤 다시 해 주세요.',
};
const FALLBACK = '잠시 뒤 다시 시도해 주세요.';

export function loginMessage(code) {
  return MESSAGES[code] ?? FALLBACK;
}

export const ADMIN_NAME = 'admin';

/** 화면 모드별 글자(순수 — 단위 테스트용). admin = PIN만. */
export function loginView(admin) {
  return admin
    ? { showName: false, pinLabel: 'admin PIN (숫자 1~6자리)', toggle: '이름으로 로그인' }
    : { showName: true, pinLabel: 'PIN (숫자 1~6자리)', toggle: 'admin 로그인' };
}

/** 보낼 login 본문 또는 화면 오류 문구(순수). */
export function loginBody(admin, name, pin) {
  if (!admin && !name) return { error: '이름을 골라 주세요.' };
  if (!/^\d{1,6}$/.test(pin)) return { error: 'PIN 숫자 1~6자리를 넣어 주세요.' };
  return { name: admin ? ADMIN_NAME : name, pin };
}

export async function showLogin(root, onLoggedIn, admin = false) {
  const view = loginView(admin);
  root.innerHTML = `
    <form class="login" novalidate>
      <h1>KSA 조사관리</h1>
      ${view.showName ? `<label for="login-name">이름</label>
      <select id="login-name" name="name" required disabled><option value="">불러오는 중</option></select>` : ''}
      <label for="login-pin">${view.pinLabel}</label>
      <input id="login-pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]{1,6}" maxlength="6"
             autocomplete="current-password" required>
      <p class="login-error" role="alert" hidden></p>
      <button type="submit" class="btn primary" disabled>들어가기</button>
      <button type="button" class="login-switch">${view.toggle}</button>
    </form>`;
  const form = root.querySelector('form');
  const select = form.elements.name ?? null;
  const pin = form.elements.pin;
  const button = form.querySelector('button[type=submit]');
  const error = form.querySelector('.login-error');
  form.querySelector('.login-switch').addEventListener('click', () => showLogin(root, onLoggedIn, !admin));

  const showError = (text) => {
    error.textContent = text;
    error.hidden = false;
  };

  if (select) {
    let names;
    try {
      ({ names } = await call('names', {}, { key: 'names' }));
    } catch (e) {
      showError(loginMessage(e.code));
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn';
      retry.textContent = '다시 시도';
      retry.addEventListener('click', () => showLogin(root, onLoggedIn));
      button.replaceWith(retry);
      return;
    }
    if (names.length === 0) {
      select.replaceChildren(new Option('등록된 사람이 없습니다', ''));
      return;
    }
    select.replaceChildren(new Option('이름 고르기', ''), ...names.map((n) => new Option(n, n)));
    select.disabled = false;
  }
  button.disabled = false;
  (select ?? pin).focus();

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    error.hidden = true;
    const body = loginBody(admin, select?.value, pin.value);
    if (body.error) return showError(body.error);

    button.disabled = true;
    try {
      const res = await call('login', body, { key: 'login' });
      token.set(res.token);
      onLoggedIn(body.name); // 12차: 들어온 사람의 마지막 화면으로 바로(main.js start)
    } catch (e) {
      showError(loginMessage(e.code));
      pin.value = '';
      pin.focus();
      button.disabled = false;
    }
  });
}
