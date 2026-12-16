// 지도: 바운더리 현황을 그린다. 6차 B — 그리기는 엔진 어댑터(map_google.js = 구글 키가 있을 때, map_leaflet.js = 없을
// 때·구글을 못 불러왔을 때)가 하고, 이 모듈은 상태·데이터·이벤트·버튼을 들고 엔진에 polygon/label/링크 캔버스(drawLinks)만 시킨다.
// ponytail: 어댑터는 그리기 함수 몇 개뿐 — 이 파일(링크 받기·캐시·종별·완료 색·라벨 규칙)을 엔진마다 복제하는 것보다 작다.
// 색·굵기는 settings 'map_style'(관리자 [지도 설정], 모두에게 적용 — lib/mapstyle.js 기본값 위에 얹음)·구글 키는
// 'maps_api_key' — 둘 다 첫 render 때 map_settings로 한 번 받는다(다른 사람이 바꾼 값은 새로고침하면 보인다).
// Leaflet도 없고(오프라인 CDN) 구글도 못 쓰면 '지도를 불러오지 못했습니다' 문구만, 나머지 화면(리스트 등)은 그대로.
// list.js가 document에 쏘는 'filter:change'({detail:{list}}, 모든 렌더 뒤 — 60초 폴링 포함)와
// 'boundary:focus'({detail:{bid}}, 행 클릭)를 듣는다(Task 16). 두 리스너는 모듈 로드 시 한 번만 건다 —
// main.js가 60초마다 .cols를 통째로 새로 만들어도(render가 매번 새 target을 받아도) document 리스너는 안 끊긴다.
// 지도 인스턴스(엔진)는 한 번만 만든다(키를 바꿀 때만 다시) — 다시 만들면 깜빡이고 사용자가 보던 확대·이동이 날아간다. 대신
// 컨테이너를 담은 카드 DOM 노드를 모듈 전역에 들고 있다가 매 render()마다 새 target 밑으로 그대로 옮긴다
// (옮기기는 엔진 인스턴스·리스너를 그대로 유지한다 — 재생성이 아니다).
// 메인도로 칸(kind 'main')과 골목길 바운더리를 함께 그린다 — 메인 칸은 선이 굵다. 토글 [메인도로][골목길][링크].
// 바운더리(5차 B): 상태별 색(완료 = 초록), 안쪽 아무 데나 눌러도 선택(행 클릭과 같은 'boundary:focus' — list.js가
// 그 행을 강조), 가운데 이름(확대 14 이상이거나 화면 안 200개 이하일 때만).
// 링크(5차 B): 도시를 열면 가져오기 때 Drive에 올린 그 도시 링크 SHP를 함수(link_files·asset_get)로 받는다. 받은 바이트는
// 브라우저 Cache API에 (도시, 파일 md5)로 보관해 기기마다 한 번만 받는다(md5가 바뀌면 다시). 메모리에는 지금 도시 하나만,
// 압축 표현(lib/mapgeo.js packLinks)으로 — [링크 SHP 열기]는 수동 대안. 화면 범위 안·체크한 ROAD_K 종별만 그린다(메인
// 등급 = 도시 main_road_k는 굵게, 완료 바운더리 안 링크는 완료 색).
// 21차: 원본과 맞는 경량 파일(.ksl, lib/ksl.js — 선 모양·ROAD_K만, 약 1/15)이 있으면 그것만 받는다. 없거나 낡으면 원본 SHP·DBF,
// 그때 관리자면 경량을 만들어 올린다. 표시 전용 — 계산(가져오기 매칭·연장·[링크 SHP 열기])은 원본만.
// 27차: [전체]에서도 [링크 보기]로 한 도시 링크를 — 경량 파일만(원본 SHP는 [전체]에서 안 받는다), 한 번에 한 도시. 바운더리 이름
// 크기·숨김은 사람마다([이름] 고르기, localStorage) — 기본값은 관리자 map_style label.size.
// 29차: 푼 링크는 최근 몇 도시를 메모리에(lib/linkmem.js) — 탭을 오가도 다시 받거나 풀지 않는다(link_files로 원본이 그대로인지만 본다).
// 안내 줄에 어디서 왔는지(경량 파일 / 원본 / 메모리)와 경량 파일 만들기·올리기 결과(실패면 이유)를 보인다. [전체] [링크 보기]의
// '전체 도시'는 모든 도시의 경량 파일을 받아(2곳씩, 화면 가까운 도시부터, 메모리 상한) 한 캔버스에 — 도시마다 격자 색인으로 화면 안만.
import { km } from '../lib/format.js';
import { kindFilter } from '../lib/linkmatch.js';
import { labelPoint, linksInPolygons, defaultLinkClasses, cityAt, placeLabels, toScreen } from '../lib/mapgeo.js';
import { compactName, compactVersion } from '../lib/ksl.js';
import { runLinkJob, putCompact, pickLinkPair, compactFailText, cachedBytes, LINK_CACHE, cacheDir, cacheKey } from './linkcompact.js';
import { linkGroups, linkWidth, traceLinks, linkIndex, multiGroups, GROUP_KEYS, DENSE } from '../lib/linkdraw.js';
import { linkLru, pkBytes } from '../lib/linkmem.js';
import { call, callBytes } from '../api.js';
import { shpBundles } from './city_import.js';
import { GMAPS_URL } from '../config.js';
import { mergeMapStyle, savedLabelSize, saveLabelSize, LABEL_CHOICES, mapOrderFor, localMapOrder, saveLocalMapOrder,
  strokeFor, strokeColorFor, localStroke, saveLocalStroke, STROKE_PRESETS, STROKE_WIDTHS, STROKE_PARTS, STATUS_STROKE, BOUNDARY_STROKE, personColors } from '../lib/mapstyle.js';
import { parseHash, cityHash, ALL } from '../lib/hash.js';
import { leafletEngine, loadLeaflet } from './map_leaflet.js';
import { googleEngine, loadGoogleMaps, CASING } from './map_google.js';
import { openMapSettings } from './map_settings.js';
import { lineIcon, enter, notice } from './dom.js';
import { apiErrorText } from './errors.js';
import { mapTarget, linkBox } from '../lib/mapcenter.js';
import { statusAsOf, dailyCounts, dailyLegend, undelta, dailyPref, saveDailyPref, recToMap, mapIdx, linksLength, linkPref, saveLinkPref } from '../lib/mapdaily.js';
import { shiftDay } from '../lib/days.js';
import { REPORT, REPORT_LEGEND, reportStyle, reportTitle, alleyDoneKm, mainDoneKm, doneRk4Links } from '../lib/mapreport.js';
import { panelPad } from '../lib/drawer.js';
import { isLinkGroup } from '../lib/linkgroup.js';
import { setCityLinks } from '../lib/mainshp.js';

export { TILE_URL, TILE_ATTR } from './map_leaflet.js'; // assign.js 미리보기 지도

let eng = null; // 엔진(map_leaflet/map_google) — map_settings를 받은 뒤 만든다
let booted = false;
let lastDash = null;
let card = null; // 지도 카드(캔버스+토글+범례). 모듈 생애 동안 하나만 만든다.
let failCard = null; // 실패 시: 문구만. 한 번 만들면 재사용.
let retrying = false; // 36차: 실패 뒤 다시 시도 중
let needFit = false; // 36차 리뷰 I1: 안 보이는(크기 0) 칸에서 맞추려 했다 — 다음에 보일 때(render) 다시 맞춘다
let root = null; // 지금 target에 붙이는 것 = card 또는 failCard
let toggleBtn = null;
let isAdmin = false;
let mapStyle = mergeMapStyle(null);
let savedStyle = mapStyle;
let mapsKey = '';
let googleRejected = false; // gm_authFailure(키 거부·리퍼러 불일치) — 이 페이지에선 구글을 다시 안 쓴다
let reloadNeeded = false; // 구글 스크립트를 이미 불러온 페이지에서 키를 바꿈
let settingsBtn = null;
let strokeBtn = null; // 60차 Amendment 3: 관리자 아닌 사람 — [바운더리 선 설정](지도 설정 대화상자의 그 구역만)
let strokeRowEl = null; // 바운더리 선 칸(한 번 만들어 [지도 설정]을 열 때마다 그 안에 붙인다)
let typeBtn = null;
let adminHint = null;
let fullBtn = null;
let overview = false; // 11차 [전체] 탭(dash.city_id === 'all') — 모든 도시 바운더리, 링크는 [링크 보기]로 한 도시만(27차), 누르면 도시·이동 안내(pickBox)
let pickBox = null;
let ovSelect = null; // 27차 [전체] [링크 보기] 도시 고르기('' = 지도 가운데 도시)
let ovCities = []; // [{id, name}] — [전체]에서 지도가 있는 도시
let userName = null; // 이름 크기를 사람마다 기억(localStorage 열쇠)
let labelPx = 11; // 지금 이름 크기(px, 0 = 숨김) = 고른 값 ?? 관리자 기본값
let sizeSelect = null;
let ovMainK = null; // [전체] [링크 보기]로 띄운 도시의 main_road_k(가벼운 dashboard로 받음) — 못 받았으면 null = RK1~3
let stylePreview = false; // [지도 설정]이 열려 있다 — 이름 크기도 고르는 기본값으로 미리보기(리뷰 M4)
let fullView = false; // 9차 조사구역 지도 전체 보기 — 41차: 최대화. 같은 카드(같은 엔진)를 화면 가득 띄운다
let toolsBtn = null;
let hintRow = null; // 링크 안내 + [다시 시도] — 지도 카드 위(팝오버 밖)
let mapCenters = {}; // 45차: 관리자가 저장한 도시 기본 위치(map_settings map_centers) {도시 id: {lat, lon, zoom}}
let userMoved = false; // 45차: 마지막 자동 맞추기 뒤 사람이 지도를 움직였다(끌기·휠·+−·키) — 그러면 크기가 바뀌어도 다시 맞추지 않는다
let replay = null; // 45차: 마지막 자동 맞추기(바운더리 범위·도시 가운데) — 패널 높이가 바뀌면 사람이 안 움직였을 때만 다시
let centerBtn = null;
// 45차 [일일 현황]: 켜면 고른 날(기본 오늘, 미래 안 됨) 기준 상태로 바운더리를 칠하고, 그날까지 센 링크 = 완료 링크, 그날 센 링크 = 강조.
// 켬/끔은 사람마다(lib/mapdaily.js), 날짜는 기억 안 함. 링크 번호는 켜거나 날짜를 바꿀 때만 받는다(도시|날짜마다 보관, 늦은 요청은 끊는다).
let dailyOn = false;
let dailyDay = null;
let dailyBtn = null;
let dailyBar = null;
let dailyInput = null;
let dailyNext = null;
let dailyText = null;
let dailyNote = null;
let dailyFail = null; // 리뷰 C1: 번호표 없는 링크(v1 경량 파일) 안내 한 줄
let dailyErr = false; // 마지막으로 받기가 실패했다 — 범례에 '링크를 못 받았습니다 — [다시 시도]'
let dailyAbort = null;
let dailySel = null; // {k, r, data, on, m} — 지금 linkData에 맞춘 그날 링크(지도 번호)·길이(m)
const dailyCache = new Map(); // '도시|날짜' → {on(엔진 레코드 번호), run(받을 때의 마지막 계산)}
// 61차: 사람이 고른 [링크] 켬/끔(이 브라우저에 기억, 기본 끔) — 켜져 있을 때만 도시를 열며 링크 파일을 받는다(꺼져 있으면 누를 때 받는다).
let linkWant = false;
let dailyAutoLink = false; // 58차: [일일 현황]을 켜며 [링크]를 대신 켰다 — 끄면 되돌린다(사람이 [링크]를 누르면 잊는다)
const NO_REC_TEXT = '링크 번호표가 없어 링크는 표시하지 않습니다 — 링크 파일을 다시 열면 생깁니다';
const DAILY_ACCENT = '#D6336C'; // 그날 센 링크 — 완료 초록·진행중 앰버·진행예정 회색과 다른 색
const daily = () => dailyOn && !overview && lastCityId != null;
// 168차 [보고서](주간 보고 PPT 캡처): 'main' | 'alley' | null. [일일 현황](그날 기준 상태·그날까지 센 링크) 위에 PPT 색·범례·완료 연장.
let report = null;
let reportBtn = null;
let reportBox = null;
let reportTitleEl = null;
let reportTabs = null;
let reportLegend = null;
let reportAuto = { daily: false, full: false }; // 보고서를 켜며 대신 켠 것 — 끌 때 되돌린다
let reportSat = false; // 지금 구글을 위성(글자 없음)으로 바꿔 둔 상태
let repSel = null; // {r, data, mask, km} — 그날까지 센 링크(지도 번호 마스크)·메인 등급 완료 연장
const reporting = () => !!report && daily();
const RK4 = 4; // 168차: 보고서 메인 = 메인 등급 + RK4(완료 빨강, 진행중·진행예정 파랑). 완료 연장엔 완료된 RK4만
let meshCells = null; // web/data/mesh3x3.json — [[mesh, lon1, lat1, … lon4, lat4], …] (scripts/make_mesh_json.py)
let meshAsked = false;
let meshBox = null; // {of: allBoundaries, box: [minLon, minLat, maxLon, maxLat]} — 이 도시 바운더리 범위(메쉬 칸 고르기)

async function loadMesh() {
  if (meshAsked) return;
  meshAsked = true;
  try {
    const r = await fetch('data/mesh3x3.json');
    if (!r.ok) throw new Error(String(r.status));
    meshCells = await r.json();
  } catch {
    meshAsked = false; // 다음에 보고서를 켜면 다시
    return;
  }
  if (reporting()) drawLayer(currentList());
}

/** 이 도시 바운더리(폴리곤) 범위 안에 가운데가 든 메쉬 칸 — 범위는 바운더리 목록이 바뀔 때만 다시. */
function meshInCity() {
  if (!meshCells) return [];
  if (meshBox?.of !== allBoundaries) {
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const b of allBoundaries) for (const ring of b.polygon ?? []) for (const [x, y] of ring ?? []) {
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (x > box[2]) box[2] = x;
      if (y > box[3]) box[3] = y;
    }
    meshBox = { of: allBoundaries, box };
  }
  const [x0, y0, x1, y1] = meshBox.box;
  return meshCells.filter((c) => {
    const cx = (c[1] + c[5]) / 2;
    const cy = (c[2] + c[6]) / 2;
    return cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1;
  });
}
let centerMsg = null;
let mapOrder = {}; // 49차: 관리자가 저장한 도시마다 위에 그릴 것(map_settings map_order) {도시 id: 'boundary'|'link'}
const orderBtns = {};
let orderNote = null;
let orderMsg = null;
// 58차: 바운더리 선 색·굵기 — 서버(map_settings map_stroke, 도시마다) · 지금 쓰는 값(syncStroke가 정한다 — styleFor가 바운더리마다 읽음)
let mapStroke = {};
let bStroke = strokeFor({ shared: false, city: null, server: null, local: null });
const strokeUi = { rows: [], width: null, note: null, msg: null };
let hintAlert = false; // 리뷰 R1-M2: 오류·빠진 것·너무 많음 — 안내를 쓰는 쪽이 정한다(문구에 기대지 않음)
// 링크 안내 줄 — alert면 팝오버를 안 열어도 지도 위에 보인다(.link-alert, [다시 시도]가 보일 때도).
function setHint(text, alert = false) {
  hintAlert = alert;
  linkHint.textContent = text;
  syncHint();
}
let syncHint = () => {}; // layerBar가 채운다(툴팁·.link-alert)

let allBoundaries = [];
let filteredBoundaries = [];
let filteredKey = '';
let haveFilteredData = false;
let showAll = false;
let lastCityId;
let selectedBid = null;
const bidLayer = new Map(); // key(b.key ?? bid — [전체]에선 '도시|bid') -> {rings: 엔진 polygon 핸들[], b, label: [lat,lon]|null}
const show = { main: true, alley: true, link: false };
const layerBtns = {};
let linkData = null; // packLinks 결과 — 지금 도시 것 하나만(linkCityId)
let linkCityId;
let linkHint = null;
let linkRetry = null;
let linkClassBox = null;
let linkClasses = new Set(); // 체크한 ROAD_K
let doneMask = null; // linkData 순서 — 완료 바운더리 안 링크 1
let doneKey = null;
let linkSeq = 0; // 늦게 끝난 앞 불러오기(다른 도시 것)가 덮어쓰지 않게
// 29차 리뷰 I2: 메모리 적은 기기(Android Chrome deviceMemory ≤ 4 GB)는 상한을 낮춘다. 값이 없으면(iOS 등) 기본.
const LOW_MEM = (globalThis.navigator?.deviceMemory ?? 8) <= 4;
const memLinks = linkLru(LOW_MEM ? { max: 2, maxBytes: 80e6 } : undefined); // 29차: 푼 링크 최근 3도시·200 MB(낮으면 2도시·80 MB)
let linkNote = ''; // 29차: 안내 줄 뒤에 붙는 출처·경량 파일 결과(' · 경량 파일' 등)
const noteOf = new Map(); // cityId → 마지막 안내(메모리로 다시 띄울 때 '저장하지 못했습니다: …'가 사라지지 않게)
// 29차 [전체] '전체 도시': cityId → {id, name, pk, index, mainSet, present, doneMask, doneKey}. null = 한 도시 모드.
let ovMulti = null;
let ovMultiInfo = ''; // 받는 중 n/m · 경량 파일 없음: … · 화면 근처 도시만 표시
let multiVer = 0;
let mainK = [1, 2, 3];
// 8차: 링크는 캔버스 한 장(엔진 drawLinks) — 리야드 전체(약 45만)도 그린다. 이보다 많으면(안전장치) 확대 안내만.
const MAX_LINKS = 500_000;
const LABEL_ZOOM = 14;
const LABEL_MAX = 200;
const STATUS_KEY = { 완료: 'done', 진행중: 'doing' }; // 나머지 = planned(진행예정)

