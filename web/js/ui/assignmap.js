// 64차 [구역 자동 배분] 고정 배분 패널 — 지도(바운더리)에서 사람에게 바운더리를 손으로 고정하고, 나머지는 [미리보기]가 고르게 나눈다.
// 사람 고르기(범례 버튼 = "이 사람에게 고정") → 지도에서 바운더리 누르기(다시 누르면 해제) · Shift+끌기(사각형 안 전부) · Alt+누르기 또는
// [고정 해제] 도구 = 풀기. 지도 없이도 되게 [목록으로 고르기](검색 + 체크박스 + 사람 고르기). 사람마다 고정 목록(× = 풀기).
// 색: 고정 = 그 사람 색 진하게, 미리보기 뒤 자동 = 그 사람 색 옅게·점선, 미배정 = 회색, 이번 대상 밖(다른 종류·진행예정 아님) = 흐리게(못 누름).
// assign.js가 대화상자를 열 때만 동적 import → Leaflet도 그때 받는다(첫 화면 무게 그대로). 상태(pins: Map bid → 이름)는 assign.js가 들고 있다.
import { el, button } from './dom.js';
import { distLabel } from '../lib/format.js';
import { shapeOf } from '../lib/linkgroup.js'; // 63차: 링크 묶음 = 링크 범위 네모

export const PIN_PALETTE = ['#2563EB', '#DC2626', '#16A34A', '#D97706', '#7C3AED', '#0891B2', '#DB2777', '#65A30D', '#9333EA', '#EA580C'];
const GREY = '#6B7280';

/** 바운더리 → 그릴 모양 [{type: 'polygon'|'line', rings: [[x(lon), y(lat)]…][]}]. 폴리곤이 있으면 폴리곤, 없으면 링크 선(63차 메인도로 링크 목록
 *바운더리 대비 — b.lines 또는 b.link_geoms = 선마다 [[x, y]…]), 둘 다 없으면 [](지도엔 없고 목록에서만 고정). */
export function boundaryShapes(b) {
  const polys = shapeOf(b).filter((r) => r?.length);
  if (polys.length) return [{ type: 'polygon', rings: polys }];
  const lines = (b.lines ?? b.link_geoms ?? []).filter((l) => l?.length >= 2);
  return lines.length ? [{ type: 'line', rings: lines }] : [];
}

