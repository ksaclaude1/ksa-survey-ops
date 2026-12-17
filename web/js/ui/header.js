// 41차 왼쪽 사이드바 → 60차(지도 중심): 위 막대 하나 — 제품 이름 · [전체]·도시(진행률) · [+ 도시] | [시트에서 도시 만들기]·[사용자 관리]·[설정]·[내 PIN 바꾸기] · 이름 · [로그아웃] · 버전.
// 좁은 폭(<1024)은 41차 그대로 윗줄([메뉴]·도시 고르기) + 서랍(#app-side — 같은 요소가 넓은 폭에선 막대 안 한 줄).
import { el, button, lineIcon } from './dom.js';
import { openCitySettings } from './city_settings.js';
import { openMyPin, openTgLink } from './admin.js';
import { openNotices, hasNewNotice, seenNoticeId } from './notices.js';
import { ALL } from '../lib/hash.js';
import { APP_VERSION } from '../version.js';

let onUsers = () => {};
let onSettings = () => {};
let onAddCity = () => {};
let onReimport = () => {};
let onSheetImport = () => {};
let onSheetCity = () => {};

export function onUsersClick(cb) {
  onUsers = cb;
}
export function onSettingsClick(cb) {
  onSettings = cb;
}
export function onAddCityClick(cb) {
  onAddCity = cb;
}
export function onReimportClick(cb) {
  onReimport = cb;
}
export function onSheetImportClick(cb) {
  onSheetImport = cb;
}
export function onSheetCityClick(cb) {
  onSheetCity = cb;
}

function whoBlock(me) {
  const who = el('div', 'who');
  const av = el('span', 'who-av', String(me.name ?? '').slice(0, 1)); // 60차: 이름 첫 글자 칸(장식)
  av.setAttribute('aria-hidden', 'true');
  who.append(av, el('span', 'who-name', me.name));
  if (me.is_admin) who.append(el('span', 'badge-admin', '관리자'));
  else if (me.is_viewer) who.append(el('span', 'badge-admin badge-viewer', '열람자')); // 171차
  return who;
}

// 60차 막대 단추 = 선 아이콘 + 글(좁은 데스크톱에선 글을 숨겨도 이름은 그대로 — .tlabel)
const ICONS = {
  sheet: 'M2.5 2.5h11v11h-11zM2.5 6h11M2.5 10h11M6 2.5v11',
  users: 'M10.5 13.5v-1a2.5 2.5 0 0 0-2.5-2.5H4.5A2.5 2.5 0 0 0 2 12.5v1M6.2 7.5a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6zM14 13.5v-1a2.5 2.5 0 0 0-1.9-2.4M10.6 2.9a2.3 2.3 0 0 1 0 4.5',
  sliders: 'M3 14V9.5M3 6.5V2M8 14V8M8 5V2M13 14v-3.5M13 7.5V2M1.5 9.5h3M6.5 5h3M11.5 10.5h3',
  key: 'M10.5 2.5a3 3 0 1 1-2.6 4.5L2.5 12.4V14h2v-1.5H6V11h1.5l.4-.4M11 5.2h.01',
  logout: 'M6 14H3.5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1H6M10.5 11.5 14 8l-3.5-3.5M14 8H6',
  plus: 'M8 3v10M3 8h10',
  bell: 'M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11zM6.5 14a1.5 1.5 0 0 0 3 0',
  send: 'M14 2 7 9M14 2l-4.5 12-2.5-5-5-2.5z',
};
function topButton(text, onClick, icon, cls = '') {
  const b = button('', onClick, `side-link${cls}`);
  b.append(lineIcon(ICONS[icon]), el('span', 'tlabel', text));
  b.title = text;
  return b;
}

/** 'v21' → 'version.21' */
export const appVersionText = (v = APP_VERSION) => `version.${String(v).replace(/^v/i, '')}`;