// 색·굵기·채움은 mapStyle(kind × 상태). 진행예정도 기본은 아주 옅게 채운다(0.06). 채움 0이어도 안쪽 클릭은 된다(Leaflet은
// fill:true·투명, 구글은 clickable). 골목 진행예정만 점선(Leaflet). 고르면 선을 굵게(최소 4). z = 구글 겹침 순서(메인 칸이 골목 클릭을 안 가로채게).
const shown = (b) => (daily() ? statusAsOf(b, dailyDay, lastDash?.today) : b.status);

// 108차(사용자 11-24 「자동배분 후 조사자별 바운더리도 지도로 확인」): [조사자별 색] — 채움·선 = 조사자 색, 진하기 = 상태(완료 > 진행중 > 진행예정).
let personOn = false;
let personColorOf = new Map();
const PERSON_FILL = { done: 0.6, doing: 0.35, planned: 0.12 };
let personLegend = null;

/** 지금 바운더리의 조사자들 → 색, 범례(켜졌을 때만 보임 — 이름 옆에 그 사람 바운더리 수). */
function syncPersonColors() {
  personColorOf = personColors(allBoundaries.map((b) => b.assignee));
  if (!personLegend) return;
  personLegend.hidden = !personOn;
  if (!personOn) return;
  const count = new Map();
  for (const b of allBoundaries) if (b.assignee) count.set(b.assignee, (count.get(b.assignee) ?? 0) + 1);
  personLegend.replaceChildren(...[...personColorOf].map(([n, c]) => {
    const item = document.createElement('span');
    item.className = 'map-legend-item';
    const sw = document.createElement('i');
    sw.style.background = c;
    item.append(sw, document.createTextNode(`${n} ${count.get(n) ?? 0}`));
    return item;
  }));
}

function styleFor(b, selected) {
  const kind = b.kind === 'main' ? 'main' : 'alley';
  const st = STATUS_KEY[shown(b)] ?? 'planned';
  if (reporting()) {
    const r = reportStyle(report, kind, st);
    if (r) return { ...r, cls: `bnd-${kind} bnd-${st} bnd-report`, z: kind === 'main' ? 1 : 2 };
  }
  const s = mapStyle[kind][st];
  const w = bStroke.width ?? s.width; // 58차: 굵기는 고르면 그 값(모든 칸)
  const pc = personOn ? personColorOf.get(b.assignee) ?? '#9CA3AF' : null; // 미배정 = 회색
  if (pc) {
    return { color: pc, stroke: pc, width: selected ? Math.max(w + 1.5, 4) : Math.max(w, 1.5), fill: PERSON_FILL[st],
      dash: kind === 'alley' && st === 'planned' ? '4 3' : null, cls: `bnd-${kind} bnd-${st} bnd-person`, z: kind === 'main' ? 1 : selected ? 3 : 2 };
  }
  return {
    color: s.color,
    stroke: strokeColorFor(bStroke, kind, st), // 59차: 칸마다(골목 = 그 상태, 메인 칸 = main) — null = 상태 색(58차 전)
    width: selected ? Math.max(w + 1.5, 4) : w,
    fill: s.fill,
    dash: kind === 'alley' && st === 'planned' ? '4 3' : null,
    cls: `bnd-${kind} bnd-${st}`,
    z: kind === 'main' ? 1 : selected ? 3 : 2,
  };
}

// 63차 메인 링크 묶음(폴리곤 없음) — 그 링크들을 굵은 선으로. 굵기 = 58차 굵기(없으면 그 칸 굵기) + 3, 색 = 59차 테두리 색(없으면 상태 색).
function lineStyle(b, selected) {
  const s = styleFor(b, false);
  const w = Math.max(s.width, 2) + 3;
  return { ...s, width: selected ? w + 3 : w, fill: 0, dash: null, cls: `${s.cls} bnd-links` };
}

// 링크 묶음 번호(엔진 레코드 번호) → 지금 도시 지도 링크 번호. 링크 파일(linkData)·번호표(rec)가 있어야 한다 — 없으면 null.
let memberInv = null;
let memberInvData = null;
function memberIdx(b) {
  if (!linkData?.rec || (b.city_id ?? lastCityId) !== linkCityId) return null;
  if (memberInvData !== linkData) {
    memberInv = recToMap(linkData);
    memberInvData = linkData;
  }
  return memberInv ? mapIdx(memberInv, b.link_idx) : null;
}

// → {paths: [[[lat, lon], …], …], label: 가운데 링크의 가운데 점 [lat, lon]} 또는 null(링크 모양 없음)
function memberPaths(b) {
  const idx = memberIdx(b);
  if (!idx) return null;
  const { coords: c, partOff, linkPart } = linkData;
  const paths = [];
  for (const i of idx) {
    for (let q = linkPart[i]; q < linkPart[i + 1]; q++) {
      const path = [];
      for (let k = partOff[q]; k < partOff[q + 1]; k++) path.push([c[k * 2 + 1], c[k * 2]]);
      if (path.length > 1) paths.push(path);
    }
  }
  const mid = idx[Math.floor(idx.length / 2)];
  const q = mid == null ? -1 : linkPart[mid];
  const k = q < 0 ? -1 : Math.floor((partOff[q] + partOff[q + 1] - 1) / 2);
  return { paths, label: k < 0 ? null : [c[k * 2 + 1], c[k * 2]] };
}
let linksAskedFor; // 링크 묶음을 그리려고 링크를 받으러 간 도시 — 못 받아도 60초마다 다시 조르지 않게

// ring: [[lon,lat], ...] (brief) → Leaflet latlngs: [[lat,lon], ...].
export function ringToLatLngs(ring) {
  return ring.map(([lon, lat]) => [lat, lon]);
}

// fitTo용 전체 점 목록 — 링 간 포함관계(구멍 여부)는 bounds 계산엔 상관없어 그냥 다 모은다.
function toLatLngs(polygon) {
  return polygon.map(ringToLatLngs);
}

const escHtml = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// 사용자: 말풍선 — 윗줄 = 지금 글(ID·담당·연장·상태), 아랫줄 = 시작일 / 완료일. Leaflet 툴팁 내용은 HTML이라 값은 이스케이프.
function tooltipText(b) {
  const top = b.city ? `${b.city} · ${b.bid} · ${km(b.length_m)}km · ${b.status}` // [전체]
    : `${b.bid} · ${b.assignee ?? '미배정'} · ${km(b.length_m)}km · ${shown(b)}${daily() ? ` (${dailyDay}${daily() && b.status === '완료' && !b.end_date ? ' · 완료일 없음' : ''})` : ''}`; // 리뷰 m1: 지난 날엔 완료로 못 칠한다
  return `<span class="tip-main">${escHtml(top)}</span><span class="tip-dates">시작일 ${escHtml(b.start_date ?? '–')} · 완료일 ${escHtml(b.end_date ?? '–')}</span>`;
}

function boundsKey(list) {
  return list.map((b) => b.bid).sort().join(',');
}

function currentList() {
  return showAll ? allBoundaries : filteredBoundaries;
}

// R20: 이 프로젝트에서 폴리곤의 여러 ring은 "구멍"이 아니라 서로 떨어진 별도 파트다(engine/boundary.py
// "구멍 무시"). 한 폴리곤에 ring을 그대로 다 넣으면 2번째부터는 구멍으로 빠져 완료/진행중 바운더리의 일부가 안
// 채워져 보인다(evenodd·멀티폴리곤도 중첩이면 상쇄). 그래서 ring마다 **따로** 폴리곤을 만들어 각각 채우고, 포커스·
// 툴팁은 bid 단위로(bidLayer) 묶는다.
function drawLayer(list) {
  if (!eng) return;
  eng.clear('bnd');
  bidLayer.clear();
  if (reporting() && report === 'main') { // 168차: 3x3 메쉬를 바탕에
    if (!meshCells) loadMesh();
    const st = { ...reportStyle('main', 'main', 'planned'), cls: 'bnd-mesh', z: 0 };
    for (const c of meshInCity()) {
      const ring = [];
      for (let i = 1; i + 1 < c.length; i += 2) ring.push([c[i + 1], c[i]]);
      eng.polygon(ring, st, `메쉬 ${c[0]}`, () => {});
    }
  }
  for (const b of list) {
    if (reporting()) { // 168차: 보고서는 그 탭 종류 폴리곤만(메인 링크 묶음은 링크 색으로 보인다)
      if ((isLinkGroup(b) && !b.polygon?.length) || !reportStyle(report, b.kind === 'main' ? 'main' : 'alley', 'planned')) continue;
    } else if (!show[b.kind === 'main' ? 'main' : 'alley']) continue;
    const key = b.key ?? b.bid;
    const focus = overview ? () => pick(b, true) : () => document.dispatchEvent(new CustomEvent('boundary:focus', { detail: { bid: b.bid, from: 'map' } }));
    if (isLinkGroup(b) && !b.polygon?.length) { // 63차: 폴리곤 없는 메인 링크 묶음 = 그 링크들
      const m = memberPaths(b);
      if (!m) {
        if (!overview && linksAskedFor !== lastCityId) {
          linksAskedFor = lastCityId;
          ensureLinks(); // 받으면 useLinks가 다시 그린다
        }
        continue;
      }
      if (!m.paths.length) continue;
      bidLayer.set(key, { rings: [eng.lines(m.paths, lineStyle(b, key === selectedBid), tooltipText(b), focus)], b, label: m.label, line: true });
      continue;
    }
    if (!b.polygon || b.polygon.length === 0) continue;
    const style = styleFor(b, key === selectedBid);
    const parts = b.polygon.filter((r) => r && r.length);
    if (parts.length === 0) continue;
    const rings = parts.map((ring) => eng.polygon(ringToLatLngs(ring), style, tooltipText(b), focus));
    const pt = labelPoint(parts);
    bidLayer.set(key, { rings, b, label: pt && [pt[1], pt[0]] });
  }
  for (const e of bidLayer.values()) if (e.line) e.rings[0].front(); // 63차: 가는 선이 골목 폴리곤 채움 밑에 묻히지 않게
  drawLabels();
}

const inBox = (v, [lat, lon]) => lon >= v[0] && lon <= v[2] && lat >= v[1] && lat <= v[3];

// 이름: 화면 안 것만. 누를 수 없게 — 클릭은 밑 폴리곤으로 간다.
function drawLabels() {
  if (!eng) return;
  eng.clear('label');
  if (!labelPx || reporting()) return; // 168차: 보고서는 PPT처럼 이름 없음 · 27차 숨김 — 이름은 누를 수 없어 선택·툴팁엔 영향 없음
  const view = eng.view();
  if (!view) return; // 구글 첫 idle 전 — idle에서 다시
  const inView = [...bidLayer.values()].filter((e) => e.label && inBox(view, e.label));
  if (eng.zoom() < LABEL_ZOOM && inView.length > LABEL_MAX) return;
  // 35차: 겹치는 이름은 건너뛴다(엔진 무관 — 화면 px로 계산). 우선: 선택된 것, 나머지는 그리던 순서(목록 순서) 그대로.
  const sel = (e) => ((e.b.key ?? e.b.bid) === selectedBid ? 0 : 1);
  const order = [...inView].sort((a, b) => sel(a) - sel(b)); // 안정 정렬
  const w = canvasEl?.clientWidth || 0;
  const h = canvasEl?.clientHeight || 0;
  const keep = w && h ? placeLabels(order.map((e) => labelBox(e, view, w, h))) : order.map(() => true);
  order.forEach((e, i) => keep[i] && eng.label(e.label, e.b.bid, e.b.kind === 'main'));
}

// 이름 상자(화면 px) — 글자 폭은 캔버스로 잰다(.bnd-label span과 같은 글꼴·굵기), 위아래·좌우 숨 4px.
let measureCtx = null;
function labelBox(e, view, w, h) {
  const px = e.b.kind === 'main' ? labelPx - 1 : labelPx;
  measureCtx ??= document.createElement('canvas').getContext('2d');
  measureCtx.font = `600 ${px}px "Pretendard Variable", Pretendard, system-ui, sans-serif`;
  const [x, y] = toScreen(e.label, view, w, h);
  return { x, y, w: measureCtx.measureText(e.b.bid).width + 8, h: px * 1.2 + 4 };
}

function restyleRings(entry, selected) {
  const style = entry.line ? lineStyle(entry.b, selected) : styleFor(entry.b, selected);
  for (const layer of entry.rings) layer.setStyle(style);
}

// 60차(지도 중심): 지도가 무대 전체라 왼쪽 현황 패널·오른쪽 카드·아래 서랍이 그 위에 뜬다 — 맞출 때 그만큼 비켜서(최대화·최소화·좁은 폭은 사방 같게).
function coverPad(pad) {
  const stage = canvasEl.closest('.stage');
  if (fullView || !stage) return pad; // 좁은 폭·최소화는 패널이 지도 밖(아래)이라 panelPad가 겹친 것만 센다
  const covers = [...stage.querySelectorAll(':scope > .float-left, :scope > .float-right'), stage.nextElementSibling?.matches('.drawer') ? stage.nextElementSibling : null];
  return panelPad(canvasEl.getBoundingClientRect(), covers.map((e) => e && e.offsetParent !== null && e.getBoundingClientRect()), pad);
}

function fitTo(list, pad = 16) {
  if (!canvasEl.clientWidth) {
    needFit = true; // 접혀 있다(·문서 밖) — 크기 0으로 맞추면 확대 19가 된다
    return;
  }
  // 63차: 링크 묶음(폴리곤 없음)은 저장된 링크 범위(link_box)로 — 링크 파일을 아직 안 받았어도 맞출 수 있게
  const pts = list.flatMap((b) => (b.polygon?.length ? toLatLngs(b.polygon).flat() : b.link_box?.length === 4 ? [[b.link_box[1], b.link_box[0]], [b.link_box[3], b.link_box[2]]] : []));
  if (pts.length === 0 || !eng) return;
  eng.fit(pts, coverPad(pad));
  replay = () => fitTo(list, pad);
  userMoved = false;
}

// 45차: 도시를 열 때 지도 자리 — 바운더리가 있으면 맞추기(예전 그대로), 없으면 링크 범위 → 저장 위치 → 도시 이름 표 → 사우디 전체(lib/mapcenter.js).
function placeView() {
  if (!canvasEl.clientWidth) {
    needFit = true;
    return;
  }
  const own = !overview && linkCityId === lastCityId;
  const t = mapTarget({
    hasBoundaries: allBoundaries.some((b) => b.polygon?.length || b.link_box?.length === 4),
    linkBox: own ? linkBox(linkData) : null,
    saved: overview ? null : mapCenters[lastCityId] ?? null,
    name: lastDash?.cities?.find((c) => c.id === lastCityId)?.name ?? null,
    overview,
  });
  if (t.kind === 'fit') {
    canvasEl.dataset.place = 'fit';
    return fitTo(currentList());
  }
  if (!eng) return;
  if (t.kind === 'box') eng.fit([[t.box[1], t.box[0]], [t.box[3], t.box[2]]], coverPad(16));
  else eng.setView(t.center, t.zoom);
  canvasEl.dataset.place = t.src ?? t.kind; // e2e
  replay = placeView;
  userMoved = false;
}

function setShowAll(next) {
  showAll = next;
  toggleBtn.classList.toggle('on', showAll);
  toggleBtn.setAttribute('aria-pressed', String(showAll));
  drawLayer(currentList());
  if (showAll) fitTo(allBoundaries);
}

function focusBid(bid, fromMap) {
  const prev = selectedBid;
  selectedBid = bid;
  if (prev && bidLayer.has(prev)) restyleRings(bidLayer.get(prev), false);
  const entry = bidLayer.get(bid);
  // 지금 안 그려진 bid(현재 필터·전체 보기 모드에 없음, 또는 폴리곤 없음) → 하이라이트·확대할 레이어가
  // 없으니 그냥 아무 것도 안 한다(선택 상태만 기억해 뒀다가 나중에 그 bid가 다시 그려지면 자동 반영됨). 안전한 무동작.
  if (!entry) return;
  restyleRings(entry, true);
  // 메인 칸(큰 폴리곤)은 맨 위로 올리지 않는다 — 올리면 안에 든 골목길 바운더리 클릭을 전부 가로챈다(굵은 선으로만 강조).
  if (entry.b.kind !== 'main') for (const layer of entry.rings) layer.front();
  if (!fromMap) fitTo([entry.b], 20); // 지도에서 누른 건 이미 보고 있다
}

