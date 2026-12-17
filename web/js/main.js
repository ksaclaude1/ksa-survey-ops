// 시작점: 토큰이 있으면 dashboard를 불러 화면을 그리고, 없거나 만료(401)면 로그인 화면.
// 사이드바·머리줄은 ui/header.js, 위 칸(KPI·일일 조사 완료·오늘 제출)·일일 조사거리는 ui/dashboard.
import { call, token, onUnauthorized, onChanged, changed, reportError, errDetail } from './api.js';
import { showLogin, loginMessage } from './session.js';
import { renderHeader, clearHeader, pageHead, stampText, setCityPct, onAddCityClick, onReimportClick, onSheetImportClick, onSheetCityClick, onUsersClick, onSettingsClick } from './ui/header.js';
import { openCityImport, openReimport } from './ui/city_import.js';
import { openSheetImport } from './ui/sheet_import.js';
import { openSheetCity, withSheetOnly } from './ui/sheet_city.js';
import { openUsers, openSettings } from './ui/admin.js';
import { renderDashboard, REFRESH_EVENT, runBusy } from './ui/dashboard.js';
import { staleCharts } from './ui/dailychart.js';
import { render as renderList, refreshTxt, selectTools, setSelectKind } from './ui/list.js';
import { renderVideo } from './ui/video.js';
import { mountAssignBar } from './ui/assign.js';
import { el, button, lineIcon, enter, captureFocus, restoreFocus, reducedMotion } from './ui/dom.js';
import { parseHash, cityHash, ALL } from './lib/hash.js';
import { renderOverview, overviewMapDash, asOverview } from './ui/overview.js';
import { loadWithPolys } from './lib/polystore.js';
import { makeEtagLoader } from './lib/dash_etag.js';
import { lastView, lastViewer, saveView, initialPanel, saveMapPanel, mapNeeded } from './lib/lastview.js';
import { resetInstaller, checkUploaderUpdate } from './ui/installer.js';
import { drawerState, saveDrawerState, stepState, cycleState, stateShift, snapState, panelWidths, savePanelWidth, clampPanelW } from './lib/drawer.js';
import { riyadhToday } from './lib/days.js';

const POLL_MS = 60_000;
const header = document.getElementById('app-header');
const banner = document.getElementById('load-banner');
const main = document.getElementById('app');

let current = null; // 마지막으로 받은 dashboard 값 — 갱신에 실패해도 이 값을 그대로 보여준다.
let loadedAt = new Date(); // 41차 머리줄 'YYYY-MM-DD HH:mm 기준' — 마지막으로 받은(같은 값이어도) 시각
// 15차(속도): 60초 새로고침이 받은 값이 지금 화면(current)과 같으면 리스트·지도를 다시 그리지 않는다. 지금 화면과 비교한다 —
// 리스트 수정은 current를 고치므로 그 뒤 다른 관리자가 되돌린 값도 '다르다'로 잡힌다(fix round 1 I1). 폴리곤은 빼고 비교한다 —
// 바뀌면 poly_rev가 바뀌고, 브라우저 보관본에서 붙인 폴리곤은 키 순서가 달라 같은 값도 다른 글자가 된다.
const viewJson = (d) => JSON.stringify(d, (k, v) => (k === 'polygon' ? undefined : v));
let pollTimer = null;
let onVisible = null;

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  if (onVisible) document.removeEventListener('visibilitychange', onVisible);
  onVisible = null;
}

function startPolling() {
  stopPolling();
  // 105차: 숨은 탭은 건너뜀(전송량) — 다시 보이면 아래 onVisible이 바로 새로 받는다.
  pollTimer = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, POLL_MS);
  onVisible = () => {
    if (document.visibilityState === 'visible') refresh();
  };
  document.addEventListener('visibilitychange', onVisible);
}

function hashCityId() {
  return parseHash(location.hash).cityId;
}

// 9차: 지도 전체 보기 중(&view=map)에 도시를 바꾸면 그 보기 그대로 새 도시로.
function setHashCityId(id) {
  if (id == null) history.replaceState(null, '', location.pathname + location.search);
  else location.hash = cityHash(id, parseHash(location.hash).map);
}

// 12차: 기록을 쌓지 않고 해시만 바꾼다(시작 화면 되살리기).
function setHashQuiet(h) {
  history.replaceState(null, '', location.pathname + location.search + h);
}

function login() {
  // 12-17 점검: 401로 오면 열려 있던 대화상자가 로그인 화면을 가렸다 — 먼저 닫는다.
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  stopPolling();
  current = null;
  resetInstaller(); // 다음에 들어오는 사람에게 앞 사람의 설치 안내 패널이 남지 않게
  clearHeader(header);
  banner.hidden = true;
  showLogin(main, start);
}

// 12차(리뷰 I1): 해시를 지우고 나간다 — 같은 탭에서 다음 사람이 들어오면 앞 사람 도시가 '주소의 해시'로 열려 그 사람 기록을
// 덮었다. 나가는 사람의 마지막 화면은 update()가 이미 담았다.
function logout() {
  token.clear();
  setHashQuiet('');
  login();
}

function showBanner(failed) {
  banner.hidden = !failed;
  if (!failed) return;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn';
  retry.textContent = '다시 시도';
  retry.addEventListener('click', refresh);
  const text = document.createElement('span');
  text.textContent = '최신 정보를 못 받았습니다 ·';
  banner.replaceChildren(text, retry);
}

function showFatalError(e) {
  document.body.classList.remove('in-app'); // 리뷰 M6: 오류 화면엔 사이드바 자리 없이
  const p = document.createElement('p');
  p.className = 'load-error';
  p.textContent = loginMessage(e.code) + ' ';
  const retry = document.createElement('button');
  retry.className = 'btn';
  retry.textContent = '다시 시도';
  retry.addEventListener('click', start);
  p.append(retry);
  main.replaceChildren(p);
}

