import test from 'node:test';
import assert from 'node:assert/strict';
import { doneOf, surveyorProgress, paceOf, planReassign, movable, applyMoves, manualCandidates, boundariesAsOf, weekByName } from './reassign.js';

// 1×1 칸 폴리곤(x = 경도, y = 위도) — 중심 (x+0.5, y+0.5)
const sq = (x, y) => [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]];
const B = (bid, assignee, length_m, status = '진행예정', extra = {}) => ({ bid, assignee, length_m, status, done_m: 0, kind: 'alley', polygon: sq(0, 0), ...extra });

test('b61·b119 doneOf: 완료는 전체 연장, 골목길 미완료는 0, 메인도로 미완료는 min(done_m, 연장)', () => {
  assert.equal(doneOf(B('a', 'x', 100, '완료', { done_m: 10 })), 100);
  assert.equal(doneOf(B('a', 'x', 100, '진행중', { done_m: 30 })), 0); // 119차: 시트처럼 완료된 연장만
  assert.equal(doneOf(B('a', 'x', 100, '진행예정', { done_m: 300, assignee_field: true })), 0);
  const M = (status, done_m) => B('m', 'x', 100, status, { kind: 'main', done_m });
  assert.equal(doneOf(M('완료', 10)), 100);
  assert.equal(doneOf(M('진행중', 30)), 30);
  assert.equal(doneOf(M('진행예정', 300)), 100);
  assert.equal(doneOf(M('진행중', null)), 0);
});

test('b61 surveyorProgress: 사람마다 배분 수·연장·완료(완료 바운더리 전체)·진행률, 현장 표시, 미배정 따로, 진행률 높은 순', () => {
  const dash = {
    surveyors: ['가', '나', '다'],
    boundaries: [
      B('1', '가', 100, '완료'),
      B('2', '가', 100, '진행중', { done_m: 50 }),
      B('3', '나', 400, '진행중', { done_m: 100 }),
      B('4', '라', 100, '진행예정', { assignee_field: true }),
      B('5', null, 70),
      B('6', '', 30),
    ],
  };
  const { rows, unassigned } = surveyorProgress(dash);
  assert.deepEqual(rows.map((r) => [r.name, r.count, r.total_m, r.done_m, r.pct, r.field]), [
    ['가', 2, 200, 100, 50, false], // 119차: 골목 진행중(50)은 안 셈
    ['나', 1, 400, 0, 0, false],
    ['라', 1, 100, 0, 0, true], // 명단 밖이어도 배분이 있으면 줄
    ['다', 0, 0, 0, null, false], // 배분 없는 활성 조사자 — 진행률 없음(맨 뒤)
  ]);
  assert.deepEqual(unassigned, { count: 2, total_m: 100 });
});

test('b61 paceOf: 완료 연장 ÷ 일한 날 수(주행 km > 0 또는 그날 완료 > 0인 날, 중복 없이) — 날이 없으면 null', () => {
  const dash = {
    daily: [{ day: 'd1', name: '가', km: 3 }, { day: 'd2', name: '가', km: 0 }, { day: 'd1', name: '나', km: 1 }],
    daily_done: [{ day: 'd1', name: '가', done_m: 5 }, { day: 'd3', name: '가', done_m: 7 }, { day: 'd4', name: '가', done_m: 0 }],
  };
  assert.equal(paceOf(dash, '가', 300), 150); // d1·d3
  assert.equal(paceOf(dash, '나', 100), 100);
  assert.equal(paceOf(dash, '다', 100), null);
  assert.equal(paceOf(dash, '가', 300, 'd2'), 300); // 130차: d2까지만 — d1 하나
});

test('b61 movable: 진행예정만 — 진행중·완료·현장 완료·수동 완료·사람이 고른 상태는 안 옮긴다', () => {
  assert.equal(movable(B('a', 'x', 1)), true);
  assert.equal(movable(B('a', 'x', 1, '진행중')), false);
  assert.equal(movable(B('a', 'x', 1, '완료')), false);
  assert.equal(movable(B('a', 'x', 1, '진행예정', { field_done: true })), false);
  assert.equal(movable(B('a', 'x', 1, '진행예정', { manual_done: true })), false);
  assert.equal(movable(B('a', 'x', 1, '진행예정', { status_by_hand: true })), false);
});

// 느린 '느림'(완료 0/600)과 빠른 '빠름'(완료 300/400). 같은 속도면 남은 연장을 반반(700/2 = 350) — 느림은 250 넘김.
function twoPeople() {
  return [
    B('F1', '빠름', 300, '완료', { polygon: sq(10, 0) }),
    B('F2', '빠름', 100, '진행예정', { polygon: sq(11, 0) }),
    B('S1', '느림', 100, '진행중', { polygon: sq(0, 0) }),
    B('S2', '느림', 100, '진행예정', { polygon: sq(1, 0) }),
    B('S3', '느림', 150, '진행예정', { polygon: sq(9, 0) }), // 빠름 구역에 가장 가깝다
    B('S4', '느림', 250, '진행예정', { polygon: sq(2, 0) }),
  ];
}

