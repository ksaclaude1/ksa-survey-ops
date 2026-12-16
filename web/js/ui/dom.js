// 공통 DOM 헬퍼 — ui/ 모듈 전체(헤더·대시보드·앞으로의 리스트·지도 등)가 쓴다.

/** tag 엘리먼트를 만들고 className·textContent를 넣는다(둘 다 선택). */
export function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

// 46차(A2 "움직임엔 상호작용"): 대화상자는 누른 자리에서 떠오른다 — 마지막 누른 곳(키보드면 포커스된 요소 가운데)을 열 때
// 그 대화상자의 --ox·--oy로(app.css transform-origin). :root에 두면 누를 때마다 화면 전체 스타일을 다시 계산해 대화상자에만.
// ponytail: showModal 하나를 감싼다(모든 대화상자가 여길 지난다) — 대화상자 여는 헬퍼가 하나로 모이면 거기로 옮긴다.
// fix(M1): 두 번 감싸지 않게 표시를 남기고, 1초보다 오래된 누른 자리(누르지 않고 열리는 안내 등)는 버린다 — 그땐 가운데에서.
let pressAt = null; // [x, y, 시각]
const PRESS_MS = 1000;
if (globalThis.HTMLDialogElement && globalThis.document && !HTMLDialogElement.prototype.showModal.ksaWrapped) {
  document.addEventListener('pointerdown', (e) => (pressAt = [e.clientX, e.clientY, performance.now()]), { capture: true, passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const r = document.activeElement?.getBoundingClientRect?.();
    if (r) pressAt = [r.left + r.width / 2, r.top + r.height / 2, performance.now()];
  }, true);
  const showModal = HTMLDialogElement.prototype.showModal;
  const wrapped = function () {
    const fresh = pressAt && performance.now() - pressAt[2] < PRESS_MS;
    this.style.setProperty('--ox', fresh ? `${Math.round(pressAt[0])}px` : '50vw');
    this.style.setProperty('--oy', fresh ? `${Math.round(pressAt[1])}px` : '50vh');
    return showModal.call(this);
  };
  wrapped.ksaWrapped = true;
  HTMLDialogElement.prototype.showModal = wrapped;
}