// 바운더리 리스트(Task 16)는 renderDashboard가 그린 위 칸(.top) 바로 뒤에 넣는다
// renderDashboard가 main 전체를 갈아 끼우면 그 안에서 포커스돼 있던(예: 리스트 행의 날짜 입력) 요소는 DOM에서
// 빠지는 순간 바로 blur돼 버린다 — 60초 폴링·도시 전환 중 타이핑하던 값을 잃지 않도록, 갈아 끼우기 전에
// captureFocus로 먼저 담아 두고 다 그린 뒤 restoreFocus로 되돌린다(list.js 자신의 재렌더는 target이 안 바뀌니
// 그쪽 capture/restore로 충분 — 이건 이 함수가 main 전체를 바꿀 때만 필요).

// 41차(사용자 2026-11-08 "지도가 제일 밑에 있는 건 마음에 안들어 … 최소화·최대화")
// 46차(사용자 "지도도 바운더리 현황 옆에"): 패널 = 현황 표 묶음(.bnd-split) 오른쪽, 표와 함께 붙어 스크롤(좁으면 표 위 전체 폭). 보통 ↔ 최소화(머리줄 알약, 지도·지도 모듈을 안 만든다 — 36차 게으른 지도) ↔ 최대화(map.js).
// 상태는 사람마다(lib/lastview.js). 지도 모듈(ui/map.js 등 약 100 KB)은 처음 펼칠 때 import() — 조사자는 보통 안 받는다.
let mapMod = null;
let mapReady = null;
const loadMap = () => (mapMod ??= import('./ui/map.js').then((m) => (mapReady = m), (e) => {
  mapMod = null; // 다음에 다시
  throw e;
}));
let panelState = null; // 이번 페이지에서 고른 상태(사람이 바뀌면 다시 읽는다)
let panelWho;
const phone = () => !!globalThis.matchMedia?.('(max-width: 767px)').matches;
const afterPaint = (fn) => requestAnimationFrame(() => setTimeout(fn, 0));

// 60차: 도시 메뉴(.page-actions)는 지도 도구줄(map.js .map-top + [−]) 바로 왼쪽 한 줄에 — 그 폭을 무대 변수로(지도 모듈 밖이라 재서 맞춘다).
const toolsSeen = new WeakSet();
function watchTools(stage) {
  const top = stage.querySelector('.map-card .map-top');
  if (!top) return;
  stage.style.setProperty('--map-tools-w', `${top.offsetWidth}px`);
  if (toolsSeen.has(top) || typeof ResizeObserver === 'undefined') return;
  toolsSeen.add(top);
  new ResizeObserver(() => top.closest('.stage')?.style.setProperty('--map-tools-w', `${top.offsetWidth}px`)).observe(top);
}

function mapPanel(mapDash, host) {
  const name = current.me?.name;
  if (panelWho !== name || panelState == null) {
    panelWho = name;
    panelState = initialPanel(name, current.me?.is_admin, { phone: phone(), hashMap: parseHash(location.hash).map });
    if (panelState === 'max') saveMapPanel(name, (panelState = 'normal')); // 최대화는 map.js가 주소를 보고 연다 — 돌아가면 보통(36차 리뷰 M4)
  }
  // 패널 = [도구줄(지도 최소화 — 지도 모듈 밖, 받는 중·실패·지도 없는 도시에도 늘 있다)] + 지도 칸(map.js가 그린다). 리뷰 I1·I2
  const section = el('section', 'map-panel');
  section.id = 'map-panel';
  section.setAttribute('aria-label', '지도');
  const minBtn = button('', () => set('min', true), 'btn map-tool map-min-btn');
  minBtn.setAttribute('aria-label', '지도 최소화');
  minBtn.title = '지도 최소화';
  minBtn.append(lineIcon('M3.5 8h9'));
  const tools = el('div', 'map-panel-tools');
  tools.append(minBtn);
  const body = el('div', 'map-panel-body');
  section.append(tools, body);
  const pill = button('', () => set('normal', true), 'btn map-pill');
  pill.setAttribute('aria-label', '지도 펼치기');
  pill.setAttribute('aria-controls', section.id);
  pill.setAttribute('aria-expanded', 'false');
  const legend = el('span', 'map-pill-legend');
  legend.setAttribute('aria-hidden', 'true');
  for (const k of ['done', 'doing', 'planned']) legend.append(el('i', `map-pill-${k}`));
  pill.append(el('span', null, '지도'), legend, lineIcon('M6 4l4 4-4 4'));
  const set = (next, focus = false) => {
    morph(host, section, () => {
      panelState = next;
      saveMapPanel(name, next);
      show();
      syncDrawer();
    });
    if (next === 'min') enter(pill);
    if (!focus) return;
    (next === 'min' ? pill : minBtn).focus(); // 도구줄은 처음부터 있다 — 지도 모듈을 받는 중에도 포커스가 안 빠진다
  };
  const show = () => {
    const min = !mapNeeded(panelState);
    host.classList.toggle('map-min', min);
    section.hidden = min;
    pill.hidden = !min;
    if (min) return;
    const draw = (m) => section.isConnected && !section.hidden && m.render(body, mapDash);
    const drawn = (m) => (draw(m), watchTools(host));
    if (mapReady) return drawn(mapReady); // 받아 둔 모듈 — 바로(60초 새로고침에 패널이 잠깐 비어 스크롤이 밀리지 않게)
    // 60차(속도): 지도가 기본으로 보여도 첫 그림(왼쪽 패널·표)을 먼저 — 모듈·타일은 그 다음 프레임 뒤에 받기 시작한다.
    afterPaint(() => loadMap().then(
      drawn, // 그사이 다시 그렸으면 새 패널이 그린다
      () => section.isConnected && (section.classList.add('map-nomap'), body.replaceChildren(el('p', 'card map-fail-text', '지도를 불러오지 못했습니다'))),
    ));
  };
  host.append(section);
  main.querySelector('.map-dock')?.replaceChildren(pill);
  show();
}

