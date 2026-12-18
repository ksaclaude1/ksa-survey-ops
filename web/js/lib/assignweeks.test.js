import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignByWeeks } from './assignweeks.js';

const sq = (x, y, s = 0.01) => [[[x, y], [x, y + s], [x + s, y + s], [x + s, y], [x, y]]];
const units = [];
for (let c = 0; c < 10; c++) for (let r = 0; r < 4; r++) units.push({ bid: `${c}-${r}`, polygon: sq(c * 0.01, r * 0.01), length_m: 1000 });
const col = (bid) => Number(bid.split('-')[0]);
// 꼭짓점만 닿아도 이웃(설계: 꼭짓점/변 공유) → 8방향
function connected(bids) {
  const set = new Set(bids);
  const seen = new Set(bids.slice(0, 1));
  const q = bids.slice(0, 1);
  while (q.length) {
    const [c, r] = q.pop().split('-').map(Number);
    for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) { const n = `${c + dc}-${r + dr}`; if (set.has(n) && !seen.has(n)) seen.add(n), q.push(n); }
  }
  return seen.size === set.size;
}

test('assign_by_weeks_every_bid_once_and_proportional', () => {
  // 수~토(4일) + 화~토(5일), A·B 둘 다 → 주차 연장 8:10 인·일, 사람은 1:1
  const { items, weeks } = assignByWeeks(units, [{ name: 'A' }, { name: 'B' }], '2026-11-04', '2026-11-14');
  assert.equal(items.length, units.length);
  assert.equal(new Set(items.map((i) => i.bid)).size, units.length);
  assert.deepEqual(weeks.map((w) => w.assigned_m), [18000, 22000]); // 40000 × 8/18 = 17778 → 18단위, 나머지 22
  for (const w of weeks) {
    assert.equal(w.people.reduce((s, p) => s + p.assigned_m, 0), w.assigned_m);
    assert.ok(Math.abs(w.people[0].assigned_m - w.people[1].assigned_m) <= 1000);
  }
  assert.deepEqual(new Set(items.map((i) => i.week)), new Set([1, 2]));
  // 107차(사용자 11-24): 사람마다 기간 전체 덩어리가 붙어 있고, 일정은 바운더리 이름 순서 — 앞 주 이름이 모두 뒤 주보다 앞
  const byName = (a, b) => a.localeCompare(b, 'ko', { numeric: true });
  for (const n of ['A', 'B']) {
    assert.ok(connected(items.filter((i) => i.name === n).map((i) => i.bid)), n);
    const w1 = items.filter((i) => i.name === n && i.week === 1).map((i) => i.bid).sort(byName);
    const w2 = items.filter((i) => i.name === n && i.week === 2).map((i) => i.bid).sort(byName);
    assert.ok(byName(w1.at(-1), w2[0]) < 0, `${n}: ${w1.at(-1)} < ${w2[0]}`);
  }
  // A·B 덩어리는 서로 섞이지 않는다(한쪽 끝부터 사람별) — 열 범위가 겹치는 칸은 경계 한 줄 이하
  const cols = (n) => items.filter((i) => i.name === n).map((i) => col(i.bid));
  assert.ok(Math.max(...cols('A')) <= Math.min(...cols('B')) + 1 || Math.max(...cols('B')) <= Math.min(...cols('A')) + 1);
  for (const w of weeks) for (const p of w.people) assert.deepEqual(p.bids, [...p.bids].sort(byName)); // 주 안도 이름 순서
});