/** 46차: 움직임 줄이기 설정이면 스크립트 움직임(숫자 바뀜·거르기 미끄럼)도 끈다. */
export const reducedMotion = () => !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** type=button 버튼. className 기본값은 .btn(app.css). */
export function button(text, onClick, className = 'btn') {
  const b = el('button', className, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/**
 * 화면 안 대화상자(37차, 알림창 alert/confirm 대신 — 39차에 video.js에서 여기로 옮겨 모두 같이 쓴다). 네이티브 <dialog>.showModal():
 * 뒤 화면은 inert(포커스가 대화상자 안에만), Esc = 닫기, 이름 = 제목(aria-label). buttons = [[글, 돌려줄 값, class]] → 고른 값 | null(닫음).
 * text = 제목 밑 글 — 글 하나·여러 줄(배열, 줄마다 문단)·노드. focus = 처음 포커스를 줄 버튼 값. role = 'alertdialog' 등.
 */
let dlgSeq = 0;

export function askDialog(question, buttons, text = null, cls = 'ask-both', focus = undefined, role = null) {
  return new Promise((resolve) => {
    const dlg = el('dialog', `dlg ${cls}`);
    dlg.setAttribute('aria-label', question);
    if (role) dlg.setAttribute('role', role);
    let answer = null;
    const pick = (v) => () => {
      answer = v;
      dlg.close();
    };
    const head = el('div', 'dlg-head');
    head.append(el('h2', null, question), button('닫기', pick(null)));
    const actions = el('div', 'dlg-actions');
    for (const [label, v, c] of buttons) {
      const b = button(label, pick(v), c);
      if (focus !== undefined && v === focus) b.autofocus = true;
      actions.append(b);
    }
    const body = el('div', 'dlg-body');
    for (const t of text == null ? [] : [].concat(text)) body.append(typeof t === 'string' ? el('p', 'dlg-text', t) : t);
    const desc = body.querySelector('.dlg-text'); // 리뷰 m5: 본문도 읽히게(alertdialog는 제목만 읽힌다)
    if (desc) {
      desc.id = `dlg-desc-${++dlgSeq}`;
      dlg.setAttribute('aria-describedby', desc.id);
    }
    body.append(actions);
    dlg.append(head, body);
    dlg.addEventListener('close', () => {
      dlg.remove();
      resolve(answer);
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/** 39차(사용자 "저장하거나 한번 더 확인 필요한 건 작은 글씨 말고 모달창으로"): 끝난 일·주의할 오류를 알리는 대화상자 — [확인] 하나
 *  (처음 포커스). error면 role=alertdialog. 닫히면(확인·닫기·Esc) 끝난다(Promise). */
export function notice(title, text, { error = false } = {}) {
  return askDialog(title, [['확인', true, 'btn primary']], text, error ? 'notice notice-error' : 'notice', true, error ? 'alertdialog' : null);
}

// root를 통째로 다시 그리는 동안(예: main.js가 main의 모든 자식을 바꾸는 60초 폴링) 포커스·값·커서 위치를
// 들고 있다가 되돌리는 짝 함수. id가 있는 요소만 복원 가능 — 호출하는 쪽이 그려 넣는 입력에 안정적인 id를
// 줘야 한다. captureFocus는 다시 그리기 **전에**, root의 자식이 사라지기 전에 불러야 한다(사라지는 순간
// activeElement가 body로 바뀌어 늦게 부르면 아무것도 못 잡는다).
export function captureFocus(root) {
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  if (!active?.id) return null;
  return {
    id: active.id,
    value: 'value' in active ? active.value : undefined,
    selStart: 'selectionStart' in active ? active.selectionStart : null,
    selEnd: 'selectionEnd' in active ? active.selectionEnd : null,
  };
}

export function restoreFocus(root, captured) {
  if (!captured) return;
  const next = root.querySelector(`#${CSS.escape(captured.id)}`);
  if (!next) return;
  if (captured.value !== undefined && 'value' in next) next.value = captured.value;
  next.focus({ preventScroll: true }); // 스크롤은 부른 쪽이 되돌린다(7차 — 포커스가 칸을 끌어당기지 않게)
  if (captured.selStart != null && 'setSelectionRange' in next) {
    try {
      next.setSelectionRange(captured.selStart, captured.selEnd);
    } catch {}
  }
}

/** 38차: 고정 칸 표(table-layout: fixed)를 카드 폭에 맞춘다 — 칸 폭 = 표의 비율(px 폭끼리의 비), 표 최소 폭 = px 폭의 합.
 *  넓은 화면에선 남는 폭을 칸마다 비율대로 나누고(한 칸이 다 먹지 않게), 좁으면 표가 최소 폭으로 남아 카드 안에서 가로 스크롤. */
export function fitCols(table, widths) {
  const sum = widths.reduce((a, w) => a + w, 0);
  const cols = document.createElement('colgroup');
  for (const w of widths) {
    const c = document.createElement('col');
    c.style.width = `${((w / sum) * 100).toFixed(3)}%`;
    cols.append(c);
  }
  table.style.width = '100%';
  table.style.minWidth = `${sum}px`;
  table.prepend(cols);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
/** 16px 선 아이콘(stroke 1.5, 글자색) — 꾸밈이라 aria-hidden. 이름은 버튼의 aria-label로. */
export function lineIcon(d) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

/** 41차: 사람이 상태를 바꿀 때 한 번만 짧게 떠오름(app.css .enter — transform·opacity). 끝나면 빼서, 60초 새로고침이 다시 붙여도 안 되풀이. */
export function enter(node) {
  if (reducedMotion()) return; // fix(M3): 움직임이 없으면 animationend도 없다 — 클래스가 남지 않게
  node.classList.add('enter');
  node.addEventListener('animationend', () => node.classList.remove('enter'), { once: true });
}
