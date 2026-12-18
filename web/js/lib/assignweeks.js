// 주차별 자동 배분 — 107차(사용자 11-24 「조사자별로 바운더리 거리가 최대한 붙게 · 일정도 바운더리 이름 순서대로」):
// 기간 전체에서 사람별 인접 묶음(clusterSweep)을 먼저 나누고, 각자 묶음(고정 포함)을 이름 순서로 그 사람 근무 주에 붓는다.
// (예전: 주차 구역을 먼저 만들고 그 안에서 사람별 — 한 사람 바운더리가 주마다 다른 동네로 흩어졌다.) 순수 함수.
import { planWeeks } from './weeks.js';
import { seedOf, geom } from './cluster.js';

/**
 * units [{bid, polygon, length_m}], people [{name, from?, to?, exclude_weekdays?, carry_m?}], 기간 from~to.
 * 그 사람 주 몫 cap = (총 연장 + 고정 합 + Σcarry) × 그 주 그 사람 근무일 / 전체 인·일 − (첫 근무 주면) carry, 0 미만은 0
 * (carry_m = 진행 중 남은 연장, 첫 근무 주에 이미 든 짐).
 * 107차: ① 사람 자동 목표 = Σ주 cap − 고정, 합을 자동 연장에 맞춰 비례 → clusterSweep 한 번(사람마다 붙은 덩어리)
 *        ② 사람마다 고정 + 자동을 바운더리 이름 순서(byName)로 그 사람 근무 주에 붓는다 — 몫을 넘기면(초과 > 모자람) 다음 주,
 *           마지막 근무 주는 남은 것 전부. 주 안 bids도 이름 순서(일일 계획이 이 순서로 날을 채운다).
 * 108차 anchors = Map(name → 단위[]) — 그 사람이 이미 하던 곳(진행중, 없으면 완료). 그 중심(고정이 있으면 고정 포함)을 씨앗으로
 *   matchToAnchors(clusterSweep 덩어리 자리 ↔ 사람을 하던 곳 거리 합 최소로 짝지음). 씨앗이 하나도 없으면 예전처럼 clusterSweep(서쪽 끝부터).
 * 근무일 없는 사람은 빠짐. 같은 이름 두 번 → Error('dup_person'), 근무일이 전혀 없으면 Error('no_workdays'),
 * 근무일 없는 사람에게 고정 → Error('pin_no_days', e.person).
 * @returns {items: [{bid, name, week}], weeks: [{week, start, end, assigned_m, people: [{name, days, carry_m, count, assigned_m, per_day_m, dates, bids,
 *   pinned_m, pin_count}]}], shares(전체 몫, 고정 포함·carry 뺌), over(고정 > 몫인 이름 — 자동 0)}
 */
