// 61차: 조사자별 진행 현황 + 재분배(느린 사람의 진행예정 바운더리를 빠른 사람에게) — 순수 함수, DOM 없음.
import { geom, neighborTable } from './cluster.js';
import { shapeOf } from './linkgroup.js';
import { rk4SurveyOf } from './format.js';

/** 바운더리 완료 연장(조사자별 완료 연장·진행률·속도): 완료면 연장 전부. 119차: 골목길(kind ≠ 'main') 미완료는 0(시트처럼 완료된 연장만),
 * 메인도로 미완료는 min(done_m, 연장)(그대로). */
export function doneOf(b) {
  const len = b.length_m ?? 0;
  if (b.status === '완료') return len;
  return b.kind === 'main' ? Math.min(b.done_m ?? 0, len) : 0;
}

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function summary(list) {
  let total_m = 0;
  let done_m = 0;
  let rk4_m = 0; // 119차-2: RK4 조사 연장(완료 전에 센 RK4 포함) — 완료 연장·진행률에는 안 더한다
  for (const b of list) {
    total_m += b.length_m ?? 0;
    done_m += doneOf(b);
    rk4_m += rk4SurveyOf(b);
  }
  return { count: list.length, total_m, done_m, rk4_m, rem_m: Math.max(0, total_m - done_m), pct: total_m > 0 ? Math.min(100, (done_m / total_m) * 100) : null };
}

/**
 * 조사자마다 배분 바운더리 수·연장·완료 연장·진행률(0..100, 배분 없으면 null). 배분이 있는 이름 + 배분 없는 활성 조사자(dash.surveyors).
 * field = 그 사람 바운더리에 assignee_field(현장 조사자)가 있다. 미배정(assignee 없음)은 rows 밖 unassigned로. 진행률 높은 순(null 끝), 같으면 이름.
 */
export function surveyorProgress(dash) {
  const by = new Map((dash.surveyors ?? []).map((n) => [n, []]));
  const open = [];
  const field = new Set();
  for (const b of dash.boundaries ?? []) {
    if (!b.assignee) {
      open.push(b);
      continue;
    }
    if (!by.has(b.assignee)) by.set(b.assignee, []);
    by.get(b.assignee).push(b);
    if (b.assignee_field) field.add(b.assignee);
  }
  const rows = [...by].map(([name, list]) => ({ name, field: field.has(name), ...summary(list) }));
  rows.sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1) || byName(a.name, b.name));
  const u = summary(open);
  return { rows, unassigned: { count: u.count, total_m: u.total_m } };
}

/** 101차: 그 날 기준 바운더리 — 완료 연장 = 서버(app_progress_as_of)가 준 누적 값(없는 bid는 0). 상태 = 그 값이 연장 전부면 '완료'
 * (119차: 골목길 doneOf는 완료만 센다), 아니면 비워 doneOf가 메인도로는 그 값을 쓰게. */
export function boundariesAsOf(boundaries, done) {
  const by = new Map(done.map((d) => [d.bid, d.done_m]));
  return boundaries.map((b) => {
    const d = by.get(b.bid) ?? 0;
    return { ...b, status: (b.length_m ?? 0) > 0 && d >= b.length_m ? '완료' : '', done_m: d };
  });
}

/** 속도(m/일) = 완료 연장 ÷ 일한 날 수 — 일한 날 = 주행(daily km > 0) 또는 그날 완료(daily_done done_m > 0)가 있는 날(겹치면 한 번). 없으면 null.
 * ponytail: daily_done은 대시보드가 준 14일만 — 그 앞 날은 주행(daily_km, 전체 기간)으로만 센다.
 * 130차: until('YYYY-MM-DD') = 그 날까지만 센다(조사자별 진행 현황의 지난 날 기준 누적 보기). */
export function paceOf(dash, name, done_m, until = null) {
  const days = new Set();
  const upTo = (d) => !until || d.day <= until;
  for (const d of dash.daily ?? []) if (d.name === name && d.km > 0 && upTo(d)) days.add(d.day);
  for (const d of dash.daily_done ?? []) if (d.name === name && d.done_m > 0 && upTo(d)) days.add(d.day);
  return days.size ? done_m / days.size : null;
}

/** 옮겨도 되는 바운더리 — 진행예정만(진행중·완료·현장 완료·수동 완료·사람이 고른 상태는 안 건드린다). 서버(app_assign_apply)도 진행예정만 받는다. */
export const movable = (b) => b.status === '진행예정' && !b.field_done && !b.manual_done && !b.status_by_hand;

/** 60차 Amendment 2 [수동 배분]: from(이름, null = 미배정)의 그 상태 바운더리 중 옮길 수 있는 것(bid 순).
 * 진행예정 = movable 그대로. 진행중 = 현장 완료·손 완료가 아닌 것(담당자만 바뀌고 한 조사는 그대로 — 화면이 경고를 띄운다). */