test('assign_by_weeks_days_weight_skip_and_carry', () => {
  // A 5일, B는 금·토 쉼(3일), C는 2주차만 → 1주차엔 C 빠짐
  const people = [{ name: 'A', carry_m: 0 }, { name: 'B', exclude_weekdays: [5, 6] }, { name: 'C', from: '2026-11-17' }];
  const { items, weeks } = assignByWeeks(units, people, '2026-11-10', '2026-11-21');
  assert.deepEqual(weeks[0].people.map((p) => [p.name, p.days]), [['A', 5], ['B', 3]]);
  assert.deepEqual(weeks[1].people.map((p) => [p.name, p.days]), [['A', 5], ['B', 3], ['C', 5]]);
  assert.ok(weeks[0].people[0].assigned_m > weeks[0].people[1].assigned_m);
  assert.equal(items.length, units.length);
  assert.equal(new Set(items.map((i) => i.bid)).size, units.length);
  for (const w of weeks) for (const p of w.people) assert.equal(p.per_day_m, (p.carry_m + p.assigned_m) / p.days);

  // carry: A가 이미 많이 들고 있으면 첫 주 A 몫 0(음수 아님), 다음 주엔 안 뺀다
  const heavy = assignByWeeks(units, [{ name: 'A', carry_m: 1e9 }, { name: 'B' }], '2026-11-10', '2026-11-21');
  assert.equal(heavy.weeks[0].people[0].assigned_m, 0);
  assert.equal(heavy.weeks[0].people[0].carry_m, 1e9);
  assert.equal(heavy.weeks[1].people[0].carry_m, 0);
  assert.ok(heavy.weeks[1].people[0].assigned_m > 0);
  assert.throws(() => assignByWeeks(units, [{ name: 'A' }], '2026-11-08', '2026-11-09'), { message: 'no_workdays' });
});

test('assign_by_weeks_carry_independent_of_order', () => {
  // 리뷰 재현: 4x4 격자 16km, 둘 다 같은 5일, A carry 5km → 짐(21km)을 반씩: A 새로 ≈5.5, B ≈10.5 (순서 무관)
  const grid = [];
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) grid.push({ bid: `${c}-${r}`, polygon: sq(c * 0.01, r * 0.01), length_m: 1000 });
  for (const order of [['A', 'B'], ['B', 'A']]) {
    const people = order.map((name) => ({ name, carry_m: name === 'A' ? 5000 : 0 }));
    const { weeks } = assignByWeeks(grid, people, '2026-11-10', '2026-11-14');
    const got = Object.fromEntries(weeks[0].people.map((p) => [p.name, p.assigned_m]));
    assert.ok(Math.abs(got.A - 5500) <= 1000 && Math.abs(got.B - 10500) <= 1000, `${order}: ${JSON.stringify(got)}`);
    assert.equal(got.A + got.B, 16000);
  }
});

test('assign_by_weeks_carry_not_overloading_first_week', () => {
  // 2주(각 5일), A carry 4km: 짐 = 20+4 → 주당 12 — 1주차 새 연장 8, 2주차 12
  const grid = [];
  for (let c = 0; c < 10; c++) for (let r = 0; r < 2; r++) grid.push({ bid: `${c}-${r}`, polygon: sq(c * 0.01, r * 0.01), length_m: 1000 });
  const { weeks } = assignByWeeks(grid, [{ name: 'A', carry_m: 4000 }], '2026-11-10', '2026-11-21');
  assert.deepEqual(weeks.map((w) => w.assigned_m), [8000, 12000]);
  assert.throws(() => assignByWeeks(grid, [{ name: 'A' }, { name: 'A' }], '2026-11-10', '2026-11-21'), { message: 'dup_person' });
});

