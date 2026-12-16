import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportStyle, reportTitle, alleyDoneKm, mainDoneKm, REPORT, doneRk4Links } from './mapreport.js';

test('12-09 doneRk4Links: 그날 기준 완료된 골목 안 RK4만(센 링크 없어도) · 완료 전 날·메인·다른 등급·밖은 아님', () => {
  // 링크 0: RK4 안 · 1: RK4 밖 · 2: RK5 안
  const data = { n: 3, roadK: Uint8Array.from([4, 4, 5]), ends: Float64Array.from([0.1, 0.1, 0.3, 0.3, 5, 5, 6, 6, 0.2, 0.2, 0.4, 0.4]) };
  const sq = [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]];
  const done = { kind: 'alley', status: '완료', end_date: '2026-11-13', polygon: sq };
  assert.deepEqual(doneRk4Links(data, [done], '2026-11-20', '2026-12-09'), [0]);
  assert.deepEqual(doneRk4Links(data, [done], '2026-11-12', '2026-12-09'), []); // 완료일 전
  assert.deepEqual(doneRk4Links(data, [{ ...done, kind: 'main' }], '2026-11-20', '2026-12-09'), []);
  assert.deepEqual(doneRk4Links(data, [{ ...done, status: '진행중' }], '2026-12-09', '2026-12-09'), []);
});

test('보고서 제목 — PPT 문구, 천 단위 쉼표·소수 한 자리', () => {
  assert.equal(reportTitle('main', 1902), 'Main Road – 1,902km completed.');
  assert.equal(reportTitle('alley', 2979.66), 'Residential Roads – 2,979.7km completed.');
  assert.equal(reportTitle('main', null), 'Main Road – …km completed.');
});

test('보고서 모양 — 메인 탭은 메쉬만, 골목 탭은 골목만(PPT 색, 꽉 채움)', () => {
  assert.equal(reportStyle('main', 'alley', 'done'), null);
  assert.equal(reportStyle('alley', 'main', 'done'), null);
  assert.equal(reportStyle('main', 'main', 'planned').color, REPORT.mesh);
  assert.equal(reportStyle('alley', 'alley', 'done').color, '#33A02C');
  assert.equal(reportStyle('alley', 'alley', 'doing').color, '#FF7F00');
  assert.equal(reportStyle('alley', 'alley', 'planned').color, '#BFBCAF');
  assert.equal(reportStyle('alley', 'alley', 'done').fill, 1);
});

test('골목 완료 연장 — 그날 기준 완료만, 메인 제외', () => {
  const bs = [
    { kind: 'alley', status: '완료', end_date: '2026-11-20', start_date: '2026-11-18', length_m: 1500 },
    { kind: 'alley', status: '완료', end_date: '2026-11-25', start_date: '2026-11-22', length_m: 700 },
    { kind: 'main', status: '완료', end_date: '2026-11-10', length_m: 9000 },
    { kind: 'alley', status: '진행중', start_date: '2026-11-01', length_m: 400 },
  ];
  assert.equal(alleyDoneKm(bs, '2026-11-21', '2026-11-28'), 1.5);
  assert.equal(alleyDoneKm(bs, '2026-11-28', '2026-11-28'), 2.2);
});

test('골목 완료 연장 — RK4는 빼고(메인도로 쪽)', () => {
  const bs = [{ kind: 'alley', status: '완료', end_date: '2026-11-20', length_m: 1500, rk4_length_m: 300 }];
  assert.equal(alleyDoneKm(bs, '2026-11-28', '2026-11-28'), 1.2);
});

test('메인 완료 연장 — 대시보드 조사 완료 메인도로 + 완료 골목의 RK4 (12-06)', () => {
  const bs = [
    { kind: 'main', status: '완료', end_date: '2026-11-10', length_m: 9000 },
    { kind: 'main', status: '진행중', start_date: '2026-11-01', length_m: 5000, done_m: 1200 },
    { kind: 'main', status: '완료', end_date: '2026-11-27', start_date: '2026-11-20', length_m: 3000, done_m: 800 },
    { kind: 'alley', status: '완료', end_date: '2026-11-20', length_m: 1500, rk4_length_m: 300 },
    { kind: 'alley', status: '진행중', start_date: '2026-11-01', length_m: 400, done_rk4_m: 100 },
  ];
  assert.equal(mainDoneKm(bs, '2026-11-28', '2026-11-28'), 13.5); // 9 + 1.2 + 3 + RK4 0.3
  assert.equal(mainDoneKm(bs, '2026-11-21', '2026-11-28'), 11.3); // 11-27 완료는 그날 진행중 → 센 0.8
  assert.equal(mainDoneKm(bs, '2026-11-15', '2026-11-28'), 11); // RK4 골목은 11-20 완료라 아직 안 듦
  // 메인 + 골목 = 대시보드 조사 완료 합(14.7)
  assert.ok(Math.abs(mainDoneKm(bs, '2026-11-28', '2026-11-28') + alleyDoneKm(bs, '2026-11-28', '2026-11-28') - 14.7) < 1e-9);
});