// 72차(사용자 "지도 껐다 킬 때 … 스무스하게 커지고 작아지게, 지도도 스무스하게 사라지고 나타나게"): 사람이 지도를 켜고 끌 때만
// (첫 그림·새로고침엔 없음) 패널 둘은 FLIP(자리 + 폭·높이), 서랍은 자리만, 지도는 흐려지며 살짝 작아짐/커짐. 움직임 줄이기면 바로.
const MORPH = { duration: 240, easing: 'cubic-bezier(.22, 1, .36, 1)' };
function morph(stage, map, change) {
  const drawer = main.querySelector('.drawer');
  const nodes = [stage.querySelector(':scope > .top'), stage.querySelector(':scope > .float-right'), drawer].filter(Boolean);
  if (reducedMotion() || !stage.animate || !stage.isConnected) return change();
  if (map.classList.contains('map-leaving')) {
    // 사라지는 중에 다시 켜면 — 그 움직임은 멈추고(지금은 꺼진 상태) 아래에서 다시 나타나게
    for (const x of map.getAnimations()) x.cancel();
    map.classList.remove('map-leaving');
    map.hidden = true;
  }
  const before = nodes.map((n) => n.getBoundingClientRect());
  const shown = !map.hidden;
  const mapH = map.offsetHeight;
  stage.classList.add('morphing');
  drawer?.classList.add('morphing'); // 서랍 상태 전환(app.css)은 끄고 — 끝 자리를 바로 읽어 그 자리로 움직인다
  change();
  const anims = nodes.map((n, i) => {
    const a = before[i];
    const b = n.getBoundingClientRect();
    if (Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1) return null;
    const end = n === drawer ? getComputedStyle(n).transform : 'none';
    const from = { transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)${end === 'none' ? '' : ` ${end}`}` };
    const to = { transform: end };
    if (n !== drawer) {
      Object.assign(from, { width: `${a.width}px`, height: `${a.height}px` });
      Object.assign(to, { width: `${b.width}px`, height: `${b.height}px` });
    }
    return n.animate([from, to], MORPH);
  });
  if (shown && map.hidden) {
    // 끌 때: 지도는 흐름 밖(무대 맨 위, 원래 높이)에 남겨 패널 밑에서 사라지게 한 뒤 숨긴다
    map.hidden = false;
    map.classList.add('map-leaving');
    map.style.setProperty('--leave-h', `${mapH}px`);
    anims.push(map.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.98)' }], MORPH));
  } else if (!shown && !map.hidden) anims.push(map.animate([{ opacity: 0, transform: 'scale(.98)' }, { opacity: 1, transform: 'none' }], MORPH));
  Promise.allSettled(anims.filter(Boolean).map((x) => x.finished)).then(() => {
    stage.classList.remove('morphing');
    drawer?.classList.remove('morphing');
    if (map.classList.contains('map-leaving')) {
      map.classList.remove('map-leaving');
      map.style.removeProperty('--leave-h');
      map.hidden = !mapNeeded(panelState);
    }
    if (!map.hidden) map.querySelector('.map-canvas')?.__lmap?.invalidateSize();
  });
}

// 72차: 오늘 제출 줄(이름표 · 업로드 · 내려받기 · 통제정보 …) = 서랍 맨 위, 탭 위(지도·서랍 상태와 상관없이 늘 보인다).
// 폰(<768)은 지도 바로 밑(패널들 위) — 조사자가 첫 화면에서 [조사DB 올리기]를 본다.
// 73차: 넓은 폭 서랍은 줄 높이만큼 더 올라오지 않는다 — 지도 아래 끝에 --peek(28 px)만 걸치고, 줄은 스크롤·서랍을 올려서 본다.
function placeToday() {
  const bar = main.querySelector('.today');
  const stage = main.querySelector('.stage');
  const drawer = main.querySelector('.drawer');
  if (bar && stage && drawer) {
    if (phone()) stage.querySelector(':scope > .top')?.before(bar);
    else drawer.querySelector('.drawer-tabs')?.before(bar);
  }
}
globalThis.matchMedia?.('(max-width: 767px)').addEventListener?.('change', () => placeToday());

// 72차: 지도가 켜진 넓은 폭 — 떠 있는 패널 안쪽 가장자리 손잡이로 폭 조절(끌기·←/→ 16 px·두 번 누르면 기본). 사람마다 기억(lib/drawer.js).
// 최소 280, 최대 = 지도가 무대 폭 30% 이상 남게. 손잡이 높이는 패널 높이를 따라간다(ResizeObserver).
const GRIP_SIDES = [
  ['left', ':scope > .top', '--float-w', '왼쪽 현황 패널 너비'],
  ['right', ':scope > .float-right', '--card-w', '조사자별 진행 현황 패널 너비'],
];
const otherSide = (side) => GRIP_SIDES.find((g) => g[0] !== side);
const gapOf = (stage) => parseFloat(getComputedStyle(stage).getPropertyValue('--gap')) || 16;
let gripRO = null;

/** 고른 폭을 무대 폭에 맞춰(좁아진 창에서도 지도 30%) 무대 변수로. 새로 그릴 때·창 크기가 바뀔 때. */
function applyWidths(stage = main.querySelector('.stage')) {
  if (!stage) return;
  const saved = panelWidths(current?.me?.name);
  for (const [side, q, v] of GRIP_SIDES) {
    if (saved[side] == null || !stage.querySelector(q)) continue;
    const other = stage.querySelector(otherSide(side)[1])?.offsetWidth ?? 0;
    stage.style.setProperty(v, `${clampPanelW(saved[side], stage.clientWidth, other, gapOf(stage))}px`);
  }
  for (const g of stage.querySelectorAll(':scope > .panel-grip')) g.setAttribute('aria-valuenow', String(stage.querySelector(g.dataset.panel)?.offsetWidth ?? 0));
}
addEventListener('resize', () => applyWidths());

function panelGrips(stage) {
  gripRO?.disconnect();
  const pairs = [];
  for (const [side, q, v, label] of GRIP_SIDES) {
    const panel = stage.querySelector(q);
    if (!panel) continue;
    const grip = el('div', `panel-grip panel-grip-${side}`);
    grip.dataset.panel = q;
    grip.tabIndex = 0;
    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-orientation', 'vertical');
    grip.setAttribute('aria-label', label);
    grip.setAttribute('aria-valuemin', '280');
    grip.title = '끌어서 너비 조절(←/→) · 두 번 누르면 기본';
    const sign = side === 'left' ? 1 : -1; // 왼쪽 패널은 오른쪽으로 끌면 넓어지고, 오른쪽 패널은 왼쪽으로
    const setW = (w, save) => {
      const c = clampPanelW(w, stage.clientWidth, stage.querySelector(otherSide(side)[1])?.offsetWidth ?? 0, gapOf(stage));
      stage.style.setProperty(v, `${c}px`);
      grip.setAttribute('aria-valuenow', String(c));
      if (save) savePanelWidth(current?.me?.name, side, c);
    };
    let start = null;
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      start = { x: e.clientX, w: panel.offsetWidth };
      stage.classList.add('resizing');
      grip.setPointerCapture?.(e.pointerId);
      e.preventDefault(); // 글자 고르기 안 되게
    });
    grip.addEventListener('pointermove', (e) => start && setW(start.w + sign * (e.clientX - start.x), false));
    const end = () => {
      if (!start) return;
      start = null;
      stage.classList.remove('resizing');
      setW(panel.offsetWidth, true);
    };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    grip.addEventListener('keydown', (e) => {
      const dir = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!dir) return;
      e.preventDefault();
      setW(panel.offsetWidth + sign * dir * 16, true);
    });
    grip.addEventListener('dblclick', () => {
      savePanelWidth(current?.me?.name, side, null);
      stage.style.removeProperty(v);
      grip.setAttribute('aria-valuenow', String(panel.offsetWidth));
    });
    stage.append(grip);
    pairs.push([panel, grip]);
  }
  applyWidths(stage);
  if (typeof ResizeObserver === 'undefined') return;
  gripRO = new ResizeObserver(() => {
    for (const [p, g] of pairs) g.style.height = `${p.offsetHeight}px`;
  });
  for (const [p] of pairs) gripRO.observe(p);
}

// ---- 60차 지도 중심: 무대(.stage) = 지도(바탕) + 떠 있는 왼쪽 현황 패널(.top) · 오른쪽 카드 · 도시 메뉴, 그 아래 표 서랍(.drawer) ----
// 서랍: 지도 아래 끝에 걸쳐(peek) 있다가 반(half)·전체(full)로 올라온다 — 끌기(손잡이)·누르기·↑↓. 사람마다 기억(lib/drawer.js).
// 움직임은 transform만(app.css), 끄는 동안은 손가락에 붙어서, 놓으면 속도로 내다본 상태로. 좁은 폭(<1024)·지도 최소화면 서랍은 그냥 이어진 구역.
let drawerSt = 'peek';
let drawerWho;
const floating = () => !!globalThis.matchMedia?.('(min-width: 1024px)').matches;
const DRAWER_TEXT = { peek: '조금', half: '반', full: '전체' };

function syncDrawer(drawer = main.querySelector('.drawer')) {
  if (!drawer) return;
  const on = floating() && !main.querySelector('.stage.map-min');
  drawer.dataset.state = on ? drawerSt : 'peek';
  const grip = drawer.querySelector('.drawer-grip');
  if (!grip) return;
  grip.hidden = !on;
  grip.setAttribute('aria-label', `표 서랍 크기 — 지금 ${DRAWER_TEXT[drawerSt]} (누르면 바꿈, ↑↓)`);
  grip.title = '표 서랍 — 끌거나 눌러 올리기·내리기';
}
globalThis.matchMedia?.('(min-width: 1024px)').addEventListener?.('change', () => syncDrawer());

function setDrawerState(next) {
  drawerSt = next;
  saveDrawerState(current?.me?.name, next);
  syncDrawer();
}

const rubber = (over, dim, k = 0.55) => (over * dim * k) / (dim + k * over);

// apple-design: 누른 순간부터 손가락에 1:1, 잡은 자리 그대로, 움직이는 중에 다시 잡을 수 있다(지금 보이는 위치에서), 끝 너머는 고무줄.
function dragGrip(grip, drawer) {
  let start = null;
  let moved = false;
  grip.addEventListener('pointerdown', (e) => {
    if (grip.hidden || e.button !== 0) return;
    const cs = getComputedStyle(drawer);
    const m = cs.transform && cs.transform !== 'none' ? new DOMMatrixReadOnly(cs.transform) : null;
    start = { y: e.clientY, shift: m ? -m.m42 : 0, h: drawer.previousElementSibling?.clientHeight ?? 0, peek: parseFloat(cs.getPropertyValue('--peek')) || 0, hist: [[e.clientY, e.timeStamp]] };
    moved = false;
    grip.setPointerCapture?.(e.pointerId);
  });
  grip.addEventListener('pointermove', (e) => {
    if (!start) return;
    const dy = start.y - e.clientY;
    if (!moved && Math.abs(dy) < 6) return; // 작은 떨림은 누르기
    if (!moved) drawer.classList.add('dragging');
    moved = true;
    const max = stateShift('full', start.h, start.peek);
    let shift = start.shift + dy;
    if (shift < 0) shift = -rubber(-shift, start.h);
    else if (shift > max) shift = max + rubber(shift - max, start.h);
    drawer.style.transform = `translateY(${-shift}px)`;
    start.cur = shift;
    start.hist.push([e.clientY, e.timeStamp]);
    if (start.hist.length > 6) start.hist.shift();
  });
  const end = () => {
    if (!start) return;
    const s = start;
    start = null;
    if (!moved) return; // 누르기는 click이
    const [y0, t0] = s.hist[0];
    const [y1, t1] = s.hist.at(-1);
    const v = t1 > t0 ? ((y0 - y1) / (t1 - t0)) * 1000 : 0; // 위로 = +
    drawer.classList.remove('dragging');
    drawer.style.transform = ''; // 지금 위치에서 새 상태로(app.css 전환)
    setDrawerState(snapState(s.cur ?? s.shift, v, s.h, s.peek));
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('click', () => {
    if (moved) {
      moved = false; // 끌기 끝의 click은 버린다
      return;
    }
    setDrawerState(cycleState(drawerSt));
  });
  grip.addEventListener('keydown', (e) => {
    const dir = { ArrowUp: 1, ArrowDown: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    setDrawerState(stepState(drawerSt, dir));
  });
}

/** 무대와 서랍 껍데기. tabs = [[글, 개수|null, () => 구역, 표 kind?]] — 서랍 위 탭(누르면 그 구역으로). extra = 탭 뒤에 붙일 것(77차 선택 단추). */
function shell(tabs, extra = null) {
  const name = current.me?.name;
  if (drawerWho !== name) {
    drawerWho = name;
    drawerSt = drawerState(name);
  }
  const stage = el('div', 'stage');
  stage.append(el('div', 'map-dock')); // 지도 최소화 때 [지도 ▸] 알약(무대 맨 위 오른쪽)
  const drawer = el('section', 'drawer');
  drawer.setAttribute('aria-label', '표 서랍');
  const grip = button('', () => {}, 'drawer-grip');
  grip.append(el('i'));
  dragGrip(grip, drawer);
  const nav = el('nav', 'drawer-tabs');
  nav.setAttribute('aria-label', '표 바로 가기');
  const mark = (i) => {
    lastTab = i; // 79차: 60초 새로고침·저장 뒤 서랍을 새로 그려도 같은 탭(첫 탭으로 돌아가면 [선택 내려받기]가 다시 꺼졌다)
    jumps.forEach((b, k) => (k === i ? b.setAttribute('aria-current', 'true') : b.removeAttribute('aria-current')));
    if (extra) setSelectKind(tabs[i]?.[3]); // 77차: 선택 단추는 지금 탭의 표에
  };
  const jumps = tabs.map(([label, count, target], i) => {
    const b = button('', () => {
      const t = target();
      if (!t) return;
      mark(i);
      t.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
    }, 'drawer-tab');
    b.append(document.createTextNode(label));
    if (count != null) b.append(el('small', null, String(count)));
    nav.append(b);
    return b;
  });
  if (extra) nav.append(extra);
  mark(lastTab < tabs.length ? lastTab : 0);
  // 79차: 표에서 고르면 그 표의 탭을 켠다(ui/boundary_edit.js SELECT_KIND_EVENT) — 서랍을 새로 그릴 때마다 지금 서랍 것으로
  markKind = (kind) => {
    const i = tabs.findIndex((t) => t[3] === kind);
    if (i >= 0) mark(i);
  };
  drawer.append(grip, nav);
  syncDrawer(drawer);
  return { stage, drawer, follow: () => followTabs(tabs, mark) };
}

let markKind = null;
let lastTab = 0;
document.addEventListener('select:kind', (e) => markKind?.(e.detail));

// 지금 보이는 구역의 탭을 켠다(스크롤을 따라) — IntersectionObserver 하나.
let tabsIO = null;
function followTabs(tabs, mark) {
  tabsIO?.disconnect();
  if (typeof IntersectionObserver === 'undefined') return;
  const targets = tabs.map(([, , t]) => t()); // 79차: 탭 번호 그대로(없는 칸 null — 예전 filter(Boolean)은 번호가 밀렸다)
  let first = true; // 79차: 관찰 시작 때 한 번 오는 알림은 건너뛴다 — 새로 그린 뒤 기억한 탭(lastTab)을 첫 표로 덮어썼다
  tabsIO = new IntersectionObserver((list) => {
    if (first) {
      first = false;
      return;
    }
    const vis = list.filter((x) => x.isIntersecting).map((x) => targets.indexOf(x.target)).filter((i) => i >= 0);
    if (vis.length) mark(Math.min(...vis));
  }, { rootMargin: '-120px 0px -60% 0px' });
  for (const t of targets) if (t) tabsIO.observe(t);
}

// 왼쪽 패널 맨 위 = 도시 이름 · 시각 · 도시 메뉴(.page-head — 메뉴는 넓은 폭에서 지도 도구줄 왼쪽으로 뜬다, app.css)
function floatLeft(top, head) {
  top.classList.add('float', 'float-left');
  top.prepend(head);
  return top;
}

// 최대화 중 [현황 패널] — 지도 위에 왼쪽 패널·오른쪽 카드를 다시 띄운다(가린 채가 기본).
function panelToggle(stage) {
  const b = button('', () => {
    const on = !stage.classList.contains('panels-over');
    stage.classList.toggle('panels-over', on);
    b.setAttribute('aria-pressed', String(on));
  }, 'btn panel-toggle');
  b.append(lineIcon('M2.5 3.5h4v9h-4zM9.5 3.5h4v5h-4z'), el('span', null, '현황 패널'));
  b.setAttribute('aria-pressed', 'false');
  return b;
}


function update() {
  const captured = captureFocus(main);
  const winY = window.scrollY; // 7차: main을 통째로 갈아 끼워도 창 스크롤은 그대로(표 칸 스크롤은 list.js가)
  const panelsOver = !!main.querySelector('.stage.panels-over');
  // 41차(속도): 사이드바는 흐름 밖(app.css)이라 넣어도 본문을 다시 재지 않는다 — 도시 바꾸기·새로고침엔 지금 도시 표시만(header.js).
  renderHeader(header, current, { onLogout: logout, onCityChange: selectCity });
  if (current.all) {
    // 11차 A [전체]: KPI·도시별 표·모든 도시 지도 — 60차: 같은 무대(지도 = 모든 도시) + 왼쪽 패널 = 전체 KPI, 서랍 = 도시별 현황
    const left = main.querySelector('.ov-table .scroll')?.scrollLeft ?? 0; // 서랍으로 옮기면(문서 밖 → 안) 가로 스크롤이 0 — 붙인 뒤 다시
    renderOverview(main, current, { onCity: selectCity });
    const top = main.querySelector('.top');
    const table = main.querySelector('.ov-table');
    const { stage, drawer, follow } = shell([['도시별 현황', current.rows.length, () => main.querySelector('.ov-table')]]);
    stage.classList.add('ov-map');
    stage.append(floatLeft(top, pageHead(current, loadedAt)), panelToggle(stage));
    drawer.classList.add('solo');
    drawer.append(table);
    main.replaceChildren(stage, drawer);
    table.querySelector('.scroll').scrollLeft = left;
    if (panelsOver) stage.classList.add('panels-over');
    mapPanel(overviewMapDash(current, selectCity), stage);
    panelGrips(stage);
    follow();
    setCityPct(ALL, main.querySelector('.kpi .ring-center .big')?.textContent);
  } else renderDashboard(main, current, {
    onSkipToday: skipToday,
    onUnskipFor: unskipFor,
    onReassign: (d) => import('./ui/reassign.js').then((m) => m.openReassignDialog(d)), // 61차: 누를 때만 받는다(첫 화면 무게 그대로)
  });
  if (!current.all && current.city_id != null) {
    // 60차: 왼쪽 패널 = .top(도시 이름·시각·도시 메뉴 + 진행률 고리 — 72차: 오늘 제출은 placeToday가 서랍 맨 위로), 오른쪽 카드 = 조사자별 진행 현황(.done-today),
    // 서랍 = 현황 표(메인도로·골목길) · 영상 조사 현황 · 일일 조사거리. 표를 지도보다 먼저 그린다(첫 표가 빨리 보이게).
    const top = main.querySelector('.top');
    const done = top.querySelector('.done-today');
    const daily = main.querySelector('.daily');
    const listTarget = el('div', 'list-area');
    const videoTarget = el('div', 'video-area'); // 37차 영상 조사 현황 — 현황 표 바로 밑(일일 조사거리보다 위)
    const mainN = current.boundaries.filter((b) => b.kind === 'main').length;
    const { stage, drawer, follow } = shell([
      ['메인도로', mainN, () => listTarget.querySelector('.list-main, .list-main-empty'), 'main'],
      ['골목길', current.boundaries.length - mainN, () => listTarget.querySelector('.list-kind.list'), 'alley'],
      ['영상 조사', null, () => videoTarget],
      ['일일 조사거리', null, () => drawer.querySelector('.daily')],
    ], selectTools());
    done.classList.add('float', 'float-right');
    stage.append(floatLeft(top, pageHead(current, loadedAt)), done, panelToggle(stage));
    drawer.append(listTarget, videoTarget, daily);
    main.replaceChildren(stage, drawer);
    if (panelsOver) stage.classList.add('panels-over');
    renderList(listTarget, current, (t, d) => mountAssignBar(t, d, { onDone: refresh })); // 버튼·토스트(assign.js) — list.js가 필터로 다시 그릴 때도
    renderVideo(videoTarget, current);
    drawer.querySelectorAll('.drawer-tab')[2]?.append(el('small', null, String(videoTarget.querySelectorAll('.video-table tbody tr').length)));
    mapPanel(current, stage);
    panelGrips(stage);
    follow();
    setCityPct(current.city_id, main.querySelector('.kpi .ring-center .big')?.textContent);
  }
  placeToday(); // 72차: 오늘 제출 줄 = 서랍 맨 위(폰은 지도 밑)
  if (window.scrollY !== winY) window.scrollTo(window.scrollX, winY);
  restoreFocus(main, captured);
  saveView(current.me?.name, location.hash); // 12차: 다음에 해시 없이 열면 이 화면으로
  // 53차: 들어온 사람마다 이 페이지에서 한 번 — 설치된 업로더가 서버 판보다 낮으면 안내(그린 뒤, 기다리지 않음)
  const who = current.me?.name;
  if (who && updateCheckedFor !== who) {
    updateCheckedFor = who;
    checkUploaderUpdate(who, riyadhToday());
  }
}
let updateCheckedFor = null;

// 6차 D: 시트로만 만든 도시 id는 dashboard와 따로(app_dashboard는 다른 브랜치가 다시 정의) 같이 받아 dash에 붙인다.
// 그 호출만 실패하면 마지막으로 받은 목록을 그대로 쓴다(지도 카드 문구만 걸린 값이라 화면을 막지 않는다).
// 12차: 폴리곤은 브라우저 보관본(lib/polystore.js) — 폴리곤 없이 받아 poly_rev가 같으면 붙이고, 다르면 폴리곤까지 다시.
let sheetOnlyIds = [];
// 67차 force = 쓰기 바로 뒤 — 같은 key로 쓰기 전에 떠난 요청(폴링)의 옛 응답을 받지 않게 key 없이 새로 보낸다.
async function loadDashboard(body, force = false) {
  const k = (s) => (force ? undefined : s);
  const key = `dashboard:${body.city_id ?? ''}`; // 도시마다 — 다른 도시 요청이 앞 도시 응답을 받지 않게
  const [dash, ids, etc, control, noPlan] = await Promise.all([
    loadWithPolys({
      light: () => lightDashboard(body, key, force),
      full: () => call('dashboard', body, { key: k(key) }),
      scope: (d) => `city:${d.city_id}`,
      entries: (d) => (d.boundaries ?? []).map((b) => [b.bid, b]),
    }),
    call('sheet_only_cities', {}, { key: k('sheet_only_cities') }).catch(() => null),
    call('etc_merge_status', {}, { key: k('etc_merge_status') }).catch(() => null), // 30차 [ETC 내려받기] — 못 받으면 버튼 없음
    // 34차 [통제정보 내려받기] — 도시를 모르면(첫 화면) 대시보드 응답의 도시로 한 번 더. 못 받으면 버튼 없음.
    body.city_id != null ? call('control_info_status', { city_id: body.city_id }, { key: k(`control_info:${body.city_id}`) }).catch(() => null) : null,
    call('no_plan_today', {}, { key: k('no_plan_today') }).catch(() => []), // 94차 — 못 받으면(옛 서버) 예전처럼 다 기다린다
  ]);
  if (Array.isArray(ids)) sheetOnlyIds = ids;
  const out = withSheetOnly(dash, sheetOnlyIds);
  out.etc = etc;
  out.no_plan = Array.isArray(noPlan) ? noPlan : [];
  out.control = control ?? (out.city_id != null && body.city_id == null
    ? await call('control_info_status', { city_id: out.city_id }, { key: k(`control_info:${out.city_id}`) }).catch(() => null) : null);
  return out;
}

// 176차 egress(lib/dash_etag.js): 바뀐 게 없으면 서버가 짧은 unchanged만 — 받아 둔 내용으로 평소처럼 그린다.
const etagLoad = makeEtagLoader();
const lightDashboard = (body, key, force) =>
  etagLoad(key, (etag) => call('dashboard', { ...body, polygons: false, etag }, { key: force ? undefined : `${key}:light` }), force);

// 11차 A: [전체] — app_overview 하나(헤더·관리자 대화상자 값도 같이 온다). city_id = null이라 도시 메뉴는 안 보인다.
// 폴리곤(모든 도시라 무겁다)은 도시 탭과 같은 브라우저 보관본(12차) — 판 번호(poly_rev)가 그대로면 폴리곤 없이 받아 붙인다.
async function loadOverview(force = false) {
  const ov = await loadWithPolys({
    light: () => call('overview', { polygons: false }, { key: force ? undefined : 'overview_light' }), // 키를 따로 — 전체 호출이 가벼운 응답을 받지 않게
    full: () => call('overview', {}, { key: force ? undefined : 'overview' }),
    scope: () => 'overview',
    entries: (o) => o.rows.flatMap((r) => r.boundaries.map((b) => [`${r.id}|${b.bid}`, b])),
  });
  return asOverview(ov);
}

const load = (cityId, force) => (cityId === ALL ? loadOverview(force) : loadDashboard({ city_id: cityId ?? undefined }, force));

// 실패해도 current는 마지막 값 그대로 — 화면은 안 지우고 상단 띠만 띄운다.
// 늦게 온 응답 버리기: [전체](수 MB)를 받는 사이 도시를 누르면 — 또는 그 반대 — 나중에 시작한 요청만 화면에 쓴다.
let reloadSeq = 0;
// 67차 force(쓰기 뒤): 같은 값이어도 다시 그린다 — 리스트 수정은 고친 행을 current에 미리 넣어 둬서 같은 값으로 보여 KPI·고리·
// 조사자별·지도가 안 바뀌었다. 실패해도 띠 없이 지금 화면 그대로(쓰기는 이미 성공을 알렸다 — 다음 폴링이 다시).
async function reload(cityId, force = false) {
  const seq = ++reloadSeq;
  let next;
  try {
    next = await load(cityId, force);
  } catch (e) {
    if (seq !== reloadSeq) return;
    if (e.code === 'unauthorized' || e.status === 401) return; // onUnauthorized가 로그인 화면으로 보냈다
    if (force && e.code !== 'not_found') return;
    // 보던 도시가 지워졌다(Task 25 도시 삭제 — 이 화면이든 다른 관리자든) → 첫 도시로. 띠만 띄우면 폴링이 계속 404.
    if (e.code === 'not_found' && cityId != null) {
      setHashCityId(null);
      return reload(null);
    }
    showBanner(true);
    return;
  }
  if (seq !== reloadSeq) return; // 그사이 다른 화면을 눌렀다
  showBanner(false);
  // 계산이 대기·진행 중이면 같은 값이어도 그린다 — '30분 지남' 안내·[다시 계산]은 시계를 따라 바뀐다(I2).
  // 건너뛸 때도 txt 목록은 다시 받는다(실패 재시도·새로 올린 txt — I3, 바뀐 게 있을 때만 리스트를 다시 그린다).
  // [전체]엔 계산 안내가 없어 대기 중 run이 있어도 건너뛴다(N2).
  loadedAt = new Date();
  if (!force && current && (current.all || !(current.last_run && runBusy(current.last_run))) && viewJson(next) === viewJson(current)) {
    if (!current.all) refreshTxt(current.city_id);
    const t = main.querySelector('.page-time'); // 같은 값 — 다시 그리지 않고 머리줄 시각만
    if (t) t.textContent = stampText(loadedAt);
    return;
  }
  current = next;
  if (force) staleCharts(); // 일일 조사 연장 그래프 — 계산 밖 쓰기(시트 가져오기 등)도 daily_done을 바꾼다
  update();
}

// 지금 보는 화면이 아니라 주소 해시(= 마지막으로 누른 탭)를 다시 불러온다 — 탭 전환([전체] 첫 로드 수 MB)이 아직 오는 중에
// 60초 폴링이 앞 도시를 다시 부르면 그 요청이 더 새 번호라 사용자의 클릭이 버려졌다. 해시가 없으면(첫 도시) 지금 도시.
// 진행 중 표시를 따로 두지 않아 실패한 요청이 refresh·[다시 시도]를 막는 일은 없다.
function refresh() {
  return reload(hashCityId() ?? current.city_id);
}

// 67차: 쓰기 성공(api.js changed) → 지금 화면을 강제로 한 번. 로그인 화면이면 안 한다.
function forceRefresh() {
  if (!current || !token.get()) return;
  return reload(hashCityId() ?? current.city_id, true);
}

function selectCity(id) {
  setHashCityId(id);
  return reload(id);
}

// name = 관리자가 고른 조사자(26차, 대신 처리) — 없으면 본인.
async function skipToday(name) {
  if (name) await call('skip_today_for', { name }, { key: `skip_today_for:${name}` });
  else await call('skip_today', {}, { key: 'skip_today' });
} // 67차: 다시 불러오기는 쓰기 성공 뒤 changed()가 한다

// 48차 리뷰 I3: 관리자가 고른 조사자의 오늘 '없음'을 지운다(skip_today_for를 잘못 눌렀을 때).
async function unskipFor(name) {
  await call('day_unskip_for', { name, day: current.today }, { key: `day_unskip_for:${name}` });
}

// 주소 해시의 화면. R5: 모르는(지워진 도시·깨진 값) #city= → 해시 없이 첫 도시로 다시.
async function loadStart() {
  try {
    return await load(hashCityId());
  } catch (e) {
    if (e.code !== 'not_found' && e.code !== 'bad_request') throw e;
    setHashCityId(null);
    return loadDashboard({});
  }
}

// 12차: 주소에 해시가 없으면 마지막으로 본 화면으로 시작(주소의 해시가 늘 이긴다). 로그인 화면에서 오면 그 이름(loginName)의
// 화면으로 바로. 새로고침(F5)으로 시작하면 이름을 몰라 이 브라우저를 마지막에 쓴 사람의 화면을 먼저 열고, 받은 me.name이 다른
// 사람이면(한 PC를 둘이) 그 사람 자기 마지막 화면(없으면 첫 도시)으로.
async function start(loginName) {
  if (!token.get()) return login();
  document.body.classList.add('in-app'); // 41차: 사이드바 자리(app.css) — 대시보드를 받는 동안 미리

  const fromUrl = !!location.hash;
  if (!fromUrl) setHashQuiet(lastView(typeof loginName === 'string' ? loginName : undefined));
  let dash;
  try {
    dash = await loadStart();
    const name = dash.me?.name;
    if (!fromUrl && name && name !== lastViewer() && lastView(name) !== location.hash) {
      setHashQuiet(lastView(name));
      dash = await loadStart();
    }
  } catch (e) {
    if (e.code === 'unauthorized' || e.status === 401) return;
    return showFatalError(e);
  }

  current = dash;
  loadedAt = new Date();
  banner.hidden = true;
  update();
  startPolling();
}

// [+ 도시]·[바운더리 다시 가져오기] → 가져오기 대화상자(document.body에 붙어 60초 재렌더와 무관). 닫을 때 그 도시로 다시 불러온다.
onAddCityClick(() => openCityImport({ cities: current.cities, onDone: selectCity }));
onReimportClick(() => openReimport(current, selectCity));
onSheetCityClick(() => openSheetCity({ cities: current.cities, surveyors: current.surveyors_all ?? current.surveyors, sheetId: current.sheet_id, onDone: selectCity }));
onSheetImportClick(() => {
  const city = current.cities.find((c) => c.id === current.city_id);
  openSheetImport({ city, sheetImportedAt: current.sheet_imported_at, boundaries: current.boundaries, surveyors: current.surveyors_all ?? current.surveyors, onDone: refresh });
});
// Task 21: 사용자 관리·설정 — 둘 다 document.body에 붙는 대화상자(위 onSheetImportClick과 같은 이유), 저장
// 성공 뒤엔 자기가 REFRESH_EVENT를 쏘아 아래 리스너가 돌린다(열 때 넘긴 current를 직접 고치지 않는다).
onUsersClick(() => openUsers(current));
onSettingsClick(() => openSettings(current));
// 리뷰 fix round 1(Task 20b): [조사기간] 대화상자는 연 시점의 dash가 그사이 다른 current로 바뀌면 고아가
// 될 수 있어 직접 안 고치고 이 이벤트만 쏜다 — 항상 지금의 current로 정상 refresh()(현재 도시 다시 불러오기
// + .cols까지 통째로 다시 그리기)를 돌린다.
// 67차: 대화상자들은 쓰기 성공 뒤 이 이벤트를 쏜다 — 쓰기의 changed()와 한 번으로 모인다(강제 새로고침).
document.addEventListener(REFRESH_EVENT, changed);
onChanged(forceRefresh);

// 지도 [전체 보기]는 해시를 replaceState로만 바꿔(map.js) update()가 모른다 — 떠날 때 한 번 더 담는다.
addEventListener('pagehide', () => current && saveView(current.me?.name, location.hash));

// 41차(속도): 도시 첫 화면이 쓰는 한글 글자 묶음 4개(Pretendard 1.3.9 subset 번호)를 로그인 화면에 있는 동안 미리 받는다 — 같은 파일이라
// 바이트는 같고, 표가 글꼴을 기다리지 않는다. load 뒤에 넣는다(head에 두면 CDN이 느린 날 load가 늦었다). 판을 바꾸면 번호도.
addEventListener('load', () => {
  for (const n of [82, 84, 85, 86]) {
    document.head.append(Object.assign(document.createElement('link'), { rel: 'preload', as: 'font', type: 'font/woff2', crossOrigin: 'anonymous',
      href: `https://cdn.jsdelivr.net/npm/pretendard@1.3.9/dist/web/variable/woff2-dynamic-subset/PretendardVariable.subset.${n}.woff2` }));
  }
}, { once: true });