test('assign_by_weeks_blocked_days', () => {
  // B는 2주차가 다 막혀 1주차에만, 2주차는 A 혼자
  const { items, weeks } = assignByWeeks(units, [
    { name: 'A' },
    { name: 'B', blocked_days: ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'] },
  ], '2026-11-04', '2026-11-14');
  assert.equal(items.length, units.length);
  assert.deepEqual(weeks.map((w) => w.people.map((p) => [p.name, p.days])), [[['A', 4], ['B', 4]], [['A', 5]]]);
  assert.ok(!items.some((i) => i.name === 'B' && i.week === 2));
  // 다 막히면 근무일 없음
  assert.throws(() => assignByWeeks(units, [{ name: 'A', blocked_days: ['2026-11-04'] }], '2026-11-04', '2026-11-04'), { message: 'no_workdays' });
});

// ---- 64차: 고정 배분(applyPins + 고정을 이월처럼 센 목표) ----
import { applyPins } from './assignweeks.js';

test('b64_apply_pins_splits_free_and_by_name_rejects_outside', () => {
  const us = units.slice(0, 5);
  const pins = new Map([['0-1', 'A'], ['0-0', 'B'], ['9-9', 'A']]);
  const { free, byName, outside } = applyPins(us, pins);
  assert.deepEqual(free.map((u) => u.bid), ['0-2', '0-3', '1-0']);
  assert.deepEqual(byName.get('A').map((u) => u.bid), ['0-1']);
  assert.deepEqual(byName.get('B').map((u) => u.bid), ['0-0']);
  assert.deepEqual(outside, ['9-9']); // 대상 밖 bid는 받지 않고 알린다
  assert.deepEqual(applyPins(us, [['0-2', 'A']]).byName.get('A').map((u) => u.bid), ['0-2']); // [bid, name] 쌍 목록도
});

test('b64_pins_count_toward_share_like_carry', () => {
  // 1주(화~토 5일) A·B 같은 근무일, 40개×1km. A에 10개 고정 → 몫 각 20km → A 자동 10km, B 자동 20km
  const pinned = new Map([['A', units.filter((u) => col(u.bid) >= 8 || (col(u.bid) === 7 && Number(u.bid.split('-')[1]) <= 1))]]);
  const pinSet = new Set(pinned.get('A').map((u) => u.bid));
  const free = units.filter((u) => !pinSet.has(u.bid));
  const res = assignByWeeks(free, [{ name: 'A' }, { name: 'B' }], '2026-11-03', '2026-11-07', [0, 1], pinned);
  const by = (n) => res.weeks[0].people.find((p) => p.name === n);
  assert.equal(by('A').pinned_m, 10000);
  assert.equal(by('A').pin_count, 10);
  assert.equal(by('A').assigned_m, 20000); // 고정 10 + 자동 10
  assert.equal(by('B').assigned_m, 20000);
  assert.equal(res.items.length, 40);
  assert.equal(new Set(res.items.map((i) => i.bid)).size, 40);
  for (const b of pinSet) assert.equal(res.items.find((i) => i.bid === b).name, 'A');
  // 107차: 고정도 자동과 섞어 이름 순서(일정 = 이름 순서) — 예전엔 고정이 앞에
  assert.deepEqual(by('A').bids, [...by('A').bids].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true })));
  for (const b of pinSet) assert.ok(by('A').bids.includes(b));
  assert.equal(res.shares.A, 20000);
  assert.deepEqual(res.over, []);
});

test('b64_pins_poured_into_person_weeks_in_order', () => {
  // 2주(각 화~토 5일), A만, 20개×1km 중 A에 12개 고정 → 몫 = 주마다 10km → 고정은 1주 10개 + 2주 2개, 자동 8개는 2주
  const pinnedUnits = units.slice(0, 12);
  const free = units.slice(12, 20);
  const res = assignByWeeks(free, [{ name: 'A' }], '2026-11-03', '2026-11-14', [0, 1], new Map([['A', pinnedUnits]]));
  assert.deepEqual(res.weeks.map((w) => w.people[0].pin_count), [10, 2]);
  assert.deepEqual(res.weeks.map((w) => w.people[0].assigned_m), [10000, 10000]);
  assert.deepEqual(res.weeks.map((w) => w.assigned_m), [10000, 10000]);
});

