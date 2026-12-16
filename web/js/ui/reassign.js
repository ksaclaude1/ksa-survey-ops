// 61차 [재분배](관리자, 조사자별 진행 현황 카드): 진행률이 느린 조사자의 진행예정 바운더리를 빠른 조사자에게 넘긴다.
// 참여 조사자 체크 → [자동 계산](lib/reassign.js planReassign) → 미리 보기(줄마다 체크·받을 사람 바꾸기 + 직접 고르기) → [적용]
// → 화면 안 확인 → 구역 자동 배분과 같은 assign_apply(종류마다 run 하나 — 서버가 한 run에 한 종류만 받는다) → 결과(되돌리기 = assign_undo).
// 60차가 다시 붙일 수 있게 이 모듈 하나(openReassignDialog)만 밖에 낸다.
import { km, pct } from '../lib/format.js';
import { surveyorProgress, paceOf, planReassign, applyMoves, movable, manualCandidates, weekByName } from '../lib/reassign.js';
import { el, button, askDialog, notice } from './dom.js';
import { call } from '../api.js';
import { apiErrorText, undoGoneText } from './errors.js';
import { REFRESH_EVENT } from './dashboard.js';
import { boundaryShapes, pinStyle, PIN_PALETTE } from './assignmap.js'; // 68차 지도 — 64차 모양(63차 링크 묶음 포함)·색 그대로(이 모듈도 누를 때만 받는다)

const ERRORS = {
  forbidden: '관리자만 할 수 있습니다',
  stale: '그사이 바운더리 상태나 담당자가 바뀌었습니다 — 새로고침 뒤 다시 계산해 주세요',
  bad_request: '보낼 수 없는 값이 있습니다 — 새로고침 뒤 다시 시도해 주세요',
  fallback: '바꾸지 못했습니다 — 다시 시도해 주세요',
};

const kindOf = (b) => (b.kind === 'main' ? 'main' : 'alley');

/** 그 종류 마지막 배분의 params를 그대로 다시 보낸다 — 재분배 run이 [구역 자동 배분] 기본값·[계획 보기]를 지우지 않게(대시보드엔 weeks가 빠져 있어 assign_plan으로 받는다). */
async function paramsFor(dash, kind) {
  const base = dash.last_assign?.[kind] ?? dash.assign_defaults ?? null;
  if (!base || !Array.isArray(base.people)) return { people: [] };
  const out = { ...(base.mode === 'weeks' ? { mode: 'weeks' } : {}), people: base.people };
  if (base.has_plan && dash.last_assign?.[kind]) {
    const plan = await call('assign_plan', { city_id: dash.city_id, kind });
    if (Array.isArray(plan?.[kind])) out.weeks = plan[kind];
  }
  return out;
}

/** moves → 종류마다 assign_apply. 옛 params가 지금 검사에 안 맞으면(bad_request) params 없이 한 번 더. 끝난 run_id(늦은 것 먼저)와 오류.
 * 60차 Amendment 2: 진행중 바운더리([수동 배분]에서만 고른다)는 assign_apply가 진행예정만 받아 현황 표 조사자 칸과 같은 set_assignee로 하나씩 —
 * 되돌리기용으로 direct = [{bid, from}](있을 때만). */
export async function sendMoves(dash, moves, send = call) {
  const byBid = new Map(dash.boundaries.map((b) => [b.bid, b]));
  const runs = [];
  const done = [];
  const direct = [];
  const out = (error) => (direct.length ? { runs, done, error, direct } : { runs, done, error });
  for (const m of moves.filter((x) => byBid.get(x.bid)?.status === '진행중')) {
    try {
      await send('set_assignee', { city_id: dash.city_id, bid: m.bid, name: m.to }, { key: `reassign_set:${m.bid}` });
      direct.push({ bid: m.bid, from: byBid.get(m.bid).assignee ?? null });
      done.push(m);
    } catch (error) {
      return out(error);
    }
  }
  for (const kind of ['main', 'alley']) {
    const list = moves.filter((m) => byBid.get(m.bid)?.status !== '진행중' && kindOf(byBid.get(m.bid) ?? {}) === kind);
    if (!list.length) continue;
    const weeks = weekByName(dash.boundaries, list); // 107차: 받는 사람 일정 = 이름 순서
    const items = list.map((m) => {
      const w = weeks.get(m.bid);
      return { bid: m.bid, name: m.to, ...(Number.isInteger(w) && w >= 1 && w <= 999 ? { week: w } : {}) };
    });
    try {
      let r;
      try {
        r = await send('assign_apply', { city_id: dash.city_id, items, params: await paramsFor(dash, kind) }, { key: `reassign_${kind}` });
      } catch (e) {
        if (e?.code !== 'bad_request') throw e;
        r = await send('assign_apply', { city_id: dash.city_id, items, params: { people: [] } }, { key: `reassign_${kind}` });
      }
      runs.unshift(r.run_id);
      done.push(...list);
    } catch (error) {
      return out(error);
    }
  }
  return out(null);
}