// [전체]에서 바운더리를 누르면: 강조 + 지도 위 한 줄(도시·bid·상태·연장) + [이 도시로 가기].
function pick(b, byUser = false) {
  focusBid(b.key, true);
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'btn sm primary';
  go.textContent = '이 도시로 가기';
  go.addEventListener('click', () => lastDash?.goCity?.(b.city_id));
  const text = document.createElement('span');
  text.textContent = `${b.city} · ${b.bid} · ${b.status} · ${km(b.length_m)} km`;
  pickBox.replaceChildren(text, go);
  pickBox.hidden = false;
  // [링크 보기]는 누른 도시 — 사람이 누를 때만(60초 새로고침이 안내 상자를 다시 쓸 때 고른 도시를 되돌리지 않게, 리뷰 M2)
  // 29차: '전체 도시'를 보고 있으면 그대로(누른 도시 하나로 바꾸지 않는다)
  if (byUser && ovSelect.value !== ALL_CITIES && ovCities.some((c) => c.id === b.city_id)) ovSelect.value = String(b.city_id);
}

function legendItem(cls, label) {
  const item = document.createElement('span');
  item.className = `map-legend-item map-legend-${cls}`;
  item.append(document.createElement('i'), document.createTextNode(label));
  return item;
}

let canvasEl = null;

function setLayer(name, on) {
  show[name] = on;
  layerBtns[name].classList.toggle('on', on);
  layerBtns[name].setAttribute('aria-pressed', String(on));
  if (!eng) return;
  if (name === 'link') drawLinks();
  else drawLayer(currentList());
}

// 완료 바운더리 안 링크 — 완료 bid 집합이 바뀔 때만 다시 센다(60초 폴링마다 다시 세지 않게).
function refreshDoneMask() {
  // [전체]엔 모든 도시 바운더리 — 링크를 띄운 그 도시 것만(도시 탭은 city_id가 없다)
  const done = allBoundaries.filter((x) => x.status === '완료' && (x.polygon?.length || isLinkGroup(x)) && (x.city_id == null || x.city_id === linkCityId));
  const key = `${linkCityId}|${done.map((x) => x.key ?? x.bid).sort().join(',')}`;
  if (doneMask && key === doneKey) return;
  doneKey = key;
  doneMask = linksInPolygons(linkData.ends, done.filter((x) => x.polygon?.length).map((x) => x.polygon));
  for (const x of done) if (!x.polygon?.length) for (const i of memberIdx(x) ?? []) doneMask[i] = 1; // 63차: 링크 묶음 = 그 링크
}

// [전체] '전체 도시' — 도시마다 그 도시 완료 바운더리로(27차 한 도시와 같은 규칙).
function refreshCityDone(c) {
  const done = allBoundaries.filter((x) => x.status === '완료' && x.polygon?.length && x.city_id === c.id);
  const key = done.map((x) => x.key ?? x.bid).sort().join(',');
  if (c.doneMask && key === c.doneKey) return;
  c.doneKey = key;
  c.doneMask = linksInPolygons(c.pk.ends, done.map((x) => x.polygon));
}

// 경로 하나에 링크를 다 넣으면 브라우저 래스터가 느려진다(30만 = 프레임 200~350 ms) — 2000개씩 끊어 stroke(약 100~140 ms).
// lineCap round는 멀리서(화면 안 DENSE개 넘게) 래스터가 두 배 가까이 느려 그때만 butt — 가까이선 예전 polyline처럼 round/round.
const PATH_CHUNK = 2000;

// 묶음(메인/골목 × 완료)마다 경로(PATH_CHUNK개씩) → stroke. 색·굵기 = mapStyle(완료 링크는 색만, 굵기는 그 종류 굵기).
// 캔버스 data-links = 묶음별 개수·색·굵기(e2e가 본다 — 캔버스는 픽셀뿐이라), data-ms = 다시 그린 시간.
// data = 고를 때의 linkData(나중에 엔진이 옛 sel로 다시 그릴 때 도시가 바뀌었어도 짝이 맞게).
// parts = [[data, sel], …](29차 여러 도시 — 묶음 차례는 도시를 가로질러 같다), count = 모두 합친 개수.
function paintLinks(ctx, parts, count, xf, casing, hl = null) {
  const stats = { n: count };
  ctx.lineJoin = 'round';
  ctx.lineCap = count > DENSE ? 'butt' : 'round';
  // 9차: 구글 위성(casing) — 모든 묶음의 흰 테두리를 먼저 다 깔고 그 위에 색 선(묶음마다 깔면 뒤 묶음 테두리가 앞 선을 덮는다)
  for (const pass of casing ? ['casing', 'line'] : ['line']) {
    GROUP_KEYS.forEach((key, g) => {
      const n = parts.reduce((s, [, sel]) => s + sel.groups[g].length, 0);
      if (!n) return;
      const [kind, done] = key.split('|');
      const color = mapStyle.link[done === '1' ? 'done' : kind].color;
      const width = linkWidth(mapStyle.link[kind].width, count);
      ctx.strokeStyle = pass === 'casing' ? CASING.color : color;
      ctx.lineWidth = pass === 'casing' ? width + CASING.extra : width;
      ctx.globalAlpha = pass === 'casing' ? CASING.opacity : kind === 'main' ? 0.85 : 0.7;
      for (const [data, sel] of parts) {
        const idx = sel.groups[g];
        for (let a = 0; a < idx.length; a += PATH_CHUNK) {
          ctx.beginPath();
          traceLinks(ctx, data, idx.slice(a, a + PATH_CHUNK), xf);
          ctx.stroke();
        }
      }
      if (pass === 'line') stats[key] = { n, color, width };
    });
  }
  ctx.globalAlpha = 1;
  if (hl?.length) { // 45차 [일일 현황] 그날 센 링크 — 맨 위에 굵게
    const width = linkWidth(Math.max(mapStyle.link.main.width, mapStyle.link.alley.width), count) + 2;
    ctx.strokeStyle = DAILY_ACCENT;
    ctx.lineWidth = width;
    for (let a = 0; a < hl.length; a += PATH_CHUNK) {
      ctx.beginPath();
      traceLinks(ctx, parts[0][0], hl.slice(a, a + PATH_CHUNK), xf);
      ctx.stroke();
    }
    stats.day = { n: hl.length, color: DAILY_ACCENT, width };
  }
  ctx.canvas.dataset.links = JSON.stringify(stats);
}

const clearPaint = (ctx) => (ctx.canvas.dataset.links = JSON.stringify({ n: 0 }));

let lastDraw = null; // {eng, data, key} — 60초 새로고침처럼 바뀐 게 없으면 다시 안 그린다(멀리서 리야드면 한 번 50~130 ms)

// 화면 범위와 겹치는, 체크한 종별 링크만 캔버스에 그린다(이동·확대 때마다 통째로 — 캔버스 한 장이라 싸다).
function drawLinks() {
  if (!eng) return;
  if (reporting() && linkData && linkCityId === lastCityId) {
    const v = eng.view();
    return v && drawReport(v);
  }
  if (!show.link || (!linkData && !ovMulti?.size)) {
    lastDraw = null;
    return eng.drawLinks(clearPaint);
  }
  const v = eng.view();
  if (!v) return; // 구글 첫 idle 전 — idle에서 다시
  const t = performance.now();
  if (ovMulti) return drawMulti(v, t);
  const data = linkData;
  const dd = dailyLinks();
  if (!dd) refreshDoneMask();
  const key = [v.join(), [...linkClasses].join(), dd ? dd.k : doneKey, JSON.stringify(mapStyle.link), mainK.join()].join('|');
  if (lastDraw?.eng === eng && lastDraw.data === data && lastDraw.key === key) return;
  lastDraw = { eng, data, key };
  const bb = data.bbox;
  const hl = dd ? dd.on.filter((i) => linkClasses.has(data.roadK[i]) && bb[i * 4] <= v[2] && bb[i * 4 + 2] >= v[0] && bb[i * 4 + 1] <= v[3] && bb[i * 4 + 3] >= v[1]) : null;
  // 58차(사용자 "일일 현황을 지도에서 볼 때는 전체 링크 말고 그날 끝난 링크만"): 켜져 있으면 도로망·완료 링크 묶음은 비우고 그날 센 링크만
  const sel = dd ? { groups: GROUP_KEYS.map(() => []), count: hl.length } : linkGroups(data, v, linkClasses, kindFilter(mainK).main, doneMask);
  if (sel.count > MAX_LINKS) {
    setHint(`화면 안 링크 ${sel.count.toLocaleString('en-US')}개 — 확대하면 보입니다`, true);
    return eng.drawLinks(clearPaint);
  }
  const who = overview ? `${ovCities.find((c) => c.id === linkCityId)?.name ?? ''} ` : '';
  setHint(`${who}링크 ${data.n.toLocaleString('en-US')}개${linkNote}`);
  const casing = !!eng.casing;
  const cv = eng.drawLinks((ctx, xf) => paintLinks(ctx, [[data, sel]], sel.count, xf, casing, hl));
  cv.dataset.ms = (performance.now() - t).toFixed(1);
}

// 45차 [일일 현황] 지금 도시 링크에 맞춘 그날 링크 — 꺼져 있거나 링크가 없으면 null(보통 지도). 받는 중이면 그날 링크 없음(빈 지도).
// 리뷰 C1: 받은 번호는 엔진 LINK 레코드 번호 — 번호표(linkData.rec)로 지도 번호로 바꾼다. 번호표가 없으면(v1 경량 파일) 센 링크를 칠하지 않는다.
// 리뷰 I1: 다시 받는 동안에도 앞서 받은 값으로 그린다(깜빡임 없음).
function dailyLinks() {
  if (!daily() || !linkData || linkCityId !== lastCityId) return null;
  const k = `${lastCityId}|${dailyDay}`;
  if (!linkData.rec) return { k: `${k}|norec`, on: [], noRec: true };
  const r = dailyCache.get(k);
  if (!r) return { k: `${k}|-`, on: [] };
  if (dailySel?.r !== r || dailySel.data !== linkData) {
    dailyInv = dailyInvData === linkData ? dailyInv : recToMap(linkData);
    dailyInvData = linkData;
    const on = mapIdx(dailyInv, r.on);
    dailySel = { k: `${k}|${r.run}`, r, data: linkData, on, m: linksLength(linkData, on) };
  }
  return dailySel;
}
let dailyInv = null; // 레코드 번호 → 지도 번호(지금 linkData)
let dailyInvData = null;

// 마지막 계산(run id·끝난 시각) — counted_links는 계산이 돌 때만 바뀐다. 바뀌면 다시 받는다(리뷰 I1).
const runKey = () => `${lastDash?.last_run?.id ?? ''}|${lastDash?.last_run?.finished_at ?? ''}`;

async function loadDaily() {
  if (!daily()) return;
  const city = lastCityId;
  const day = dailyDay;
  const k = `${city}|${day}`;
  const run = runKey();
  const full = !!report; // 168차 보고서: 그날까지 센 링크(done)도 받는다
  const have = dailyCache.get(k);
  if (have?.run === run && (!full || have.done)) return; // 그대로 — 부르는 쪽이 이미 다시 그렸다
  if (dailyAbort?.k === k && dailyAbort.run === run && dailyAbort.full === full && !dailyAbort.signal.aborted) return; // 같은 것을 받는 중(재리뷰 N1: 끊긴 것은 아님)
  dailyAbort?.abort(); // 앞 날짜 요청은 끊는다
  const ctrl = (dailyAbort = Object.assign(new AbortController(), { k, run, full }));
  syncDailyLegend();
  try {
    const r = await call('map_daily_links', { city_id: city, day, only_on: !full }, { signal: ctrl.signal, timeout: 30_000 }); // 58차: 그날까지(done)는 안 받는다
    dailyCache.delete(k); // 새로 넣어 차례를 뒤로
    dailyCache.set(k, { on: undelta(r.on), done: r.done ? undelta(r.done) : null, run });
    dailyErr = false;
    if (dailyCache.size > 20) dailyCache.delete(dailyCache.keys().next().value); // ponytail: 먼저 받은 것부터 버림, 20개
  } catch (e) {
    if (ctrl !== dailyAbort) return; // 그사이 다른 날짜·도시를 받기 시작했다
    dailyAbort = null; // 재리뷰 N1: 끝난 요청은 '받는 중'으로 남기지 않는다
    if (e?.code === 'cancelled') return; // 끔 — 다시 켜면 새로 받는다
    dailyErr = true;
    return dailyRedraw();
  }
  if (ctrl !== dailyAbort) return;
  dailyAbort = null;
  dailyRedraw();
}

function dailyRedraw() {
  drawLayer(currentList());
  drawLinks();
  syncDailyLegend();
  syncReport();
}

// 168차 [보고서] — 그날까지 센 링크(map_daily_links done) → 지도 번호 마스크(빨강 선). 못 받았으면 null.
// 제목 km는 12-06부터 바운더리 기준(mainDoneKm) — 링크 길이는 대시보드와 안 맞았다.
function reportDone() {
  const r = dailyCache.get(`${lastCityId}|${dailyDay}`);
  if (!r?.done || !linkData?.rec || linkCityId !== lastCityId) return null;
  if (repSel?.r !== r || repSel.data !== linkData || repSel.list !== allBoundaries) {
    const mask = new Uint8Array(linkData.n);
    for (const i of mapIdx(recToMap(linkData), r.done)) mask[i] = 1;
    // 12-09: 센 링크가 없어도 그날 기준 완료된 골목의 RK4는 빨강(제목 km와 같게 — 지난 날짜 사람 완료는 계산이 그날을 다시 안 돈다)
    for (const i of doneRk4Links(linkData, allBoundaries, dailyDay, lastDash.today, RK4)) mask[i] = 1;
    repSel = { r, data: linkData, mask, list: allBoundaries };
  }
  return repSel;
}

// 메인 탭: 화면 안 메인 등급 링크 — 미완료 파랑 먼저, 완료 빨강 위(PPT 그림처럼 흰 테두리 없음). 골목 탭: 링크 없음.
function drawReport(v) {
  lastDraw = null;
  if (report !== 'main') return eng.drawLinks(clearPaint);
  const data = linkData;
  const done = reportDone()?.mask;
  const main = kindFilter(mainK).main;
  const bb = data.bbox;
  const todo = [];
  const did = [];
  for (let i = 0; i < data.n; i++) {
    const k = data.roadK[i];
    if (!(main.has(k) || k === RK4) || bb[i * 4] > v[2] || bb[i * 4 + 2] < v[0] || bb[i * 4 + 1] > v[3] || bb[i * 4 + 3] < v[1]) continue;
    (done?.[i] ? did : todo).push(i);
  }
  const width = Math.max(2.5, mapStyle.link.main.width) * shotScale;
  eng.drawLinks((ctx, xf) => {
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.lineWidth = width;
    for (const [idx, color] of [[todo, REPORT.linkTodo], [did, REPORT.linkDone]]) {
      ctx.strokeStyle = color;
      for (let a = 0; a < idx.length; a += PATH_CHUNK) {
        ctx.beginPath();
        traceLinks(ctx, data, idx.slice(a, a + PATH_CHUNK), xf);
        ctx.stroke();
      }
    }
    ctx.canvas.dataset.links = JSON.stringify({ n: todo.length + did.length, report: { done: did.length, todo: todo.length } });
  });
}

function reportLegendItems(tab) {
  const title = document.createElement('b');
  title.textContent = 'Status Legend';
  return [title, ...REPORT_LEGEND[tab].map(([shape, color, label]) => {
    const row = document.createElement('span');
    const sw = document.createElement('i');
    sw.className = shape;
    sw.style.background = color;
    row.append(sw, document.createTextNode(label));
    return row;
  })];
}

function syncReport() {
  if (!reportBox) return;
  const on = reporting();
  reportBox.hidden = reportTitleEl.hidden = reportLegend.hidden = reportFrame.hidden = !on;
  card.classList.toggle('map-report-on', on);
  reportBtn.classList.toggle('on', on);
  reportBtn.setAttribute('aria-pressed', String(on));
  if (on !== reportSat && eng?.setType) { // 구글: 보고서 = 위성(글자 없음, PPT처럼), 끄면 [위성] 단추 그대로
    reportSat = on;
    eng.setType(on ? 'satellite' : typeBtn.getAttribute('aria-pressed') === 'true' ? 'hybrid' : 'roadmap');
  }
  if (!on) return;
  for (const b of reportTabs.children) b.setAttribute('aria-pressed', String(b.dataset.tab === report));
  const km = (report === 'main' ? mainDoneKm : alleyDoneKm)(allBoundaries, dailyDay, lastDash.today);
  reportTitleEl.textContent = reportTitle(report, km);
  if (reportLegend.dataset.tab !== report) {
    reportLegend.dataset.tab = report;
    reportLegend.replaceChildren(...reportLegendItems(report));
  }
}

function setReport(tab) {
  const was = report;
  report = tab;
  if (tab && !was) {
    reportAuto = { daily: !dailyOn, full: !fullView };
    if (!fullView) setFull(true);
    if (!dailyOn) return setDaily(true); // 다시 그리기·받기는 setDaily가
  } else if (!tab && was) {
    stopCapture(); // 위클리를 끄면 열어 둔 화면 공유도 닫는다
    if (reportAuto.full && fullView) setFull(false);
    if (reportAuto.daily && dailyOn) return setDaily(false);
  }
  dailyRedraw();
  loadDaily();
}

let reportFrame = null;

// 12-16 사용자 「허용하겠습니까? 창을 처음 한번만」: 브라우저는 화면 공유 허용 창을 없앨 수 없다(보안) — 한 번 허용한 공유를
// 위클리를 끌 때까지 열어 두고 다음 캡처는 그대로 쓴다(그동안 크롬 위에 「이 탭 공유 중」 막대가 보인다).
let capStream = null;