test('b64_pins_over_share_get_no_auto_and_flagged', () => {
  const pinnedUnits = units.slice(0, 30); // A에 30km 고정, 전체 40km, A·B 반반이면 몫 20km
  const free = units.slice(30);
  const res = assignByWeeks(free, [{ name: 'A' }, { name: 'B' }], '2026-11-03', '2026-11-07', [0, 1], new Map([['A', pinnedUnits]]));
  const by = (n) => res.weeks[0].people.find((p) => p.name === n);
  assert.equal(by('A').assigned_m, 30000); // 자동 0
  assert.equal(by('B').assigned_m, 10000); // 나머지 전부
  assert.deepEqual(res.over, ['A']);
});

test('b64_pins_deterministic_and_no_pins_same_as_before', () => {
  const people = [{ name: 'A' }, { name: 'B', carry_m: 3000 }];
  const a = assignByWeeks(units, people, '2026-11-04', '2026-11-14');
  const b = assignByWeeks(units, people, '2026-11-04', '2026-11-14', [0, 1], new Map());
  assert.deepEqual(b.items, a.items);
  const pin = new Map([['B', [units[39], units[0]]]]);
  const free = units.slice(1, 39);
  const r1 = assignByWeeks(free, people, '2026-11-04', '2026-11-14', [0, 1], pin);
  const r2 = assignByWeeks([...free].reverse(), people, '2026-11-04', '2026-11-14', [0, 1], new Map([['B', [units[0], units[39]]]]));
  assert.deepEqual(r2.items.map((i) => `${i.bid}${i.name}${i.week}`).sort(), r1.items.map((i) => `${i.bid}${i.name}${i.week}`).sort());
});

test('b64_pin_person_without_days_throws', () => {
  assert.throws(() => assignByWeeks(units.slice(1), [{ name: 'A' }, { name: 'B', from: '2026-11-20', to: '2026-11-21' }], '2026-11-03', '2026-11-07', [0, 1],
    new Map([['B', [units[0]]]])), (e) => e.message === 'pin_no_days' && e.person === 'B');
});

// ---- 108차: 각자 하던 곳(진행중·완료) 옆에서부터 ----
test('b108_anchors_grow_from_each_person_area', () => {
  // A는 동쪽 끝(열 9)에서, B는 서쪽 끝(열 0)에서 하던 중 → A 덩어리는 동쪽, B는 서쪽. 사람 순서를 바꿔도 같다.
  const anchor = (c) => [{ bid: `X${c}`, polygon: sq(c * 0.01, 0.05), length_m: 0 }];
  for (const order of [['A', 'B'], ['B', 'A']]) {
    const people = order.map((name) => ({ name }));
    const { items } = assignByWeeks(units, people, '2026-11-03', '2026-11-07', [0, 1], new Map(), new Map([['A', anchor(9)], ['B', anchor(0)]]));
    const mean = (n) => { const c = items.filter((i) => i.name === n).map((i) => col(i.bid)); return c.reduce((a, b) => a + b, 0) / c.length; };
    assert.ok(mean('A') > mean('B'), `${order}: A ${mean('A')} B ${mean('B')}`);
    for (const n of ['A', 'B']) assert.ok(connected(items.filter((i) => i.name === n).map((i) => i.bid)), n);
    assert.equal(new Set(items.map((i) => i.bid)).size, units.length);
    const amt = (n) => items.filter((i) => i.name === n).length;
    assert.ok(Math.abs(amt('A') - amt('B')) <= 1, `${amt('A')} ${amt('B')}`); // 몫은 그대로 반반
  }
});

test('b108_anchor_only_some_people_rest_from_leftover', () => {
  // A만 동쪽에 씨앗, B·C는 없음 → A는 동쪽, B·C는 남은 서쪽을 서쪽 끝부터. 모든 단위 한 번.
  const res = assignByWeeks(units, [{ name: 'A' }, { name: 'B' }, { name: 'C' }], '2026-11-03', '2026-11-07', [0, 1], new Map(),
    new Map([['A', [{ bid: 'X', polygon: sq(0.095, 0.0), length_m: 0 }]]]));
  const mean = (n) => { const c = res.items.filter((i) => i.name === n).map((i) => col(i.bid)); return c.reduce((a, b) => a + b, 0) / c.length; };
  assert.ok(mean('A') > mean('B') && mean('A') > mean('C'));
  for (const n of ['A', 'B', 'C']) assert.ok(connected(res.items.filter((i) => i.name === n).map((i) => i.bid)), n); // 구석 조각이 남의 덩어리에 안 붙음
  assert.equal(res.items.length, units.length);
  assert.equal(new Set(res.items.map((i) => i.bid)).size, units.length);
});