// 막대 오른쪽 묶음(좁은 폭에선 서랍 아래): [시트에서 도시 만들기][사용자 관리][설정](관리자) · [내 PIN 바꾸기] · 이름 · [로그아웃] · 버전
// 149차: [공지](누구나) — 새 글이 있으면 점(.has-new). 점은 대시보드·전체 응답의 notice_latest로 그때마다 맞춘다(markNotice).
let latestNotice = null;
let noticeFor = ''; // 로그인한 사람(본 공지 기록은 사람마다)
function noticeButton(me) {
  noticeFor = me.name ?? '';
  const b = topButton('공지', () => openNotices(me, () => markNotice()), 'bell', ' notice-btn');
  b.dataset.notice = '1';
  return b;
}
// 12-09(사용자 「대시보드에서도 공지 티가 안 나 — 처음에 모달창으로 상단에 한 번 띄워줘」): 안 본 새 글이 있으면 게시판을 위쪽에
// 그 글을 펼쳐 한 번 띄운다. 열면 본 것으로 적히니(markSeen) 다음엔 안 뜬다. 다른 대화상자가 열려 있으면 다음 새로고침에.
let autoShownId = 0;
function autoNotice(me) {
  const id = Number(latestNotice?.id) || 0;
  if (!hasNewNotice(latestNotice, seenNoticeId(me.name ?? '')) || id <= autoShownId || document.querySelector('dialog[open]')) return;
  autoShownId = id;
  openNotices(me, () => markNotice(), { expand: id, top: true });
}
function markNotice(target = host) {
  for (const b of target?.querySelectorAll('[data-notice]') ?? []) {
    const on = hasNewNotice(latestNotice, seenNoticeId(noticeFor));
    b.classList.toggle('has-new', on);
    b.title = on ? `공지 — 새 글: ${latestNotice.title}` : '공지';
  }
}

function sideFoot(me, onLogout, onMyPin) {
  const links = el('div', 'side-links');
  links.append(noticeButton(me), topButton('텔레그램 연결', () => openTgLink(), 'send')); // 12-17 누구나 — AI agents 비서 한 번에 연결
  // 6차 D: [시트에서 도시 만들기] — 조사가 끝난 도시를 구글 시트 현황만으로(지도 없이). 60차: 도시 줄 밖, 관리 단추 맨 앞
  if (me.is_admin) links.append(topButton('시트에서 도시 만들기', () => onSheetCity(), 'sheet'), topButton('사용자 관리', () => onUsers(), 'users'), topButton('설정', () => onSettings(), 'sliders'));
  // 6차 A: 소유자(admin)는 숨은 계정이라 [사용자 관리]에 자기 줄이 없다 — 자기 PIN은 여기서.
  if (!me.is_admin && me.is_viewer) links.append(topButton('실패 로그', () => import('./failure_log.js').then((m) => m.openFailureLog()), 'sliders')); // 172차 열람자
  if (!me.is_admin || me.owner) links.append(topButton('내 PIN 바꾸기', () => onMyPin(), 'key'));
  const out = el('div', 'logout-col');
  const logout = topButton('로그아웃', onLogout, 'logout', ' logout-btn');
  out.append(logout, el('span', 'app-ver', appVersionText()));
  const user = el('div', 'side-user');
  user.append(whoBlock(me), out);
  const foot = el('div', 'side-foot');
  foot.append(links, user);
  return foot;
}

// 도시 탭 = 사이드바 nav(nav.tabs — 40차까지의 탭 줄과 같은 이름·클래스). [전체]는 늘 맨 앞.
function cityTabs(dash, onCityChange) {
  const { cities, city_id: cityId, me } = dash;
  const tabs = el('nav', 'tabs');
  tabs.setAttribute('aria-label', '도시');
  const tab = (text, id, onClick, cls = '') => {
    const b = button(text, onClick, `tab${cls}`);
    b.title = text; // 리뷰 M8: 긴 이름은 …로 잘린다
    b.setAttribute('aria-label', text); // 60차: 옆 진행률 글은 이름에 안 넣는다
    b.dataset.city = String(id);
    return b;
  };
  // 11차 A: [전체] — 모든 도시 한 번에(overview.js). 그때 dash.all = true, city_id = null.
  tabs.append(tab('전체', ALL, () => onCityChange(ALL), ' tab-all'));
  for (const city of cities) tabs.append(tab(city.name, city.id, () => onCityChange(city.id)));
  if (me.is_admin) {
    const add = button('', () => onAddCity(), 'tab add');
    add.append(lineIcon(ICONS.plus), document.createTextNode('도시'));
    add.setAttribute('aria-label', '+ 도시'); // 이름은 예전 그대로
    tabs.append(add);
  }
  return tabs;
}