const cb = (checked, label) => {
  const box = el('input');
  box.type = 'checkbox';
  box.checked = checked;
  if (label) box.setAttribute('aria-label', label);
  return box;
};

function nameSelect(names, value, label) {
  const sel = el('select');
  sel.setAttribute('aria-label', label);
  for (const n of names) sel.append(new Option(n, n));
  sel.value = value;
  return sel;
}

/** dash = 지금 대시보드(폴리곤 포함 — 가까운 구역 고르기에 쓴다). 닫히면 바꿨을 때만 새로고침. */
export function openReassignDialog(dash) {
  const { rows } = surveyorProgress(dash);
  const people = rows.filter((r) => (dash.surveyors ?? []).includes(r.name)); // 활성 조사자만(서버도 조사자에게만 배분한다)
  const byBid = new Map(dash.boundaries.map((b) => [b.bid, b]));

  const dlg = el('dialog', 'dlg reassign-dlg');
  dlg.setAttribute('aria-labelledby', 'reassign-title');
  const title = el('h2', null, '재분배');
  title.id = 'reassign-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));

  // 1) 참여 조사자 — 현장 조사자는 기본 제외(자동 완료가 없어 진행률로 견주기 어렵다)
  const who = el('fieldset', 'reassign-people');
  who.append(el('legend', null, '참여 조사자'));
  const boxes = new Map();
  for (const r of people) {
    const lab = el('label', 'reassign-person');
    const box = cb(!r.field);
    box.dataset.name = r.name;
    boxes.set(r.name, box);
    lab.append(box, document.createTextNode(` ${r.name} · ${r.pct == null ? '–' : pct(r.done_m, r.total_m)} · 남은 ${km(r.rem_m)} km`));
    if (r.field) lab.append(el('span', 'lab', ' · 현장 조사자 — 기본 제외'));
    who.append(lab);
  }
  // 60차 Amendment 2(사용자 "바운더리 재분배는 수동배분도 할 수 있어야 돼"): [자동 계산] [수동 배분] 나눔 단추 — 수동은 목록에서 골라 받을 사람에게
  let mode = 'auto';
  const auto = button('자동 계산', () => setMode('auto'), 'btn reassign-mode-btn');
  const manualBtn = button('수동 배분', () => setMode('manual'), 'btn reassign-mode-btn');
  const modes = el('div', 'reassign-modes');
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', '재분배 방법');
  modes.append(auto, manualBtn);
  const hint = el('span', 'lab', ' 진행예정 바운더리만 옮깁니다(진행중·완료·현장 완료는 그대로)');
  function setMode(next) {
    mode = next;
    for (const [b, m] of [[auto, 'auto'], [manualBtn, 'manual']]) b.setAttribute('aria-pressed', String(mode === m));
    who.hidden = mode === 'manual';
    hint.textContent = mode === 'auto' ? ' 진행예정 바운더리만 옮깁니다(진행중·완료·현장 완료는 그대로)' : ' 옮길 바운더리를 목록에서 골라 받을 조사자에게 넣습니다';
    if (mode === 'auto') return compute();
    plan = null;
    lines = [];
    msg.textContent = '';
    paint();
  }
  const preview = el('div', 'reassign-preview');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const applyBtn = button('적용', () => apply(), 'btn primary');
  applyBtn.disabled = true;
  const actions = el('div', 'dlg-actions');
  actions.append(button('취소', () => dlg.close()), applyBtn);
  const autoRow = el('div', 'reassign-auto');
  autoRow.append(modes, hint);
  const main = el('div', 'reassign-main');
  main.append(who, autoRow, preview, msg, actions);
  // 68차: 오른쪽(1024px 이상, 펼친 채) / 아래(폰, 기본 접힘) 지도 — 펼칠 때 Leaflet을 받는다
  const mapBox = el('details', 'reassign-mapbox');
  mapBox.append(el('summary', null, '지도'));
  const canvas = el('div', 'reassign-map');
  canvas.setAttribute('aria-label', '바운더리 지도');
  const legend = el('div', 'assign-pin-legend reassign-legend');
  mapBox.append(canvas, legend);
  const body = el('div', 'dlg-body reassign-layout');
  body.append(main, mapBox);
  dlg.append(head, body);

  let lines = []; // [{bid, from, to, on}]
  let plan = null;
  const chosen = () => [...boxes].filter(([, b]) => b.checked).map(([n]) => n);

  function compute() {
    const names = chosen();
    msg.textContent = '';
    if (names.length < 2) {
      plan = null;
      lines = [];
      paint();
      msg.textContent = '두 명 이상 골라 주세요';
      return;
    }
    plan = planReassign(dash.boundaries, names.map((n) => ({ name: n, pace: paceOf(dash, n, rows.find((r) => r.name === n)?.done_m ?? 0) })));
    lines = plan.moves.map((m) => ({ bid: m.bid, from: m.from, to: m.to, on: true }));
    paint();
  }

  function paint() {
    if (mode === 'manual') return paintManual();
    const names = chosen();
    preview.replaceChildren();
    if (!plan) {
      applyBtn.disabled = true;
      applyBtn.textContent = '적용';
      return restyleMap();
    }
    const basis = plan.mode === 'pace' ? '하루 완료 연장(속도) 비례' : '속도 자료가 없어 똑같이';
    preview.append(el('p', 'imp-summary', `평균 진행률 ${plan.avg.toFixed(1)}% · 느린 쪽 ${plan.donors.join(', ') || '없음'} → 빠른 쪽 ${plan.receivers.join(', ') || '없음'} · 남은 연장 목표: ${basis}`));
    if (!lines.length) preview.append(el('p', 'lab reassign-none', '자동으로 옮길 바운더리가 없습니다 — 아래에서 직접 고를 수 있습니다'));
    else preview.append(movesTable(names));
    preview.append(manualPicker(names), personTable(names));
    applyBtn.disabled = !lines.some((l) => l.on);
    applyBtn.textContent = `적용 (${lines.filter((l) => l.on).length}개)`;
    restyleMap();
  }

  function movesTable(names) {
    const table = el('table', 'reassign-moves');
    const hr = el('tr');
    for (const t of ['', '바운더리', '연장', '지금', '바뀔 조사자']) hr.append(el('th', null, t));
    const thead = el('thead');
    thead.append(hr);
    const tbody = el('tbody');
    for (const l of lines) {
      const b = byBid.get(l.bid);
      const tr = el('tr');
      tr.dataset.bid = l.bid;
      const box = cb(l.on, `${l.bid} 옮기기`);
      box.addEventListener('change', () => {
        l.on = box.checked;
        paint();
      });
      const sel = nameSelect(names.filter((n) => n !== l.from), l.to, `${l.bid} 바뀔 조사자`);
      sel.addEventListener('change', () => {
        l.to = sel.value;
        paint();
      });
      const c0 = el('td');
      c0.append(box);
      const c4 = el('td');
      c4.append(sel);
      tr.append(c0, el('td', null, l.bid), el('td', null, km(b?.length_m ?? 0)), el('td', null, l.from), c4);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    const scroll = el('div', 'scroll');
    scroll.append(table);
    return scroll;
  }

  // [수동 배분]: 지금 조사자 · 상태(기본 진행예정, 진행중은 경고와 함께) → 바운더리 체크 → 받을 조사자 → [목록에 추가] → 같은 미리 보기·적용·되돌리기
  const allNames = people.map((r) => r.name);
  const UNASSIGNED = '미배정';
  let mFrom = allNames[0] ?? null;
  let mStatus = '진행예정';
  let mTo = null;
  let mPick = null; // 지금 그린 [수동 배분] 바운더리 체크 목록 — 지도 누르기가 같은 체크를 켜고 끈다
  function paintManual() {
    preview.replaceChildren();
    const panel = el('div', 'reassign-manual-panel');
    const from = nameSelect([...allNames, UNASSIGNED], mFrom ?? UNASSIGNED, '지금 조사자');
    const st = nameSelect(['진행예정', '진행중'], mStatus, '상태');
    from.addEventListener('change', () => {
      mFrom = from.value === UNASSIGNED ? null : from.value;
      paintManual();
    });
    st.addEventListener('change', () => {
      mStatus = st.value;
      paintManual();
    });
    const filters = el('div', 'reassign-manual-row');
    filters.append(el('span', 'lab', '지금 조사자'), from, el('span', 'lab', '상태'), st);
    panel.append(filters);
    if (mStatus === '진행중') panel.append(el('p', 'reassign-warn', '진행중 바운더리는 담당자만 바뀌고, 지금까지 한 조사(완료 연장·날짜)는 그대로 남습니다 — 조사자와 먼저 이야기해 주세요'));
    const list = el('div', 'reassign-pick');
    const cands = manualCandidates(dash.boundaries, mFrom, mStatus);
    if (!cands.length) list.append(el('span', 'lab', `옮길 수 있는 ${mStatus} 바운더리가 없습니다`));
    for (const b of cands) {
      const lab = el('label');
      const box = cb(lines.some((l) => l.bid === b.bid), `${b.bid} 고르기`);
      box.dataset.bid = b.bid;
      box.addEventListener('change', () => restyleMap());
      lab.append(box, document.createTextNode(` ${b.bid} · ${km(b.length_m)} km`));
      list.append(lab);
    }
    mPick = list;
    const others = allNames.filter((n) => n !== mFrom);
    const to = nameSelect(others, others.includes(mTo) ? mTo : others[0] ?? '', '받을 조사자');
    mTo = to.value;
    to.addEventListener('change', () => {
      mTo = to.value;
      restyleMap();
    });
    const add = button('목록에 추가', () => {
      const picked = [...list.querySelectorAll('input:checked')].map((x) => x.dataset.bid);
      if (!picked.length || !to.value) return;
      for (const bid of picked) {
        const old = lines.find((l) => l.bid === bid);
        if (old) Object.assign(old, { to: to.value, on: true });
        else lines.push({ bid, from: mFrom ?? UNASSIGNED, to: to.value, on: true });
      }
      paintManual();
    }, 'btn sm');
    const toRow = el('div', 'reassign-manual-row');
    toRow.append(el('span', 'lab', '→ 받을 조사자'), to, add);
    panel.append(list, toRow);
    preview.append(panel);
    const names = [...new Set([...allNames, ...lines.map((l) => l.to)])];
    if (lines.length) preview.append(movesTable(names), personTable(names.filter((n) => lines.some((l) => l.from === n || l.to === n)))); // 같은 미리 보기(줄마다 체크·받을 사람)
    applyBtn.disabled = !lines.some((l) => l.on);
    applyBtn.textContent = `적용 (${lines.filter((l) => l.on).length}개)`;
    restyleMap();
  }

  // 직접 고르기: 주는 사람 → 그 사람 진행예정 바운더리 체크 → 받는 사람 → [추가]
  let manualFrom = null;
  function manualPicker(names) {
    const wrap = el('details', 'reassign-manual');
    wrap.open = manualFrom != null;
    wrap.append(el('summary', null, '직접 고르기'));
    const from = nameSelect(['', ...names], manualFrom ?? '', '바운더리를 줄 조사자');
    from.options[0].textContent = '줄 조사자';
    const list = el('div', 'reassign-pick');
    const to = nameSelect(names, names.find((n) => n !== manualFrom) ?? names[0], '받을 조사자');
    const add = button('추가', () => {
      const picked = [...list.querySelectorAll('input:checked')].map((x) => x.dataset.bid);
      if (!picked.length || !manualFrom || to.value === manualFrom) return;
      for (const bid of picked) {
        const old = lines.find((l) => l.bid === bid);
        if (old) Object.assign(old, { to: to.value, on: true });
        else lines.push({ bid, from: manualFrom, to: to.value, on: true });
      }
      paint();
    }, 'btn sm');
    const fill = () => {
      list.replaceChildren();
      const own = dash.boundaries.filter((b) => b.assignee === manualFrom && movable(b)).sort((a, b) => (a.bid < b.bid ? -1 : 1));
      if (manualFrom && !own.length) list.append(el('span', 'lab', '옮길 수 있는 진행예정 바운더리가 없습니다'));
      for (const b of own) {
        const lab = el('label');
        const box = cb(lines.some((l) => l.bid === b.bid && l.on));
        box.dataset.bid = b.bid;
        lab.append(box, document.createTextNode(` ${b.bid} · ${km(b.length_m)} km`));
        list.append(lab);
      }
    };
    from.addEventListener('change', () => {
      manualFrom = from.value || null;
      paint();
    });
    fill();
    const row = el('div', 'reassign-manual-row');
    row.append(from, el('span', 'lab', '→'), to, add);
    wrap.append(row, list);
    return wrap;
  }

  function personTable(names) {
    const on = lines.filter((l) => l.on);
    const before = applyMoves(dash.boundaries, names, []);
    const after = applyMoves(dash.boundaries, names, on);
    const table = el('table', 'reassign-sum');
    const hr = el('tr');
    for (const t of ['조사자', '남은 연장 (km)', '진행률']) hr.append(el('th', null, t));
    const thead = el('thead');
    thead.append(hr);
    const tbody = el('tbody');
    for (const n of names) {
      const a = before[n];
      const z = after[n];
      const tr = el('tr');
      tr.dataset.name = n;
      tr.append(el('td', null, n), el('td', null, `${km(a.rem_m)} → ${km(z.rem_m)}`), el('td', null, `${pct(a.done_m, a.total_m)} → ${pct(z.done_m, z.total_m)}`));
      tbody.append(tr);
    }
    table.append(thead, tbody);
    const scroll = el('div', 'scroll');
    scroll.append(table);
    return scroll;
  }

  let changed = false;
  async function apply() {
    const on = lines.filter((l) => l.on && l.to && l.to !== l.from);
    if (!on.length) return;
    const pairs = new Map();
    for (const l of on) pairs.set(`${l.from} → ${l.to}`, (pairs.get(`${l.from} → ${l.to}`) ?? 0) + 1);
    const ok = await askDialog(`바운더리 ${on.length}개의 담당자를 바꿀까요?`, [['취소', false, 'btn'], ['바꾸기', true, 'btn primary']],
      [...[...pairs].map(([k, n]) => `${k} · ${n}개`), '담당자를 바꾸면 현장 완료 표시는 지워집니다(진행예정만 옮기므로 보통 해당 없음).'], 'ask-both', true);
    if (!ok) return;
    applyBtn.disabled = true;
    msg.textContent = '';
    const moves = on.map((l) => ({ bid: l.bid, to: l.to }));
    const res = await sendMoves(dash, moves);
    const direct = res.direct ?? [];
    if (res.done.length) changed = true;
    if (!res.done.length) {
      msg.textContent = apiErrorText(res.error, ERRORS);
      applyBtn.disabled = false;
      return;
    }
    dlg.close();
    const doneSet = new Set(res.done.map((m) => m.bid));
    const list = el('ul', 'reassign-result');
    for (const l of on.filter((x) => doneSet.has(x.bid))) list.append(el('li', null, `${l.bid} · ${km(byBid.get(l.bid)?.length_m ?? 0)} km · ${l.from} → ${l.to}`));
    const text = [list];
    if (res.error) text.unshift(`일부만 바꿨습니다 — ${apiErrorText(res.error, ERRORS)}`);
    const ans = await askDialog(`바운더리 ${res.done.length}개 담당자를 바꿨습니다`, [['되돌리기', 'undo', 'btn'], ['확인', true, 'btn primary']], text, 'notice', true);
    if (ans === 'undo') {
      await undo(res.runs, direct);
      document.dispatchEvent(new CustomEvent(REFRESH_EVENT));
    }
  }

  async function undo(runs, direct = []) {
    let restored = 0;
    let gone = 0;
    try {
      for (const run of runs) {
        const r = await call('assign_undo', { city_id: dash.city_id, run_id: run }, { key: 'assign_undo' });
        restored += r.restored ?? 0;
        gone += r.unassigned_deleted ?? 0;
      }
      for (const d of direct) { // 진행중(set_assignee로 바꾼 것)은 원래 담당자로
        await call('set_assignee', { city_id: dash.city_id, bid: d.bid, name: d.from }, { key: `reassign_set:${d.bid}` });
        restored++;
      }
      await notice('되돌렸습니다', `${restored}개 되돌렸습니다${undoGoneText(gone)}`);
    } catch (e) {
      await notice('되돌리지 못했습니다', apiErrorText(e, { forbidden: '권한이 없습니다', stale: '다른 배분이 그 뒤에 있어 되돌릴 수 없습니다' }), { error: true });
    }
  }

  // ---- 68차 지도 ----
  // 사용자: "바운더리 조사자별로 색깔" — 조사자마다 한 색(참여자 먼저, 그 밖 담당자 뒤에), 미배정 = 회색
  const colorNames = [...new Set([...allNames, ...dash.boundaries.map((b) => b.assignee).filter(Boolean)])];
  const colorOf = (name) => (colorNames.includes(name) ? PIN_PALETTE[colorNames.indexOf(name) % PIN_PALETTE.length] : '#9CA3AF');
  const FILL = { 완료: 0.55, 진행중: 0.3 }; // 상태는 채움 진하기로(진행예정 = 옅게)
  const personStyle = (b) => ({ color: colorOf(b.assignee), weight: 1.5, opacity: 0.95, fillColor: colorOf(b.assignee), fillOpacity: FILL[b.status] ?? 0.1, dashArray: null });
  let layers = []; // [{b, layer}]
  let map = null;
  /** 색: 옮길 줄(체크된 것) = 받을 사람 색 진하게 · [수동 배분]에서 고르는 중 = 받을 사람 색 점선 · 나머지 = 상태 색
   * ([수동 배분]에서 지금 목록 밖은 흐리게 — 누를 수 있는 것만 또렷이). */
  function restyleMap() {
    if (!map) return;
    const moving = new Map(lines.filter((l) => l.on).map((l) => [l.bid, l.to]));
    const boxesNow = mode === 'manual' && mPick ? [...mPick.querySelectorAll('input[data-bid]')] : null;
    const picked = new Set((boxesNow ?? []).filter((x) => x.checked).map((x) => x.dataset.bid));
    const cands = boxesNow && new Set(boxesNow.map((x) => x.dataset.bid));
    for (const { b, layer } of layers) {
      const to = moving.get(b.bid);
      const st = to ? pinStyle({ inScope: true, pinned: true, color: colorOf(to) })
        : picked.has(b.bid) ? pinStyle({ inScope: true, auto: true, color: colorOf(mTo) })
          : cands && !cands.has(b.bid) ? pinStyle({ inScope: false }) : personStyle(b);
      layer.setStyle(st);
      layer.setTooltipContent(`${b.bid} · ${km(b.length_m ?? 0)} km · ${b.status} · ${b.assignee ?? UNASSIGNED}${to ? ` → ${to}` : ''}`);
      if (to || picked.has(b.bid)) layer.bringToFront();
    }
    fitInvolved();
  }
  // 사용자: "지금 조사자 받을 조사자 지도에 다 뜨게" — 참여 조사자·받을 조사자의 바운더리가 다 보이게(모인 사람이 바뀔 때만 다시 맞춤)
  let fitKey = null;
  function fitInvolved() {
    const who = new Set([...chosen(), ...lines.filter((l) => l.on).map((l) => l.to), ...(mode === 'manual' ? [mFrom, mTo] : [])].filter(Boolean));
    const key = [...who].sort().join('|');
    if (key === fitKey) return;
    fitKey = key;
    const pts = layers.filter(({ b }) => who.has(b.assignee)).flatMap(({ layer }) => layer.getLatLngs().flat(3));
    if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [24, 24] });
  }
  // [수동 배분]에서 바운더리를 누르면 목록 체크를 켜고 끈다(목록 = 키보드 길 그대로). [자동 계산]에선 보기만.
  function clickBid(bid) {
    if (mode !== 'manual') return;
    const box = mPick?.querySelector(`input[data-bid="${CSS.escape(bid)}"]`);
    if (!box) {
      msg.textContent = `${bid} — 지금 고른 조사자·상태 목록에 없는 바운더리입니다`;
      return;
    }
    msg.textContent = '';
    box.checked = !box.checked;
    restyleMap();
  }
  function drawLegend() {
    const item = (st, label) => {
      const it = el('span', 'map-legend-item');
      const sw = el('i');
      sw.style.background = `color-mix(in srgb, ${st.fillColor} ${Math.round(Math.max(st.fillOpacity, 0.15) * 100) + 15}%, transparent)`;
      sw.style.border = `1px solid ${st.color}`;
      it.append(sw, document.createTextNode(label));
      return it;
    };
    legend.replaceChildren(...colorNames.map((n) => item(personStyle({ assignee: n, status: '진행중' }), n)),
      item(personStyle({ assignee: null }), UNASSIGNED),
      ...['진행예정', '진행중', '완료'].map((st) => item({ color: '#6B7280', fillColor: '#6B7280', fillOpacity: FILL[st] ?? 0.1 }, `${st} 채움`)),
      item(pinStyle({ inScope: true, pinned: true, color: '#6B7280' }), '굵은 선 = 옮길 것'));
  }
  let mapStarted = false;
  async function startMap() {
    if (mapStarted) return;
    mapStarted = true;
    canvas.replaceChildren(el('p', 'lab', '지도를 불러오는 중…'));
    let tiles;
    try {
      tiles = await import('./map_leaflet.js');
      await tiles.loadLeaflet();
    } catch {
      mapStarted = false; // 접었다 펼치면 다시
      canvas.replaceChildren(el('p', 'map-fail', '지도를 불러오지 못했습니다 — 목록으로 그대로 고를 수 있습니다(접었다 펼치면 다시 시도)'));
      return;
    }
    if (!dlg.isConnected) return;
    canvas.replaceChildren();
    map = L.map(canvas);
    L.tileLayer(tiles.TILE_URL, { attribution: tiles.TILE_ATTR, maxZoom: 19 }).addTo(map);
    const toLL = (ring) => ring.map(([x, y]) => [y, x]);
    const shapes = dash.boundaries.flatMap((b) => boundaryShapes(b).map((s) => ({ b, type: s.type, lls: s.rings.map(toLL) })));
    const pts = shapes.flatMap((s) => s.lls.flat());
    if (pts.length) map.fitBounds(pts, { padding: [16, 16] }); // 화면을 먼저 — 보기 없는 지도의 층은 path가 늦게 생긴다(64차)
    else map.setView([24.7, 46.7], 10);
    for (const { b, type, lls } of shapes) {
      const layer = (type === 'polygon' ? L.polygon(lls) : L.polyline(lls)).bindTooltip(b.bid, { sticky: true }).addTo(map);
      layer.on('click', () => clickBid(b.bid));
      layer.getElement?.()?.setAttribute('data-bid', b.bid);
      layers.push({ b, layer });
    }
    restyleMap();
  }
  drawLegend();
  mapBox.addEventListener('toggle', () => {
    if (!mapBox.open) return;
    if (map) map.invalidateSize();
    else startMap();
  });

  for (const box of boxes.values()) box.addEventListener('change', () => {
    if (mode === 'auto') compute();
  });
  dlg.addEventListener('close', () => {
    map?.remove();
    map = null;
    dlg.remove();
    if (changed) document.dispatchEvent(new CustomEvent(REFRESH_EVENT));
  });
  document.body.append(dlg);
  dlg.showModal();
  setMode('auto'); // 68차: 처음 열 때도 [수동 배분]→[자동 계산] 왕복과 똑같이 계산·미리 보기까지(전엔 aria-pressed만 켜고 compute를 안 불렀다)
  mapBox.open = matchMedia('(min-width: 1024px)').matches; // 넓은 화면은 펼친 채 — toggle이 지도를 받는다
}
