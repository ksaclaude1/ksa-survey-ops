// 지도 엔진(Leaflet + OSM 타일) — 구글 키가 없을 때(또는 구글을 못 불러왔을 때). map.js가 상태·데이터·이벤트를 들고
// 이 모듈엔 그리기만 시킨다(map_google.js와 같은 함수 모양). Leaflet은 전역 window.L — 36차: index.html에서 빼고
// 지도를 처음 펼칠 때(또는 배분 미리보기) loadLeaflet()이 넣는다. 접힌 채로 쓰는 조사자는 Leaflet·타일을 안 받는다.
// style: {color, width, fill?, opacity?, dash?, cls} — map.js styleFor가 만든다. 좌표는 [lat, lon].
// 링크(8차)는 캔버스 한 장(drawLinks) — 링크 pane, 누를 수 없음(폴리곤이 클릭을 받는다). 49차: 높이는 setOrder —
// 'boundary'(기본) = 350(타일 200 위·폴리곤 overlayPane 400 밑 — 바운더리 채움이 링크를 덮는다), 'link' = 450(폴리곤 위).
// 이름(markerPane 600)·툴팁(650)은 늘 둘 위. 링크는 어느 쪽이든 마우스를 안 받으므로(캔버스 pointer-events none) 바운더리 클릭·
// 툴팁은 두 경우 모두 그대로 — 링크에는 원래 hover가 없다.
export const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const TILE_ATTR = '&copy; OpenStreetMap';

import { xfFrom } from '../lib/linkdraw.js';

// 36차: Leaflet 1.9.4를 같은 출처(web/vendor/leaflet, 원본 그대로 — SRI가 고정 확인)에서. CDN(jsdelivr)에서 늦게 받으면
// 연결이 멈춰 지도가 안 뜨는 일이 e2e에서 약 10번에 1번 있었다(페이지 머리에서 받을 땐 없던 일). 같은 출처는 그런 멈춤이 없고
// DNS·TLS 연결도 하나 덜 든다. 이미지(layers·marker)는 안 쓰는 컨트롤용이라 넣지 않았다.
const VENDOR = new URL('../../vendor/leaflet/', import.meta.url);
let leafletLoading = null;
let cssTag = null; // 한 번 넣으면 그대로 둔다(늦게 온 스크립트도 모양이 있게)
let jsTag = null; // 받는 중이거나 받은 스크립트 — 받는 중엔 두 번째를 넣지 않는다(Leaflet이 두 번 돌지 않게). 실패하면 비운다.

function ensureCss() {
  if (cssTag?.isConnected) return;
  cssTag = Object.assign(document.createElement('link'), { rel: 'stylesheet',
    integrity: 'sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H', href: new URL('leaflet.css', VENDOR).href });
  { const t = cssTag; t.addEventListener?.('error', () => t.remove()); } // CSS 요청이 실패하면 빼서 다음 호출이 다시 넣게
  document.head.append(cssTag);
}

/** Leaflet CSS·JS를 한 번만 넣는다. 15초 안에 안 오면 이번 약속만 실패(태그는 그대로 — 늦게 오면 다음 호출이 그것을 쓴다).
 * 스크립트가 오류면 태그를 빼고 실패 — 다음 호출(다시 펼치기·60초 새로고침)이 새로 넣는다. */
export function loadLeaflet() {
  ensureCss();
  if (typeof L !== 'undefined') return Promise.resolve();
  leafletLoading ??= new Promise((ok, fail) => {
    if (!jsTag?.isConnected) {
      const tag = Object.assign(document.createElement('script'), {
        integrity: 'sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH', src: new URL('leaflet.js', VENDOR).href });
      const drop = () => {
        tag.remove();
        if (jsTag === tag) jsTag = null;
      };
      tag.addEventListener('error', drop);
      tag.addEventListener('load', () => typeof L === 'undefined' && drop());
      jsTag = tag;
      document.head.append(tag);
    }
    const tag = jsTag;
    const timer = setTimeout(() => fail(new Error('leaflet_timeout')), 15_000);
    const settle = () => {
      clearTimeout(timer);
      if (typeof L !== 'undefined') ok();
      else fail(new Error('leaflet_load'));
    };
    tag.addEventListener('load', settle, { once: true });
    tag.addEventListener('error', settle, { once: true });
  }).finally(() => (leafletLoading = null)); // 끝나면 비운다 — 다음 호출은 L·태그 상태를 다시 본다
  return leafletLoading;
}