export function manualCandidates(boundaries, from, status = '진행예정') {
  const ok = status === '진행중' ? (b) => b.status === '진행중' && !b.field_done && !b.manual_done : movable;
  return boundaries.filter((b) => (b.assignee ?? null) === from && ok(b)).sort((a, b) => (a.bid < b.bid ? -1 : a.bid > b.bid ? 1 : 0));
}

const centerOf = (b) => { // 63차: 메인 링크 묶음은 링크 범위(link_box) 가운데
  const polygon = shapeOf(b);
  return polygon.length ? geom({ ...b, polygon }) : null;
};
const dist = (a, b) => (a && b ? Math.hypot(a.cx - b.cx, a.cy - b.cy) : Infinity);

/** moves [{bid, to}]를 반영한 사람별 요약 {이름: {count, total_m, done_m, rem_m, pct}} — names만(그 밖 사람은 안 셈). */
export function applyMoves(boundaries, names, moves) {
  const to = new Map(moves.map((m) => [m.bid, m.to]));
  const lists = new Map(names.map((n) => [n, []]));
  for (const b of boundaries) lists.get(to.get(b.bid) ?? b.assignee)?.push(b);
  return Object.fromEntries([...lists].map(([n, l]) => [n, summary(l)]));
}

/**
 * 재분배 계획. people = 참여자 [{name, pace}](pace = m/일 또는 null). 결정적(입력 순서와 상관없음).
 *   진행률 P = 완료 ÷ 배분 연장(배분 없는 사람은 계산에서 빠짐). 평균 = 참여자 P의 산술 평균.
 *   주는 사람(donors) = P < 평균, 받는 사람(receivers) = P > 평균.
 *   목표 남은 연장 T = 참여자 남은 연장 합 × 속도 / 속도 합(속도 없는 사람 = 아는 사람 평균, 아무도 없으면 똑같이 — mode 'equal').
 *   되풀이: 넘침(남은 − T)이 가장 큰 주는 사람의 옮길 수 있는(movable) 바운더리 중 — 모자람(T − 남은)이 있는 받는 사람에게 —
 *   그 바운더리 남은 연장 r이 0 < r < 2 × min(넘침, 모자람)(두 사람 다 목표에 더 가까워짐)인 쌍에서, 받는 사람의 지금 바운더리
 *   (옮겨 받은 것 포함) 중심까지 가장 가까운 것(같으면 bid, 이름 순). 맞는 쌍이 없으면 그 사람은 끝. 넘침·모자람이 0 이하가 되면 빠진다.
 * @returns {mode, avg, donors, receivers, target, before, after, moves: [{bid, kind, length_m, rem_m, from, to}]}
 */