function stopCapture() {
  capStream?.getTracks().forEach((t) => t.stop());
  capStream = null;
}

async function captureStream() {
  if (capStream?.getVideoTracks()[0]?.readyState === 'live') return capStream;
  const stream = await openCapture();
  stream.getVideoTracks()[0].addEventListener('ended', () => { if (capStream === stream) capStream = null; }); // [공유 중지]를 누르면
  return (capStream = stream);
}

async function captureReport(btn) {
  if (!navigator.mediaDevices?.getDisplayMedia) return alertShot(btn, '이 브라우저는 캡처를 못 합니다 — 크롬·엣지에서');
  let stream;
  try {
    stream = await captureStream();
  } catch (e) {
    if (e?.name === 'NotAllowedError') return; // 사람이 공유 창을 닫음(취소)
    // 12-17 점검: 취소 말고는 조용히 끝내지 않는다
    return alertShot(btn, '화면 공유를 시작하지 못했습니다 — 새로고침하고 다시 눌러 주세요');
  }
  document.body.classList.add('map-capturing');
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    await captureBody(video, btn);
  } catch (e) {
    alertShot(btn, e?.message === 'no_blob' ? '그림이 너무 커서 저장하지 못했습니다 — 더 작게 골라 다시 찍어 주세요'
      : '캡처하지 못했습니다 — 다시 눌러 주세요'); // 12-17 점검: 영어 오류 글 대신
  } finally {
    document.body.classList.remove('map-capturing');
  }
}

async function openCapture() {
  // 12-16 사용자 「화질이 너무 안좋은데」: 크롬은 크기를 안 정하면 탭을 작게 줄여 보낸다 — 화면 실제 픽셀(배율 곱) 그대로 달라고
  const dpr = devicePixelRatio || 1;
  const w = Math.round(innerWidth * dpr);
  const h = Math.round(innerHeight * dpr);
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: 'browser', width: { ideal: w, max: 7680 }, height: { ideal: h, max: 4320 }, frameRate: { ideal: 5 }, resizeMode: 'none' },
    audio: false, preferCurrentTab: true, selfBrowserSurface: 'include',
  });
  const track = stream.getVideoTracks()[0];
  await track.applyConstraints({ width: { ideal: w }, height: { ideal: h }, resizeMode: 'none' }).catch(() => {});
  track.contentHint = 'detail'; // 글자·선 선명하게(움직임보다 화질)
  return stream;
}

async function captureBody(video, btn) {
  {
    await new Promise((r) => setTimeout(r, 500)); // ponytail: 고정 대기 — 단추·패널이 숨겨진 화면이 영상에 올 때까지
    const shot = document.createElement('canvas'); // 화면 전체 한 장(멈춘 그림) — 고르기는 이걸 보고
    shot.width = video.videoWidth;
    shot.height = video.videoHeight;
    shot.getContext('2d').drawImage(video, 0, 0);
    const f = reportFrame.getBoundingClientRect();
    document.body.classList.remove('map-capturing');
    // 12-16 사용자 「원하는 부분만」: 처음엔 PPT 틀이 골라져 있고, 끌어서 다른 곳을 고른다
    const r = await pickRegion(shot, { x: f.left, y: f.top, w: f.width, h: f.height }, canHiRes());
    if (!r) return;
    const sx = shot.width / innerWidth;
    const sy = shot.height / innerHeight;
    let cv;
    if (r.hi) {
      document.body.classList.add('map-capturing');
      cv = await hiResShot(video, r, sx, sy, btn);
    } else {
      cv = document.createElement('canvas');
      cv.width = Math.round(r.w * sx);
      cv.height = Math.round(r.h * sy);
      cv.getContext('2d').drawImage(shot, r.x * sx, r.y * sy, r.w * sx, r.h * sy, 0, 0, cv.width, cv.height);
    }
    const blob = await new Promise((ok) => cv.toBlob(ok, 'image/png'));
    if (!blob) throw new Error('no_blob'); // 12-17 점검: 캔버스가 너무 크면 null — 빈 파일 대신 안내
    // 12-17 점검: 고화질은 조각마다 고정 대기(2.5초) — 망이 느리면 위성 사진이 덜 그려질 수 있다고 알려 둔다
    if (r.hi) btn.title = '저장했습니다 — 망이 느리면 위성 사진 일부가 덜 그려졌을 수 있습니다(그럼 다시 찍어 주세요)';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `위클리_${report === 'alley' ? '골목길' : '메인도로'}_${dailyDay}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
}

// 12-16 사용자 「그래도 화질이 안좋아」: 화면 캡처는 화면 픽셀이 한계 — 한 단계 확대해서 고른 곳을 2×2로 나눠 찍고 이어 붙인다(2배).
// 제목·범례(HTML)는 따로 2배로 키워 한 번 더 찍어 붙인다. 링크 선 굵기도 2배로(같은 모양).
const TILE = 256;
const toWorld = (lat, lon, z) => {
  const s = TILE * 2 ** z;
  const r = Math.sin((lat * Math.PI) / 180);
  return [((lon + 180) / 360) * s, (0.5 - Math.log((1 + r) / (1 - r)) / (4 * Math.PI)) * s];
};
const fromWorld = (x, y, z) => {
  const s = TILE * 2 ** z;
  return [(180 / Math.PI) * Math.atan(Math.sinh(Math.PI - (2 * Math.PI * y) / s)), (x / s) * 360 - 180];
};
let shotScale = 1; // drawReport 링크 굵기 배율

function canHiRes() {
  const z = eng?.center?.()?.zoom;
  return Number.isInteger(z) && z + 1 <= (eng.name === 'leaflet' ? 19 : 21);
}

const settle = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function hiResShot(video, r, sx, sy, btn) {
  const c = eng.center();
  const z0 = c.zoom;
  const z1 = z0 + 1;
  const m = canvasEl.getBoundingClientRect();
  const cs = [m.left + m.width / 2, m.top + m.height / 2]; // 지도 가운데(화면 px)
  const w0 = toWorld(c.lat, c.lon, z0);
  const base = [(w0[0] + r.x - cs[0]) * 2, (w0[1] + r.y - cs[1]) * 2]; // 고른 곳 왼쪽 위(z1 세계 px)
  const out = document.createElement('canvas');
  out.width = Math.round(r.w * 2 * sx);
  out.height = Math.round(r.h * 2 * sy);
  const ctx = out.getContext('2d');
  const over = [reportTitleEl, reportLegend].filter((el) => !el.hidden).map((el) => [el, el.getBoundingClientRect()]);
  document.body.classList.add('map-capturing-bare'); // 조각에는 제목·범례 없이
  shotScale = 2;
  btn.textContent = '찍는 중…';
  try {
    for (let j = 0; j < 2; j++) {
      for (let i = 0; i < 2; i++) {
        const t = [base[0] + i * r.w - (r.x - cs[0]), base[1] + j * r.h - (r.y - cs[1])]; // 이 조각이 고른 곳 자리에 오게 할 가운데
        eng.setView(fromWorld(t[0], t[1], z1), z1);
        await settle(2500); // ponytail: 고정 대기 — 위성 타일·링크가 다 그려질 때까지(느린 망이면 늘릴 것)
        ctx.drawImage(video, r.x * sx, r.y * sy, r.w * sx, r.h * sy, i * r.w * sx, j * r.h * sy, r.w * sx, r.h * sy);
      }
    }
    document.body.classList.remove('map-capturing-bare');
    document.body.classList.add('map-capturing-big'); // 제목·범례만 2배로 키워 한 번 더
    await settle(600);
    for (const [el, r0] of over) {
      const r2 = el.getBoundingClientRect();
      ctx.drawImage(video, r2.left * sx, r2.top * sy, r2.width * sx, r2.height * sy,
        (r0.left - r.x) * 2 * sx, (r0.top - r.y) * 2 * sy, r2.width * sx, r2.height * sy);
    }
  } finally {
    document.body.classList.remove('map-capturing-bare', 'map-capturing-big');
    shotScale = 1;
    btn.textContent = '캡처';
    eng.setView([c.lat, c.lon], z0);
  }
  return out;
}

// 찍은 화면을 띄우고 끌어서 영역 고르기 → {x,y,w,h,hi}(화면 px) 또는 null(취소). Esc = 취소, Enter = 저장.
function pickRegion(shot, init, hiOk) {
  return new Promise((done) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'shot-pick';
    const img = document.createElement('img');
    img.src = shot.toDataURL('image/png');
    img.alt = '';
    const box = document.createElement('div');
    box.className = 'shot-box';
    const bar = document.createElement('div');
    bar.className = 'shot-bar';
    const hint = document.createElement('span');
    hint.textContent = '끌어서 저장할 부분을 고르세요';
    const size = document.createElement('span');
    size.className = 'shot-size';
    const mk = (label, cls, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn sm ${cls}`;
      b.textContent = label;
      b.addEventListener('click', fn);
      return b;
    };
    let sel = { ...init };
    const hiLabel = document.createElement('label');
    const hi = document.createElement('input');
    hi.type = 'checkbox';
    hi.checked = hiOk;
    hi.disabled = !hiOk;
    hiLabel.append(hi, document.createTextNode(' 고화질(2배, 10초쯤)'));
    hiLabel.title = hiOk ? '한 단계 확대해 4장 찍어 이어 붙입니다 — 찍는 동안 지도가 움직여도 그대로 두세요' : '지금 배율에서는 더 확대할 수 없습니다';
    const k = shot.width / innerWidth;
    const paint = () => {
      Object.assign(box.style, { left: `${sel.x}px`, top: `${sel.y}px`, width: `${sel.w}px`, height: `${sel.h}px` });
      const m = hi.checked ? 2 : 1;
      size.textContent = `${Math.round(sel.w * k * m)}×${Math.round(sel.h * k * m)} px`; // 저장될 그림 크기
    };
    hi.addEventListener('change', paint);
    const finish = (r) => {
      dlg.close();
      dlg.remove();
      done(r && r.w >= 8 && r.h >= 8 ? { ...r, hi: hi.checked } : null);
    };
    bar.append(hint, size, hiLabel,
      mk('저장', 'primary', () => finish(sel)),
      mk('위클리 틀', '', () => { sel = { ...init }; paint(); }),
      mk('화면 전체', '', () => { sel = { x: 0, y: 0, w: innerWidth, h: innerHeight }; paint(); }),
      mk('취소', '', () => finish(null)));
    let from = null;
    img.addEventListener('pointerdown', (e) => {
      from = [e.clientX, e.clientY];
      img.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    img.addEventListener('pointermove', (e) => {
      if (!from) return;
      sel = { x: Math.min(from[0], e.clientX), y: Math.min(from[1], e.clientY), w: Math.abs(e.clientX - from[0]), h: Math.abs(e.clientY - from[1]) };
      paint();
    });
    img.addEventListener('pointerup', () => (from = null));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
    dlg.addEventListener('keydown', (e) => e.key === 'Enter' && e.target.tagName !== 'BUTTON' && finish(sel));
    dlg.append(img, box, bar);
    document.body.append(dlg);
    dlg.showModal();
    paint();
  });
}

function alertShot(btn, msg) {
  btn.title = msg;
  btn.textContent = '캡처 ✕';
  setTimeout(() => (btn.textContent = '캡처'), 4000);
}

function reportControls() {
  reportBtn = document.createElement('button');
  reportBtn.type = 'button';
  reportBtn.className = 'btn map-report-btn';
  reportBtn.textContent = '위클리';
  reportBtn.title = '주간 보고 캡처용 — 고른 날까지 누적, PPT 색·범례·완료 연장 (날짜는 일일 현황 날짜)';
  reportBtn.setAttribute('aria-pressed', 'false');
  reportBtn.addEventListener('click', () => setReport(report ? null : 'main'));
  reportBox = document.createElement('div');
  reportBox.className = 'map-report';
  reportBox.hidden = true;
  reportTitleEl = document.createElement('div');
  reportTitleEl.className = 'map-report-title';
  reportTabs = document.createElement('div');
  reportTabs.className = 'map-report-tabs';
  reportTabs.setAttribute('role', 'group');
  reportTabs.setAttribute('aria-label', '보고서 종류');
  for (const [tab, label] of [['main', '메인도로'], ['alley', '골목길']]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn sm';
    b.dataset.tab = tab;
    b.textContent = label;
    b.addEventListener('click', () => setReport(tab));
    reportTabs.append(b);
  }
  // 12-16 사용자 「위클리 지도 캡쳐도」: PPT 그림 틀(제목·범례 포함)만 PNG로 — 구글 타일은 캔버스로 못 읽어서 탭 화면 공유로 찍는다
  const shot = document.createElement('button');
  shot.type = 'button';
  shot.className = 'btn sm map-report-shot';
  shot.textContent = '캡처';
  shot.title = '위클리 그림 틀을 PNG로 저장 — 크롬이 「이 탭 공유」를 물으면 허용';
  shot.addEventListener('click', () => captureReport(shot));
  reportBox.append(reportTabs, shot); // 제목·범례는 PPT 그림 틀 기준 자리(app.css) — 탭만 왼쪽 위
  reportFrame = document.createElement('div');
  reportFrame.className = 'map-report-frame';
  reportFrame.hidden = true;
  reportLegend = document.createElement('div');
  reportLegend.className = 'map-report-legend';
  reportLegend.hidden = true;
}

function syncDailyLegend() {
  if (!dailyText) return;
  if (!daily()) {
    dailyText.textContent = dailyNote.textContent = '';
    dailyFail.hidden = true;
    return;
  }
  const r = dailyCache.get(`${lastCityId}|${dailyDay}`);
  const dd = dailyLinks();
  const n = !r ? null : dd?.r === r ? dd.on.length : r.on.length; // 지도에 칠한 그날 링크(번호표로 바꾼 뒤 — 지도에 없는 레코드는 안 셈)
  const m = dd?.r === r && r ? dd.m : null; // 길이는 링크 모양이 있어야(링크를 아직 못 받았으면 …)
  dailyText.textContent = dailyLegend(dailyDay, dailyCounts(allBoundaries, dailyDay, lastDash.today), n, m);
  dailyFail.hidden = !dailyErr;
  dailyNote.textContent = linkData && linkCityId === lastCityId && !linkData.rec ? NO_REC_TEXT : '';
}

function syncDailyUi() {
  const on = daily();
  dailyBtn.classList.toggle('on', on);
  dailyBtn.setAttribute('aria-pressed', String(on));
  card.classList.toggle('map-daily-on', on);
  dailyBar.hidden = !on;
  if (on) {
    const today = lastDash.today;
    if (!dailyDay || dailyDay > today) dailyDay = today;
    dailyInput.max = today;
    dailyInput.value = dailyDay;
    dailyNext.disabled = dailyDay >= today;
  }
  syncDailyLegend();
}

function setDaily(on) {
  dailyOn = on;
  if (!on) {
    report = null; // 168차: 보고서는 일일 현황 위 — 같이 끈다
    stopCapture();
  }
  dailyErr = false; // 리뷰 m2: 앞 날짜 오류가 남지 않게
  saveDailyPref(userName, on);
  if (!on) dailyAbort?.abort();
  syncDailyUi();
  if (on && linkData && linkCityId === lastCityId && !show.link) {
    dailyAutoLink = true;
    setLayer('link', true);
  } else if (on && !show.link) ensureLinks(); // 61차: 아직 안 받았다 — 받으면 useLinks가 켠다
  else if (!on && dailyAutoLink) {
    dailyAutoLink = false;
    if (show.link) setLayer('link', false); // 58차: 켜기 전 그대로(도로망 링크를 안 보고 있었다)
  }
  dailyRedraw();
  loadDaily();
}

function setDailyDay(day) {
  const today = lastDash.today;
  dailyDay = !day || day > today ? today : day;
  dailyErr = false;
  syncDailyUi();
  dailyRedraw();
  loadDaily();
}

function dailyControls() {
  dailyBtn = document.createElement('button');
  dailyBtn.type = 'button';
  dailyBtn.className = 'btn map-daily-btn';
  dailyBtn.textContent = '일일 현황';
  dailyBtn.title = '고른 날 기준 완료·진행중·진행예정 바운더리와 그날 끝난 링크만';
  dailyBtn.setAttribute('aria-pressed', 'false');
  dailyBtn.addEventListener('click', () => setDaily(!dailyOn));
  dailyBar = document.createElement('div');
  dailyBar.className = 'map-daily';
  dailyBar.hidden = true;
  dailyBar.setAttribute('role', 'group');
  dailyBar.setAttribute('aria-label', '일일 현황 날짜');
  const step = (label, icon, n) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn map-tool';
    b.setAttribute('aria-label', label);
    b.title = label;
    b.append(lineIcon(icon));
    b.addEventListener('click', () => setDailyDay(shiftDay(dailyDay, n)));
    return b;
  };
  dailyInput = document.createElement('input');
  dailyInput.type = 'date';
  dailyInput.setAttribute('aria-label', '일일 현황 날짜');
  dailyInput.addEventListener('change', () => setDailyDay(dailyInput.value));
  dailyNext = step('다음 날', 'M6 4l4 4-4 4', 1);
  dailyBar.append(step('이전 날', 'M10 4 6 8l4 4', -1), dailyInput, dailyNext);
}