// 12-17 점검: 다른 탭에서 로그인·로그아웃하면(토큰이 바뀜) 이 탭도 새로 시작 — 토큰이 없으면 start()가 로그인 화면으로.
addEventListener('storage', (e) => {
  if (e.key === 'ksa_token' && e.newValue !== e.oldValue) location.reload();
});

// 12-17 점검: 어디서도 안 잡힌 오류 — 조용히 넘기지 않고 띠 하나(화면은 그대로) + 관리자에게 알림. 401은 로그인 화면이 처리.
let crashBar = null;
function onCrash(err) {
  if (err?.code === 'unauthorized' || err?.status === 401 || err?.code === 'cancelled') return;
  if (!crashBar) {
    crashBar = el('div', 'load-banner');
    crashBar.setAttribute('role', 'alert');
    crashBar.append(el('span', null, '예상치 못한 오류가 났습니다 — 새로고침해 주세요(계속되면 관리자에게 자동으로 알렸습니다)'),
      button('새로고침', () => location.reload()), button('닫기', () => (crashBar.hidden = true)));
    banner.after(crashBar);
  }
  crashBar.hidden = false;
  reportError('웹 화면(처리 안 된 오류)', '예상치 못한 오류가 났습니다', errDetail(err));
}
addEventListener('unhandledrejection', (e) => onCrash(e.reason));
addEventListener('error', (e) => e.error && onCrash(e.error)); // 리소스 로딩 오류(e.error 없음)는 뺀다

onUnauthorized(login);
start();