test('b140_halving_compact_blocks_balanced_ordered_by_own_work', () => {
  // 20×4 격자(긴 쪽 = 가로), 넷이 서→동으로 하던 중(B 0, A 6, D 13, C 19). 140차 반씩 나누기: 각자 붙은 한 덩어리, 가로 폭이 몫만큼만
  // (흩어지지 않음 — 137차는 하던 곳 옆 + 먼 동네 두 덩어리로 갈렸다), 연장 고르게(±1), 하던 곳 순서대로 서→동.
  const wide = [];
  for (let c = 0; c < 20; c++) for (let r = 0; r < 4; r++) wide.push({ bid: `${c}-${r}`, polygon: sq(c * 0.01, r * 0.01), length_m: 1000 });
  const anchor = (c) => [{ bid: `X${c}`, polygon: sq(c * 0.01, 0.04), length_m: 0 }];
  const { items } = assignByWeeks(wide, ['A', 'B', 'C', 'D'].map((name) => ({ name })), '2026-11-03', '2026-11-07', [0, 1], new Map(),
    new Map([['A', anchor(6)], ['B', anchor(0)], ['C', anchor(19)], ['D', anchor(13)]]));
  const of = (n) => items.filter((i) => i.name === n).map((i) => i.bid);
  const cols = (n) => of(n).map(col);
  for (const n of ['A', 'B', 'C', 'D']) {
    assert.ok(connected(of(n)), n);
    assert.ok(Math.max(...cols(n)) - Math.min(...cols(n)) <= 5, `${n} ${cols(n)}`); // 몫 20칸 = 가로 5열
  }
  const m = (n) => cols(n).reduce((s, c) => s + c, 0) / cols(n).length;
  assert.ok(m('B') < m('A') && m('A') < m('D') && m('D') < m('C'));
  const n = ['A', 'B', 'C', 'D'].map((k) => of(k).length);
  assert.ok(Math.max(...n) - Math.min(...n) <= 1, n.join(' '));
  assert.equal(new Set(items.map((i) => i.bid)).size, wide.length);
});

test('b108_no_anchors_same_as_107', () => {
  const people = [{ name: 'A' }, { name: 'B' }];
  const a = assignByWeeks(units, people, '2026-11-04', '2026-11-14');
  const b = assignByWeeks(units, people, '2026-11-04', '2026-11-14', [0, 1], new Map(), new Map([['A', []], ['B', []]]));
  assert.deepEqual(b.items, a.items);
});

// 12-18 주차별 한 바퀴(opts.group 'week')

