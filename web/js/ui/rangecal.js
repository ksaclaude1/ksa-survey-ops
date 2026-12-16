// 49차 A(사용자 2026-11-08 "캘린더에서 드래그로 날짜 구간으로 여러번 선택할 수 있는 거야"): 배분 대화상자의 근무 구간 달력.
// 대화상자를 열 때만 assign.js가 동적 import로 부른다(첫 화면에 안 실림). 데이터는 48차 그대로 — 사람마다 r.ranges = [{from, to}]
// (mergeRanges로 합친 것). 달력 하나 + 위에 조사자 고르기(사람 줄마다 달력을 두면 대화상자가 너무 길다).
// - 끌기(마우스·터치 = pointer 이벤트): 누른 날 ~ 지금 손가락 밑 날을 칸 배경으로 보여 주고, 떼면 구간 하나를 더한다.
//   이미 있는 구간 위로 끌면 늘어나 합쳐진다. 구간 안의 날을 한 번 누르면(끌지 않고) 그 구간을 뺀다 — 다시 끌면 되살아난다.
// - 키보드: 화살표 = 초점 이동(위아래 = 한 주), Shift+화살표 = 초점 날부터 구간 늘이기(미리 보임), Enter·Space = 늘인 구간 더하기,
//   늘인 게 없으면 그날 켜고 끄기(구간 안이면 그 구간 빼기). Esc = 늘이던 것 취소. 달 밖으로 가면 보이는 달이 따라간다.
// - 조사기간 밖·오늘 앞 날은 못 고름(disabled). 휴무일·제외 요일·메인도로 날은 줄무늬(구간엔 들어가도 근무일로 안 셈) —
//   그런 날을 한 번 눌러 하루짜리 구간을 만들지는 않는다(근무일 0).
// 화면 폭이 좁으면(CSS) 둘째 달을 숨긴다 — 보이는 달 수는 그 칸이 보이는지로 판단.
import { mergeRanges } from './assign.js';
import { riyadhToday } from '../lib/days.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WD = ['일', '월', '화', '수', '목', '금', '토'];
const t0 = (d) => Date.parse(`${d}T00:00:00Z`);
const iso = (t) => new Date(t).toISOString().slice(0, 10);