// opts.group: 'person'(기본, 107차 조사자별로 붙게) | 'week'(12-18 주차별로 붙게 — weekLoop 참고)
export function assignByWeeks(units, people, from, to, offWeekly, pinned = new Map(), anchors = new Map(), opts = {}) { // offWeekly = 휴무 요일(43차, 없으면 일·월)
  const plan = planWeeks(from, to, people, offWeekly);
  const allDays = plan.reduce((s, w) => s + w.totalDays, 0);
  if (!allDays) throw new Error('no_workdays');
  const pinsOf = (n) => pinned.get(n) ?? [];
  const lenOf = (us) => us.reduce((s, u) => s + u.length_m, 0);
  const total = units.reduce((s, u) => s + u.length_m, 0);
  const byBid = new Map(units.map((u) => [u.bid, u]));
  const carryOf = new Map(people.map((p) => [p.name, p.carry_m ?? 0]));
  const firstWeek = new Map();
  for (const w of plan) for (const p of people) if (w.perPerson[p.name] > 0 && !firstWeek.has(p.name)) firstWeek.set(p.name, w.week);
  const carryAt = (name, w) => (firstWeek.get(name) === w.week ? carryOf.get(name) : 0);
  const grand = total + people.reduce((s, p) => s + lenOf(pinsOf(p.name)) + (firstWeek.has(p.name) ? carryOf.get(p.name) : 0), 0);
  for (const p of people) if (pinsOf(p.name).length && !firstWeek.has(p.name)) throw Object.assign(new Error('pin_no_days'), { person: p.name });
  const shares = {};
  for (const p of people) shares[p.name] = plan.reduce((s, w) => s + (grand * w.perPerson[p.name]) / allDays, 0) - (firstWeek.has(p.name) ? carryOf.get(p.name) : 0);
  const over = people.filter((p) => pinsOf(p.name).length && lenOf(pinsOf(p.name)) > shares[p.name] + 1e-6).map((p) => p.name);
  // 주 몫(cap) — 예전 주차·사람 목표와 같은 식: 그 주 그 사람 근무일 비례 − 첫 근무 주 carry(0 미만은 0).
  const cap = (name, w) => Math.max(0, (grand * w.perPerson[name]) / allDays - carryAt(name, w));
  // 사람 자동 목표 = 그 사람 주 몫 합 − 고정(0 미만 0). 합이 자동 단위 합과 같게 비례로 맞춘다(clusterSweep 마지막 덩어리는 반올림 몫만).
  const workers = people.filter((p) => firstWeek.has(p.name));
  // 12-18 opts.prefer = Map(이름 → 'N'…'SW'|'C') — 배분 지시(「A는 북쪽 위주로」). 그 사람 씨앗을 대상 영역의 그쪽 끝으로 바꾼다.
  const prefer = opts.prefer ?? new Map();
  const byWeek = opts.group === 'week'
    ? weekLoop(units, workers, plan, cap, pinsOf, anchors, prefer)
    : personFirst(units, workers, plan, cap, pinsOf, anchors, lenOf, total, byBid, prefer);
  const items = [];
  const weeks = plan.map((w) => {
    const ps = people.filter((p) => w.perPerson[p.name] > 0).map((p) => {
      const got = byWeek.get(`${w.week}|${p.name}`) ?? [];
      const bids = got.map((x) => x.u.bid); // 일일 계획이 이 순서로 날을 채운다
      for (const bid of bids) items.push({ bid, name: p.name, week: w.week });
      const assigned_m = lenOf(got.map((x) => x.u));
      const pins = got.filter((x) => x.pin);
      const days = w.perPerson[p.name];
      const carry_m = carryAt(p.name, w); // 첫 근무 주에만
      return { name: p.name, days, carry_m, count: bids.length, assigned_m, per_day_m: (carry_m + assigned_m) / days, dates: w.dates[p.name], bids,
        pinned_m: lenOf(pins.map((x) => x.u)), pin_count: pins.length };
    });
    return { week: w.week, start: w.start, end: w.end, assigned_m: ps.reduce((s, p) => s + p.assigned_m, 0), people: ps };
  });
  return { items, weeks, shares, over };
}

/** 107차 조사자별: 사람마다 붙은 덩어리(matchToAnchors)를 먼저 만들고 바운더리 이름 순서로 그 사람 근무 주에 붓는다.
 * 반환 Map('주|이름' → [{u, pin}]). */
function personFirst(units, workers, plan, cap, pinsOf, anchors, lenOf, total, byBid, prefer) {
  const raw = workers.map((p) => Math.max(0, plan.reduce((s, w) => s + cap(p.name, w), 0) - lenOf(pinsOf(p.name))));
  const rawSum = raw.reduce((s, v) => s + v, 0);
  const tgts = workers.map((p, i) => ({ key: p.name, target_m: rawSum > 0 ? (total * raw[i]) / rawSum : total / workers.length,
    seed: (prefer.get(p.name) && towards(units, prefer.get(p.name))) || seedOf([...(anchors.get(p.name) ?? []), ...pinsOf(p.name)]) }));
  const groups = !workers.length ? [] : matchToAnchors(units, tgts);
  const autoOf = new Map(groups.map((g) => [g.key, g.bids.map((b) => byBid.get(b))]));
  // 사람마다 (고정 + 자동)을 이름 순서로 그 사람 근무 주에 붓는다 — 일정 = 바운더리 이름 순서(사용자 11-24).
  // 몫을 넘기면(초과 > 모자람, clusterSweep와 같은 규칙) 다음 주, 마지막 근무 주는 남은 것 전부.
  const byWeek = new Map(); // '주|이름' → [{u, pin}]
  for (const p of workers) {
    const pinSet = new Set(pinsOf(p.name).map((u) => u.bid));
    const mine = [...pinsOf(p.name), ...(autoOf.get(p.name) ?? [])].sort((a, b) => byName(a.bid, b.bid));
    const ws = plan.filter((w) => w.perPerson[p.name] > 0);
    let k = 0;
    let acc = 0;
    for (const u of mine) {
      while (k < ws.length - 1 && acc + u.length_m - cap(p.name, ws[k]) > cap(p.name, ws[k]) - acc) {
        k += 1;
        acc = 0;
      }
      const key = `${ws[k].week}|${p.name}`;
      byWeek.set(key, [...(byWeek.get(key) ?? []), { u, pin: pinSet.has(u.bid) }]);
      acc += u.length_m;
    }
  }
  return byWeek;
}

