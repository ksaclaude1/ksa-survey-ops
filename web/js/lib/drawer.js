// 60차(지도 중심): 아래 표 서랍 — 상태(peek·half·full)는 사람마다 localStorage, 끌어 놓을 때 고르는 상태, 지도 맞추기 여백(떠 있는 패널).
// 순수 함수만(DOM 없음) — main.js가 쓴다.
const KEY = 'ksa_drawer';
export const DRAWER_STATES = ['peek', 'half', 'full'];

function read() {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(KEY));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** 그 사람의 서랍 상태(모르면 'peek'). */
export function drawerState(name) {
  const s = read()[name ?? ''];
  return DRAWER_STATES.includes(s) ? s : 'peek';
}

export function saveDrawerState(name, state) {
  if (!DRAWER_STATES.includes(state)) return;
  const v = read();
  v[name ?? ''] = state;
  try {
    globalThis.localStorage.setItem(KEY, JSON.stringify(v));
  } catch {} // 사생활 보호 모드 등 — 이번 화면에서만
}

/** 한 칸 위(+1)·아래(−1). 끝에선 그대로. */
export function stepState(state, dir) {
  const i = DRAWER_STATES.indexOf(state);
  return DRAWER_STATES[Math.max(0, Math.min(DRAWER_STATES.length - 1, (i < 0 ? 0 : i) + dir))];
}

/** [서랍] 단추를 누를 때 — peek → half → full → peek. */
export const cycleState = (state) => DRAWER_STATES[(Math.max(0, DRAWER_STATES.indexOf(state)) + 1) % DRAWER_STATES.length];

/** 상태마다 서랍을 올리는 거리(px). stageH = 지도 칸 높이, peek = 지도 아래 끝에 걸친 서랍 높이. */
export function stateShift(state, stageH, peek) {
  const max = Math.max(0, stageH - peek);
  if (state === 'full') return max;
  if (state === 'half') return Math.max(0, Math.min(max, max - stageH / 2));
  return 0;
}

// apple-design §6: 놓은 자리가 아니라 속도로 내다본 자리에서 가장 가까운 상태(감속률 0.998 — 보통 스크롤 느낌).
const project = (v, d = 0.998) => ((v / 1000) * d) / (1 - d);

/** 끌어 놓을 때: shift(지금 올린 px) + 위로 미는 속도 v(px/s, 위 = +) → 상태. */
export function snapState(shift, v, stageH, peek) {
  const end = shift + project(v);
  let best = 'peek';
  for (const s of DRAWER_STATES) if (Math.abs(stateShift(s, stageH, peek) - end) < Math.abs(stateShift(best, stageH, peek) - end)) best = s;
  return best;
}

/**
 * 지도를 맞출 때 떠 있는 패널에 가리지 않을 여백. canvas = 지도 칸 rect, covers = 위에 뜬 상자 rect들, pad = 기본 여백.
 * 왼쪽에 붙은 상자는 왼쪽 여백, 오른쪽은 오른쪽, 아래쪽(서랍)은 아래 여백으로. 남는 칸이 너무 좁으면(minW·minH) 기본 여백만.
 */
export function panelPad(canvas, covers, pad = 16, { minW = 240, minH = 200 } = {}) {
  const out = { top: pad, right: pad, bottom: pad, left: pad };
  for (const r of covers) {
    if (!r || r.width <= 0 || r.height <= 0) continue;
    if (r.right <= canvas.left || r.left >= canvas.right || r.bottom <= canvas.top || r.top >= canvas.bottom) continue;
    const midX = (r.left + r.right) / 2 - canvas.left;
    const wide = r.width >= canvas.width * 0.6; // 가로로 긴 것(서랍) = 아래·위
    if (wide) {
      if ((r.top + r.bottom) / 2 > canvas.top + canvas.height / 2) out.bottom = Math.max(out.bottom, canvas.bottom - r.top + pad);
      else out.top = Math.max(out.top, r.bottom - canvas.top + pad);
    } else if (midX < canvas.width / 2) out.left = Math.max(out.left, r.right - canvas.left + pad);
    else out.right = Math.max(out.right, canvas.right - r.left + pad);
  }
  if (canvas.width - out.left - out.right < minW) out.left = out.right = pad;
  if (canvas.height - out.top - out.bottom < minH) out.top = out.bottom = pad;
  return out;
}

// 72차: 떠 있는 패널 폭(지도가 켜졌을 때 안쪽 가장자리를 끌어) — 사람마다 { left, right } px.
const W_KEY = 'ksa_panel_w';
export const PANEL_MIN = 280;

function readW() {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(W_KEY));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** 그 사람이 고른 폭 { left?, right? } (고른 적 없으면 빈 객체 = CSS 기본). */
export function panelWidths(name) {
  const v = readW()[name ?? ''];
  const out = {};
  for (const k of ['left', 'right']) if (Number.isFinite(v?.[k])) out[k] = v[k];
  return out;
}

/** side = 'left'|'right', w = px(null = 기본으로 되돌림). */
export function savePanelWidth(name, side, w) {
  const v = readW();
  const mine = { ...panelWidths(name) };
  if (w == null) delete mine[side];
  else mine[side] = Math.round(w);
  v[name ?? ''] = mine;
  try {
    globalThis.localStorage.setItem(W_KEY, JSON.stringify(v));
  } catch {} // 사생활 보호 모드 등 — 이번 화면에서만
}

/** 패널 폭 w를 최소 PANEL_MIN, 최대 = 지도(두 패널 사이)가 무대 폭 stageW의 30% 이상 남는 값으로. other = 맞은편 패널 폭, gap = 무대 여백. */
export function clampPanelW(w, stageW, other, gap = 16) {
  const max = Math.floor(stageW * 0.7 - other - 2 * gap);
  return Math.round(Math.max(PANEL_MIN, Math.min(w, max)));
}
