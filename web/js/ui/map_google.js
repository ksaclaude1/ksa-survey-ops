// 지도 엔진(Google Maps JavaScript API) — settings 'maps_api_key'가 있을 때. map_leaflet.js와 같은 함수 모양이라
// map.js는 어느 엔진인지 모르고 그린다. 기본 = hybrid(위성 + 이름), setType으로 roadmap.
// 구글 폴리곤 테두리는 점선을 못 그린다 — 진행예정 골목길 점선(Leaflet)은 여기선 실선.
// 클릭 겹침: zIndex 메인 칸 1 < 골목 2 < 고른 골목 3(style.z) — 메인 칸이 그 안 골목길 클릭을 가로채지 않는다.
// 링크(8차): OverlayView 하나의 캔버스(이벤트 안 받음). 49차 setOrder: 'boundary'(기본) = mapPane(타일 위·폴리곤 밑),
// 'link' = markerLayer 맨 앞(폴리곤 채움 위, 이름 밑). ponytail: 구글 층 순서는 e2e로 못 본다(키 없음) — 문서 기준 mapPane < overlayLayer.
import { mercX, mercY } from '../lib/linkdraw.js';

let loading = null;

// 82차 fix: 말풍선 = map.js tooltipText의 HTML(값은 이스케이프됨 — 78차 두 줄 <span class="tip-main">·<span class="tip-dates">).
// 예전엔 textContent로 넣어 태그가 글자로 보였다. Leaflet(bindTooltip)과 같은 bnd-tip 모양.
function tipNode(html) {
  const div = document.createElement('div');
  div.className = 'gmap-tip bnd-tip';
  div.innerHTML = html;
  return div;
}

/** 스크립트를 한 번만 넣는다(키는 처음 것 — 페이지를 새로 열어야 다른 키). 20초 안에 준비 안 되면 실패. */
export function loadGoogleMaps(src, key) {
  if (globalThis.google?.maps?.Map) return Promise.resolve();
  loading ??= new Promise((ok, fail) => {
    const s = document.createElement('script');
    const timer = setTimeout(() => fail(new Error('gmaps_timeout')), 20_000);
    // loading=async: 콜백 뒤에도 클래스는 importLibrary로 받아야 확실하다(구글 문서의 약속).
    globalThis.__ksaGmapsReady = () =>
      Promise.all([google.maps.importLibrary('maps'), google.maps.importLibrary('core')]).then(() => {
        clearTimeout(timer);
        ok();
      }, fail);
    s.src = `${src}?key=${encodeURIComponent(key)}&v=weekly&loading=async&callback=__ksaGmapsReady`;
    s.async = true;
    s.onerror = () => {
      clearTimeout(timer);
      fail(new Error('gmaps_load'));
    };
    document.head.append(s);
  }).catch((e) => {
    loading = null; // 다음 시도(새 키·회선 복구)에서 다시
    throw e;
  });
  return loading;
}

const polyOpts = (s) => ({ strokeColor: s.stroke ?? s.color, strokeWeight: s.width, strokeOpacity: 1, fillColor: s.color, fillOpacity: s.fill, zIndex: s.z });
// 9차: 위성 사진 + 구글 자체 도로선(hybrid) 위에선 선이 도로선에 묻혀 보여 링크 밑에 흰 테두리(casing)를 깐다(map.js paintLinks).
// 58차(사용자 "바운더리 선 바깥쪽에 하얀선으로 한번 더 둘러 쌓여 있어. 그것도 빼야 돼"): 바운더리 흰 테두리 폴리곤은 없앴다 —
// 바운더리 선은 [레이어·설정] 바운더리 선 색 하나뿐.
export const CASING = { color: '#ffffff', opacity: 0.9, extra: 3 };
const pt = ([lat, lng]) => ({ lat, lng });