test('b61 planReassign: 평균보다 느린 사람 → 빠른 사람, 진행예정만, 남은 연장이 속도 비례가 되게, 가까운 것 먼저', () => {
  const plan = planReassign(twoPeople(), [{ name: '빠름', pace: 1 }, { name: '느림', pace: 1 }]);
  assert.equal(plan.mode, 'pace');
  assert.deepEqual(plan.donors, ['느림']);
  assert.deepEqual(plan.receivers, ['빠름']);
  // 목표 남은 연장 = 350씩. 느림 남은 600 → 넘칠 몫 250: S3(150, 빠름 구역 옆) 먼저.
  // 107차: 예전엔 그다음 S2(100)도 넘겼지만 S2는 느림의 S1─S2─S4 줄 가운데라 빼면 구역이 둘로 끊긴다 → 안 넘김(S4 250은 너무 커서 안 맞음).
  assert.deepEqual(plan.moves.map((m) => [m.bid, m.from, m.to]), [['S3', '느림', '빠름']]);
  assert.equal(plan.target.빠름, 350);
  assert.equal(plan.before.느림.rem_m, 600);
  assert.equal(plan.after.느림.rem_m, 450);
  assert.equal(plan.after.빠름.rem_m, 250);
  assert.equal(plan.after.빠름.total_m, 550);
});

test('b61 planReassign: 속도 비례 — 2배 빠르면 남은 연장 목표도 2배', () => {
  const people = [{ name: '빠름', pace: 2 }, { name: '느림', pace: 1 }];
  const plan = planReassign(twoPeople(), people);
  // 남은 700 → 빠름 466.7 · 느림 233.3. 느림 넘칠 몫 366.7: S3(150) → S2(100) → S4(250)는 넘쳐서 안 됨(2×min 조건 안 맞음)…
  assert.ok(Math.abs(plan.target.빠름 - 700 * 2 / 3) < 1e-9);
  const moved = plan.moves.reduce((s, m) => s + m.rem_m, 0);
  assert.ok(Math.abs(plan.after.느림.rem_m - plan.target.느림) <= Math.abs(plan.before.느림.rem_m - plan.target.느림), '목표에 가까워짐');
  assert.ok(moved > 0);
  assert.deepEqual(plan.moves.map((m) => m.bid), ['S3', 'S4']);
});

test('b61 planReassign: 속도 자료가 없으면 똑같이 나눔(equal), 일부만 없으면 아는 사람 평균 속도', () => {
  assert.equal(planReassign(twoPeople(), [{ name: '빠름', pace: null }, { name: '느림', pace: null }]).mode, 'equal');
  const half = planReassign(twoPeople(), [{ name: '빠름', pace: 4 }, { name: '느림', pace: null }]);
  assert.equal(half.mode, 'pace');
  assert.equal(half.target.빠름, 350); // 느림 = 평균 4 → 같은 속도
});

test('b61 planReassign: 빠진 사람(목록에 없음)은 주지도 받지도 않는다 · 결정적', () => {
  const bs = [...twoPeople(), B('X1', '빠짐', 1000, '진행예정', { polygon: sq(5, 0) })];
  const a = planReassign(bs, [{ name: '빠름', pace: 1 }, { name: '느림', pace: 1 }]);
  const b = planReassign([...bs].reverse(), [{ name: '느림', pace: 1 }, { name: '빠름', pace: 1 }]);
  assert.deepEqual(a.moves, b.moves);
  assert.ok(a.moves.every((m) => m.from !== '빠짐' && m.to !== '빠짐'));
  assert.equal(a.before.빠짐, undefined);
});

test('b61 planReassign: 가까움이 같으면 bid 순, 폴리곤이 없어도 된다', () => {
  const bs = [
    B('F1', '빠름', 100, '완료', { polygon: null }),
    B('S1', '느림', 100, '진행예정', { polygon: null }),
    B('S0', '느림', 100, '진행예정', { polygon: null }),
  ];
  const plan = planReassign(bs, [{ name: '빠름', pace: 1 }, { name: '느림', pace: 1 }]);
  assert.deepEqual(plan.moves.map((m) => m.bid), ['S0']);
});

test('b61 planReassign: 한 사람뿐·모두 같은 진행률이면 옮길 것 없음', () => {
  assert.deepEqual(planReassign(twoPeople(), [{ name: '빠름', pace: 1 }]).moves, []);
  const same = [B('A1', '가', 100), B('B1', '나', 100)];
  assert.deepEqual(planReassign(same, [{ name: '가', pace: 1 }, { name: '나', pace: 1 }]).moves, []);
});