/** 12-18 주차별(사용자 「조사자별로 가까이 묶는 거 말고 주차별로 가까이 묶어서 순서대로 한바퀴 · 이전 주차, 다음 주차는 붙어있어야」):
 * ① 바운더리를 도시 중심에서 본 각도순(loopOrder)으로 한 줄 세운다 → 한 바퀴.
 *    시작 = 하던 곳(진행중, 없으면 완료) 평균 방향, 없으면 서쪽.
 * ② 그 줄을 주 몫(그 주 사람 몫 합, 고정 포함) 비례로 앞에서부터 자른다 → 1주차·2주차…가 줄 위에서 이어 붙는다.
 * ③ 주 안에서는 그 주 사람들에게 matchToAnchors(반씩 나누기 + 맞바꾸기)로 나눈다. 씨앗 = 그 사람 지난주 자리(없으면 하던 곳).
 *    고정은 줄 위 자리의 주에 그 사람 몫으로(그 주에 근무가 없으면 가장 가까운 근무 주).
 * 주 안·사람 안 순서는 줄 순서(일일 계획이 이 순서로 날을 채운다 — 날도 이어서 돈다).
 * ponytail: 각도 부채꼴 — 주가 아주 많으면(10주+) 부채꼴이 가늘어지고, 강·큰 도로로 갈린 곳을 같은 주로 묶을 수 있다.
 *   문제 되면 바깥·안쪽 고리로 나누거나 순서를 이웃 표로 다듬기. */
