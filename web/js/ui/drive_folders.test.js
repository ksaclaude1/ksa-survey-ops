// 14차: [설정] → Drive 폴더 — 상태 줄·경고·[시스템 폴더 만들기] 켜짐 여부(DOM은 e2e).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driveFoldersView } from './drive_folders.js';

const f = (name, place, count = place === 'none' ? 0 : 1) => ({ name, place, count });

test('drive_folders_view: 자리별 문구, 시스템 없으면 만들기 버튼, 경고 없음', () => {
  const v = driveFoldersView({ root: true, systems: 0, folders: [f('계산용', 'old'), f('결과', 'none')] });
  assert.deepEqual(v.lines, ['계산용: 예전 자리', '결과: 없음']);
  assert.deepEqual(v.warnings, []);
  assert.equal(v.canMake, true);
  assert.equal(v.system, '시스템 폴더: 아직 없음');
});

test('drive_folders_view: 시스템 둘·같은 폴더 둘·사람이 만든 시스템 안 → 경고, 이미 있으면 만들기 꺼짐', () => {
  const v = driveFoldersView({ root: true, systems: 2, folders: [f('계산용', 'system'), f('결과', 'system', 2), f('설치', 'elsewhere')] });
  assert.deepEqual(v.lines, ['계산용: 시스템 안', '결과: 시스템 안', '설치: 다른 곳']);
  assert.equal(v.canMake, false);
  assert.equal(v.system, '시스템 폴더: 2개');
  assert.equal(v.warnings.length, 3);
  assert.match(v.warnings[0], /시스템 폴더가 2개/);
  assert.match(v.warnings[1], /결과 폴더가 2개/);
  assert.match(v.warnings[2], /설치.*앱이 만든 시스템 폴더 밖/);
});

test('drive_folders_view: KSA_조사관리가 없으면 만들기 꺼짐 + 안내', () => {
  const v = driveFoldersView({ root: false, systems: 0, folders: [] });
  assert.equal(v.canMake, false);
  assert.match(v.warnings[0], /KSA_조사관리 폴더가 없습니다/);
});
