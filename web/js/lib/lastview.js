// 12차: 마지막으로 본 화면(주소 해시 '#city=12'·'#city=all'·'&view=map')을 사람마다 localStorage에 — 한 PC를 둘이 써도
// 각자 자기 화면으로 시작. who = 마지막으로 이 브라우저에서 본 사람(시작할 땐 아직 이름을 모른다 — main.js가 받은 뒤 맞춘다).
const KEY = 'ksa_last_view';

function read() {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(KEY));
    return v && typeof v === 'object' && v.views && typeof v.views === 'object' ? v : { who: null, views: {} };
  } catch {
    return { who: null, views: {} };
  }
}

/** name의 마지막 해시('' 가능), name이 없으면 마지막 사람의 것. 모르면 ''. */
export function lastView(name) {
  const v = read();
  const h = v.views[name ?? v.who];
  return typeof h === 'string' ? h : '';
}

export function lastViewer() {
  return read().who ?? null;
}

export function saveView(name, hash) {
  if (!name) return;
  const v = read();
  v.who = name;
  v.views[name] = hash ?? '';
  try {
    globalThis.localStorage.setItem(KEY, JSON.stringify(v));
  } catch {}
}

// 41차 지도 패널: 'normal'(오른쪽 칸)·'min'(머리줄 알약
const MAP_KEY = 'ksa_map_open';

function readMap() {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(MAP_KEY));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

const SAVED = { normal: 'normal', min: 'min', true: 'normal', false: 'min' };

/** 처음 상태. hashMap = 주소에 &view=map. */
export function initialPanel(name, isAdmin, { phone = false, hashMap = false } = {}) {
  if (hashMap) return 'max';
  // 60차(지도 중심): 지도가 화면의 주인 — 누구나(조사자·휴대폰도) 기본 = 보통. isAdmin·phone은 41~59차 기본(조사자·휴대폰 = 최소화)의 자리.
  return SAVED[readMap()[name ?? '']] ?? 'normal';
}

export function saveMapPanel(name, state) {
  const v = readMap();
  v[name ?? ''] = state === 'min' ? 'min' : 'normal';
  try {
    globalThis.localStorage.setItem(MAP_KEY, JSON.stringify(v));
  } catch {} // 사생활 보호 모드 등 — 이번 화면에서만
}

/** 지도(Leaflet·타일·링크)를 만들어야 하는 상태인지 — min이면 아무것도 안 받는다(36차 게으른 지도). */
export const mapNeeded = (state) => state !== 'min';