/** 'YYYY-MM-DD' + n일. */
export const shiftDay = (d, n) => iso(t0(d) + n * DAY_MS);
/** 'YYYY-MM-DD' → 'YYYY-MM'. */
export const monthOf = (d) => d.slice(0, 7);
/** 'YYYY-MM' + n달. */
export function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const k = y * 12 + (m - 1) + n;
  return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`;
}
/** 그 달 칸 — 일요일부터, 앞뒤 빈칸 null, 7의 배수. */
export function monthCells(ym) {
  const first = t0(`${ym}-01`);
  const out = Array(new Date(first).getUTCDay()).fill(null);
  for (let t = first; monthOf(iso(t)) === ym; t += DAY_MS) out.push(iso(t));
  while (out.length % 7) out.push(null);
  return out;
}
/** 끌기 시작 날·끝 날(어느 방향이든) → {from, to}. */
export const spanOf = (a, b) => (a <= b ? { from: a, to: b } : { from: b, to: a });
/** 구간 하나 더하기 — 겹치거나 바로 이어지면 합친다(mergeRanges, 48차와 같은 규칙). 빈·틀린 구간은 버린다. */
export const addSpan = (ranges, span) => mergeRanges([...ranges, span]);
/** 그날이 든 (합친) 구간 또는 null. */
export const rangeAt = (ranges, d) => mergeRanges(ranges).find((g) => g.from <= d && d <= g.to) ?? null;
/** 그날이 든 구간을 뺀 새 배열(없으면 합친 그대로). */
export const removeAt = (ranges, d) => mergeRanges(ranges).filter((g) => !(g.from <= d && d <= g.to));

const longLabel = (d) => `${+d.slice(5, 7)}월 ${+d.slice(8, 10)}일(${WD[new Date(t0(d)).getUTCDay()]})`;

/**
 * host에 달력을 그린다. opts:
 *   rows — 사람 줄([{name, ranges}]; ranges를 이 달력이 바꾼다), bounds() → {lo, hi}(고를 수 있는 첫날·끝날, 없으면 null),
 *   offOf(r, day) → ''|'휴무'|'제외 요일'|'메인도로'(줄무늬 + 이유), onCommit(r) — 구간이 바뀐 뒤(떼거나 Enter).
 *   shown(r) → 고르기 버튼에 보일 사람인가(109차: 투입 계획표 기준일 때 계획표에 없는 사람만 — 없으면 모두).
 * 돌려줌: { refresh() — 제외 요일·대상이 바뀌었을 때 다시 칠하기, select(name) }.
 */
export function mountRangeCalendar(host, { rows, bounds, offOf, onCommit, shown = () => true }) {
  let active = rows[0] ?? null;
  // 109차: 보일 사람만 고르기 버튼에, 고른 사람이 안 보이게 되면 보이는 첫 사람으로
  const visible = () => rows.filter((r) => shown(r));
  const keepActive = () => {
    const vs = visible();
    if (!vs.includes(active)) active = vs[0] ?? active;
  };
  let view = null; // 첫째 보이는 달 'YYYY-MM'
  let focusDay = null;
  let anchor = null; // 끌기·Shift 늘이기 시작 날
  let pending = null; // {from, to} — 미리 보이는 구간
  let dragging = null; // pointerId
  const btnOf = new Map(); // 날 → 칸 버튼

  const root = document.createElement('div');
  root.className = 'rangecal';
  const people = document.createElement('div');
  people.className = 'rangecal-people';
  people.setAttribute('role', 'group');
  people.setAttribute('aria-label', '달력에서 고칠 조사자');
  const nav = document.createElement('div');
  nav.className = 'rangecal-nav';
  const mk = (text, label, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn sm';
    b.textContent = text;
    b.setAttribute('aria-label', label);
    b.addEventListener('click', fn);
    return b;
  };
  const prev = mk('‹', '이전 달', () => go(-1));
  const next = mk('›', '다음 달', () => go(1));
  const hint = document.createElement('span');
  hint.className = 'rangecal-hint';
  hint.textContent = '날짜를 끌어 구간을 더하고, 구간을 한 번 누르면 뺍니다';
  nav.append(prev, next, hint);
  const months = document.createElement('div');
  months.className = 'rangecal-months';
  root.append(people, nav, months);
  host.replaceChildren(root);

  const allowed = (d) => {
    const { lo, hi } = bounds();
    return (!lo || d >= lo) && (!hi || d <= hi);
  };
  const visibleCount = () => (months.children[1] && getComputedStyle(months.children[1]).display !== 'none' ? 2 : 1);
  const lastVisible = () => addMonths(view, visibleCount() - 1);

  function startView() {
    const { lo, hi } = bounds();
    const first = active?.ranges?.find((g) => g.from)?.from;
    let d = first ?? lo ?? riyadhToday();
    if (hi && d > hi) d = hi;
    view = monthOf(d);
    focusDay = first && allowed(first) ? first : null;
    clampFocus();
  }

  // 리뷰 M6: 초점 날은 늘 보이는 달 안의 고를 수 있는 날 — 아니면 Tab이 달력을 건너뛴다(disabled 버튼은 초점을 못 받음)
  function clampFocus() {
    const inView = (d) => d && monthOf(d) >= view && monthOf(d) <= lastVisible();
    if (inView(focusDay) && allowed(focusDay)) return;
    focusDay = null;
    for (let d = `${view}-01`; monthOf(d) <= addMonths(view, 1); d = shiftDay(d, 1)) {
      if (allowed(d)) {
        focusDay = d;
        break;
      }
    }
  }

  function go(n) {
    view = addMonths(view, n);
    clampFocus();
    draw();
  }

  function drawPeople() {
    keepActive();
    people.replaceChildren(...visible().map((r) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn sm rangecal-person';
      b.textContent = r.name;
      b.setAttribute('aria-pressed', String(r === active));
      b.addEventListener('click', () => select(r.name));
      return b;
    }));
  }

  function draw() {
    btnOf.clear();
    const { lo, hi } = bounds();
    prev.disabled = !!lo && view <= monthOf(lo);
    next.disabled = !!hi && addMonths(view, 1) > monthOf(hi);
    months.replaceChildren(...[0, 1].map((k) => {
      const ym = addMonths(view, k);
      const box = document.createElement('div');
      box.className = 'rangecal-month';
      const title = document.createElement('div');
      title.className = 'rangecal-title';
      title.textContent = `${ym.slice(0, 4)}년 ${+ym.slice(5)}월`;
      const grid = document.createElement('div');
      grid.className = 'rangecal-grid';
      grid.setAttribute('role', 'group');
      grid.setAttribute('aria-label', `${active?.name ?? ''} ${title.textContent}`);
      for (const w of WD) grid.append(Object.assign(document.createElement('span'), { className: 'rangecal-wd', textContent: w, ariaHidden: 'true' }));
      for (const d of monthCells(ym)) {
        if (!d) {
          grid.append(Object.assign(document.createElement('span'), { className: 'rangecal-blank' }));
          continue;
        }
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'rangecal-day';
        b.dataset.day = d;
        b.textContent = String(+d.slice(8));
        b.disabled = !allowed(d);
        btnOf.set(d, b);
        grid.append(b);
      }
      box.append(title, grid);
      return box;
    }));
    paint();
  }

  // 칸 모양만 바꾼다(끌기 중 pointermove마다 — 다시 만들지 않는다). 배경·클래스만.
  function paint() {
    const merged = mergeRanges(active?.ranges ?? []);
    for (const [d, b] of btnOf) {
      const inRange = merged.some((g) => g.from <= d && d <= g.to);
      const off = active ? offOf(active, d) : '';
      const pend = !!pending && pending.from <= d && d <= pending.to;
      b.classList.toggle('in', inRange);
      b.classList.toggle('pending', pend);
      b.classList.toggle('off', !!off);
      b.classList.toggle('start', merged.some((g) => g.from === d));
      b.classList.toggle('end', merged.some((g) => g.to === d));
      b.setAttribute('aria-pressed', String(inRange));
      b.setAttribute('aria-label', `${longLabel(d)}${off ? ` · ${off}` : ''}${inRange ? ' · 근무 구간' : ''}`);
      b.tabIndex = d === focusDay ? 0 : -1;
    }
    const fb = btnOf.get(focusDay);
    if (!fb || fb.disabled) [...btnOf.values()].find((b) => !b.disabled)?.setAttribute('tabindex', '0');
  }

  function commit(fn) {
    if (!active) return;
    active.ranges = fn(active.ranges ?? []);
    pending = null;
    anchor = null;
    paint();
    onCommit(active);
  }

  // 한 번 누름(끌지 않음): 구간 안이면 그 구간 빼기, 아니면 하루짜리 구간(근무 안 하는 날이면 안 만든다)
  function toggle(d) {
    if (rangeAt(active.ranges ?? [], d)) return commit((rs) => removeAt(rs, d));
    if (offOf(active, d)) {
      pending = null;
      anchor = null;
      return paint();
    }
    commit((rs) => addSpan(rs, { from: d, to: d }));
  }

  const dayUnder = (e) => {
    const b = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.rangecal-day');
    return b && !b.disabled && months.contains(b) ? b.dataset.day : null;
  };
  months.style.touchAction = 'none'; // 끌기가 화면 스크롤이 되지 않게(달력 칸 안에서만)
  months.addEventListener('pointerdown', (e) => {
    const b = e.target.closest?.('.rangecal-day');
    if (!b || b.disabled || !active || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault(); // 글자 선택·포커스 이동 대신 — 초점은 직접
    dragging = e.pointerId;
    months.setPointerCapture?.(e.pointerId);
    anchor = focusDay = b.dataset.day;
    pending = { from: anchor, to: anchor };
    paint();
    b.focus({ preventScroll: true });
  });
  months.addEventListener('pointermove', (e) => {
    if (dragging !== e.pointerId) return;
    const d = dayUnder(e);
    if (!d) return;
    const s = spanOf(anchor, d);
    if (s.from === pending.from && s.to === pending.to) return;
    pending = s;
    focusDay = d;
    paint();
  });
  const endDrag = (e, cancel) => {
    if (dragging !== e.pointerId) return;
    dragging = null;
    const s = pending;
    if (cancel || !s) {
      pending = null;
      anchor = null;
      return paint();
    }
    if (s.from === s.to) toggle(s.from);
    else commit((rs) => addSpan(rs, s));
  };
  months.addEventListener('pointerup', (e) => endDrag(e, false));
  months.addEventListener('pointercancel', (e) => endDrag(e, true));
  // 화면 낭독기·키보드가 보낸 click(detail 0)만 — 마우스 click은 pointerup이 이미 처리했다
  months.addEventListener('click', (e) => {
    const b = e.target.closest?.('.rangecal-day');
    if (b && !b.disabled && e.detail === 0 && active) toggle(b.dataset.day);
  });

  const STEP = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
  months.addEventListener('keydown', (e) => {
    const b = e.target.closest?.('.rangecal-day');
    if (!b || !active) return;
    const d = b.dataset.day;
    if (e.key in STEP) {
      e.preventDefault();
      const to = shiftDay(d, STEP[e.key]);
      if (!allowed(to)) return; // 고를 수 없는 날로는 안 간다(조사기간 끝)
      if (e.shiftKey) {
        anchor ??= d;
        pending = spanOf(anchor, to);
      } else {
        anchor = null;
        pending = null;
      }
      focusDay = to;
      if (monthOf(to) < view) view = monthOf(to);
      else if (monthOf(to) > lastVisible()) view = addMonths(monthOf(to), 1 - visibleCount());
      if (btnOf.has(to)) paint();
      else draw();
      btnOf.get(to)?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault(); // click(detail 0)이 또 오지 않게
      if (pending && pending.from !== pending.to) commit((rs) => addSpan(rs, pending));
      else toggle(d);
      btnOf.get(d)?.focus();
    } else if (e.key === 'Escape' && pending) {
      e.preventDefault();
      e.stopPropagation(); // 대화상자를 닫지 않고 늘이던 것만
      pending = null;
      anchor = null;
      paint();
    }
  });
  months.addEventListener('focusin', (e) => {
    const d = e.target.closest?.('.rangecal-day')?.dataset.day;
    if (d && d !== focusDay) {
      focusDay = d;
      paint();
    }
  });

  function select(name) {
    active = rows.find((r) => r.name === name) ?? active;
    pending = null;
    anchor = null;
    drawPeople();
    startView();
    draw();
  }

  drawPeople();
  startView();
  draw();
  return {
    refresh: () => {
      drawPeople();
      draw();
    },
    select,
  };
}