const polyOpts = (s) => ({ color: s.stroke ?? s.color, weight: s.width, fillColor: s.color, fillOpacity: s.fill, dashArray: s.dash ?? null, className: s.cls });

// 60차 Amendment 1(사용자 "지도 확대 축소는 콘트롤키 + 휠로"): 휠만 굴리면 페이지(서랍)가 내려가고 지도는 그대로, Ctrl(맥 ⌘)을 누른 채면
// Leaflet 휠 확대(부드러운 애니메이션 그대로). 손으로 두 손가락 벌리기·+− 단추는 그대로. Ctrl 없이 지도 위에서 굴리면 안내 한 줄(1.2초 뒤 사라짐).
// Leaflet 휠 처리기의 _onWheelScroll을 감싼다(켜기 전에 — addHooks가 이 자리의 함수를 건다). ponytail: Leaflet 1.9 내부 이름 — 판을 올리면 확인.
function ctrlWheel(map, box) {
  const h = map.scrollWheelZoom;
  const zoomWheel = h._onWheelScroll;
  const hint = document.createElement('div');
  hint.className = 'map-wheel-hint';
  hint.setAttribute('aria-hidden', 'true');
  hint.textContent = 'Ctrl + 휠로 확대·축소';
  box.append(hint);
  let timer = 0;
  h._onWheelScroll = function (e) {
    if (e.ctrlKey || e.metaKey) {
      hint.classList.remove('on');
      return zoomWheel.call(this, e);
    }
    hint.classList.add('on'); // 굴리는 동안 켜 두고(틱마다 다시 나타나지 않게) 멈춘 뒤 1.2초에 사라진다
    clearTimeout(timer);
    timer = setTimeout(() => hint.classList.remove('on'), 1200);
  };
  h.enable();
}