// 좁은 폭 윗줄: [메뉴] · 이름 · 도시 고르기(휴대폰에서도 도시 바꾸기는 사이드바를 열지 않고 바로).
function mobileBar(dash, onCityChange) {
  const bar = el('div', 'mbar');
  const menu = button('', () => setDrawer(!drawerOpen), 'btn sm mbar-menu');
  menu.setAttribute('aria-label', '메뉴');
  menu.setAttribute('aria-controls', 'app-side');
  menu.append(lineIcon('M2.5 4h11M2.5 8h11M2.5 12h11'));
  const pick = document.createElement('select');
  pick.className = 'mbar-city';
  pick.setAttribute('aria-label', '도시 고르기');
  pick.append(new Option('전체', ALL), ...dash.cities.map((c) => new Option(c.name, String(c.id))));
  pick.value = dash.all ? ALL : String(dash.city_id ?? '');
  pick.addEventListener('change', () => onCityChange(pick.value === ALL ? ALL : Number(pick.value)));
  const mb = el('span', 'mbar-brand');
  mb.append(el('i', 'brand-mark'), document.createTextNode('KSA 조사관리'));
  bar.append(mb, pick, menu); // 60차: 이름 · 도시 · [메뉴](오른쪽 끝)
  return bar;
}

// 서랍(좁은 폭) — 60초 새로고침이 헤더를 다시 그려도 열린 채
let drawerOpen = false;
let host = null;
function setDrawer(open, focus = true) {
  drawerOpen = open;
  if (!host) return;
  host.classList.toggle('drawer-open', open);
  host.querySelector('.mbar-menu')?.setAttribute('aria-expanded', String(open));
  const wrap = document.querySelector('.wrap');
  if (wrap) wrap.inert = open;
  const pick = host.querySelector('.mbar-city');
  if (pick) pick.inert = open; // 리뷰 M2: 막 뒤 윗줄 고르기로 Tab이 새지 않게([메뉴]는 닫기로 남김)
  if (!focus) return;
  if (open) host.querySelector('#app-side .tab.on, #app-side .tab')?.focus();
  else host.querySelector('.mbar-menu')?.focus();
}
globalThis.document?.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && drawerOpen && !document.querySelector('dialog[open]')) setDrawer(false); // 리뷰 M1: 대화상자 Esc가 먼저
});
// 넓어지면(서랍이 사이드바가 되면) 닫는다 — 뒤 본문이 inert로 남지 않게
globalThis.matchMedia?.('(min-width: 1024px)').addEventListener?.('change', (m) => m.matches && drawerOpen && setDrawer(false, false));