function weekLoop(units, workers, plan, cap, pinsOf, anchors, prefer) {
  const pinOwner = new Map();
  for (const p of workers) for (const u of pinsOf(p.name)) pinOwner.set(u.bid, p.name);
  const all = [...units, ...workers.flatMap((p) => pinsOf(p.name))];
  const seed = seedOf(workers.flatMap((p) => anchors.get(p.name) ?? [])); // 고정은 앞으로 할 곳이라 시작점에 안 넣는다
  const order = loopOrder(all, seed);
  const rank = new Map(order.map((u, i) => [u.bid, i]));
  // ② 주 자르기 — 일할 사람이 있는 주만, 몫 합에 비례
  const ws = plan.filter((w) => workers.some((p) => w.perPerson[p.name] > 0));
  const wcap = ws.map((w) => workers.reduce((s, p) => s + (w.perPerson[p.name] > 0 ? cap(p.name, w) : 0), 0));
  const capSum = wcap.reduce((s, v) => s + v, 0);
  const len = order.reduce((s, u) => s + u.length_m, 0);
  const want = wcap.map((c) => (capSum > 0 ? (len * c) / capSum : len / ws.length));
  const weekOf = new Map();
  let k = 0;
  let acc = 0;
  let edge = want[0];
  for (const u of order) {
    while (k < ws.length - 1 && acc + u.length_m / 2 > edge) edge += want[++k];
    weekOf.set(u.bid, k);
    acc += u.length_m;
  }
  // 고정 — 그 사람이 그 주에 근무가 없으면 가장 가까운 근무 주
  for (const [bid, name] of pinOwner) {
    const at = weekOf.get(bid);
    if (ws[at].perPerson[name] > 0) continue;
    const mine = ws.map((w, i) => i).filter((i) => ws[i].perPerson[name] > 0);
    weekOf.set(bid, mine.sort((a, b) => Math.abs(a - at) - Math.abs(b - at) || a - b)[0]);
  }
  // ③ 주 안 사람 나누기
  const byWeek = new Map();
  const last = new Map(); // 이름 → 지난주 자리 씨앗
  ws.forEach((w, i) => {
    const here = order.filter((u) => weekOf.get(u.bid) === i);
    const who = workers.filter((p) => w.perPerson[p.name] > 0);
    const put = (name, u, pin) => {
      const key = `${w.week}|${name}`;
      byWeek.set(key, [...(byWeek.get(key) ?? []), { u, pin }]);
    };
    const pinLen = new Map();
    for (const u of here) {
      const o = pinOwner.get(u.bid);
      if (o) pinLen.set(o, (pinLen.get(o) ?? 0) + u.length_m);
    }
    let free = here.filter((u) => !pinOwner.has(u.bid));
    const want = (p) => Math.max(0, cap(p.name, w) - (pinLen.get(p.name) ?? 0));
    const got = new Map();
    for (const u of here) if (pinOwner.has(u.bid)) got.set(u.bid, pinOwner.get(u.bid));
    // 12-18 배분 지시 선호 방향: 그 주 부채꼴의 그쪽 끝에서 가까운 것부터 그 사람 몫만큼 먼저 떼어 준다(이름 순)
    for (const p of who.filter((q) => prefer.get(q.name)).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const pt = towards(free, prefer.get(p.name));
      if (!pt) continue;
      const g = (u) => geom(u);
      const near = [...free].sort((a, b) => Math.hypot(g(a).cx - pt.x, g(a).cy - pt.y) - Math.hypot(g(b).cx - pt.x, g(b).cy - pt.y) || (a.bid < b.bid ? -1 : 1));
      let acc = 0;
      const take = new Set();
      for (const u of near) {
        if (acc + u.length_m / 2 > want(p)) break;
        take.add(u.bid);
        acc += u.length_m;
      }
      for (const b of take) got.set(b, p.name);
      free = free.filter((u) => !take.has(u.bid));
    }
    const rest = who.filter((p) => !prefer.get(p.name));
    let tgts = (rest.length ? rest : who).map((p) => ({ key: p.name, target_m: want(p),
      seed: last.get(p.name) ?? seedOf([...(anchors.get(p.name) ?? []), ...pinsOf(p.name)]) }));
    if (free.length && !tgts.some((t) => t.target_m > 0)) tgts = tgts.map((t) => ({ ...t, target_m: 1 })); // 몫이 다 0이어도 버리지 않게
    if (free.length) for (const g of matchToAnchors(free, tgts)) for (const b of g.bids) got.set(b, g.key);
    for (const u of here) put(got.get(u.bid), u, pinOwner.has(u.bid)); // 줄 순서
    for (const p of who) {
      const s = seedOf((byWeek.get(`${w.week}|${p.name}`) ?? []).map((x) => x.u));
      if (s) last.set(p.name, s);
    }
  });
  for (const [key, xs] of byWeek) byWeek.set(key, xs.sort((a, b) => rank.get(a.u.bid) - rank.get(b.u.bid)));
  return byWeek;
}

const DIR = { N: [0, 1], S: [0, -1], E: [1, 0], W: [-1, 0], NE: [1, 1], NW: [-1, 1], SE: [1, -1], SW: [-1, -1], C: [0, 0] };
/** 12-18 선호 방향 씨앗 — 단위들 중심 네모의 그쪽 끝(가운데 C는 중심). 위치 있는 단위가 없거나 모르는 방향이면 null. */
export function towards(units, dir) {
  const d = DIR[dir];
  const g = units.map(geom).filter((v) => Number.isFinite(v.cx));
  if (!d || !g.length) return null;
  const [x0, x1] = [Math.min(...g.map((v) => v.cx)), Math.max(...g.map((v) => v.cx))];
  const [y0, y1] = [Math.min(...g.map((v) => v.cy)), Math.max(...g.map((v) => v.cy))];
  return { x: (x0 + x1) / 2 + (d[0] * (x1 - x0)) / 2, y: (y0 + y1) / 2 + (d[1] * (y1 - y0)) / 2 };
}

/** 바퀴 순서 —연장 가중 도시 중심에서 본 각도순(같은 각이면 가까운 것 먼저). 위치 없는 단위는 끝에. 결정적(bid 순).
 * start(씨앗 {x,y})가 있으면 그 방향부터, 없으면 서쪽부터 반시계로 돈다 — 줄을 앞에서부터 자르면 부채꼴 주차가 이어 붙고
 * 마지막 주가 첫 주 옆에 온다. 메카 실데이터(12-18, 진행예정 골목 97개·6명): 4주 주차 퍼짐 조사자별 13~14 km → 6~9 km,
 * 8주 → 4.5~7 km. 버린 것: 무어 곡선(64×64 격자 닫힌 힐베르트) — 한 주가 빈 땅을 건너 두 동네로 갈렸다(퍼짐 12 km). */