/** 모양 bbox 가운데 [x, y] | null. */
export function shapeCenter(shapes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of shapes) {
    for (const ring of s.rings) {
      for (const [x, y] of ring) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return x0 === Infinity ? null : [(x0 + x1) / 2, (y0 + y1) / 2];
}

/** Shift+끌기 사각형 [x0, y0, x1, y1](lon·lat, 어느 모서리든) 안에 가운데가 든 bid — boundaries 중 bids(Set)에 든 것만, 목록 순서. */
export function bidsInRect(boundaries, rect, bids) {
  const [ax, ay, bx, by] = rect;
  const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
  return boundaries.filter((b) => {
    if (!bids.has(b.bid)) return false;
    const c = shapeCenter(boundaryShapes(b));
    return !!c && c[0] >= x0 && c[0] <= x1 && c[1] >= y0 && c[1] <= y1;
  }).map((b) => b.bid);
}

/** 바운더리 하나의 스타일(Leaflet path 옵션). color = 고정·자동인 사람 색. */
export function pinStyle({ inScope, pinned, auto, color }) {
  if (!inScope) return { color: '#9CA3AF', weight: 1, opacity: 0.4, fillColor: '#9CA3AF', fillOpacity: 0.04, dashArray: null };
  if (pinned) return { color, weight: 3, opacity: 1, fillColor: color, fillOpacity: 0.6, dashArray: null };
  if (auto) return { color, weight: 1.5, opacity: 0.9, fillColor: color, fillOpacity: 0.2, dashArray: '4 3' };
  return { color: GREY, weight: 1, opacity: 0.8, fillColor: '#9CA3AF', fillOpacity: 0.15, dashArray: null };
}

/** 사람에게 bids를 고정(name) 또는 풀기(name = null) — pins를 바꾸고 바뀐 수. 풀기는 누구 것이든. */
export function setPins(pins, bids, name) {
  let n = 0;
  for (const bid of bids) {
    if (name == null) {
      if (pins.delete(bid)) n += 1;
    } else if (pins.get(bid) !== name) {
      pins.set(bid, name);
      n += 1;
    }
  }
  return n;
}

/**
 * host에 패널을 그린다. opts: fullDash, rows(assign.js 사람 줄 — include·name), pins(Map, 그대로 바꾼다), scope() → 이번 대상 bid Set,
 * onChange()(고정이 바뀔 때). 반환 { refresh()(대상·사람 바뀜), setPlan(items | null)(미리보기 결과 색), start() → 정리 함수(지도, 문서에 붙은 뒤) }.
 */
export function mountPinPane(host, { fullDash, rows, pins, scope, onChange }) {
  const bs = fullDash.boundaries;
  const byBid = new Map(bs.map((b) => [b.bid, b]));
  const colorOf = (name) => PIN_PALETTE[Math.max(0, rows.findIndex((r) => r.name === name)) % PIN_PALETTE.length];
  let active = null; // 고정할 사람 이름 | 'unpin'(고정 해제 도구) | null
  let plan = null; // Map(bid → 이름) — 미리보기 결과
  let inScope = scope();

  const head = el('div', 'assign-pin-head');
  head.append(el('h3', null, '고정 배분'), el('p', 'assign-pin-hint',
    '사람을 고르고 지도에서 바운더리를 누르면 그 사람에게 고정됩니다(다시 누르면 풀림). Shift+끌기로 여러 개, Alt+누르기로 풀기. 나머지는 [미리보기]가 고르게 나눕니다.'));
  const people = el('div', 'assign-pin-people');
  people.setAttribute('role', 'group');
  people.setAttribute('aria-label', '고정할 사람');
  const canvas = el('div', 'assign-pinmap');
  const mapWrap = el('div', 'assign-pinmap-wrap');
  mapWrap.append(canvas);
  const legend = el('div', 'assign-pin-legend');
  for (const [label, s] of [['고정', { inScope: true, pinned: true, color: PIN_PALETTE[0] }], ['자동(미리보기)', { inScope: true, auto: true, color: PIN_PALETTE[0] }],
    ['미배정', { inScope: true }], ['이번 대상 아님', { inScope: false }]]) {
    const item = el('span', 'map-legend-item');
    const sw = el('i');
    const st = pinStyle(s);
    sw.style.background = st.fillOpacity > 0.3 ? st.fillColor : `color-mix(in srgb, ${st.fillColor} ${Math.round(st.fillOpacity * 100) + 15}%, transparent)`;
    sw.style.border = `1px ${st.dashArray ? 'dashed' : 'solid'} ${st.color}`;
    item.append(sw, document.createTextNode(label));
    legend.append(item);
  }
  const note = el('p', 'assign-pin-note');
  note.setAttribute('role', 'status');
  const groups = el('div', 'assign-pin-groups');

  // 키보드·지도 없이: 검색 + 체크박스 목록 + 사람 고르기(위 사람 버튼과 같은 상태)
  const listBox = el('details', 'assign-pin-listbox');
  listBox.append(el('summary', null, '목록으로 고르기'));
  const listTools = el('div', 'assign-pin-listtools');
  const who = document.createElement('select');
  who.setAttribute('aria-label', '고정할 사람');
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = '바운더리 찾기';
  search.setAttribute('aria-label', '바운더리 찾기');
  listTools.append(who, search);
  const list = el('ul', 'assign-pin-list');
  listBox.append(listTools, list);
  host.replaceChildren(head, people, mapWrap, legend, note, groups, listBox);

  const persons = () => rows.filter((r) => r.include).map((r) => r.name);
  const sumOf = (name) => {
    let count = 0;
    let m = 0;
    for (const [bid, n] of pins) {
      if (n !== name || !inScope.has(bid)) continue;
      count += 1;
      m += byBid.get(bid)?.length_m ?? 0;
    }
    return { count, m };
  };
  const say = (text) => (note.textContent = text);

  function change(bids, name) {
    if (setPins(pins, bids, name)) {
      plan = null; // 고정이 바뀌면 미리보기 색은 옛것 — [다시 계산]까지 고정만
      draw();
      onChange();
    }
  }
  // 누른 바운더리 하나: 대상 밖이면 알림, 풀기(Alt·도구)면 풀기, 사람이 있으면 그 사람 고정 ↔ 풀기
  function clickBid(bid, alt) {
    if (!inScope.has(bid)) return say(`${bid} — 이번 배분 대상(진행예정)이 아닙니다`);
    if (alt || active === 'unpin') return change([bid], null);
    if (!active) return say('먼저 위에서 고정할 사람을 고르세요');
    say('');
    change([bid], pins.get(bid) === active ? null : active);
  }
  function boxBids(bids, alt) {
    if (!bids.length) return say('사각형 안에 이번 대상 바운더리가 없습니다');
    if (alt || active === 'unpin') return change(bids, null);
    if (!active) return say('먼저 위에서 고정할 사람을 고르세요');
    say(`${bids.length}개를 ${active}에게 고정했습니다`);
    change(bids, active);
  }

  function drawPeople() {
    const names = persons();
    if (active && active !== 'unpin' && !names.includes(active)) active = null;
    const f = document.activeElement;
    const refocus = people.contains(f) ? (f.dataset.name ? `[data-name="${CSS.escape(f.dataset.name)}"]` : '.assign-pin-unpin') : null;
    queueMicrotask(() => refocus && people.querySelector(refocus)?.focus());
    people.replaceChildren(...names.map((n) => {
      const s = sumOf(n);
      const b = button('', () => setActive(active === n ? null : n), 'btn sm assign-pin-person');
      const sw = el('i');
      sw.style.background = colorOf(n);
      b.append(sw, document.createTextNode(`${n} · 고정 ${s.count}개 · ${distLabel(s.m)}`));
      b.dataset.name = n;
      b.setAttribute('aria-pressed', String(active === n));
      b.title = `${n}에게 고정 — 누른 뒤 지도에서 바운더리를 고르세요`;
      return b;
    }), (() => {
      const b = button('고정 해제 도구', () => setActive(active === 'unpin' ? null : 'unpin'), 'btn sm assign-pin-unpin');
      b.setAttribute('aria-pressed', String(active === 'unpin'));
      return b;
    })());
    who.replaceChildren(new Option('고정할 사람 고르기', ''), ...names.map((n) => new Option(n, n)));
    who.value = active && active !== 'unpin' ? active : '';
  }
  function setActive(a) {
    active = a;
    say(a === 'unpin' ? '바운더리를 누르거나 Shift+끌기로 고정을 풉니다' : a ? `${a}에게 고정 — 지도에서 바운더리를 누르세요` : '');
    drawPeople();
  }
  who.addEventListener('change', () => setActive(who.value || null));

  function drawGroups() {
    const names = [...new Set([...persons(), ...pins.values()])];
    groups.replaceChildren(...names.flatMap((n) => {
      const mine = [...pins].filter(([bid, m]) => m === n && inScope.has(bid)).map(([bid]) => bid).sort();
      if (!mine.length) return [];
      const g = el('div', 'assign-pin-group');
      g.dataset.name = n;
      const label = el('span', 'assign-pin-group-name', `${n} 고정`);
      label.style.color = colorOf(n);
      g.append(label, ...mine.map((bid) => {
        const chip = el('span', 'assign-pin-chip', bid);
        const x = button('×', () => change([bid], null), 'btn sm assign-pin-del');
        x.setAttribute('aria-label', `${bid} 고정 풀기`);
        chip.append(x);
        return chip;
      }));
      return [g];
    }));
  }

  let listItems = []; // [{bid, li, cb, text}]
  function buildList() {
    const target = bs.filter((b) => inScope.has(b.bid));
    listItems = target.map((b) => {
      const li = el('li');
      const lab = el('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.bid = b.bid;
      const text = el('span');
      cb.addEventListener('change', () => {
        if (!cb.checked) return change([b.bid], null);
        const name = who.value;
        if (!name) {
          cb.checked = false;
          return say('먼저 [고정할 사람]을 고르세요');
        }
        change([b.bid], name);
      });
      lab.append(cb, text);
      li.append(lab);
      return { bid: b.bid, li, cb, text, key: `${b.bid}`.toLowerCase() };
    });
    list.replaceChildren(...listItems.map((x) => x.li));
    if (!listItems.length) list.append(el('li', 'assign-note', '이번 대상 바운더리가 없습니다'));
    filterList();
  }
  function filterList() {
    const q = search.value.trim().toLowerCase();
    for (const x of listItems) x.li.hidden = !!q && !x.key.includes(q) && !(pins.get(x.bid) ?? '').toLowerCase().includes(q);
  }
  search.addEventListener('input', filterList);
  function drawList() {
    for (const x of listItems) {
      const p = pins.get(x.bid);
      x.cb.checked = !!p;
      const b = byBid.get(x.bid);
      x.text.textContent = ` ${x.bid} · ${distLabel(b.length_m ?? 0)}${p ? ` · ${p} 고정` : ''}`;
    }
    filterList();
  }

  // ---- 지도(start 뒤) ----
  let layers = []; // [{bid, layer}]
  let map = null;
  function styleOf(bid) {
    const p = pins.get(bid);
    const a = plan?.get(bid);
    return pinStyle({ inScope: inScope.has(bid), pinned: !!p, auto: !p && !!a, color: colorOf(p ?? a) });
  }
  function tipOf(bid) {
    const b = byBid.get(bid);
    const p = pins.get(bid);
    const a = plan?.get(bid);
    return `${bid} · ${distLabel(b.length_m ?? 0)} · ${b.status}${p ? ` · ${p} 고정` : a ? ` · ${a} 자동` : ''}`;
  }
  function restyle() {
    for (const { bid, layer } of layers) {
      layer.setStyle(styleOf(bid));
      layer.setTooltipContent(tipOf(bid));
      if (pins.has(bid)) layer.bringToFront();
    }
  }

  function draw() {
    drawPeople();
    drawGroups();
    drawList();
    restyle();
  }

  async function start() {
    const { ringToLatLngs, TILE_URL, TILE_ATTR } = await import('./map.js');
    await (await import('./map_leaflet.js')).loadLeaflet();
    if (!host.isConnected) return () => {};
    map = L.map(canvas, { boxZoom: false }); // Shift+끌기는 고정 사각형(기본 상자 확대 대신)
    L.tileLayer(TILE_URL, { attribution: TILE_ATTR, maxZoom: 19 }).addTo(map);
    const shapes = bs.flatMap((b) => boundaryShapes(b).map((s) => ({ b, type: s.type, lls: s.rings.map(ringToLatLngs) })));
    const ptsOf = (list) => list.flatMap((s) => s.lls.flat());
    const fitPts = ptsOf(shapes.filter((s) => inScope.has(s.b.bid)));
    // 화면을 먼저 정한다 — 보기가 없는 지도에 더한 층은 load 뒤로 미뤄져 path(data-bid)가 아직 없다
    if (fitPts.length || shapes.length) map.fitBounds(fitPts.length ? fitPts : ptsOf(shapes), { padding: [16, 16] });
    else map.setView([24.7, 46.7], 10);
    for (const { b, type, lls } of shapes) {
      const layer = (type === 'polygon' ? L.polygon(lls) : L.polyline(lls)).bindTooltip(tipOf(b.bid), { sticky: true }).addTo(map);
      layer.on('click', (e) => {
        if (boxing.skipClick) return;
        clickBid(b.bid, !!e.originalEvent?.altKey);
      });
      layer.getElement?.()?.setAttribute('data-bid', b.bid);
      layers.push({ bid: b.bid, layer });
    }
    restyle();
    canvas.addEventListener('mousedown', boxStart, true);
    return () => {
      canvas.removeEventListener('mousedown', boxStart, true);
      map.remove();
      map = null;
      layers = [];
    };
  }

  // Shift+끌기 사각형 — Leaflet 끌기가 시작되지 않게 잡는 단계(capture)에서 가로챈다. 끝난 바로 뒤 click은 무시(사각형 하나 = 한 동작).
  const boxing = { skipClick: false };
  function boxStart(e) {
    if (!e.shiftKey || e.button !== 0 || !map) return;
    e.preventDefault();
    e.stopPropagation();
    const a = map.mouseEventToLatLng(e);
    const rect = L.rectangle([a, a], { interactive: false, weight: 1, dashArray: '4 3', color: active && active !== 'unpin' ? colorOf(active) : GREY, fillOpacity: 0.08 }).addTo(map);
    const move = (ev) => rect.setBounds([a, map.mouseEventToLatLng(ev)]);
    const up = (ev) => {
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseup', up, true);
      const b = map.mouseEventToLatLng(ev);
      rect.remove();
      boxing.skipClick = true;
      setTimeout(() => (boxing.skipClick = false), 0);
      boxBids(bidsInRect(bs, [a.lng, a.lat, b.lng, b.lat], inScope), ev.altKey);
    };
    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', up, true);
  }

  function refresh() {
    const next = scope();
    const changed = next.size !== inScope.size || [...next].some((b) => !inScope.has(b));
    inScope = next;
    if (changed) buildList();
    draw();
  }

  buildList();
  draw();
  return {
    refresh,
    setPlan(items) {
      plan = items ? new Map(items.map((it) => [it.bid, it.name])) : null;
      restyle();
    },
    start,
    fail: () => mapWrap.replaceChildren(el('p', 'map-fail', '지도를 불러오지 못했습니다 — [목록으로 고르기]로 고정할 수 있습니다')),
  };
}