export function googleEngine(canvasEl, onMove) {
  const g = google.maps;
  const map = new g.Map(canvasEl, {
    center: { lat: 24.7, lng: 46.7 },
    zoom: 10,
    mapTypeId: 'hybrid',
    mapTypeControl: false, // 위성/지도는 우리 버튼(map.js)
    streetViewControl: false,
    fullscreenControl: false,
    clickableIcons: false,
    gestureHandling: 'cooperative', // 60차 Amendment 1: Ctrl(⌘) + 휠로만 확대(그냥 휠은 페이지), 휴대폰은 두 손가락 — 안내는 구글이 띄운다
    tilt: 0, // 고줌 45° 항공사진이면 링크 캔버스(평면 메르카토르)가 어긋난다
  });
  const info = new g.InfoWindow({ disableAutoPan: true }); // 자동 이동 = idle = 링크 다시 그리기 — 끈다
  const shapes = { bnd: [] };
  const mapClick = map.addListener('click', () => info.close());

  // 이름: OverlayView 하나에 div를 모아 둔다(이름마다 오버레이를 만들면 수백 개가 느려짐). 누를 수 없음(app.css .bnd-label).
  class Labels extends g.OverlayView {
    constructor() {
      super();
      this.box = document.createElement('div');
      this.items = [];
    }
    onAdd() {
      this.getPanes().markerLayer.append(this.box); // 폴리곤 위(overlayLayer는 폴리곤과 같은 층 — 채움에 가려짐), 이벤트 안 받음
    }
    onRemove() {
      this.box.remove();
    }
    place(it) {
      const p = this.getProjection()?.fromLatLngToDivPixel(new g.LatLng(it.ll[0], it.ll[1]));
      if (!p) return;
      it.el.style.left = `${p.x}px`;
      it.el.style.top = `${p.y}px`;
    }
    draw() {
      for (const it of this.items) this.place(it);
    }
    add(ll, text, main) {
      const el = document.createElement('div');
      el.className = `bnd-label gmap-label${main ? ' bnd-label-main' : ''}`;
      el.append(Object.assign(document.createElement('span'), { textContent: text }));
      this.box.append(el);
      const it = { ll, el };
      this.items.push(it);
      this.place(it);
    }
    clear() {
      this.box.replaceChildren();
      this.items = [];
    }
  }
  const labels = new Labels();
  labels.setMap(map);

  // 링크 캔버스: 화면(지도 div) 크기, 기준 = 그릴 때 화면 가운데(+ 세계 폭 — 날짜변경선·아주 먼 축척에서도 맞게).
  // 구글은 draw()를 이동 중에도 부른다 — 배율·크기가 같으면 다시 그리지 않고 기준점 div 픽셀로 위치만 옮긴다
  // (div 원점이 리셋돼도 맞음). 다시 그리기는 확대·크기 변화·drawLinks(force)일 때만.
  class Links extends g.OverlayView {
    constructor() {
      super();
      this.cv = Object.assign(document.createElement('canvas'), { className: 'map-links' });
      Object.assign(this.cv.style, { position: 'absolute', pointerEvents: 'none' });
      this.paint = null;
      this.top = 'boundary';
    }
    onAdd() {
      this.place();
    }
    place() {
      const panes = this.getPanes();
      if (!panes) return; // 아직 안 붙음 — onAdd가 다시
      if (this.top === 'link') panes.markerLayer.prepend(this.cv); // 이름 상자보다 앞 = 밑
      else panes.mapPane.append(this.cv);
    }
    onRemove() {
      this.cv.remove();
    }
    draw(force) {
      const { cv } = this;
      const proj = this.getProjection();
      const w = canvasEl.clientWidth;
      const h = canvasEl.clientHeight;
      const dpr = globalThis.devicePixelRatio || 1;
      const z = map.getZoom();
      const place = (ll) => {
        const p = proj.fromLatLngToDivPixel(ll);
        cv.style.left = `${p.x - w / 2}px`;
        cv.style.top = `${p.y - h / 2}px`;
      };
      if (!force && proj && this.anchor && z === this.z && cv.width === Math.round(w * dpr) && cv.height === Math.round(h * dpr)) return place(this.anchor);
      this.anchor = null;
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
        cv.style.width = `${w}px`;
        cv.style.height = `${h}px`;
      }
      const ctx = cv.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const c = map.getCenter();
      if (!proj || !c || !this.paint) return;
      const W = proj.getWorldWidth();
      place(c);
      this.paint(ctx, { kx: W, ky: W, ox: mercX(c.lng()) * W - w / 2, oy: mercY(c.lat()) * W - h / 2 });
      this.anchor = c;
      this.z = z;
    }
  }
  const links = new Links();
  links.setMap(map);
  const idle = map.addListener('idle', onMove);

  return {
    name: 'google',
    casing: true, // map.js paintLinks: 링크도 흰 테두리 먼저
    clear(kind) {
      if (kind === 'label') return labels.clear();
      for (const s of shapes[kind]) s.setMap(null);
      shapes[kind] = [];
    },
    polygon(latlngs, style, tooltip, onClick) {
      const paths = latlngs.map(pt);
      const poly = new g.Polygon({ map, paths, clickable: true, ...polyOpts(style) });
      poly.addListener('click', (e) => {
        info.setContent(tipNode(tooltip));
        info.setPosition(e?.latLng ?? pt(latlngs[0]));
        info.open({ map });
        onClick();
      });
      shapes.bnd.push(poly);
      return { setStyle: (s) => poly.setOptions(polyOpts(s)), front: () => {} }; // 앞뒤는 style.z
    },
    // 63차: 메인 링크 묶음(폴리곤 없음) — 갈래마다 Polyline, 한 핸들로 묶는다(setStyle은 전부).
    lines(paths, style, tooltip, onClick) {
      const opts = (s) => ({ strokeColor: s.stroke ?? s.color, strokeWeight: s.width, strokeOpacity: 0.9, zIndex: s.z });
      const lines = paths.map((path) => {
        const line = new g.Polyline({ map, path: path.map(pt), clickable: true, ...opts(style) });
        line.addListener('click', (e) => {
          info.setContent(tipNode(tooltip));
          info.setPosition(e?.latLng ?? pt(path[0]));
          info.open({ map });
          onClick();
        });
        shapes.bnd.push(line);
        return line;
      });
      return { setStyle: (s) => lines.forEach((l) => l.setOptions(opts(s))), front: () => {} };
    },
    drawLinks(fn) {
      links.paint = fn;
      links.draw(true);
      return links.cv;
    },
    label: (ll, text, main) => labels.add(ll, text, main),
    setOrder(top) {
      links.top = top === 'link' ? 'link' : 'boundary';
      links.place();
    },
    view() {
      const b = map.getBounds();
      if (!b) return null; // 첫 idle 전
      const sw = b.getSouthWest();
      const ne = b.getNorthEast();
      return [sw.lng(), sw.lat(), ne.lng(), ne.lat()];
    },
    zoom: () => map.getZoom(),
    fit(latlngs, pad) {
      const b = new g.LatLngBounds();
      for (const ll of latlngs) b.extend(pt(ll));
      map.fitBounds(b, pad); // 60차: 숫자 또는 {top, right, bottom, left} — 구글도 둘 다 받는다
    },
    setView(ll, z) { // 45차: 바운더리 없는 도시 — 그 도시 가운데
      map.setCenter(pt(ll));
      map.setZoom(z);
    },
    center() {
      const c = map.getCenter();
      return c ? { lat: c.lat(), lon: c.lng(), zoom: map.getZoom() } : null;
    },
    resize: () => {}, // 구글 지도는 컨테이너 크기 변화를 스스로 따라간다
    closeTip: () => info.close(),
    setType: (t) => map.setMapTypeId(t),
    destroy() {
      this.clear('bnd');
      labels.setMap(null);
      links.setMap(null);
      info.close();
      idle.remove();
      mapClick.remove();
      g.event.clearInstanceListeners(map);
    },
  };
}