export function loopOrder(units, start = null) {
  const X = (x) => x * KM_X, Y = (y) => y * KM_Y;
  const g = units.map(geom);
  const ok = g.filter((v) => Number.isFinite(v.cx));
  const rest = g.filter((v) => !Number.isFinite(v.cx)).map((v) => v.u);
  if (!ok.length) return rest;
  const L = ok.reduce((s, v) => s + v.u.length_m, 0) || 1;
  const mx = ok.reduce((s, v) => s + X(v.cx) * v.u.length_m, 0) / L;
  const my = ok.reduce((s, v) => s + Y(v.cy) * v.u.length_m, 0) / L;
  const a0 = start ? Math.atan2(Y(start.y) - my, X(start.x) - mx) : Math.PI;
  const TAU = 2 * Math.PI;
  const ang = (v) => (((Math.atan2(Y(v.cy) - my, X(v.cx) - mx) - a0) % TAU) + TAU) % TAU;
  const dist = (v) => Math.hypot(X(v.cx) - mx, Y(v.cy) - my);
  return ok.map((v) => ({ v, a: ang(v), d: dist(v) }))
    .sort((p, q) => p.a - q.a || p.d - q.d || (p.v.u.bid < q.v.u.bid ? -1 : 1))
    .map((s) => s.v.u).concat(rest);
}

/** 바운더리 이름 순서 — ZD_002 < ZD_010(숫자는 수로). reassign.js weekByName도 같은 규칙. */
export const byName = (a, b) => a.localeCompare(b, 'ko', { numeric: true });

/** 64차: 대상 단위 units [{bid,…}] 중 고정(pins = Map(bid → 이름) 또는 [bid, 이름] 쌍 목록)을 뺀다. 반환 free(units 순서) · byName(이름 → 단위[],
 * units 순서) · outside(대상에 없는 고정 bid, 정렬 — 받지 않고 화면이 알린다). 순수 함수. */
export function applyPins(units, pins) {
  const pinOf = new Map(pins);
  const byName = new Map();
  const free = [];
  for (const u of units) {
    const name = pinOf.get(u.bid);
    if (name == null) free.push(u);
    else byName.set(name, [...(byName.get(name) ?? []), u]);
  }
  const have = new Set(units.map((u) => u.bid));
  return { free, byName, outside: [...pinOf.keys()].filter((b) => !have.has(b)).sort() };
}

/** 140차(사용자 11-26 「그래도 지금 분배가 너무 떨어져 있어 … 더 좋은 방법」): 반씩 나누기 + 맞바꾸기 — 모든 배분(씨앗 있든 없든)이 이걸 쓴다.
 * ① 반씩 나누기 — 지금 영역의 긴 축(km 기준 가로·세로 중 긴 쪽)으로 단위 중심을 정렬하고, 사람들을 그 축 위 씨앗(하던 곳) 위치 순으로
 *   반(앞 ⌊k/2⌋명 · 나머지)으로 나눠 두 쪽 목표 합 비례로 자른다. 한 사람이 남을 때까지 되풀이 → 각자 뭉툭한 한 덩어리, 연장은 목표대로.
 *   씨앗 없는 사람은 축 가운데로 친다.
 * ② 맞바꾸기 — 두 사람 덩어리를 바꾸면 하던 곳 ↔ 덩어리 중심 거리 합이 줄고, 바꾼 뒤에도 둘 다 몫 ±10% 안이면 바꾼다(더 못 줄 때까지).
 * 제다 실데이터(11-26, 진행예정 128개·10명): 퍼짐(자기 중심까지 평균) 108차 5.2 km · 137차 9.8 km → 4.8 km, 가장 먼 바운더리 37.9 · 50.2 → 12.5 km,
 * 몫 96~105%, 하던 곳 거리 합 181.6 · 189.0 → 177.2 km. 버린 것: 137차 「하던 곳 옆 + 남은 몫 덩어리」(사람마다 두 동네가 34~50 km 떨어짐),
 * 하던 곳에서 이웃만 키우기(몫 10~209%), 거리 우선 + 몫 여유(퍼짐 6.8~7.9 km). 남은 진행예정 대부분이 하던 곳에서 멀어 「하던 곳 거리」는
 * 어떤 방식도 거의 같다 — 모이기에서 차이가 난다. 폴리곤 없는 단위(위치 없음)는 가장 덜 찬 사람에게. 결정적(같은 좌표면 bid 순).
 * ponytail: 축 정렬 컷 — 강·큰 도로로 갈린 동네를 한 덩어리로 묶을 수 있다(조각 수 최대 3, 거리는 가까움). 필요해지면 컷 위치를 이웃 표로 다듬기. */
