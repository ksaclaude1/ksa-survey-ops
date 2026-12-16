// 62차 바운더리 txt 일괄 내려받기 — 고르기 범위·zip 안 경로(조사자별 폴더)·이름·권한·인코딩 되살리기.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bulkPath, bulkItems, bulkScope, bulkZipName, canBulk, pendingCounts, encodeLike, safeSeg, bulkFailText, ymd, selectLabel } from './bulktxt.js';

const sq = [[[46.6, 24.7], [46.61, 24.7], [46.61, 24.71]]];
const B = [
  { bid: 'ZD_001', assignee: '김봉근', status: '진행예정', polygon: sq },
  { bid: 'ZD_002', assignee: '김봉근', status: '완료', polygon: sq },
  { bid: 'ZD_003', assignee: null, status: '진행예정', polygon: sq },
  { bid: 'ZD_004', assignee: '말릭1', status: '진행예정', polygon: null },
  { bid: 'M-1', kind: 'main', assignee: '김봉근', status: '진행예정', polygon: sq },
  { bid: 'M-2', kind: 'main', assignee: null, status: '진행중', polygon: sq },
];
const lists = { alley: ['zd_001.TXT'], main: ['2.txt'] };

test('b62_scope_selected_pending_all', () => {
  assert.deepEqual(bulkScope(B, 'pending', '김봉근').map((b) => b.bid), ['ZD_001', 'M-1']);
  assert.deepEqual(bulkScope(B, 'pending_all').map((b) => b.bid), ['ZD_001', 'ZD_004', 'M-1'], '모든 조사자 = 배정된 진행예정만(미배정 빼고)');
  assert.equal(bulkScope(B, 'all').length, 6);
});

test('b62_pending_counts_per_surveyor', () => {
  assert.deepEqual(pendingCounts(B), [{ name: '김봉근', count: 2 }, { name: '말릭1', count: 1 }]);
});

test('b62_paths_flat_and_by_assignee', () => {
  assert.equal(bulkPath(B[0], 'ZD_001.txt', false), 'ZD_001.txt');
  assert.equal(bulkPath(B[4], '1.txt', false), '메인도로/1.txt');
  assert.equal(bulkPath(B[0], 'ZD_001.txt', true), '김봉근/ZD_001.txt');
  assert.equal(bulkPath(B[2], 'ZD_003.txt', true), '미배정/ZD_003.txt');
  assert.equal(bulkPath(B[4], '1.txt', true), '메인도로/김봉근/1.txt');
  assert.equal(bulkPath(B[5], '2.txt', true), '메인도로/미배정/2.txt');
  assert.equal(bulkPath({ bid: 'X', assignee: 'a/b:c' }, 'X.txt', true), 'a_b_c/X.txt', '폴더 이름에 못 쓰는 글자');
  assert.equal(safeSeg(' .. '), '미배정');
  assert.equal(safeSeg('CON'), '_CON', 'Windows 예약 이름');
});

test('b62_items_use_uploaded_txt_or_generated_and_dedupe', () => {
  const items = bulkItems(B, lists, true);
  const by = Object.fromEntries(items.map((i) => [i.b.bid, i]));
  assert.deepEqual(by.ZD_001.file, { kind: 'boundary_txt', name: 'zd_001.TXT' }, '올린 txt는 원래 이름 그대로');
  assert.equal(by.ZD_001.path, '김봉근/zd_001.TXT');
  assert.equal(by.ZD_002.file, null);
  assert.equal(by.ZD_002.path, '김봉근/ZD_002.txt', '없으면 만든 txt 이름(txtName)');
  assert.equal(by['M-2'].path, '메인도로/미배정/2.txt');
  assert.equal(by['M-1'].path, '메인도로/김봉근/1.txt', "메인은 'M-'를 뗀 이름");
  // 같은 경로가 둘이면 (2)
  const dup = bulkItems([{ bid: 'A' }, { bid: 'a' }], { alley: [], main: [] }, false).map((i) => i.path);
  assert.deepEqual(dup, ['A.txt', 'a (2).txt']);
});