// 29차 [전체] '전체 도시': 화면과 겹치는 도시만, 도시마다 격자 색인으로 화면 안 링크만. 멀리서 많으면 메인 등급만 → 그래도 많으면 솎기.
function drawMulti(v, t) {
  const cities = [...ovMulti.values()];
  for (const c of cities) refreshCityDone(c);
  const key = [v.join(), [...linkClasses].join(), multiVer, ovMultiInfo, cities.map((c) => c.doneKey).join(';'), JSON.stringify(mapStyle.link)].join('|');
  if (lastDraw?.eng === eng && lastDraw.data === ovMulti && lastDraw.key === key) return;
  lastDraw = { eng, data: ovMulti, key };
  const m = multiGroups(cities, v, linkClasses);
  const n = cities.reduce((s, c) => s + c.pk.n, 0);
  const far = m.mode === 'main' ? ' · 멀리선 메인 등급만' : m.mode === 'thin' ? ' · 멀리선 메인 등급 일부만' : '';
  setHint(`전체 도시 ${cities.length}곳 링크 ${n.toLocaleString('en-US')}개${far}${ovMultiInfo ? ` · ${ovMultiInfo}` : ''}`);
  const casing = !!eng.casing;
  const cv = eng.drawLinks((ctx, xf) => paintLinks(ctx, m.parts.map((p) => [p.city.pk, p.sel]), m.count, xf, casing));
  cv.dataset.ms = (performance.now() - t).toFixed(1);
  cv.dataset.mode = m.mode;
}

// 출처·경량 파일 결과를 안내 줄에(그 도시를 아직 보고 있을 때만).
function setNote(cityId, note) {
  noteOf.set(cityId, note);
  if (overview || linkCityId !== cityId) return;
  linkNote = note;
  lastDraw = null;
  drawLinks();
}

// 종별 체크박스(RK1…): 데이터에 있는 ROAD_K만. 메인 등급(굵게 그려짐)은 굵은 글씨.
// 29차 '전체 도시'면 모든 도시 ROAD_K 합집합, 굵은 글씨 = 어느 도시에서든 메인 등급.
function linkSets() {
  if (ovMulti?.size) {
    const cities = [...ovMulti.values()];
    return { present: new Set(cities.flatMap((c) => [...c.present])), main: new Set(cities.flatMap((c) => [...c.mainSet])) };
  }
  return linkData ? { present: new Set(linkData.roadK), main: kindFilter(mainK).main } : null;
}

function buildLinkClasses() {
  linkClassBox.replaceChildren();
  const sets = linkSets();
  linkClassBox.hidden = !sets;
  if (!sets) return;
  const { main } = sets;
  for (const k of [...sets.present].filter((k) => k > 0).sort((a, b) => a - b)) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = String(k);
    box.checked = linkClasses.has(k);
    box.addEventListener('change', () => {
      if (box.checked) linkClasses.add(k);
      else linkClasses.delete(k);
      drawLinks();
    });
    const lab = document.createElement('label');
    lab.className = `map-link-class${main.has(k) ? ' main' : ''}`;
    lab.append(box, document.createTextNode(`RK${k}`));
    linkClassBox.append(lab);
  }
}

// open = [링크 SHP 열기]로 사람이 직접 열었다 — 그땐 켠다. 자동으로 받은 건 사람이 [링크]를 켰거나 [일일 현황]일 때만 켠다(61차).
function useLinks(data, cityId, open = false) {
  linkData = data;
  linkCityId = cityId;
  setCityLinks(cityId, data); // 81차: 링크 묶음 SHP 내려받기의 최소 속성 길(올린 링크 SHP를 못 찾을 때) 모양
  doneMask = null;
  linkRetry.hidden = true;
  linkClasses = defaultLinkClasses(new Set(data.roadK), mainK);
  buildLinkClasses();
  if (!show.link && (open || linkWant || daily())) {
    if (!open && !linkWant) dailyAutoLink = true; // 58차: [일일 현황]이 대신 켰다 — 끄면 되돌린다
    setLayer('link', true);
  } else drawLinks();
  // 45차: 바운더리 없는 도시 — 받은 링크 범위로(사람이 이미 움직였으면 그대로)
  if (!overview && !userMoved && cityId === lastCityId && !allBoundaries.some((b) => b.polygon?.length || b.link_box?.length === 4)) placeView();
  if (allBoundaries.some(isLinkGroup)) drawLayer(currentList()); // 63차: 링크 묶음은 링크 모양이 와야 그린다
}

// 20차: md5 확인 + 링크 읽기는 module worker에서(linkcompact.js runLinkJob — 못 쓰면 화면 스레드). 오류(md5·bad_shp 등)는 throw.
// 리뷰 M4: 지금 도는 worker 하나(stop = 끝내고 promise를 'cancelled'로) — 새 불러오기·도시 바꾸기(nextLinkSeq)가 끝낸다.
// 29차: '전체 도시'는 둘씩 풀므로 도는 worker가 여럿일 수 있다 — 모두 끝낸다.
const linkJobs = new Set();
function nextLinkSeq() {
  for (const job of linkJobs) job.stop();
  linkJobs.clear();
  return ++linkSeq;
}

function packOffThread(msg) {
  const job = {};
  return runLinkJob(msg, (stop) => {
    job.stop = stop;
    linkJobs.add(job);
  }).finally(() => linkJobs.delete(job));
}

// 수동 대안: 링크 SHP 폴더(또는 파일들)를 직접 고른다(원본 SHP 그대로 — 경량 파일과 무관).
async function loadLinks(files) {
  const bundles = shpBundles(files);
  const b = bundles.find((x) => /link/i.test(x.label)) ?? bundles[0];
  if (!b?.parts.dbf) {
    setHint('링크 SHP(.shp·.dbf)가 없습니다', true);
    return;
  }
  const seq = nextLinkSeq(); // 아직 도는 자동 불러오기가 끝나도 이걸 덮어쓰지 않게
  setHint('링크 읽는 중');
  try {
    const { pk } = await packOffThread({ shp: await b.parts.shp.arrayBuffer(), dbf: await b.parts.dbf.arrayBuffer(), md5s: [] });
    if (seq !== linkSeq) return;
    linkNote = ' · 직접 연 SHP';
    useLinks(pk, lastCityId, true);
  } catch {
    if (seq === linkSeq) setHint('링크 SHP를 읽지 못했습니다', true);
  }
}


// 파일 하나: 브라우저 보관본(md5가 같을 때만) → {buf} / 없으면 받아서 {buf, f}(md5 확인은 worker, 확인되면 keepBytes로
// 보관). 보관은 되면 좋고 안 되면(사생활 보호 모드·용량 초과 등) 그냥 넘어간다 — 지도는 받은 바이트로 그대로 그린다.
async function fileBytes(cityId, f) {
  const hit = await cachedBytes(cityId, f);
  if (hit) return { buf: hit };
  return { buf: await callBytes('asset_get', { city_id: cityId, kind: 'link', name: f.name }), f };
}

// only = 경량 파일 — 그 도시의 다른 보관본(원본 SHP·DBF 63 MB, 옛 경량)은 지운다. 아니면 같은 이름의 옛 md5만.
async function keepBytes(cityId, f, buf, only = false) {
  try {
    const cache = await globalThis.caches.open(LINK_CACHE);
    for (const old of await cache.keys()) {
      const path = new URL(old.url).pathname;
      if (path === cacheKey(cityId, f) || (only && path.startsWith(cacheDir(cityId)))) await cache.delete(old);
    }
    await cache.put(`${cacheKey(cityId, f)}?md5=${f.md5}`, new Response(buf));
  } catch {}
}

async function dropBytes(cityId, f) {
  try {
    await (await globalThis.caches.open(LINK_CACHE)).delete(`${cacheKey(cityId, f)}?md5=${f.md5}`);
  } catch {}
}

function linkFailText(e) {
  if (e?.code === 'too_large') return '링크 파일이 너무 커서 받을 수 없습니다 — [링크 SHP 열기]로 고르세요';
  if (e?.code === 'timeout' || e?.code === 'offline') return '회선이 느려 링크를 다 받지 못했습니다';
  return '링크를 불러오지 못했습니다';
}

// 21차: 원본과 맞는 경량 파일(.ksl)이 있으면 그것만 받아 푼다 → pk. 없거나 낡았으면 null, 받다 깨졌거나 못 풀면 null(→ 원본 SHP,
// 지도가 비지 않게). 도시를 바꿔 끝난 것(cancelled)만 throw.
async function compactLinks(cityId, compact, src, seq) {
  const ver = compact ? compactVersion(compact.name, src) : 0;
  // 45차 리뷰 C1: v1(번호표 없음)도 그대로 그린다. 관리자가 도시 탭을 열면 원본으로 v2를 다시 만들어 올린다.
  if (!ver || (ver < 2 && isAdmin && !overview)) return null;
  let got = null;
  try {
    got = await fileBytes(cityId, compact);
    // 받는 사이 도시를 바꿨으면 풀지 않는다(리뷰 M1 — 버릴 도시를 worker가 다 푸느라 CPU·메모리를 쓰지 않게)
    if (seq !== linkSeq) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    const { pk } = await packOffThread({ ksl: got.buf, md5: got.f?.md5 ?? null, src });
    if (got.f) keepBytes(cityId, compact, got.buf, true);
    return pk;
  } catch (e) {
    if (e?.code === 'cancelled') throw e;
    if (got && !got.f) dropBytes(cityId, compact); // 보관본이 안 풀림 — 다음엔 다시 받는다
    return null;
  }
}

// 도시를 열면: 가져오기 때 올린 그 도시 링크(네트워크_링크/{도시}/)를 받아 바로 띄운다. 21차: 경량 파일이 있으면 그것만(약 1/10),
// 없거나 낡으면 원본 SHP·DBF — 그때 관리자면 경량 파일을 만들어 올린다(조사자는 다음부터 경량만 받는다).
// 29차: 메모리(memLinks)에 그 도시가 있으면 먼저 바로 그리고(받지도 풀지도 않음), link_files로 원본이 그대로인지만 본다 — 바뀌었으면
// 새로 받는다. 안내 줄 = 링크 n개 · 출처(경량 파일 / 메모리 / 원본 …) — 경량 파일을 못 만들거나 못 올렸으면 이유까지.
// 61차: 지금 도시 링크가 아직 없으면 받는다([링크]·[일일 현황]을 켤 때).
function ensureLinks() {
  if (overview || lastCityId == null || (linkData && linkCityId === lastCityId)) return;
  autoLoadLinks(lastCityId);
}

async function autoLoadLinks(cityId) {
  const seq = nextLinkSeq();
  linkRetry.hidden = true;
  if (linkData && linkCityId === cityId) return useLinks(linkData, cityId);
  const mem = memLinks.get(cityId);
  let stale = false; // 리뷰 M3: 메모리 것이 옛 원본임을 알았다
  if (mem) {
    linkNote = ' · 메모리';
    useLinks(mem.pk, cityId);
  } else setHint('링크 불러오는 중…');
  try {
    const { files, compact } = await call('link_files', { city_id: cityId }, { timeout: 60_000 });
    const pair = pickLinkPair(files);
    if (seq !== linkSeq) return;
    if (!pair) {
      if (mem) {
        memLinks.drop(cityId);
        linkData = null;
        doneMask = null;
        buildLinkClasses();
        drawLinks();
      }
      setHint('이 도시에 올린 링크 SHP가 없습니다 — [링크 SHP 열기]로 고르세요', true);
      return;
    }
    const src = [pair.shp.md5, pair.dbf.md5];
    const key = compactName(src);
    const fresh = !!compact && compactVersion(compact.name, src) > 0;
    // 그대로 — 다시 안 받는다. Drive에 경량이 없으면 앞서 본 안내(만드는 중·저장하지 못함 이유)를 그대로
    if (mem?.key === key && (mem.pk.rec || !isAdmin)) return setNote(cityId, fresh ? ' · 경량 파일' : (noteOf.get(cityId) ?? ' · 메모리(Drive에 경량 파일 없음)'));
    if (mem) memLinks.drop(cityId); // 원본이 바뀜 — 새로 받는 동안 옛 링크를 그대로 둔다
    stale = !!mem;
    let pk = await compactLinks(cityId, compact, src, seq);
    if (seq !== linkSeq) return;
    let note = ' · 경량 파일';
    if (!pk) {
      const got = await Promise.all([fileBytes(cityId, pair.shp), fileBytes(cityId, pair.dbf)]);
      if (seq !== linkSeq) return;
      const out = await packOffThread({ shp: got[0].buf, dbf: got[1].buf, md5s: got.map((x) => x.f?.md5 ?? null), encode: isAdmin ? src : null });
      pk = out.pk;
      // md5 확인된 것만 보관(받다 깨진 건 위에서 throw). 경량 파일을 올렸으면 그것도 보관 — 원본 보관본은 그때 지운다.
      const kept = Promise.all(got.filter((x) => x.f).map((x) => keepBytes(cityId, x.f, x.buf)));
      if (out.ksl) {
        note = ' · 원본(경량 파일 만드는 중…)';
        const f = { name: out.ksl.name, md5: out.ksl.md5 };
        Promise.all([kept, putCompact(cityId, out.ksl)]).then(
          () => {
            keepBytes(cityId, f, out.ksl.bytes, true);
            setNote(cityId, ' · 원본 · 경량 파일 저장함');
          },
          (e) => setNote(cityId, ` · 원본 · 경량 파일을 저장하지 못했습니다: ${compactFailText(e)} — [도시 설정] [지금 만들기]로 다시`), // 29차: 조용히 삼키지 않는다
        );
      } else if (out.kslError) note = ` · 원본 · 경량 파일을 만들지 못했습니다: ${compactFailText({ code: out.kslError })}`;
      else note = compact ? ' · 원본(경량 파일을 읽지 못함)' : ' · 원본(경량 파일 없음 — 관리자가 도시 탭을 열면 만들어집니다)';
    }
    if (seq !== linkSeq) return;
    linkNote = note;
    noteOf.set(cityId, note);
    memLinks.put(cityId, key, pk);
    useLinks(pk, cityId);
  } catch (e) {
    if (seq !== linkSeq) return;
    if (mem && linkCityId === cityId) return setNote(cityId, stale ? ' · 옛 링크(새 파일을 받지 못함)' : ' · 메모리(최신인지 확인하지 못함)');
    setHint(linkFailText(e), true);
    linkRetry.hidden = e?.code === 'too_large';
  }
}

const NO_COMPACT_TEXT = '이 도시는 아직 링크 경량 파일이 없습니다 — 관리자가 도시 탭을 한 번 열면 만들어집니다';
const ALL_CITIES = 'all'; // 29차 [링크 보기] '전체 도시'
// 리뷰 M9: 모바일 데이터 — 처음 켜면 모든 도시 .ksl을 받는다(도시당 약 3~6 MB, 실제 리야드 5.9 MB; 7도시면 수십 MB). 다음부터는 브라우저 보관본.

// [전체]의 링크를 모두 놓는다(한 도시·전체 도시 둘 다) — 메모리의 최근 도시(memLinks)는 그대로.
function dropOverviewLinks() {
  linkData = null;
  doneMask = null;
  linkCityId = undefined;
  ovMainK = null;
  ovMulti = null;
  ovMultiInfo = '';
  linkNote = '';
}

// 27차 [전체] [링크 보기]: 고른 도시('' = 지금 지도 가운데 도시)의 경량 파일만 받아 그린다. 경량이 없거나 낡았거나 못 풀면
// 안내만 — 원본 SHP·DBF(도시마다 수십~백수십 MB)는 [전체]에서 안 받는다. 한 번에 한 도시: 앞 도시 링크는 먼저 놓고(메모리),
// 도는 worker는 nextLinkSeq가 끝낸다. 완료 색 = 그 도시 완료 바운더리(refreshDoneMask). 메인 등급 = 그 도시 main_road_k —
// 도시 탭이 60초마다 부르는 가벼운 dashboard(폴리곤 없음)를 link_files와 같이 받는다. 못 받으면 기본 RK1~3.
// 29차: '전체 도시'(기본)면 overviewAllLinks. 메모리에 같은 원본의 그 도시가 있으면 받지도 풀지도 않는다.
async function overviewLinks() {
  if (ovSelect.value === ALL_CITIES) return overviewAllLinks();
  const v = eng?.view();
  const cityId = ovSelect.value ? Number(ovSelect.value) : v ? cityAt(allBoundaries, (v[0] + v[2]) / 2, (v[1] + v[3]) / 2) : null;
  linkRetry.hidden = true;
  if (cityId == null) {
    setHint('링크를 볼 도시를 고르세요');
    return;
  }
  ovSelect.value = String(cityId); // 가운데 도시였으면 어느 도시인지 보이게
  const seq = nextLinkSeq();
  if (linkData && linkCityId === cityId && !ovMulti) return useLinks(linkData, cityId);
  dropOverviewLinks(); // 한 도시만 — 앞 도시(·전체 도시) 링크를 먼저 놓는다
  buildLinkClasses();
  drawLinks();
  const name = ovCities.find((c) => c.id === cityId)?.name ?? '';
  setHint(`${name} 링크 불러오는 중…`);
  const kReq = call('dashboard', { city_id: cityId, polygons: false }, { key: `dashboard:${cityId}:light` })
    .then((d) => (d?.main_road_k?.length ? d.main_road_k : null))
    .catch(() => null); // 못 받으면 기본 등급 — 링크는 그대로 띄운다
  try {
    const { files, compact } = await call('link_files', { city_id: cityId }, { timeout: 60_000 });
    if (seq !== linkSeq) return;
    const pair = pickLinkPair(files);
    if (!pair) {
      setHint(`${name}: 올린 링크 SHP가 없습니다`, true);
      return;
    }
    const src = [pair.shp.md5, pair.dbf.md5];
    const key = compactName(src);
    const mem = memLinks.get(cityId);
    let pk = mem?.key === key ? mem.pk : null;
    if (!pk) {
      if (!compact || !compactVersion(compact.name, src)) {
        setHint(NO_COMPACT_TEXT, true);
        return;
      }
      pk = await compactLinks(cityId, compact, src, seq);
      if (seq !== linkSeq) return;
      if (!pk) {
        setHint('링크 경량 파일을 읽지 못했습니다 — 도시 탭에서 보세요', true);
        linkRetry.hidden = false;
        return;
      }
      memLinks.put(cityId, key, pk);
    }
    const k = await kReq;
    if (seq !== linkSeq) return;
    ovMainK = k;
    mainK = k ?? [1, 2, 3];
    useLinks(pk, cityId); // 기본 체크·굵게 = 이 mainK
  } catch (e) {
    if (seq !== linkSeq) return;
    setHint(e?.code === 'timeout' || e?.code === 'offline' ? '회선이 느려 링크를 다 받지 못했습니다' : '링크를 불러오지 못했습니다', true);
    linkRetry.hidden = false;
  }
}