const KM_X = 103, KM_Y = 111; // 경위도 1° ≈ km(위도 22° 부근 — 축 길이 비교에만)
const SWAP_TOL = 0.1;

function matchToAnchors(units, tgts) {
  const g = units.map(geom);
  const placed = (i) => Number.isFinite(g[i].cx);
  const live = tgts.filter((t) => t.target_m > 0);
  const out = new Map(tgts.map((t) => [t.key, []]));
  if (!live.length) return tgts.map((t) => ({ key: t.key, bids: [], total_m: 0 }));
  const rec = (idx, tl) => {
    if (tl.length === 1 || !idx.length) {
      out.get(tl[0].key).push(...idx);
      return;
    }
    const span = (k) => Math.max(...idx.map((i) => g[i][k])) - Math.min(...idx.map((i) => g[i][k]));
    const ax = span('cx') * KM_X >= span('cy') * KM_Y ? 'cx' : 'cy';
    const sx = ax === 'cx' ? 'x' : 'y';
    const sorted = [...idx].sort((a, b) => g[a][ax] - g[b][ax] || (g[a].u.bid < g[b].u.bid ? -1 : 1));
    const mid = (g[sorted[0]][ax] + g[sorted[sorted.length - 1]][ax]) / 2;
    const tls = [...tl].sort((a, b) => (a.seed?.[sx] ?? mid) - (b.seed?.[sx] ?? mid) || (a.key < b.key ? -1 : 1));
    const A = tls.slice(0, Math.floor(tls.length / 2));
    const B = tls.slice(A.length);
    const ta = A.reduce((s, t) => s + t.target_m, 0);
    const tb = B.reduce((s, t) => s + t.target_m, 0);
    const want = (sorted.reduce((s, i) => s + g[i].u.length_m, 0) * ta) / (ta + tb);
    let acc = 0;
    let cut = 0;
    while (cut < sorted.length && acc + g[sorted[cut]].u.length_m / 2 <= want) acc += g[sorted[cut++]].u.length_m;
    rec(sorted.slice(0, cut), A);
    rec(sorted.slice(cut), B);
  };
  rec(g.map((_, i) => i).filter(placed), live);
  const lenOf = (idx) => idx.reduce((s, i) => s + g[i].u.length_m, 0);
  for (let i = 0; i < g.length; i++) {
    if (placed(i)) continue;
    const t = [...live].sort((a, b) => lenOf(out.get(a.key)) / a.target_m - lenOf(out.get(b.key)) / b.target_m)[0];
    out.get(t.key).push(i);
  }
  // ② 맞바꾸기
  const center = (idx) => {
    const ps = idx.filter(placed);
    return ps.length ? { x: ps.reduce((s, i) => s + g[i].cx, 0) / ps.length, y: ps.reduce((s, i) => s + g[i].cy, 0) / ps.length } : null;
  };
  const cost = (t, idx) => {
    const c = center(idx);
    return t.seed && c ? Math.hypot((t.seed.x - c.x) * KM_X, (t.seed.y - c.y) * KM_Y) : 0;
  };
  const fits = (t, idx) => Math.abs(lenOf(idx) / t.target_m - 1) <= SWAP_TOL;
  for (let better = true; better;) {
    better = false;
    for (let a = 0; a < live.length; a++) for (let b = a + 1; b < live.length; b++) {
      const [ta, tb] = [live[a], live[b]];
      const [ia, ib] = [out.get(ta.key), out.get(tb.key)];
      if (cost(ta, ib) + cost(tb, ia) < cost(ta, ia) + cost(tb, ib) - 1e-9 && fits(ta, ib) && fits(tb, ia)) {
        out.set(ta.key, ib);
        out.set(tb.key, ia);
        better = true;
      }
    }
  }
  return tgts.map((t) => {
    const idx = out.get(t.key);
    return { key: t.key, bids: idx.map((i) => g[i].u.bid), total_m: lenOf(idx) };
  });
}