export function leafletEngine(canvasEl, onMove) {
  const map = L.map(canvasEl, { scrollWheelZoom: false });
  canvasEl.__lmap = map; // e2e·디버그 핸들(링크 캔버스 정렬 검사)
  ctrlWheel(map, canvasEl); // 60차 Amendment 1
  map.zoomControl.setPosition('bottomright'); // 41차: + − 는 오른쪽 아래(위는 패널 도구, 왼쪽 아래는 범례)
  L.tileLayer(TILE_URL, { attribution: TILE_ATTR, maxZoom: 19 }).addTo(map);
  map.setView([24.7, 46.7], 10); // 첫 타일이 보이도록(실제 범위는 바로 이어지는 fit이 맞춘다)
  const groups = { bnd: L.layerGroup().addTo(map), label: L.layerGroup().addTo(map) };
  const pane = map.createPane('ksaLinks');
  pane.style.zIndex = 350;
  pane.style.pointerEvents = 'none';
  const cv = document.createElement('canvas');
  cv.className = 'map-links leaflet-zoom-hide'; // 확대 애니메이션 동안은 숨김 — 끝나면(moveend) 새 배율로 다시
  cv.style.pointerEvents = 'none';
  pane.append(cv);
  let paint = null;
  let pendingFit = null; // 확대 애니메이션 뒤에 맞출 마지막 목표 [latlngs, pad]
  // 리뷰 M1: 애니메이션 중에 또 오면 마지막 목표만 남기고, zoomend에서 같은 검사(fit)를 다시 거친다 — 앞 목표가 새 애니메이션을
  // 열어도 마지막 목표가 버려지지 않게.
  // 60차: pad = 숫자(사방 같게) 또는 {top, right, bottom, left}(떠 있는 패널을 피해서 — map.js fitTo)
  const padOpts = (pad) => (typeof pad === 'number' ? { padding: [pad, pad] } : { paddingTopLeft: [pad.left, pad.top], paddingBottomRight: [pad.right, pad.bottom] });
  function fit(latlngs, pad) {
    if (!map._animatingZoom) return map.fitBounds(latlngs, padOpts(pad)); // ponytail: Leaflet 1.x 내부 표시 — 판을 올리면 확인
    const waiting = pendingFit;
    pendingFit = [latlngs, pad];
    if (waiting) return;
    map.once('zoomend', () => {
      const next = pendingFit;
      pendingFit = null;
      fit(...next);
    });
  }
  // 캔버스를 화면(컨테이너) 크기·위치에 맞추고 paint(ctx, xf)로 다시 그린다. 픽셀 밀도(devicePixelRatio)만큼 촘촘히.
  function redraw() {
    const { x: w, y: h } = map.getSize();
    const dpr = globalThis.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
    }
    L.DomUtil.setPosition(cv, map.containerPointToLayerPoint([0, 0]));
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!paint || !w || !h) return cv;
    const a = map.containerPointToLatLng([0, 0]);
    const b = map.containerPointToLatLng([w, h]);
    paint(ctx, xfFrom({ lon: a.lng, lat: a.lat, x: 0, y: 0 }, { lon: b.lng, lat: b.lat, x: w, y: h }));
    return cv;
  }
  map.on('moveend', onMove);
  map.on('resize', redraw);
  return {
    name: 'leaflet',
    clear: (kind) => groups[kind].clearLayers(),
    // 링마다 직접 툴팁 — 어느 파트를 눌러도 바운더리 전체 정보가 뜬다.
    polygon(latlngs, style, tooltip, onClick) {
      const layer = L.polygon(latlngs, polyOpts(style)).addTo(groups.bnd);
      layer.bindTooltip(tooltip, { sticky: true, className: 'bnd-tip' });
      layer.on('click', () => {
        layer.openTooltip();
        onClick();
      });
      return { setStyle: (s) => layer.setStyle(polyOpts(s)), front: () => layer.bringToFront() };
    },
    // 63차: 메인 링크 묶음(폴리곤 없음) — 그 링크들을 굵은 선 하나(여러 갈래)로. 툴팁·클릭은 폴리곤과 같다. paths = [[[lat, lon], …], …]
    lines(paths, style, tooltip, onClick) {
      const opts = (s) => ({ color: s.stroke ?? s.color, weight: s.width, opacity: 0.9, className: s.cls, lineCap: 'round', lineJoin: 'round' });
      const layer = L.polyline(paths, opts(style)).addTo(groups.bnd);
      layer.bindTooltip(tooltip, { sticky: true, className: 'bnd-tip' });
      layer.on('click', () => {
        layer.openTooltip();
        onClick();
      });
      return { setStyle: (s) => layer.setStyle(opts(s)), front: () => layer.bringToFront() };
    },
    // 링크 캔버스: paint(ctx, xf)를 기억했다가 지금 화면에 그린다(null = 비움). 캔버스를 돌려준다.
    drawLinks(fn) {
      paint = fn;
      return redraw();
    },
    // 누를 수 없게(interactive:false) — 클릭은 밑 폴리곤으로 간다.
    label(latlng, text, main) {
      const html = document.createElement('span');
      html.textContent = text;
      L.marker(latlng, {
        icon: L.divIcon({ className: `bnd-label${main ? ' bnd-label-main' : ''}`, html, iconSize: null }),
        interactive: false,
        keyboard: false,
      }).addTo(groups.label);
    },
    view() {
      const b = map.getBounds();
      return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
    },
    zoom: () => map.getZoom(),
    // 29차: 확대 애니메이션 중엔 Leaflet이 새 setView를 조용히 버린다(_tryAnimatedZoom: _animatingZoom이면 '움직였다'고 끝냄) —
    // [전체] 맞추기 애니메이션 중 도시 탭을 누르면 지도가 [전체] 화면에 남아 그 도시 링크가 화면 밖이었다. 끝난 뒤(zoomend) 맞춘다.
    fit,
    // 45차: 바운더리 없는 도시 — 그 도시 가운데. 확대 애니메이션 중이면(fit과 같은 이유) 끝난 뒤
    setView(ll, z) {
      if (map._animatingZoom) map.once('zoomend', () => map.setView(ll, z, { animate: false }));
      else map.setView(ll, z, { animate: false });
    },
    center() {
      const c = map.getCenter();
      return { lat: c.lat, lon: c.lng, zoom: map.getZoom() };
    },
    setOrder: (top) => (pane.style.zIndex = top === 'link' ? 450 : 350), // 49차
    resize: () => map.invalidateSize(),
    destroy: () => map.remove(),
  };
}
