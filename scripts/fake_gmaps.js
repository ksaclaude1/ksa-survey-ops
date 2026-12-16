// 개발·e2e 전용 가짜 Google Maps JavaScript API(dev_server가 /__fake_gmaps.js로 서빙 — config.js GMAPS_URL을 바꿔서).
// map_google.js가 쓰는 것만: Map·Polygon·Polyline·LatLng·LatLngBounds·OverlayView·InfoWindow·event. 타일은 없다.
// 그린 것은 window.__gm {map, polygons, polylines, info}에 모아 e2e가 옵션(색·굵기)을 본다. key=reject면 진짜처럼
// 준비 뒤 gm_authFailure를 부른다(키 거부 → Leaflet 되돌림 e2e).
(() => {
  const src = new URL(document.currentScript.src);
  const state = (window.__gm = { map: null, polygons: new Set(), polylines: new Set(), info: null });
  const handlers = new WeakMap();
  const event = {
    addListener(obj, name, fn) {
      if (!handlers.has(obj)) handlers.set(obj, {});
      const h = handlers.get(obj);
      (h[name] ??= []).push(fn);
      return { remove: () => (h[name] = h[name].filter((f) => f !== fn)) };
    },
    trigger(obj, name, arg) {
      for (const fn of handlers.get(obj)?.[name] ?? []) fn(arg);
    },
    clearInstanceListeners: (obj) => handlers.delete(obj),
  };
  class MVCObject {
    addListener(name, fn) {
      return event.addListener(this, name, fn);
    }
  }
  class LatLng {
    constructor(lat, lng) {
      if (typeof lat === 'object') ({ lat, lng } = lat);
      this.a = lat;
      this.o = lng;
    }
    lat() { return this.a; }
    lng() { return this.o; }
  }
  class LatLngBounds {
    constructor() {
      Object.assign(this, { s: Infinity, w: Infinity, n: -Infinity, e: -Infinity });
    }
    extend(p) {
      const ll = p instanceof LatLng ? p : new LatLng(p);
      this.s = Math.min(this.s, ll.lat()); this.n = Math.max(this.n, ll.lat());
      this.w = Math.min(this.w, ll.lng()); this.e = Math.max(this.e, ll.lng());
      return this;
    }
    getSouthWest() { return new LatLng(this.s, this.w); }
    getNorthEast() { return new LatLng(this.n, this.e); }
  }
  class Map extends MVCObject {
    constructor(div, opts) {
      super();
      Object.assign(this, { div, opts, mapTypeId: opts.mapTypeId, zoom: opts.zoom, bounds: null, overlays: new Set() });
      this.pane = document.createElement('div');
      this.pane.className = 'fake-gmap-pane';
      div.append(this.pane);
      state.map = this;
    }
    getBounds() { return this.bounds; }
    getCenter() { return this.bounds && new LatLng((this.bounds.s + this.bounds.n) / 2, (this.bounds.w + this.bounds.e) / 2); }
    getZoom() { return this.zoom; }
    // 진짜처럼 맞춘 범위보다 넉넉하게(가장자리 링크도 화면 안)
    fitBounds(b) {
      const dy = (b.n - b.s) / 2 || 0.01;
      const dx = (b.e - b.w) / 2 || 0.01;
      this.bounds = new LatLngBounds().extend({ lat: b.s - dy, lng: b.w - dx }).extend({ lat: b.n + dy, lng: b.e + dx });
      this.zoom = 15;
      setTimeout(() => {
        for (const o of this.overlays) o.draw();
        event.trigger(this, 'idle');
      }, 0);
    }
    setMapTypeId(t) { this.mapTypeId = t; }
    getMapTypeId() { return this.mapTypeId; }
  }
  const shape = (set) => class extends MVCObject {
    constructor(opts) {
      super();
      this.opts = { ...opts };
      this.setMap(opts.map);
    }
    setOptions(o) { Object.assign(this.opts, o); }
    setMap(m) {
      this.opts.map = m;
      if (m) set.add(this);
      else set.delete(this);
    }
  };
  class OverlayView extends MVCObject {
    setMap(m) {
      if (m) {
        this.m = m;
        m.overlays.add(this);
        this.onAdd();
        this.draw();
      } else if (this.m) {
        this.m.overlays.delete(this);
        this.onRemove();
        this.m = null;
      }
    }
    getPanes() { return { mapPane: this.m.pane, overlayLayer: this.m.pane, markerLayer: this.m.pane }; }
    getProjection() { return { fromLatLngToDivPixel: (ll) => ({ x: ll.lng(), y: -ll.lat() }), getWorldWidth: () => 360 }; }
  }
  class InfoWindow {
    constructor(opts) { this.opts = opts; }
    setContent(c) { this.content = c; }
    setPosition(p) { this.pos = p; }
    open() { state.info = this; }
    close() { if (state.info === this) state.info = null; }
  }
  window.google = { maps: { importLibrary: async () => ({}), Map, Polygon: shape(state.polygons), Polyline: shape(state.polylines), LatLng, LatLngBounds, OverlayView, InfoWindow, event } };
  setTimeout(() => {
    window[src.searchParams.get('callback')]?.();
    if (src.searchParams.get('key') === 'reject') setTimeout(() => window.gm_authFailure?.(), 50);
  }, 0);
})();