// 지금 도시 표시만 바꾼다(흰 알약·aria-current·윗줄 고르기).
function markCity(target, dash) {
  const now = dash.all ? ALL : String(dash.city_id);
  for (const b of target.querySelectorAll('nav.tabs .tab[data-city]')) {
    const on = b.dataset.city === now;
    b.classList.toggle('on', on);
    paintPct(b);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  const pick = target.querySelector('.mbar-city');
  if (pick) pick.value = dash.all ? ALL : String(dash.city_id ?? '');
}

// 60차: 도시 탭 옆 진행률 — 이번 페이지에서 본 값만(도시를 열었거나 [전체]를 받았을 때). 서버에 따로 묻지 않는다. 장식이라 이름에서 뺀다(aria-hidden).
const pcts = new Map();
/** id(도시 번호 또는 ALL) → '37.7%' 같은 글. */
export function setCityPct(id, text) {
  if (text) pcts.set(String(id), text);
  if (host) for (const b of host.querySelectorAll('nav.tabs .tab[data-city]')) paintPct(b);
}
function paintPct(b) {
  const t = pcts.get(b.dataset.city);
  let span = b.querySelector('.tab-pct');
  if (!t) return span?.remove();
  if (!span) {
    span = el('span', 'tab-pct');
    span.setAttribute('aria-hidden', 'true');
    b.append(span);
  }
  if (span.textContent !== t) span.textContent = t;
}

let drawnKey = null; // 41차(속도): 사람·도시 목록이 같으면 사이드바를 다시 만들지 않고 지금 도시 표시만(도시 바꾸기·60초 새로고침)

/** target(#app-header)에 사이드바(+ 좁은 폭 윗줄·서랍 막)를 그린다. */
export function renderHeader(target, dash, { onLogout, onCityChange }) {
  const { me } = dash;
  const key = JSON.stringify([me.name, me.is_admin, me.owner, dash.cities.map((c) => [c.id, c.name])]);
  if ('notice_latest' in dash) latestNotice = dash.notice_latest; // 149차: 응답에 없으면(옛 서버) 앞 값 그대로
  autoNotice(me);
  if (host === target && key === drawnKey && target.firstChild) {
    markNotice(target);
    return markCity(target, dash);
  }
  drawnKey = key;
  host = target;
  const go = (id) => {
    if (drawerOpen) setDrawer(false, false);
    onCityChange(id);
  };
  const side = el('aside', 'side');
  side.id = 'app-side';
  side.setAttribute('aria-label', '사이드바'); // 리뷰 M3 — 60차부터 넓은 폭에선 위 막대 안(이름은 그대로)
  side.append(cityTabs(dash, go), sideFoot(dash.me, onLogout, () => openMyPin(dash)));
  const scrim = el('div', 'scrim');
  scrim.addEventListener('click', () => setDrawer(false));
  const brand = el('div', 'side-brand');
  brand.append(el('i', 'brand-mark'), document.createTextNode('KSA 조사관리'));
  target.replaceChildren(brand, mobileBar(dash, go), side, scrim);
  document.body.classList.add('in-app'); // 위 막대(app.css)
  markCity(target, dash);
  markNotice(target);
  setDrawer(drawerOpen, false);
}

/** 로그인 화면 — 사이드바·서랍을 비운다. */
export function clearHeader(target) {
  drawerOpen = false;
  host = null;
  drawnKey = null;
  document.body.classList.remove('in-app');
  const wrap = document.querySelector('.wrap');
  if (wrap) wrap.inert = false;
  target.replaceChildren();
}

const STAMP = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
/** Date → 리야드 'YYYY-MM-DD HH:mm 기준' */
export const stampText = (d) => `${STAMP.format(d)} 기준`;

// 도시 메뉴(관리자, 도시 탭에서만)
function cityMenu(dash) {
  const box = el('div', 'page-actions');
  const { me, city_id: cityId } = dash;
  if (!me.is_admin || cityId == null || dash.all) return box;
  box.append(button(dash.sheet_only ? '바운더리·링크 넣기' : '바운더리 다시 가져오기', () => onReimport()));
  // Task 19: 바운더리가 있어야 시트의 bid가 맞춰질 수 있으므로 바운더리가 있는 도시만.
  if (dash.boundaries.length > 0) box.append(button('시트 기록 가져오기', () => onSheetImport()));
  // Task 25: [도시 설정]
  box.append(button('도시 설정', () => openCitySettings(dash)));
  return box;
}

/** 본문 머리줄: 도시 이름(또는 '전체') + 'YYYY-MM-DD HH:mm 기준'(마지막으로 받은 값) + 도시 메뉴. */
export function pageHead(dash, at = new Date()) {
  const head = el('div', 'page-head');
  const name = dash.all ? '전체' : (dash.cities.find((c) => c.id === dash.city_id)?.name ?? '');
  const title = el('div', 'page-title');
  title.append(el('h1', null, name), el('span', 'page-time', stampText(at)));
  head.append(title, cityMenu(dash)); // 50차: 지도 알약 자리(.map-dock)는 현황 표 머리줄로 옮김
  return head;
}