// 29차: 푼 링크 합이 이보다 커질 것 같으면 그 도시부터는 안 받는다(화면 가까운 도시부터 받으므로 먼 도시가 빠진다).
// 측정(보고서): 실제 리야드 438,490 링크 = 51.8 MB, 경량 파일 5.9 MB(≈ 8.8배), 다른 실제 도시 28.2 / 3.3 MB(8.5배).
// ponytail: 고정 상한 — 기기 메모리를 묻는 표준 API가 없다(navigator.deviceMemory는 Chromium만·대략값).
const MULTI_MEM_CAP = LOW_MEM ? 120e6 : 300e6; // 리뷰 I2
const KSL_RATIO = 10; // 받기 전 어림: 푼 크기 ≈ 경량 파일 × 10

// 29차 [전체] '전체 도시': 모든 도시의 경량 파일을 2곳씩(화면 가운데에서 가까운 도시부터) 받아 하나씩 더해 그린다. 원본은 절대 안 받는다.
// 도시마다 메인 등급(가벼운 dashboard)·완료 색(그 도시 완료 바운더리)·격자 색인. 경량 파일이 없는 도시는 한 줄로 알린다.
async function overviewAllLinks() {
  const seq = nextLinkSeq();
  linkRetry.hidden = true;
  dropOverviewLinks();
  mainK = [1, 2, 3];
  ovMulti = new Map();
  multiVer++;
  linkClasses = new Set();
  buildLinkClasses();
  drawLinks();
  const v = eng?.view();
  const cx = v ? (v[0] + v[2]) / 2 : 0;
  const cy = v ? (v[1] + v[3]) / 2 : 0;
  const ctr = new Map(); // 도시 → 바운더리 첫 점 평균
  for (const b of allBoundaries) {
    const p = b.polygon?.[0]?.[0];
    if (!p || b.city_id == null) continue;
    const c = ctr.get(b.city_id) ?? { x: 0, y: 0, n: 0 };
    c.x += p[0];
    c.y += p[1];
    c.n++;
    ctr.set(b.city_id, c);
  }
  const dist = (id) => {
    const c = ctr.get(id);
    return c ? (c.x / c.n - cx) ** 2 + (c.y / c.n - cy) ** 2 : Infinity;
  };
  const order = [...ovCities].sort((a, b) => dist(a.id) - dist(b.id));
  const missing = [], noShp = [], failed = [];
  let skipped = 0, done = 0, used = 0;
  const progress = () => {
    if (seq !== linkSeq) return;
    const parts = [];
    if (done < order.length) parts.push(`링크 받는 중 ${done}/${order.length}`);
    if (missing.length) parts.push(`경량 파일 없음: ${missing.join(', ')}`);
    if (failed.length) parts.push(`읽지 못함: ${failed.join(', ')}`);
    if (noShp.length) parts.push(`링크 SHP 없음: ${noShp.join(', ')}`);
    if (skipped) parts.push(`화면 근처 도시만 표시(${skipped}곳 뺌)`);
    ovMultiInfo = parts.join(' · ');
    if (ovMulti?.size && show.link) drawLinks();
    else setHint(ovMultiInfo || '링크가 있는 도시가 없습니다', !ovMultiInfo);
  };
  const one = async (c) => {
    const [lf, k] = await Promise.all([
      call('link_files', { city_id: c.id }, { timeout: 60_000 }),
      call('dashboard', { city_id: c.id, polygons: false }, { key: `dashboard:${c.id}:light` })
        .then((d) => (d?.main_road_k?.length ? d.main_road_k : null))
        .catch(() => null),
    ]);
    if (seq !== linkSeq) return;
    const pair = pickLinkPair(lf.files);
    if (!pair) return noShp.push(c.name);
    const src = [pair.shp.md5, pair.dbf.md5];
    const key = compactName(src);
    const mem = memLinks.peek(c.id); // 리뷰 I1: 보기만 — 도시 탭의 최근 도시 차례를 바꾸지 않는다
    let pk = mem?.key === key ? mem.pk : null;
    if (!pk) {
      if (!lf.compact || !compactVersion(lf.compact.name, src)) return missing.push(c.name);
      const est = lf.compact.size * KSL_RATIO;
      if (used + est > MULTI_MEM_CAP) return skipped++;
      used += est; // 둘이 동시에 받으므로 미리 잡아 둔다
      try {
        pk = await compactLinks(c.id, lf.compact, src, seq);
      } finally {
        used -= est;
      }
      if (seq !== linkSeq) return;
      if (!pk) return failed.push(c.name); // 리뷰 I1: memLinks에 안 넣는다(ovMulti가 들고 있다) — 먼 도시가 쓰던 도시를 밀어내지 않게
    }
    const bytes = pkBytes(pk);
    if (used + bytes > MULTI_MEM_CAP) return skipped++;
    used += bytes;
    const mk = k ?? [1, 2, 3];
    const entry = { id: c.id, name: c.name, pk, index: linkIndex(pk), mainSet: kindFilter(mk).main, present: new Set(pk.roadK), doneMask: null, doneKey: null };
    const before = linkSets()?.present ?? new Set();
    for (const r of defaultLinkClasses(entry.present, mk)) if (!before.has(r)) linkClasses.add(r); // 사람이 끈 등급은 그대로
    ovMulti.set(c.id, entry);
    multiVer++;
    buildLinkClasses();
    // 리뷰 M2: 첫 도시 때만 켠다 — 받는 중 사람이 끈 [링크]를 다음 도시가 다시 켜지 않게
    if (ovMulti.size === 1 && !show.link) setLayer('link', true);
    else drawLinks();
  };
  let next = 0;
  await Promise.all(
    [0, 1].map(async () => {
      while (next < order.length && seq === linkSeq) {
        const c = order[next++];
        try {
          await one(c);
        } catch (e) {
          if (seq !== linkSeq) return;
          failed.push(c.name);
        }
        done++;
        progress();
      }
    }),
  );
  if (seq === linkSeq && !order.length) setHint('링크를 볼 도시가 없습니다', true);
}

// [전체] 도시 고르기 목록 — 도시가 바뀔 때만 다시(고른 값은 그대로, 처음엔 '전체 도시').
function syncOvCities(cities) {
  const key = (l) => l.map((c) => `${c.id}:${c.name}`).join('|');
  if (key(cities) === key(ovCities)) return;
  ovCities = cities;
  const keep = ovSelect.value;
  ovSelect.replaceChildren(new Option('전체 도시', ALL_CITIES), new Option('지도 가운데 도시', ''), ...cities.map((c) => new Option(c.name, String(c.id))));
  ovSelect.value = keep === '' || cities.some((c) => String(c.id) === keep) ? keep : ALL_CITIES;
}

// 이름 크기: 고른 값(사람마다) ?? 관리자 기본값. 관리자 값이 고르기 칸에 없는 크기면 그 칸을 하나 더한다.
// [지도 설정]이 열린 동안은 고르는 기본값(미리보기)이 먼저.
function syncLabelSize() {
  labelPx = stylePreview ? mapStyle.label.size : (savedLabelSize(userName) ?? mapStyle.label.size);
  if (!sizeSelect) return;
  for (const o of [...sizeSelect.options]) if (o.dataset.extra && o.value !== String(labelPx)) o.remove(); // 쌓이지 않게
  if (![...sizeSelect.options].some((o) => o.value === String(labelPx))) {
    const o = new Option(`${labelPx}px`, String(labelPx));
    o.dataset.extra = '1';
    sizeSelect.append(o);
  }
  sizeSelect.value = String(labelPx);
  card.style.setProperty('--map-label-size', `${labelPx || 11}px`);
}

function labelSizeBox() {
  const box = document.createElement('label');
  box.className = 'map-label-size';
  sizeSelect = document.createElement('select');
  sizeSelect.setAttribute('aria-label', '바운더리 이름 크기');
  for (const [px, text] of LABEL_CHOICES) sizeSelect.append(new Option(text, String(px)));
  sizeSelect.addEventListener('change', () => {
    saveLabelSize(userName, Number(sizeSelect.value));
    stylePreview = false;
    syncLabelSize();
    drawLabels();
  });
  box.append(document.createTextNode('이름'), sizeSelect);
  return box;
}

function overviewLinkBox() {
  const box = document.createElement('div');
  box.className = 'map-ov-links';
  ovSelect = document.createElement('select');
  ovSelect.setAttribute('aria-label', '링크를 볼 도시');
  ovSelect.append(new Option('전체 도시', ALL_CITIES), new Option('지도 가운데 도시', ''));
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'btn sm map-ov-link-go';
  go.textContent = '링크 보기';
  go.addEventListener('click', overviewLinks);
  box.append(ovSelect, go);
  return box;
}

