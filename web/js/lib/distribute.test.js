import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distribute, carryOf } from './distribute.js';

function byName(perPerson) {
  return Object.fromEntries(perPerson.map((p) => [p.name, p]));
}

test('distribute_proportional', () => {
  // 300km를 days 비례(10:5 = 2:1)로 — 200000 / 100000.
  const boundaries = [
    { bid: 'b1', length_m: 200000 },
    { bid: 'b2', length_m: 100000 },
  ];
  const people = [
    { name: 'A', days: 10, carry_m: 0 },
    { name: 'B', days: 5, carry_m: 0 },
  ];
  const { perPerson } = distribute(boundaries, people);
  const p = byName(perPerson);
  assert.equal(p.A.assigned_m, 200000);
  assert.equal(p.B.assigned_m, 100000);
});

test('distribute_1_vs_30_days', () => {
  const boundaries = Array.from({ length: 5 }, (_, i) => ({ bid: `b${i}`, length_m: 10000 }));
  const people = [
    { name: 'Light', days: 1, carry_m: 0 },
    { name: 'Heavy', days: 30, carry_m: 0 },
  ];
  const { perPerson } = distribute(boundaries, people);
  const p = byName(perPerson);
  assert.equal(p.Light.assigned_m, 0);
  assert.equal(p.Heavy.assigned_m, 50000);
});

test('distribute_carry_already_large', () => {
  // 이미 짐(carry_m)이 큰 사람은 0개를 받을 수 있다.
  const boundaries = [
    { bid: 'b1', length_m: 10000 },
    { bid: 'b2', length_m: 10000 },
  ];
  const people = [
    { name: 'Loaded', days: 10, carry_m: 1000000 },
    { name: 'Free', days: 10, carry_m: 0 },
  ];
  const { perPerson } = distribute(boundaries, people);
  const p = byName(perPerson);
  assert.equal(p.Loaded.count, 0);
  assert.equal(p.Loaded.assigned_m, 0);
  assert.equal(p.Free.count, 2);
});

test('distribute_single_boundary', () => {
  const boundaries = [{ bid: 'b1', length_m: 50000 }];
  const people = [
    { name: 'A', days: 5, carry_m: 0 },
    { name: 'B', days: 3, carry_m: 0 },
  ];
  const { items, perPerson } = distribute(boundaries, people);
  assert.deepEqual(items, [{ bid: 'b1', name: 'A' }]);
  const p = byName(perPerson);
  assert.equal(p.A.assigned_m, 50000);
  assert.equal(p.B.assigned_m, 0);
});

test('distribute_tie_deterministic', () => {
  // 투영값 동점, days도 동점 → 이름 오름차순(A). people 입력순은 B,A인데도 결과는 바뀌지 않음.
  const boundaries = [{ bid: 'b1', length_m: 10000 }];
  const people = [
    { name: 'B', days: 5, carry_m: 0 },
    { name: 'A', days: 5, carry_m: 0 },
  ];
  const run1 = distribute(boundaries, people);
  const run2 = distribute(boundaries, people);
  assert.deepEqual(run1.items, [{ bid: 'b1', name: 'A' }]);
  assert.deepEqual(run1.items, run2.items);
  // perPerson은 입력 순서를 유지한다(B가 먼저).
  assert.equal(run1.perPerson[0].name, 'B');
  assert.equal(run1.perPerson[1].name, 'A');
});

test('distribute_conserves_total', () => {
  // length_m <= 0(0, 음수)인 바운더리도 배정은 되어야 한다 — 정렬상 뒤로 갈 뿐.
  const boundaries = [
    { bid: 'b1', length_m: 50000 },
    { bid: 'b2', length_m: 30000 },
    { bid: 'b3', length_m: 0 },
    { bid: 'b4', length_m: -5000 },
    { bid: 'b5', length_m: 20000 },
  ];
  const people = [
    { name: 'A', days: 4, carry_m: 0 },
    { name: 'B', days: 6, carry_m: 0 },
  ];
  const { items, perPerson } = distribute(boundaries, people);
  assert.equal(items.length, boundaries.length);
  assert.deepEqual(new Set(items.map((i) => i.bid)), new Set(boundaries.map((b) => b.bid)));
  const totalAssigned = perPerson.reduce((s, p) => s + p.assigned_m, 0);
  const totalLength = boundaries.reduce((s, b) => s + b.length_m, 0);
  assert.equal(totalAssigned, totalLength);
});

test('distribute_zero_day_person_skipped', () => {
  const boundaries = [{ bid: 'b1', length_m: 10000 }];
  const people = [
    { name: 'A', days: 5, carry_m: 0 },
    { name: 'Z', days: 0, carry_m: 0 },
  ];
  const { items, perPerson } = distribute(boundaries, people);
  assert.equal(perPerson.length, 1);
  assert.equal(perPerson[0].name, 'A');
  assert.deepEqual(items, [{ bid: 'b1', name: 'A' }]);
});

test('distribute_no_people_throws', () => {
  const boundaries = [{ bid: 'b1', length_m: 1000 }];
  const people = [{ name: 'Z', days: 0, carry_m: 0 }];
  assert.throws(() => distribute(boundaries, people), { message: 'no_people' });
});

test('carryOf_sums_in_progress_remaining_clamped_at_zero', () => {
  const boundaries = [
    { assignee: 'A', status: '진행중', length_m: 10000, done_m: 4000 }, // 6000
    { assignee: 'A', status: '진행중', length_m: 5000, done_m: 8000 }, // 초과완료 → 0
    { assignee: 'A', status: '완료', length_m: 20000, done_m: 20000 }, // 완료는 제외
    { assignee: 'B', status: '진행중', length_m: 10000, done_m: 0 }, // 다른 사람 제외
  ];
  assert.equal(carryOf(boundaries, 'A'), 6000);
});
