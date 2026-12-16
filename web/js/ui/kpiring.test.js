import test from 'node:test';
import assert from 'node:assert/strict';
import { ringDash, statusCounts, statusLengths, ringSegments } from './kpiring.js';

test('b61 ringDash: 둘레 2πr, 채운 길이 = 진행률 — 0·100 밖은 자르고 NaN은 0', () => {
  const c = 2 * Math.PI * 52;
  assert.equal(ringDash(0).c, c);
  assert.equal(ringDash(0).offset, c);
  assert.equal(ringDash(100).offset, 0);
  assert.ok(Math.abs(ringDash(25).offset - c * 0.75) < 1e-9);
  assert.equal(ringDash(150).offset, 0);
  assert.equal(ringDash(-5).offset, c);
  assert.equal(ringDash(NaN).offset, c);
  assert.equal(ringDash(50, 10).c, 2 * Math.PI * 10);
});

test('statusCounts: 모르는 상태는 진행예정', () => {
  assert.deepEqual(statusCounts([{ status: '완료' }, { status: '진행중' }, { status: '?' }]), { 완료: 1, 진행중: 1, 진행예정: 1 });
});

test('60차 Amendment 2: 상태 연장(완료 = 연장 전부) → 고리 조각 합 = 둘레(100 %), 순서 완료·진행중·진행예정', () => {
  const b = [{ status: '완료', length_m: 300, done_m: 10 }, { status: '진행중', length_m: 100, done_m: 50 }, { status: '?', length_m: 600 }, { status: '진행예정', length_m: null }];
  const m = statusLengths(b);
  assert.deepEqual(m, { 완료: 300, 진행중: 100, 진행예정: 600 });
  const c = 100;
  const seg = ringSegments(m, null, c, 0);
  assert.deepEqual(seg.map((g) => [g.key, g.from, g.len]), [['완료', 0, 30], ['진행중', 30, 10], ['진행예정', 40, 60]]);
  assert.equal(seg.reduce((a, g) => a + g.len, 0), c);
  const gap = ringSegments(m, null, c, 1.5);
  assert.deepEqual(gap.map((g) => g.draw), [28.5, 8.5, 58.5]); // 그리는 길이만 틈만큼 짧게(자리·합은 그대로)
  assert.deepEqual(ringSegments({ 완료: 0, 진행중: 0, 진행예정: 0 }, { 완료: 1, 진행중: 0, 진행예정: 3 }, c, 0).map((g) => g.len), [25, 75]); // 연장이 없으면 개수
  assert.deepEqual(ringSegments({}, { 완료: 0, 진행중: 0, 진행예정: 0 }), []);
  assert.equal(ringSegments({ 완료: 5, 진행중: 0, 진행예정: 0 }, null, c, 1.5)[0].draw, c); // 하나면 틈 없이 한 바퀴
});