test('assign_by_weeks_group_week_loops_through_weeks', () => {
  const grid = [];
  for (let c = 0; c < 12; c++) for (let r = 0; r < 12; r++) grid.push({ bid: `${c}-${r}`, polygon: sq(c * 0.01, r * 0.01), length_m: 1000 });
  const people = [{ name: 'A' }, { name: 'B' }, { name: 'C' }];
  const { items, weeks } = assignByWeeks(grid, people, '2026-11-03', '2026-11-28', [0, 1], new Map(), new Map(), { group: 'week' });
  assert.equal(items.length, grid.length);
  assert.equal(new Set(items.map((i) => i.bid)).size, grid.length);
  assert.equal(weeks.length, 4);
  const wk = (n) => items.filter((i) => i.week === n).map((i) => i.bid);
  const touches = (as, bs) => as.some((a) => { const [c, r] = a.split('-').map(Number); return bs.some((b) => { const [d, s] = b.split('-').map(Number); return Math.abs(c - d) <= 1 && Math.abs(r - s) <= 1; }); });
  for (let n = 1; n <= 4; n++) {
    assert.ok(connected(wk(n)), `${n}주차 한 덩어리`);
    assert.ok(Math.abs(wk(n).length - 36) <= 2, `${n}주차 몫 ${wk(n).length}`);
  }
  for (let n = 1; n < 4; n++) assert.ok(touches(wk(n), wk(n + 1)), `${n}주차 ↔ ${n + 1}주차 붙음`);
  assert.ok(touches(wk(4), wk(1)), '마지막 주 ↔ 첫 주(한 바퀴)');
  for (const w of weeks) {
    for (const p of w.people) assert.ok(Math.abs(p.assigned_m - 12000) <= 3000, `${w.week}주 ${p.name} ${p.assigned_m}`);
  }
  // 기본(조사자별)은 그대로
  const a = assignByWeeks(grid, people, '2026-11-03', '2026-11-28', [0, 1]);
  const b = assignByWeeks(grid, people, '2026-11-03', '2026-11-28', [0, 1], new Map(), new Map(), { group: 'person' });
  assert.deepEqual(a.items, b.items);
});

test('assign_by_weeks_group_week_pins_and_anchor_start', () => {
  const grid = [];
  for (let c = 0; c < 8; c++) for (let r = 0; r < 8; r++) grid.push({ bid: `${c}-${r}`, polygon: sq(c * 0.01, r * 0.01), length_m: 1000 });
  const pin = grid.filter((u) => u.bid === '7-7');
  const free = grid.filter((u) => u.bid !== '7-7');
  // B는 2주차만 → 고정이 B 근무 없는 주에 떨어져도 B 근무 주로
  const people = [{ name: 'A' }, { name: 'B', from: '2026-11-10' }];
  const anchors = new Map([['A', grid.filter((u) => u.bid === '0-0')]]);
  const res = assignByWeeks(free, people, '2026-11-03', '2026-11-14', [0, 1], new Map([['B', pin]]), anchors, { group: 'week' });
  assert.equal(res.items.length, grid.length);
  const p = res.items.find((i) => i.bid === '7-7');
  assert.equal(p.name, 'B');
  assert.equal(p.week, 2);
  const w1 = res.items.filter((i) => i.week === 1).map((i) => i.bid);
  assert.ok(w1.includes('0-0') || w1.includes('0-1') || w1.includes('1-0'), '1주차가 하던 곳(0-0) 옆에서 시작');
});
test('assign_by_weeks_prefer_direction_puts_person_on_that_side', () => {
  const grid = [];
  for (let c = 0; c < 10; c++) for (let r = 0; r < 10; r++) grid.push({ bid: `${c}-${r}`, polygon: sq(c * 0.01, r * 0.01), length_m: 1000 });
  const people = ['A', 'B', 'C', 'D'].map((name) => ({ name }));
  const meanRow = (items, n) => { const rs = items.filter((i) => i.name === n).map((i) => Number(i.bid.split('-')[1])); return rs.reduce((s, v) => s + v, 0) / rs.length; };
  for (const group of ['person', 'week']) {
    for (const [who, dir] of [['A', 'N'], ['D', 'N'], ['B', 'S']]) {
      const { items } = assignByWeeks(grid, people, '2026-11-03', '2026-11-14', [0, 1], new Map(), new Map(), { group, prefer: new Map([[who, dir]]) });
      assert.equal(items.length, grid.length);
      const mine = meanRow(items, who);
      const others = people.filter((p) => p.name !== who).map((p) => meanRow(items, p.name));
      if (dir === 'N') assert.ok(others.every((m) => mine >= m), `${group} ${who} 북쪽: ${mine} vs ${others}`);
      else assert.ok(others.every((m) => mine <= m), `${group} ${who} 남쪽: ${mine} vs ${others}`);
    }
  }
});