test('b61 applyMoves: 고른 이동만 반영한 사람별 요약(완료 연장도 같이 옮겨짐)', () => {
  const bs = twoPeople();
  const s = applyMoves(bs, ['빠름', '느림'], [{ bid: 'S2', to: '빠름' }]);
  assert.deepEqual([s.빠름.total_m, s.빠름.rem_m, s.느림.total_m, s.느림.rem_m], [500, 200, 500, 500]);
  assert.equal(s.빠름.pct, 60);
});

test('60차 Amendment 2 manualCandidates: 그 사람·그 상태만(bid 순), 진행예정 = movable, 진행중 = 현장·손 완료 빼고, null = 미배정', () => {
  const b = [
    { bid: 'B', assignee: '가', status: '진행예정' }, { bid: 'A', assignee: '가', status: '진행예정' },
    { bid: 'C', assignee: '가', status: '진행예정', field_done: true }, { bid: 'D', assignee: '가', status: '진행중' },
    { bid: 'E', assignee: '가', status: '진행중', manual_done: true }, { bid: 'F', assignee: '나', status: '진행예정' }, { bid: 'G', assignee: null, status: '진행예정' },
  ];
  assert.deepEqual(manualCandidates(b, '가').map((x) => x.bid), ['A', 'B']);
  assert.deepEqual(manualCandidates(b, '가', '진행중').map((x) => x.bid), ['D']);
  assert.deepEqual(manualCandidates(b, null).map((x) => x.bid), ['G']);
});

test('boundaries_as_of_uses_server_done', () => {
  // 101차: 지금 완료여도 그 날 기준 값(서버)만 쓴다 — 없는 bid는 0. 119차: 골목은 서버가 연장 전부(그 날 완료) 또는 0을 준다 → 완료로 센다.
  const bs = [{ bid: 'A', kind: 'main', assignee: '가', length_m: 1000, status: '완료', done_m: 1000 }, { bid: 'B', assignee: '가', length_m: 500, status: '진행중', done_m: 400 },
    { bid: 'C', kind: 'alley', assignee: '가', length_m: 200, status: '완료', done_m: 200 }, { bid: 'D', kind: 'alley', assignee: '가', length_m: 100, status: '진행중', done_m: 0 }];
  const asOf = boundariesAsOf(bs, [{ bid: 'A', done_m: 300 }, { bid: 'C', done_m: 200 }, { bid: 'D', done_m: 40 }]);
  assert.deepEqual(asOf.map(doneOf), [300, 0, 200, 0]); // D: 옛 서버가 부분 값을 줘도 골목은 완료만
  assert.deepEqual(asOf.map((b) => b.status), ['', '', '완료', '']);
  const { rows } = surveyorProgress({ surveyors: ['가'], boundaries: asOf });
  assert.equal(rows[0].done_m, 500);
  assert.equal(rows[0].total_m, 1800);
});

test('b107 planReassign: 주는 사람 구역을 끊지 않고, 받는 사람 구역에 맞닿은 것부터', () => {
  // 느림: T1─T2─T3─T4 한 줄(0..3), 빠름: F(5) 하나. T4가 빠름 쪽 끝이라 맞닿음(4·5 사이 한 칸 비어도 GAP 밖이면 '가까운 순').
  const bs = [
    B('F', '빠름', 400, '완료', { polygon: sq(5, 0) }),
    B('T1', '느림', 100, '진행예정', { polygon: sq(0, 0) }),
    B('T2', '느림', 100, '진행예정', { polygon: sq(1, 0) }),
    B('T3', '느림', 100, '진행예정', { polygon: sq(2, 0) }),
    B('T4', '느림', 100, '진행예정', { polygon: sq(3, 0) }),
  ];
  const plan = planReassign(bs, [{ name: '빠름', pace: 1 }, { name: '느림', pace: 1 }]);
  // 남은 400 → 200씩: 느림 넘칠 몫 200 → 빠름 쪽 끝부터 T4, 그다음 T3(이어서 끝) — 가운데(T2)부터 빼지 않는다
  assert.deepEqual(plan.moves.map((m) => m.bid), ['T4', 'T3']);
});

test('b107 weekByName: 받은 바운더리 주차 = 받는 사람 바운더리 중 이름 바로 앞(없으면 뒤)의 주차', () => {
  const bs = [
    { bid: 'ZD_002', assignee: 'A', week: 1 }, { bid: 'ZD_010', assignee: 'A', week: 3 },
    { bid: 'ZD_005', assignee: 'B', week: 7 }, { bid: 'ZD_001', assignee: 'B', week: 9 }, { bid: 'ZD_020', assignee: 'B', week: 2 },
  ];
  const w = weekByName(bs, [{ bid: 'ZD_005', to: 'A' }, { bid: 'ZD_001', to: 'A' }, { bid: 'ZD_020', to: 'C' }]);
  assert.equal(w.get('ZD_005'), 1); // A의 ZD_002(1주) 바로 뒤
  assert.equal(w.get('ZD_001'), 1); // 앞이 없음 → 바로 뒤 ZD_002(1주)
  assert.equal(w.get('ZD_020'), 2); // C는 가진 게 없음 → 원래 주차
});