test('b62_zip_names', () => {
  assert.equal(bulkZipName('리야드', '바운더리_선택', '2026-11-10'), '리야드_바운더리_선택_20261110.zip');
  assert.equal(bulkZipName(undefined, '김봉근_진행예정', '2026-11-10'), '도시_김봉근_진행예정_20261110.zip');
  assert.equal(bulkZipName('a/b', '바운더리_전체', '2026-01-02'), 'a_b_바운더리_전체_20260102.zip');
  assert.equal(ymd({ today: '2026-11-09' }), '2026-11-09');
  assert.match(ymd({}), /^\d{4}-\d{2}-\d{2}$/);
});

test('b62_permission_gating', () => {
  const admin = { is_admin: true, is_surveyor: false, name: '관리' };
  const me = { is_admin: false, is_surveyor: true, name: '김봉근' };
  const viewer = { is_admin: false, is_surveyor: false, name: '보기' };
  for (const u of [admin, me, viewer]) assert.equal(canBulk(u, 'selected'), true, 'ID 클릭과 같은 규칙 — 보이는 행 누구나');
  assert.equal(canBulk(admin, 'pending', '말릭1'), true);
  assert.equal(canBulk(me, 'pending', '김봉근'), true, '자기 진행예정');
  assert.equal(canBulk(me, 'pending', '말릭1'), false);
  assert.equal(canBulk(viewer, 'pending', '보기'), false);
  for (const m of ['pending_all', 'all']) {
    assert.equal(canBulk(admin, m), true);
    assert.equal(canBulk(me, m), false);
    assert.equal(canBulk(viewer, m), false);
  }
});

test('b62_encode_like_server_meta', () => {
  const t = 'ab\r\n가';
  const u8 = new TextEncoder().encode(t);
  assert.deepEqual([...encodeLike(t, { encoding: 'utf-8', bytes: u8.length })], [...u8]);
  assert.deepEqual([...encodeLike(t, { encoding: 'utf-8-bom', bytes: u8.length + 3 })], [0xef, 0xbb, 0xbf, ...u8]);
  assert.deepEqual([...encodeLike('A', { encoding: 'utf-16le', bytes: 4 })], [0xff, 0xfe, 0x41, 0]);
  assert.deepEqual([...encodeLike('A', { encoding: 'utf-16le', bytes: 2 })], [0x41, 0], 'BOM 없는 UTF-16');
  assert.deepEqual([...encodeLike('A', { encoding: 'utf-16be', bytes: 4 })], [0xfe, 0xff, 0, 0x41]);
  assert.equal(encodeLike(t, { encoding: 'not-utf-8', bytes: 9 }), null, '원래 바이트를 못 되살림 → asset_get');
  assert.equal(encodeLike(t, { encoding: 'utf-8', bytes: 99 }), null, '크기가 다르면 → asset_get');
  assert.equal(encodeLike(t, undefined), null, '옛 서버(meta 없음) → asset_get');
});

test('b62_fail_text', () => {
  assert.match(bulkFailText('no_polygon'), /폴리곤/);
  assert.match(bulkFailText('rate_limited'), /한도/);
});

test('b77_select_zip_name_with_and_without_surveyor_filter', () => {
  assert.equal(bulkZipName('리야드', selectLabel(''), '2026-11-10'), '리야드_바운더리_선택_20261110.zip', '거르기 없음 = 그대로');
  assert.equal(bulkZipName('리야드', selectLabel('김봉근'), '2026-11-10'), '리야드_김봉근_txt_20261110.zip');
  assert.equal(selectLabel('__none__'), '미배정_txt');
  assert.equal(selectLabel('a/b:c.'), 'a_b_c_txt', '파일 이름에 못 쓰는 글자');
});