function layerBar() {
  const bar = document.createElement('div');
  bar.className = 'map-layers';
  bar.id = 'map-layers';
  // 41차: 레이어·RK·이름 크기·링크 SHP·지도 설정·안내는 [레이어·설정] 팝오버 하나에(지도 위엔 버튼 넷만). 안내 글은 버튼 툴팁에도.
  toolsBtn = document.createElement('button');
  toolsBtn.type = 'button';
  toolsBtn.className = 'btn map-tools-toggle';
  toolsBtn.textContent = '레이어·설정';
  toolsBtn.setAttribute('aria-expanded', 'false');
  toolsBtn.setAttribute('aria-controls', bar.id);
  toolsBtn.addEventListener('click', () => setTools(!card.classList.contains('map-tools-open')));
  const btns = document.createElement('div');
  btns.className = 'map-layer-btns';
  for (const [name, label] of [['main', '메인도로'], ['alley', '골목길'], ['link', '링크']]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn sm map-layer${show[name] ? ' on' : ''}`;
    btn.dataset.layer = name;
    btn.textContent = label;
    btn.setAttribute('aria-pressed', String(show[name]));
    btn.addEventListener('click', () => {
      if (name === 'link') {
        dailyAutoLink = false;
        linkWant = !show.link;
        saveLinkPref(linkWant); // 61차: 고른 값을 기억(기본 끔)
      }
      setLayer(name, !show[name]);
      // 29차: [전체]에서 [링크]를 켰는데 띄운 링크가 없으면 고른 것(기본 '전체 도시')을 받는다
      if (name === 'link' && show.link && overview && !linkData && !ovMulti) overviewLinks();
      else if (name === 'link' && show.link) ensureLinks(); // 61차: 꺼져 있던 동안은 안 받았다 — 지금 받는다
    });
    layerBtns[name] = btn;
    btns.append(btn);
  }
  // 108차: [조사자별 색] — 켜면 조사자마다 색, 범례에 이름
  const personBtn = document.createElement('button');
  personBtn.type = 'button';
  personBtn.className = 'btn sm map-layer map-person-toggle';
  personBtn.textContent = '조사자별 색';
  personBtn.setAttribute('aria-pressed', 'false');
  personBtn.addEventListener('click', () => {
    personOn = !personOn;
    personBtn.classList.toggle('on', personOn);
    personBtn.setAttribute('aria-pressed', String(personOn));
    syncPersonColors();
    drawLayer(currentList());
  });
  btns.append(personBtn);
  const input = document.createElement('input');
  input.type = 'file';
  input.id = 'map-link-file';
  input.multiple = true;
  input.webkitdirectory = true;
  input.hidden = true;
  input.addEventListener('change', () => loadLinks([...input.files]));
  const pick = document.createElement('label');
  pick.className = 'btn sm map-link-pick';
  pick.htmlFor = input.id;
  pick.textContent = '링크 SHP 열기';
  linkHint = document.createElement('span');
  linkHint.className = 'map-link-hint';
  linkClassBox = document.createElement('div');
  linkClassBox.className = 'map-link-classes';
  linkClassBox.hidden = true;
  linkRetry = document.createElement('button');
  linkRetry.type = 'button';
  linkRetry.className = 'btn sm map-link-retry';
  linkRetry.textContent = '다시 시도';
  linkRetry.hidden = true;
  linkRetry.addEventListener('click', () => (overview ? overviewLinks() : lastCityId != null && autoLoadLinks(lastCityId)));
  hintRow = document.createElement('div');
  hintRow.className = 'map-link-hint-row';
  hintRow.append(linkHint, linkRetry);
  // 구글일 때만: 위성(hybrid) ↔ 지도(roadmap)
  typeBtn = document.createElement('button');
  typeBtn.type = 'button';
  typeBtn.className = 'btn sm map-layer map-type on';
  typeBtn.textContent = '위성';
  typeBtn.setAttribute('aria-pressed', 'true');
  typeBtn.hidden = true;
  typeBtn.addEventListener('click', () => {
    const sat = typeBtn.getAttribute('aria-pressed') !== 'true';
    typeBtn.classList.toggle('on', sat);
    typeBtn.setAttribute('aria-pressed', String(sat));
    eng?.setType?.(sat ? 'hybrid' : 'roadmap');
  });
  settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'btn sm map-settings';
  settingsBtn.textContent = '지도 설정';
  settingsBtn.hidden = true;
  settingsBtn.addEventListener('click', openSettings);
  centerBtn = document.createElement('button');
  centerBtn.type = 'button';
  centerBtn.className = 'btn sm map-center-save';
  centerBtn.textContent = '지금 화면을 이 도시 기본 위치로';
  centerBtn.title = '바운더리가 없을 때 이 도시를 열면 이 위치로 갑니다';
  centerBtn.addEventListener('click', saveCenter);
  centerMsg = document.createElement('span');
  centerMsg.className = 'map-link-hint map-center-msg';
  centerMsg.setAttribute('role', 'status');
  adminHint = document.createElement('span');
  adminHint.className = 'map-link-hint map-admin-hint';
  adminHint.hidden = true;
  // 60차 Amendment 3(사용자 "선 색 설정하는 거 다 지도 설정 안으로"): 바운더리 선 색·굵기·[기본으로]는 팝오버가 아니라 [지도 설정] 대화상자의
  // '바운더리 선' 구역. 관리자 아닌 사람은 [지도 설정](모양·키)이 없으니 [바운더리 선 설정] = 같은 대화상자의 그 구역만(이 브라우저에서만).
  strokeBtn = document.createElement('button');
  strokeBtn.type = 'button';
  strokeBtn.className = 'btn sm map-stroke-open';
  strokeBtn.textContent = '바운더리 선 설정';
  strokeBtn.addEventListener('click', openStrokeOnly);
  btns.append(typeBtn, pick, input, labelSizeBox(), settingsBtn, strokeBtn);
  const orderRow = orderBox();
  strokeRowEl = strokeBox();
  const centerRow = document.createElement('div');
  centerRow.className = 'map-layer-btns map-center-row';
  centerRow.hidden = true;
  centerRow.append(centerBtn, centerMsg);
  bar.append(btns, orderRow, overviewLinkBox(), linkClassBox, centerRow, adminHint); // 링크 안내 줄(hintRow)은 팝오버 밖 — buildMapShell
  // 닫혀 있어도 안내는 버튼 툴팁으로(받는 중·오류·출처)
  // 리뷰 I3: 링크 받기 오류·[다시 시도]는 팝오버를 안 열어도(터치 기기도) 지도 위 한 줄로 보인다(.link-alert). 보통 안내는 팝오버·툴팁에.
  const tip = (syncHint = () => {
    toolsBtn.title = [linkHint.textContent, adminHint.hidden ? '' : adminHint.textContent].filter(Boolean).join(' · ');
    card?.classList.toggle('link-alert', !!linkHint.textContent && (hintAlert || !linkRetry.hidden));
  });
  for (const n of [linkHint, adminHint, linkRetry]) new MutationObserver(tip).observe(n, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  return bar;
}

// 49차 B: 위에 보일 것 [바운더리] [링크] — 관리자는 이 도시 모두에게 저장, 조사자·[전체]는 이 브라우저에서만(localStorage).
function orderBox() {
  const row = document.createElement('div');
  row.className = 'map-layer-btns map-order-row';
  const group = document.createElement('div');
  group.className = 'map-order';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', '위에 보일 것');
  for (const [top, label] of [['boundary', '바운더리'], ['link', '링크']]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn sm map-layer';
    b.dataset.order = top;
    b.textContent = label;
    b.setAttribute('aria-label', `${label} 위에`); // 레이어 [링크] 버튼과 이름이 겹치지 않게
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => chooseOrder(top));
    orderBtns[top] = b;
    group.append(b);
  }
  orderNote = document.createElement('span');
  orderNote.className = 'map-link-hint map-order-note';
  orderMsg = document.createElement('span');
  orderMsg.className = 'map-link-hint map-order-msg';
  orderMsg.setAttribute('role', 'status');
  row.append(Object.assign(document.createElement('span'), { className: 'map-order-lab', textContent: '위에 보일 것' }), group, orderNote, orderMsg);
  return row;
}

const orderShared = () => isAdmin && lastCityId != null && lastCityId !== ALL;
const orderCity = () => lastCityId ?? ALL;

// 엔진 층 순서·버튼 눌림을 지금 값으로(엔진을 만들 때·도시를 바꿀 때·60초 새로고침마다 — 같은 값이면 그대로)
function syncOrder() {
  const top = mapOrderFor({ shared: orderShared(), city: orderCity(), server: mapOrder, local: localMapOrder(orderCity()) });
  eng?.setOrder?.(top);
  if (card) card.dataset.order = top; // e2e·디버그
  for (const [k, b] of Object.entries(orderBtns)) {
    b.classList.toggle('on', k === top);
    b.setAttribute('aria-pressed', String(k === top));
  }
  if (orderNote) orderNote.textContent = orderShared() ? '이 도시 모두에게 저장' : '이 브라우저에서만';
}

async function chooseOrder(top) {
  orderMsg.textContent = '';
  if (!orderShared()) {
    saveLocalMapOrder(orderCity(), top);
    return syncOrder();
  }
  const city = lastCityId;
  const prev = mapOrder;
  mapOrder = { ...mapOrder, [city]: top }; // 바로 보이게 — 실패하면 되돌린다
  syncOrder();
  try {
    const all = await call('map_order_set', { city_id: city, top }, { key: 'map_order_set' });
    if (all && typeof all === 'object') mapOrder = all;
    orderMsg.textContent = '저장했습니다';
  } catch {
    mapOrder = prev;
    orderMsg.textContent = '저장하지 못했습니다';
  }
  syncOrder();
}

// 58차: 바운더리 선 색 — 범위는 위에 보일 것(49차)과 같다(관리자 = 이 도시 모두, 그 밖 = 이 브라우저).
// 59차: 줄마다(모두 같은 색 · 완료 · 진행중 · 진행예정 · 메인 칸) [상태 색] [색 8개] [직접] — 아래에 [굵기] [기본으로] 하나.
const STROKE_ROWS = [['all', '모두 같은 색'], ['done', '완료'], ['doing', '진행중'], ['planned', '진행예정'], ['main', '메인 칸']];
function strokeBox() {
  const row = document.createElement('div');
  row.className = 'map-layer-btns map-stroke-row';
  const parts = document.createElement('div');
  parts.className = 'map-stroke-parts';
  for (const [part, lab] of STROKE_ROWS) {
    const pre = part === 'all' ? '' : `${lab} `; // 모두 = 58차 이름 그대로('선 색 빨강')
    const line = document.createElement('div');
    line.className = 'map-stroke-part';
    line.dataset.part = part;
    const group = document.createElement('div');
    group.className = 'map-stroke';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', `${lab} 선 색`);
    const ui = { part, sw: [], color: null };
    for (const [color, name] of [[STATUS_STROKE, '상태 색'], ...STROKE_PRESETS]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'map-stroke-sw';
      b.dataset.color = color;
      b.title = `${pre}${name}`;
      b.setAttribute('aria-label', `${pre}선 색 ${name}`);
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => pickStroke(part, color));
      ui.sw.push(b);
      group.append(b);
    }
    const color = (ui.color = document.createElement('input'));
    color.type = 'color';
    color.className = 'map-stroke-custom';
    color.setAttribute('aria-label', `${pre}선 색 직접 고르기`);
    color.addEventListener('change', () => pickStroke(part, color.value.toUpperCase()));
    strokeUi.rows.push(ui);
    line.append(Object.assign(document.createElement('span'), { className: 'map-stroke-lab', textContent: lab }), group, color);
    parts.append(line);
  }
  const width = (strokeUi.width = document.createElement('select'));
  width.className = 'map-stroke-w';
  width.setAttribute('aria-label', '바운더리 선 굵기');
  width.append(new Option('굵기 기본', ''), ...STROKE_WIDTHS.map((w) => new Option(`${w}px`, String(w))));
  width.addEventListener('change', () => chooseStroke({ ...bStroke, width: width.value ? Number(width.value) : null }));
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'btn sm';
  reset.textContent = '기본으로';
  reset.setAttribute('aria-label', '바운더리 선 기본으로');
  reset.addEventListener('click', () => chooseStroke(null));
  strokeUi.note = Object.assign(document.createElement('span'), { className: 'map-link-hint map-stroke-note' });
  strokeUi.msg = Object.assign(document.createElement('span'), { className: 'map-link-hint map-stroke-msg' });
  strokeUi.msg.setAttribute('role', 'status');
  const foot = document.createElement('div');
  foot.className = 'map-stroke-foot';
  foot.append(width, reset, strokeUi.note, strokeUi.msg);
  parts.append(foot);
  row.append(Object.assign(document.createElement('span'), { className: 'map-order-lab', textContent: '바운더리 선 색' }), parts);
  return row;
}
// 'all' = 네 칸 모두 그 색
const pickStroke = (part, c) =>
  chooseStroke({ ...bStroke, ...(part === 'all' ? Object.fromEntries(STROKE_PARTS.map((k) => [k, c])) : { [part]: c }) });

// 지금 값을 정하고(관리자·도시 → 서버 값, 그 밖 → 이 브라우저 → 서버 → 기본) 칸 표시를 맞춘다. 바뀌었으면 true.
function syncStroke() {
  const next = strokeFor({ shared: orderShared(), city: orderCity(), server: mapStroke, local: localStroke(orderCity()) });
  const key = (v) => [...STROKE_PARTS.map((k) => v[k]), v.width ?? ''].join('|');
  const changed = key(next) !== key(bStroke);
  bStroke = next;
  if (card) card.dataset.stroke = key(next); // e2e·디버그 — done|doing|planned|main|width
  if (!strokeUi.width) return changed;
  // 상태 색 동그라미 = 그 칸의 지금 지도 설정 색(모두·메인 = 세 색)
  const tri = (k) => `conic-gradient(${mapStyle[k].done.color} 0 33%, ${mapStyle[k].doing.color} 0 66%, ${mapStyle[k].planned.color} 0)`;
  for (const { part, sw, color } of strokeUi.rows) {
    const vals = part === 'all' ? STROKE_PARTS.map((k) => next[k]) : [next[part]];
    const c = vals.every((v) => v === vals[0]) ? (vals[0] === STATUS_STROKE ? STATUS_STROKE : vals[0].toUpperCase()) : null; // 모두: 다르면 아무것도
    for (const b of sw) {
      b.setAttribute('aria-pressed', String(b.dataset.color === c));
      if (b.dataset.color === STATUS_STROKE) {
        b.style.background = part === 'all' ? tri('alley') : part === 'main' ? tri('main') : mapStyle.alley[part].color;
      } else b.style.background = b.dataset.color;
    }
    color.value = (c && c !== STATUS_STROKE ? c : BOUNDARY_STROKE).toLowerCase(); // 상태 색일 땐 직접 고르기 시작 색 = 남색
  }
  strokeUi.width.value = next.width == null ? '' : String(next.width);
  strokeUi.note.textContent = orderShared() ? '이 도시 모두에게 저장' : '이 브라우저에서만';
  return changed;
}

async function chooseStroke(v) {
  strokeUi.msg.textContent = '';
  const redraw = () => syncStroke() && drawLayer(currentList());
  if (!orderShared()) {
    saveLocalStroke(orderCity(), v); // null = 지우기(관리자 값 또는 기본 상태 색으로)
    return redraw();
  }
  const city = lastCityId;
  const prev = mapStroke;
  const next = { ...mapStroke };
  if (v) next[city] = v;
  else delete next[city];
  mapStroke = next; // 바로 보이게 — 실패하면 되돌린다
  redraw();
  let fail = null;
  try {
    const all = await call('map_stroke_set', { city_id: city, stroke: v }, { key: 'map_stroke_set' });
    if (all && typeof all === 'object') mapStroke = all;
    strokeUi.msg.textContent = '저장했습니다';
  } catch (e) {
    mapStroke = prev;
    strokeUi.msg.textContent = '저장하지 못했습니다';
    fail = e;
  }
  redraw();
  // 60차 Amendment 3: 저장 실패는 줄 글만이 아니라 대화상자로 — 서버가 준 이유(옛 서버면 '모르는 요청' 등)를 그대로 보인다
  if (fail) notice('바운더리 선 색을 저장하지 못했습니다', apiErrorText(fail, { forbidden: '관리자만 이 도시 모두에게 저장할 수 있습니다', bad_request: '값을 다시 확인해 주세요' }), { error: true });
}

// 45차: 관리자 — 지금 보이는 가운데·확대를 이 도시 기본 위치로(서버가 검사·도시 키 하나만 바꾼다)
async function saveCenter() {
  const c = eng?.center();
  const city = lastCityId;
  if (!c || city == null || city === ALL) return;
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  centerBtn.disabled = true;
  centerMsg.textContent = '저장 중…';
  try {
    const all = await call('map_center_set', { city_id: city, center: { lat: r6(c.lat), lon: r6(c.lon), zoom: Math.min(19, Math.max(3, Math.round(c.zoom))) } }, { key: 'map_center_set' });
    if (all && typeof all === 'object') mapCenters = all;
    centerMsg.textContent = '이 도시 기본 위치로 저장했습니다';
  } catch {
    centerMsg.textContent = '기본 위치를 저장하지 못했습니다';
  } finally {
    centerBtn.disabled = false;
  }
}

function setTools(open) {
  card.classList.toggle('map-tools-open', open);
  toolsBtn.setAttribute('aria-expanded', String(open));
  // 45차: 도구줄이 두 줄로 꺾여도(좁은 화면·[일일 현황] 날짜) 팝오버가 그 밑에서 — 버튼을 덮지 않게
  const top = card.querySelector('.map-top');
  if (open) card.querySelector('.map-layers').style.top = `${top.offsetTop + top.offsetHeight + 8}px`;
  // 리뷰 R1-I1: 열린 팝오버 위에 겹쳐 뜨지 않게 — 열리면 안내 줄은 팝오버 안(맨 끝) 흐름으로, 닫히면 지도 카드 위로
  (open ? card.querySelector('.map-layers') : card).append(hintRow);
}

// 관리자만 [지도 설정]·한 줄 안내(Leaflet일 때). [위성]은 구글일 때만.
function updateChrome() {
  if (!card) return;
  settingsBtn.hidden = !isAdmin;
  strokeBtn.hidden = isAdmin; // 관리자는 [지도 설정] 안에
  centerBtn.parentElement.hidden = !isAdmin || lastDash?.city_id === ALL || lastDash?.city_id == null;
  typeBtn.hidden = eng?.name !== 'google';
  let hint = '';
  if (isAdmin && reloadNeeded) hint = '새 키는 페이지를 새로 열면 적용됩니다';
  else if (isAdmin && eng?.name === 'leaflet') {
    if (googleRejected) hint = '구글 지도 키가 거부돼 기본 지도로 보입니다 — [지도 설정]에서 키를 확인해 주세요';
    else if (mapsKey) hint = '구글 지도를 불러오지 못해 기본 지도로 보입니다';
    else hint = '구글 지도 키를 넣으면 위성 지도로 바뀝니다';
  }
  adminHint.textContent = hint;
  adminHint.hidden = !hint;
}

// 범례·이름 색도 지금 스타일로(app.css가 이 변수를 쓴다).
function applyStyleVars() {
  const set = (name, v) => card.style.setProperty(name, v);
  set('--map-done', mapStyle.alley.done.color);
  set('--map-doing', mapStyle.alley.doing.color);
  set('--map-planned', mapStyle.alley.planned.color);
  set('--map-main', mapStyle.main.planned.color);
  set('--map-link-done', mapStyle.link.done.color);
  set('--map-label', mapStyle.label.color);
  syncLabelSize();
}

// 대화상자에서 바꾸는 동안 지도에 바로 보여 준다(저장 전 미리보기 — 닫으면 저장된 값으로 되돌림).
function previewStyle(style) {
  mapStyle = style;
  applyStyleVars();
  drawLayer(currentList());
  drawLinks();
}

// 60차 Amendment 3: 관리자 아닌 사람 — [지도 설정] 대화상자의 '바운더리 선' 구역만(고른 값은 이 브라우저에)
function openStrokeOnly() {
  syncStroke();
  openMapSettings({ stroke: strokeRowEl, strokeOnly: true });
}

function openSettings() {
  stylePreview = true;
  syncLabelSize(); // 열자마자 기본값 크기로(내가 숨김을 골랐어도 미리보기가 보이게)
  drawLabels();
  openMapSettings({
    style: savedStyle,
    mapsKey,
    stroke: strokeRowEl,
    onPreview: previewStyle,
    onClose() {
      stylePreview = false; // 다시 내가 고른 크기
      syncLabelSize();
      drawLabels();
    },
    // 저장된 뒤. 돌려주는 문구는 대화상자 대신 안내 줄에(키 교체가 새로고침을 요구할 때).
    onSaved(style, key) {
      savedStyle = style;
      previewStyle(style);
      if (key === mapsKey) return;
      mapsKey = key;
      // 구글 스크립트는 페이지당 한 번(처음 키) — 한 번이라도 불러왔으면(거부된 뒤 Leaflet으로 돌아온 경우 포함) 새 키로
      // 엔진을 다시 만들어도 옛 키 스크립트를 그대로 쓴다. 그래서 새로고침 안내만.
      if (key && globalThis.google?.maps) {
        reloadNeeded = true;
        updateChrome();
        return;
      }
      googleRejected = false;
      startEngine();
    },
  });
}

// DOM만 만든다(아직 엔진 생성 안 함) — 엔진은 컨테이너가 실제로 문서에 붙어 크기를 가진 뒤 만들어야
// 한다(붙기 전에 만들면 0x0 기준으로 초기화돼 타일 위치가 틀어진다).
function buildMapShell() {
  linkWant = linkPref(); // 61차
  const c = document.createElement('section');
  c.className = 'card map-card';

  canvasEl = document.createElement('div');
  canvasEl.className = 'map-canvas';
  c.append(canvasEl);

  toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'btn map-showall';
  toggleBtn.textContent = '전체 바운더리 보기';
  toggleBtn.setAttribute('aria-pressed', 'false');
  toggleBtn.addEventListener('click', () => setShowAll(!showAll));
  // 41차 패널 도구: [지도 최소화](−) · [지도 최대화](⤢) ↔ 최대화 중엔 [원래 크기](글자 + ⤡)
  fullBtn = document.createElement('button');
  fullBtn.type = 'button';
  fullBtn.className = 'btn map-tool map-full-btn';
  fullBtn.setAttribute('aria-pressed', 'false');
  fullBtn.addEventListener('click', () => setFull(!fullView));
  paintFullBtn();
  const top = document.createElement('div');
  top.className = 'map-top';
  pickBox = document.createElement('div');
  pickBox.className = 'map-pick';
  pickBox.hidden = true;
  const layers = layerBar();
  dailyControls();
  reportControls();
  top.append(dailyBar, dailyBtn, reportBtn, toggleBtn, toolsBtn, fullBtn); // 날짜(◀ 날짜 ▶)는 켰을 때만, [일일 현황] 왼쪽 // [지도 최소화]는 main.js 패널 도구줄(지도가 없거나 실패해도 있게)
  c.append(top, layers, pickBox, hintRow, reportBox, reportTitleEl, reportLegend, reportFrame); // pick 상자·링크 오류 줄은 팝오버 밖(늘 보인다)

  const legend = document.createElement('div');
  legend.className = 'map-legend';
  const items = document.createElement('span'); // 103차: 색 표시는 한 줄 묶음(그날 줄은 그 위) — 범례 폭 = 긴 줄
  items.className = 'map-legend-items';
  legend.append(items);
  items.append(
    legendItem('done', '완료'),
    legendItem('doing', '진행중'),
    legendItem('planned', '진행예정'),
    legendItem('main', '메인도로 칸'),
    legendItem('link-done', '완료 링크'),
    legendItem('day', '그날 끝난 링크'),
  );
  dailyText = document.createElement('span');
  dailyText.className = 'map-legend-daily';
  dailyNote = document.createElement('span');
  dailyNote.className = 'map-legend-norec';
  // 재리뷰 N1: 받기 실패 — 카드 위 한 줄 + [다시 시도](40차: 표 안 아님)
  dailyFail = document.createElement('span');
  dailyFail.className = 'map-legend-norec map-daily-fail';
  dailyFail.hidden = true;
  const again = document.createElement('button');
  again.type = 'button';
  again.className = 'btn sm';
  again.textContent = '다시 시도';
  again.addEventListener('click', () => {
    dailyErr = false;
    syncDailyLegend();
    loadDaily();
  });
  dailyFail.append(document.createTextNode('링크를 못 받았습니다 — '), again);
  legend.prepend(dailyText, dailyNote, dailyFail);
  personLegend = document.createElement('div');
  personLegend.className = 'map-legend-items map-legend-person';
  personLegend.hidden = true;
  legend.append(personLegend);
  c.append(legend);
  followSize(c);
  return c;
}

// 45차(사용자 "지도 높이도 펼쳤을 때 옆에 요소 높이에 맞춰줘"): 패널 높이는 CSS(그리드 늘이기)가 정한다 — 크기가 바뀌면(왼쪽 칸이
// 길어짐·창 크기) 엔진에 알리고, 사람이 안 움직였으면 마지막 자동 맞추기를 다시. ResizeObserver 하나, 120 ms 모아서.
function followSize(c) {
  // 리뷰 m5: 바운더리를 누르기만 한 것은 움직임이 아니다 — 끌기(누른 채 움직임)·휠·키·+− 단추만
  let down = null;
  const inMap = (e) => e.target.closest?.('.map-canvas');
  c.addEventListener('pointerdown', (e) => {
    if (!inMap(e)) return;
    down = [e.clientX, e.clientY];
    if (e.target.closest('.leaflet-control-zoom, .gm-control-active')) userMoved = true;
  }, { passive: true });
  c.addEventListener('pointermove', (e) => {
    if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) userMoved = true;
  }, { passive: true });
  addEventListener('pointerup', () => (down = null), { passive: true });
  c.addEventListener('keydown', (e) => inMap(e) && (userMoved = true), { passive: true });
  c.addEventListener('wheel', (e) => inMap(e) && (e.ctrlKey || e.metaKey) && (userMoved = true), { passive: true }); // 60차: Ctrl 없는 휠은 페이지만 내린다(지도 안 움직임)
  if (typeof ResizeObserver === 'undefined') return;
  let last = '';
  let timer = 0;
  new ResizeObserver(() => {
    const size = `${c.clientWidth}x${c.clientHeight}`;
    if (!c.clientWidth || size === last) return;
    const first = !last;
    last = size;
    if (first) return; // 처음 붙을 때는 render/apply가 맞춘다
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!eng || !c.isConnected || !canvasEl.clientWidth) return;
      eng.resize();
      if (!userMoved && replay && !fullView) replay();
    }, 120);
  }).observe(c);
}

// 9차 지도 전체 보기 → 41차 최대화: 지도를 새로 만들지 않고 같은 카드에 클래스만
// 유지) — 기록을 쌓지 않게 replaceState. 크기가 바뀌면 엔진에 알린다(Leaflet invalidateSize, 구글은 스스로 → idle에서 링크 다시).
// Esc·[원래 크기]로 돌아가고, 포커스는 들어갈 때 [원래 크기]로, 나올 때 [지도 최대화]로.
function paintFullBtn() {
  const label = fullView ? '원래 크기' : '지도 최대화';
  fullBtn.replaceChildren(lineIcon(fullView ? 'M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5l4-4M6.5 9.5l-4 4' : 'M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9'));
  if (fullView) fullBtn.append(document.createTextNode(label));
  fullBtn.setAttribute('aria-label', label);
  fullBtn.title = label;
  fullBtn.setAttribute('aria-pressed', String(fullView));
}

function syncHash(cityId) {
  const want = cityHash(cityId, fullView);
  if (want && location.hash !== want) history.replaceState(null, '', `${location.pathname}${location.search}${want}`);
}

function setFull(on, cityId = lastDash?.city_id, focus = true) {
  const was = fullView;
  fullView = on;
  card.classList.toggle('map-full', on);
  syncPanel();
  if (on && !was) enter(card);
  paintFullBtn();
  syncHash(cityId);
  eng?.resize();
  if (focus && was !== on && card.isConnected) fullBtn.focus({ preventScroll: true });
}

// 45차(속도): 패널·몸 상태는 클래스로(app.css가 :has()로 찾던 것 — 문서가 바뀔 때마다 다시 따지지 않게).
// el = 지금 패널에 붙은 카드(지도 카드 또는 지도 없음 카드).
function syncPanel(el = root) {
  const panel = el?.closest?.('.map-panel');
  panel?.classList.toggle('map-nomap', el !== card);
  panel?.classList.toggle('map-panel-full', fullView && el === card);
  document.body.classList.toggle('map-full-open', fullView && el === card);
}

// 최대화 중 Esc = 원래 크기(대화상자가 열려 있으면 그쪽 Esc가 먼저 — 대화상자 밖에서 누른 Esc만)
globalThis.document?.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !card?.isConnected || document.querySelector('dialog[open]')) return;
  if (card.classList.contains('map-tools-open') && card.clientWidth && card.contains(document.activeElement)) { // 리뷰 M5: 팝오버 안·도구에 포커스일 때만
    setTools(false); // 팝오버 먼저
    toolsBtn.focus({ preventScroll: true });
  } else if (fullView) setFull(false);
});

function onMove() {
  drawLinks();
  drawLabels();
}

// 키가 있으면 구글(못 불러오면·거부되면 Leaflet으로), 없으면 Leaflet. 엔진을 바꿀 때는 캔버스를 새로 만든다.
async function startEngine() {
  if (eng) {
    eng.destroy();
    eng = null;
    bidLayer.clear();
    const fresh = document.createElement('div');
    fresh.className = 'map-canvas';
    canvasEl.replaceWith(fresh);
    canvasEl = fresh;
  }
  let next = null;
  if (mapsKey && !googleRejected) {
    try {
      await loadGoogleMaps(GMAPS_URL, mapsKey);
      if (!googleRejected) next = googleEngine(canvasEl, onMove);
    } catch {}
  }
  if (!next) await loadLeaflet().catch(() => {}); // 36차: 처음 펼칠 때 받는다(못 받으면 아래 실패 카드)
  if (!next && typeof L !== 'undefined') next = leafletEngine(canvasEl, onMove);
  if (!next) {
    if (fullView) setFull(false, undefined, false);
    failCard ??= buildFailCard();
    if (root === card) card.replaceWith(failCard);
    root = failCard;
    syncPanel();
    return;
  }
  eng = next;
  if (root === failCard) {
    failCard.replaceWith(card); // 36차: 앞서 못 불러왔다가 다시 시도해 됐다
    root = card;
    syncPanel();
  }
  updateChrome();
  if (lastDash) apply(lastDash, true);
}

// 구글이 키를 거부하면(리퍼러·결제·API 미사용) 이 전역을 부른다 — 회색 '오류' 지도 대신 Leaflet으로.
globalThis.gm_authFailure = () => {
  googleRejected = true;
  if (eng?.name === 'google') startEngine();
};

async function boot() {
  // 36차: map_settings와 나란히 받기 시작(키가 없으면 곧 쓴다 — 기다림 한 번 줄임). ponytail: 구글 키가 있는 곳도 받는다(예전엔
  // 늘 받았다 — 회귀 아님). 구글만 쓰는 곳이 생기면 map_settings 뒤 키가 없을 때만 받게.
  loadLeaflet().catch(() => {});
  let s = {};
  try {
    s = await call('map_settings', {}, { key: 'map_settings', timeout: 15_000 });
  } catch {} // 못 받으면 기본 모양 + Leaflet
  savedStyle = mapStyle = mergeMapStyle(s.map_style);
  mapCenters = s.map_centers && typeof s.map_centers === 'object' ? s.map_centers : {};
  mapOrder = s.map_order && typeof s.map_order === 'object' ? s.map_order : {};
  mapStroke = s.map_stroke && typeof s.map_stroke === 'object' ? s.map_stroke : {};
  mapsKey = typeof s.maps_api_key === 'string' ? s.maps_api_key : '';
  applyStyleVars();
  await startEngine();
}

function buildFailCard() {
  const c = document.createElement('section');
  c.className = 'card map-card map-fail-card';
  c.append(Object.assign(document.createElement('p'), { className: 'map-fail', textContent: '지도를 불러오지 못했습니다' }));
  return c;
}

// document 리스너는 모듈 로드 시 한 번만 — render() 호출 전에도 걸려 있어야 main.js가 list.js를 먼저
// 그려도(filter:change가 먼저 떠도) 놓치지 않는다.
document.addEventListener('filter:change', (e) => {
  const list = e.detail.list;
  const key = boundsKey(list);
  const changed = key !== filteredKey;
  filteredBoundaries = list;
  filteredKey = key;
  haveFilteredData = true;
  if (changed && showAll) setShowAll(false); // R: 리스트 필터가 바뀌면 자동으로 필터 모드로
  else drawLayer(currentList());
});

document.addEventListener('boundary:focus', (e) => {
  // 36차: 접힌 지도는 움직이지 않고 고른 것만 기억 — 펼치면 drawLayer가 강조한다(리뷰 M1·M5)
  // 보이는지는 캔버스 폭으로 — offsetParent는 전체 보기(position:fixed)에서 늘 null이다(리뷰 R1-I1)
  if (eng && root === card && canvasEl.clientWidth > 0) focusBid(e.detail.bid, e.detail.from === 'map');
  else if (!overview) selectedBid = e.detail.bid;
});

// 46차 fix(I2): 표 행에 올리면(list.js 'boundary:hover', 60 ms 모음) 그 바운더리 테두리만 선택 굵기로 — 옮기기·확대·맨 위로
// 올리기 없음(선 굵기만). 지도가 접혔거나 아직 없거나 [전체]면 아무것도 안 한다. 고른 것(selectedBid)은 건드리지 않는다.
let hoverBid = null;
document.addEventListener('boundary:hover', (e) => {
  const prev = hoverBid;
  hoverBid = null;
  if (prev && prev !== selectedBid && bidLayer.has(prev)) restyleRings(bidLayer.get(prev), false);
  const bid = e.detail.bid;
  if (!bid || overview || !eng || root !== card || !(canvasEl?.clientWidth > 0) || bid === selectedBid) return;
  const entry = bidLayer.get(bid);
  if (!entry) return;
  hoverBid = bid;
  restyleRings(entry, true);
});

/** target(빈 컨테이너)에 지도 카드를 그린다(또는 재배치한다). main.js가 60초 폴링마다 다시 부른다. */
export function render(target, dash) {
  // 6차 D·7차: 시트로 만든 도시에 폴리곤이 하나도 없으면 빈 지도 대신 안내 문구(지도 인스턴스·root/card는 그대로 두고
  // 매번 새 안내 카드만 붙인다 — isAdmin·lastDash·boot보다 먼저). [바운더리·링크 넣기]로 하나라도 들어오면 지도.
  const unmapped = dash.boundaries.filter((b) => !b.polygon?.length).length;
  if (dash.sheet_only && unmapped === dash.boundaries.length) {
    if (fullView) setFull(false, dash.city_id, false); // 지도 없는 도시 — 현황으로
    const c = buildFailCard();
    c.firstChild.textContent = '지도 없음(시트에서 가져온 도시)';
    target.replaceChildren(c);
    syncPanel(c);
    return;
  }
  isAdmin = !!dash.me?.is_admin;
  if (!root) root = card = buildMapShell();
  if (userName !== (dash.me?.name ?? null)) {
    userName = dash.me?.name ?? null; // 다른 사람으로 로그인 — 그 사람이 고른 이름 크기
    dailyOn = dailyPref(userName); // 45차: [일일 현황] 켬/끔도 사람마다(날짜는 늘 오늘부터)
    dailyDay = null;
    syncLabelSize();
    drawLabels();
  }
  target.replaceChildren(root); // 기존 카드를 그대로 옮긴다 — 지도 재생성 아님
  syncPanel();
  if (!booted && root === card && parseHash(location.hash).map) setFull(true, dash.city_id, false); // 새로고침해도 최대화(엔진은 큰 크기로 시작)
  else if (fullView) syncHash(dash.city_id); // 도시를 바꿨으면 그 도시 해시에도 &view=map
  // 102차(사용자 11-16 「지도에 없는 바운더리 5개 이 멘트는 뭐야? 빼줘」): 폴리곤 없는 바운더리(메인 링크 묶음 등)는 안내 없이 안 그린다.
  lastDash = dash;
  if (!booted) {
    booted = true;
    boot(); // 카드가 문서에 붙은 뒤에만 엔진 생성(위 주석) — 준비되면 lastDash로 apply
    return;
  }
  if (!eng && root === failCard && !retrying) {
    // 36차: 못 불러온 지도는 다음 render(다시 펼치기·60초 새로고침)에 다시 시도 — 예전엔 새로고침 전까지 실패 문구 그대로
    retrying = true;
    startEngine().finally(() => (retrying = false));
    return;
  }
  updateChrome();
  if (!eng) return; // 아직 준비 중(또는 지도 실패) — 준비되면 lastDash로
  // 41차(속도): 지도가 위 칸(첫 화면)으로 오며 도시 바꾸기마다 바운더리·맞추기·타일이 표보다 먼저 그려졌다
  const seq = ++applySeq;
  requestAnimationFrame(() => idle(() => {
    if (seq !== applySeq || !eng) return;
    eng.resize();
    eng.closeTip?.(); // 60초 새로고침·도시 전환 — 열려 있던 구글 정보창은 옛 값이라 닫는다
    const refit = needFit; // 리뷰 I1: 접힌 채 만들어진 엔진 — 이제 보이니 범위를 다시 맞춘다
    needFit = false;
    apply(lastDash, refit);
  }));
}
let applySeq = 0;
// 표를 그린 뒤 한가할 때(늦어도 200 ms 안) — requestIdleCallback이 없는 브라우저(사파리)는 바로 다음 작업으로
const idle = (fn) => (globalThis.requestIdleCallback ? requestIdleCallback(fn, { timeout: 200 }) : setTimeout(fn, 0));

// fresh = 엔진을 막 만들었다(첫 표시·엔진 교체) — 범위를 맞추고, 같은 도시면 받아 둔 링크를 그대로 다시 그린다.
function apply(dash, fresh) {
  overview = dash.city_id === ALL;
  card.classList.toggle('map-overview', overview); // 링크·[전체 바운더리 보기] 숨김(app.css)
  allBoundaries = dash.boundaries;
  syncPersonColors();
  const cityChanged = dash.city_id !== lastCityId;
  if (cityChanged) ovMainK = null;
  // [전체]엔 도시별 값이 없다 — [링크 보기]로 받은 그 도시 값(없으면 기본). 60초 새로고침이 사람이 고친 RK 체크를 되돌리지 않게.
  const nextK = overview ? (ovMainK ?? [1, 2, 3]) : dash.main_road_k?.length ? dash.main_road_k : [1, 2, 3];
  const kChanged = nextK.join() !== mainK.join();
  mainK = nextK;
  if (cityChanged) {
    lastCityId = dash.city_id;
    showAll = false;
    selectedBid = null;
    pickBox.hidden = true;
    toggleBtn.classList.remove('on');
    toggleBtn.setAttribute('aria-pressed', 'false');
    // R27 §7: 다른 도시로 가면 전 도시 링크를 그대로 두지 않는다 — 메모리에서 지우고(한 도시만) 이 도시 것을 불러온다.
    nextLinkSeq(); // 리뷰 M4: 앞 도시 불러오기·worker를 끝낸다([전체]로 갈 때도 — 거긴 [링크 보기]를 눌러야 받는다)
    dropOverviewLinks(); // 29차: [전체]를 떠나면 '전체 도시'도 놓는다(메모리의 최근 도시 memLinks만 남는다)
    setHint('');
    linkRetry.hidden = true;
    buildLinkClasses();
    if (show.link) setLayer('link', false);
    else drawLinks(); // 꺼져 있어도 남아 있던 레이어가 있으면(이전 city의) 비운다
  } else if (kChanged && linkData) {
    linkClasses = defaultLinkClasses(new Set(linkData.roadK), mainK);
    buildLinkClasses();
  }
  // [전체]엔 리스트(filter:change)가 없다 — 앞서 본 도시 리스트가 남긴 haveFilteredData와 상관없이 늘 새 값으로
  syncOrder(); // 49차: 도시마다·엔진을 새로 만들었을 때
  syncStroke(); // 58차: 도시마다 — 바로 밑 drawLayer가 새 값으로 그린다
  if (!haveFilteredData || cityChanged || overview) filteredBoundaries = dash.boundaries;
  if (overview) syncOvCities(dash.cities ?? []);

  syncDailyUi();
  drawLayer(currentList());
  if (overview && !pickBox.hidden) {
    // 새로고침 — 고른 바운더리의 새 상태·연장으로 다시 쓰고, 없어졌으면 닫는다
    const picked = bidLayer.get(selectedBid);
    if (picked) pick(picked.b);
    else pickBox.hidden = true;
  }
  if (fresh || cityChanged) placeView();
  // fitTo 뒤 — 받은 링크를 이 도시 범위에 그린다. 61차: [링크]가 꺼져 있으면(기본) 받지 않는다 — 켤 때 받는다([일일 현황]은 그날 링크가 필요해 받는다)
  if (cityChanged && dash.city_id != null && !overview && (linkWant || daily())) autoLoadLinks(dash.city_id);
  else drawLinks(); // 상태가 바뀌었으면 완료 링크 색도 같이(완료 집합이 같으면 refreshDoneMask가 다시 안 센다)
  loadDaily(); // 45차: 켜져 있을 때만(도시|날짜마다 한 번)
}