export function planReassign(boundaries, people, opts = {}) {
  const names = [...new Set(people.map((p) => p.name))].sort(byName);
  const before = applyMoves(boundaries, names, []);
  const active = names.filter((n) => before[n].total_m > 0);
  const avg = active.length ? active.reduce((s, n) => s + before[n].pct, 0) / active.length : 0;
  const paceIn = new Map(people.map((p) => [p.name, Number.isFinite(p.pace) && p.pace > 0 ? p.pace : null]));
  const known = active.map((n) => paceIn.get(n)).filter((v) => v != null);
  const mode = known.length ? 'pace' : 'equal';
  const fill = known.length ? known.reduce((s, v) => s + v, 0) / known.length : 1;
  const w = new Map(active.map((n) => [n, paceIn.get(n) ?? fill]));
  const wSum = active.reduce((s, n) => s + w.get(n), 0);
  const remSum = active.reduce((s, n) => s + before[n].rem_m, 0);
  const target = Object.fromEntries(active.map((n) => [n, wSum > 0 ? (remSum * w.get(n)) / wSum : 0]));
  const eps = opts.eps ?? 1e-6;
  const donors = active.filter((n) => before[n].pct < avg - eps);
  const receivers = active.filter((n) => before[n].pct > avg + eps);

  const rem = new Map(active.map((n) => [n, before[n].rem_m]));
  const sorted = [...boundaries].sort((a, b) => byName(a.bid, b.bid));
  const centers = new Map(sorted.map((b) => [b.bid, centerOf(b)]));
  // 후보 → 받는 사람마다 가장 가까운 거리(받을 때마다 줄어든다). ponytail: 후보 × 받는 사람 바운더리 O(n·m) 한 번 — 도시당 수천 개면 충분.
  const cands = new Map(donors.map((d) => [d, sorted.filter((b) => b.assignee === d && movable(b) && (b.length_m ?? 0) - doneOf(b) > 0)]));
  const near = new Map();
  for (const list of cands.values()) {
    for (const c of list) {
      const m = new Map();
      for (const q of receivers) {
        let best = Infinity;
        for (const b of sorted) if (b.assignee === q) best = Math.min(best, dist(centers.get(c.bid), centers.get(b.bid)));
        m.set(q, best);
      }
      near.set(c.bid, m);
    }
  }
  // 107차(사용자 11-24 「진행중·완료가 여기저기 떨어져 비효율」): 덩어리 유지 — 폴리곤 있는 바운더리끼리 이웃 표(cluster.js와 같은 기준).
  // 주는 사람 덩어리를 더 쪼개는 후보(빼면 조각 수가 늘어남)는 안 고르고, 받는 사람 덩어리에 맞닿은 후보를 먼저(그다음 가까운 순).
  const poly = sorted.filter((b) => b.polygon?.some((r) => r?.length));
  const idx = new Map(poly.map((b, i) => [b.bid, i]));
  const nb = neighborTable(poly.map(geom));
  const own = new Map(names.map((n) => [n, new Set(poly.filter((b) => b.assignee === n).map((b) => idx.get(b.bid)))]));
  const pieces = (set) => {
    let n = 0;
    const seen = new Set();
    for (const s of set) {
      if (seen.has(s)) continue;
      n += 1;
      const q = [s];
      seen.add(s);
      while (q.length) for (const j of nb[q.pop()]) if (set.has(j) && !seen.has(j)) seen.add(j), q.push(j);
    }
    return n;
  };
  const keepsWhole = (d, bid) => {
    const i = idx.get(bid);
    const set = own.get(d);
    if (i == null || !set?.has(i)) return true; // 폴리곤 없음(메인 링크 묶음 등) — 덩어리 검사 밖
    const after = new Set(set);
    after.delete(i);
    return pieces(after) <= pieces(set);
  };
  const touches = (q, bid) => {
    const i = idx.get(bid);
    return i != null && nb[i].some((j) => own.get(q)?.has(j));
  };
  const moves = [];
  const left = new Set(donors);
  while (left.size) {
    const d = [...left].sort((a, b) => rem.get(b) - target[b] - (rem.get(a) - target[a]) || byName(a, b))[0];
    const e = rem.get(d) - target[d];
    if (e <= eps) {
      left.delete(d);
      continue;
    }
    let pick = null;
    for (const c of cands.get(d)) {
      const r = (c.length_m ?? 0) - doneOf(c);
      if (!keepsWhole(d, c.bid)) continue;
      for (const q of receivers) {
        const f = target[q] - rem.get(q);
        if (f <= eps || !(r < 2 * Math.min(e, f))) continue;
        const dd = near.get(c.bid).get(q);
        const t = touches(q, c.bid) ? 0 : 1; // 맞닿은 것 먼저
        if (!pick || t < pick.t || (t === pick.t && (dd < pick.dd || (dd === pick.dd && (c.bid < pick.c.bid || (c.bid === pick.c.bid && q < pick.q)))))) pick = { c, q, r, dd, t };
      }
    }
    if (!pick) {
      left.delete(d);
      continue;
    }
    const { c, q, r } = pick;
    moves.push({ bid: c.bid, kind: c.kind ?? 'alley', length_m: c.length_m ?? 0, rem_m: r, from: d, to: q });
    rem.set(d, rem.get(d) - r);
    rem.set(q, rem.get(q) + r);
    cands.set(d, cands.get(d).filter((x) => x !== c));
    if (idx.has(c.bid)) {
      own.get(d)?.delete(idx.get(c.bid));
      own.get(q)?.add(idx.get(c.bid));
    }
    // 받은 바운더리도 그 사람 구역 — 남은 후보의 거리를 줄인다
    for (const list of cands.values()) for (const x of list) near.get(x.bid).set(q, Math.min(near.get(x.bid).get(q), dist(centers.get(x.bid), centers.get(c.bid))));
  }
  return { mode, avg, donors, receivers, target, before, after: applyMoves(boundaries, names, moves), moves };
}

/** 107차(사용자 11-24 「일정도 바운더리 이름 순서대로」): 재분배로 받은 바운더리의 주차 = 받는 사람이 가진(앞서 받은 것 포함) 바운더리 중
 * 이름이 바로 앞인 것의 주차(없으면 바로 뒤인 것의 주차, 둘 다 없으면 원래 주차) — 받는 사람 일정이 이름 순서를 유지한다.
 * moves 순서대로. 반환 Map(bid → week | null). 이름 비교 = assignweeks.js byName(숫자는 수로). */
export function weekByName(boundaries, moves) {
  const cmp = (a, b) => a.localeCompare(b, 'ko', { numeric: true });
  const byBid = new Map(boundaries.map((b) => [b.bid, b]));
  const held = new Map(); // 이름 → [{bid, week}]
  for (const b of boundaries) if (b.assignee && Number.isInteger(b.week)) held.set(b.assignee, [...(held.get(b.assignee) ?? []), { bid: b.bid, week: b.week }]);
  const out = new Map();
  for (const m of moves) {
    const mine = (held.get(m.to) ?? []).filter((x) => x.bid !== m.bid).sort((a, b) => cmp(a.bid, b.bid));
    const before = mine.filter((x) => cmp(x.bid, m.bid) < 0).at(-1);
    const after = mine.find((x) => cmp(x.bid, m.bid) > 0);
    const own = byBid.get(m.bid)?.week;
    const week = before?.week ?? after?.week ?? (Number.isInteger(own) ? own : null);
    out.set(m.bid, week);
    if (Number.isInteger(week)) held.set(m.to, [...mine, { bid: m.bid, week }]);
  }
  return out;
}
