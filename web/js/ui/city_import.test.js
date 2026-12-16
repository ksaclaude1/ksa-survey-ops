// city_import.js의 순수 함수만(DOM 쓰는 openCityImport 자체는 e2e — tests/e2e/smoke.mjs에서 본다).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withGrades, alleyGradeSet, removedMainBids, shpBundles, ksaNetworkFiles, reimportExisting, mainModeFromExisting, driveLinkPair, driveLinkError, driveHaveText, owNowText, owConfirmLines, owConfirmOk, owResultLines, owSummaryLine, owTrashFailText, owKeyOfFile, attrUpdates, attrUpdLine, linkGroupTxt, readLinkGroupFiles } from './city_import.js';
import { readLinkShp } from '../lib/linkmatch.js';
import { openDbf } from '../lib/shp.js';
import { parseKsaTxt } from '../lib/ksatxt.js';
import { buf } from '../lib/fixtures.helper.js';

test('with_grades_zeroes_roadk_and_len_outside_set', () => {
  // R27: len도 roadK와 같이 0으로 — importPlan의 txt 오프셋 합이 len을 인덱스로 그대로 쓴다.
  const links = { roadK: new Uint8Array([3, 7, 2]), len: new Float64Array([123, 57, 13]), usable: new Uint8Array([1, 1, 1]) };
  const out = withGrades(links, new Set([4, 5, 6, 7, 8, 9]));
  assert.deepEqual([...out.roadK], [0, 7, 0]);
  assert.deepEqual([...out.len], [0, 57, 0]);
  assert.deepEqual([...out.usable], [1, 1, 1]); // usable은 안 건드림(LINK_K 4·5 제외는 따로)
});

// R27 §3: 메인 칸이 실제로 나왔을 때만(units.length > 0) 골목 등급에서 메인 등급을 뺀다.
test('alley_grade_set_excludes_main_when_main_cells_produced', () => {
  const mainResult = { units: [{ bid: 'M-1', length_m: 10 }] };
  assert.deepEqual(alleyGradeSet(mainResult, [1, 2, 3]), new Set([4, 5, 6, 7, 8, 9]));
});

test('alley_grade_set_is_full_survey_when_no_mesh', () => {
  assert.deepEqual(alleyGradeSet(null, [1, 2, 3]), new Set([4, 5, 6, 7, 8, 9]));
});

test('alley_grade_set_is_full_survey_when_mesh_but_no_main_cells', () => {
  // 메시를 골랐어도 id 열이 없거나(noId) 고른 지역에 걸리는 칸이 없으면(units 0개) 메인 칸이 실제로는 없다.
  assert.deepEqual(alleyGradeSet({ units: [], noId: true }, [1, 2, 3]), new Set([4, 5, 6, 7, 8, 9]));
  assert.deepEqual(alleyGradeSet({ units: [] }, [1, 2, 3]), new Set([4, 5, 6, 7, 8, 9]));
});

// R27 §4: 메시 DBF에 id·mesh 열이 없으면(noId) 기존 메인 칸을 전부 "사라짐"으로 올리면 안 된다 — 칸을
// 하나도 못 알아낸 것뿐이지 실제로 사라진 게 아니다.
test('removed_main_bids_empty_when_no_id', () => {
  const existingMain = ['M-1', 'M-2'];
  assert.deepEqual(removedMainBids(existingMain, { units: [], noId: true }), []);
});

test('removed_main_bids_empty_when_mesh_not_chosen', () => {
  assert.deepEqual(removedMainBids(['M-1', 'M-2'], null), []);
});

test('removed_main_bids_lists_missing_when_recomputed', () => {
  const existingMain = ['M-1', 'M-2', 'M-3'];
  const mainResult = { units: [{ bid: 'M-1' }, { bid: 'M-3' }] }; // M-2가 이번엔 안 나옴
  assert.deepEqual(removedMainBids(existingMain, mainResult), ['M-2']);
});

// 8차: "메인도로 바운더리" 라디오가 '없음'이면 check()는 mainResult를 아예 안 만든다(null로 둠) — 메시·메인 SHP를
// 골랐어도 메인 단위가 안 생긴다는 뜻. 그 상태(mainResult=null)에서 골목 등급·사라지는 목록이 올바른지는 이미
// 위의 alley_grade_set_is_full_survey_when_no_mesh·removed_main_bids_empty_when_mesh_not_chosen가 덮는다
// (메인도로 바운더리 SHP를 모를 때·메시를 안 고를 때와 같은 코드 경로).

// 8차: 다시 가져오기 기본 선택 — 지금 메인 바운더리 모양으로 라디오를 미리 맞춰, 조용히 바뀌지 않게.
test('main_mode_from_existing_none_when_no_main', () => {
  assert.equal(mainModeFromExisting([]), 'none');
});

test('main_mode_from_existing_mesh_when_mesh_shaped_ids', () => {
  assert.equal(mainModeFromExisting(['M-9978-7170-14', 'M-9979-7170-14']), 'mesh');
  assert.equal(mainModeFromExisting(['M-998007170']), 'mesh'); // mesh 숫자 열 모양(id 없을 때)
  assert.equal(mainModeFromExisting(['M-12-5', 'M-12-5_2']), 'mesh'); // 같은 id 중복 → _2
});

test('main_mode_from_existing_shp_when_arbitrary_ids', () => {
  assert.equal(mainModeFromExisting(['M-ZD_001', 'M-ZD_002']), 'shp');
  assert.equal(mainModeFromExisting(['M-9978-7170-14', 'M-ZD_001']), 'shp'); // 섞이면 메시 모양 전부는 아니므로 shp
});

test('shp_bundles_still_groups_by_stem', () => {
  // shpBundles 자체는 이번 리뷰 대상이 아님 — export가 깨지지 않았는지만 확인.
  const files = [{ name: 'a.shp' }, { name: 'a.dbf' }, { name: 'b.shx' }];
  assert.deepEqual(shpBundles(files).map((b) => b.label), ['a']);
});

// 5차 B: 메인도로 바운더리 SHP를 따로 넣으면 메인 단위 = 그 폴리곤, bid 'M-' + ID, 연장 = 메인 등급 링크만.
test('shp_main_units_prefix_and_main_grade_length', async () => {
  const { buf: fx } = await import('../lib/fixtures.helper.js');
  const { readPolygons } = await import('../lib/shp.js');
  const { readLinkShp } = await import('../lib/linkmatch.js');
  const { shpMainUnits } = await import('./city_import.js');
  const polys = readPolygons(fx('bnd.shp'), fx('bnd.dbf'));
  const r = shpMainUnits(polys, new Map(), readLinkShp(fx('link.shp'), fx('link.dbf')), [1, 2, 3]);
  // 골목길로 보면 ZD_001 193 m(123+57+13) — 메인 등급(1·2·3) 링크만이면 123+13, ZD_002는 8001
  assert.deepEqual(r.units.map((u) => [u.bid, u.kind, u.length_m]), [['M-ZD_001', 'main', 136], ['M-ZD_002', 'main', 8001]]);
  // 51차 리뷰 I1: 메인 txt는 골목 txt와 달리 메인 등급만 — 오프셋 0(RK3 123)·2(RK5 999, 골목 등급 → 빠짐)·3(RK2 13)
  const mt = shpMainUnits(polys, new Map([['ZD_001', '[Polygon]\n1 2\n[SelectedLinkOffsets]\n0\n2\n3\n']]), readLinkShp(fx('link.shp'), fx('link.dbf')), [1, 2, 3]);
  assert.deepEqual(mt.units.map((u) => [u.bid, u.length_m, u.link_count]), [['M-ZD_001', 136, 2], ['M-ZD_002', 8001, 1]]);
  assert.deepEqual(removedMainBids(['M-ZD_001', 'M-9978-7170-14'], r), ['M-9978-7170-14']);
  // 같은 ID 두 번 → 문제(dup_id, M- 붙은 이름), 행은 하나만
  const dup = shpMainUnits({ rows: [...polys.rows, polys.rows[0]], skipped: [] }, new Map(), readLinkShp(fx('link.shp'), fx('link.dbf')), [1, 2, 3]);
  assert.deepEqual(dup.problems.map((p) => [p.kind, p.id]), [['dup_id', 'M-ZD_001']]);
  assert.equal(dup.units.filter((u) => u.bid === 'M-ZD_001').length, 0); // 문제 있는 ID는 첫 행도 뺀다(골목길과 같음)
  // 리뷰 1차: 'ZD_001'과 'M-ZD_001'은 M-를 붙이면 같다 → dup_id. M- 붙여 60자 넘으면 too_long.
  const [a, b] = polys.rows;
  const odd = shpMainUnits({ rows: [a, { ...a, id: 'M-ZD_001' }, { ...b, id: 'X'.repeat(59) }], skipped: [] }, new Map(), readLinkShp(fx('link.shp'), fx('link.dbf')), [1, 2, 3]);
  assert.deepEqual(odd.problems.map((p) => p.kind).sort(), ['dup_id', 'too_long']);
  assert.deepEqual(odd.units, []);
});

// Plan 4 T4: KSA 도로망 폴더 — 하위 폴더까지 뒤져 네 파일(대소문자 무시). 리야드 Install 폴더 모양.
const kf = (path, size = 10) => ({ name: path.split('/').pop(), webkitRelativePath: path, size });

test('ksa_network_files_finds_root_dat_and_mapdata_dbf', () => {
  const r = ksaNetworkFiles([
    kf('Install/_LINK.dat'), kf('Install/_vertex.dat'), kf('Install/_linkbound.DAT'), kf('Install/mapdata/LINK.dbf'),
    kf('Install/mapdata/NODE.dbf'), kf('Install/KSA_Explorer.exe'),
  ]);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.dups, []);
  assert.deepEqual(r.files.map((f) => [f.name, f.file.webkitRelativePath]), [
    ['_link.dat', 'Install/_LINK.dat'], ['_vertex.dat', 'Install/_vertex.dat'],
    ['_linkBound.dat', 'Install/_linkbound.DAT'], ['LINK.dbf', 'Install/mapdata/LINK.dbf'],
  ]);
});

test('ksa_network_files_missing_or_dup_skips_network', () => {
  const missing = ksaNetworkFiles([kf('a/_link.dat'), kf('a/_linkBound.dat'), kf('a/mapdata/LINK.dbf'), kf('a/_vertex.dat', 0)]);
  assert.deepEqual(missing.missing, ['_vertex.dat']); // 빈 파일 = 없는 것
  assert.deepEqual(missing.files, []);
  const dup = ksaNetworkFiles([kf('a/_link.dat'), kf('a/old/_Link.dat'), kf('a/_vertex.dat'), kf('a/_linkBound.dat'), kf('a/mapdata/LINK.dbf')]);
  assert.deepEqual(dup.dups, ['_link.dat']);
  assert.deepEqual(dup.files, []);
  assert.deepEqual(ksaNetworkFiles([]).missing, ['_link.dat', '_vertex.dat', '_linkBound.dat', 'LINK.dbf']);
});

// 7차: 시트 도시의 사라지는 목록 후보는 폴리곤이 있던 것만 — 시트에만 있던 bid는 '사라진' 게 아니다.
test('reimport_existing_sheet_only_keeps_only_mapped', () => {
  const sq = [[[0, 0], [0, 1], [1, 1], [0, 0]]];
  const bs = [{ bid: 'A', kind: 'alley', polygon: sq }, { bid: 'B', kind: 'alley', polygon: [] }, { bid: 'M-1', kind: 'main', polygon: sq }];
  assert.deepEqual(reimportExisting(bs, true), [{ bid: 'A', kind: 'alley' }, { bid: 'M-1', kind: 'main' }]);
  assert.deepEqual(reimportExisting(bs, false).map((b) => b.bid), ['A', 'B', 'M-1']);
  assert.deepEqual(reimportExisting([{ bid: 'B', kind: 'alley', polygon: [] }], true), []);
});

// 25차 리뷰 M1·M3: Drive 링크 원본 쌍 — md5가 하나라도 없으면 계산에 안 쓰고 멈춘다. key는 이름·md5가 같으면 같다(다시 안 받기).
test('driveLinkPair_needs_md5_and_keys_by_name_md5', () => {
  const files = [{ name: 'a_link.shp', md5: 'aa' }, { name: 'a_link.dbf', md5: 'bb' }, { name: 'a_link.shx', md5: 'cc' }];
  const { pair, key } = driveLinkPair(files);
  assert.deepEqual([pair.shp.name, pair.dbf.name], ['a_link.shp', 'a_link.dbf']);
  assert.equal(driveLinkPair(files.map((f) => ({ ...f }))).key, key);
  assert.notEqual(driveLinkPair([files[0], { ...files[1], md5: 'xx' }]).key, key);
  assert.throws(() => driveLinkPair([files[0], { name: 'a_link.dbf' }]), /drive_link_md5/);
  assert.throws(() => driveLinkPair([{ name: 'a_link.shp' }, files[1]]), /drive_link_md5/);
  assert.throws(() => driveLinkPair([]), /no_drive_links/);
  assert.match(driveLinkError(new Error('drive_link_md5')), /Drive의 링크 SHP를 확인하지 못했습니다/);
});

test('driveHaveText_shows_name_and_date', () => {
  assert.equal(driveHaveText('network', null), '지금 Drive에 없음');
  assert.equal(driveHaveText('network', { count: 3, name: 'link.shp', modified: '2026-11-07T12:02:03Z' }), '지금 Drive에 있음 (link.shp, 2026-11-07) · 그대로 둠');
  assert.equal(driveHaveText('boundary_txt', { count: 12, name: null, modified: null }), '지금 Drive에 있음 (txt 12개) · 그대로 둠');
  assert.equal(driveHaveText('network_ksa', { count: 4, name: null, modified: '2026-11-01T12:00:00Z' }), '지금 Drive에 있음 (KSA 도로망 4/4개, 2026-11-01) · 그대로 둠');
});

// 44차 [추가]/[덮어쓰기]
test('ow_now_text_counts_boundaries_files_and_link_bundles', () => {
  const have = { boundary: { count: 3, shp: 1 }, boundary_txt: null, boundary_main: null, network: { count: 6, shp: 2 } };
  assert.equal(owNowText('alley', 94, have), '지금 골목길 바운더리 94개 · 파일 3개');
  assert.equal(owNowText('alley', 94, null), '지금 골목길 바운더리 94개'); // import_files 전·옛 Edge
  assert.equal(owNowText('main', 0, have), '지금 메인도로 바운더리 0개 · 파일 0개');
  assert.equal(owNowText('link', 0, have), '지금 링크 파일 2묶음');
  assert.equal(owNowText('link', 0, { network: null }), '지금 링크 파일 없음');
});

test('ow_confirm_lines_name_progress_and_what_stays', () => {
  assert.deepEqual(owConfirmLines([{ key: 'alley', n: 94, txtOld: 0 }]), [
    '골목길 바운더리 94개와 진행 기록(상태·담당자·시작일·완료일·완료 연장·현장 완료·영상 조사)을 모두 지우고 새 파일 기준으로 처음부터 시작합니다.',
    '일일 기록과 올린 조사 파일은 남습니다.',
    'Drive의 옛 파일은 휴지통으로 옮깁니다(30일 안에 Drive에서 되살릴 수 있음). 같은 이름 파일은 그 자리에서 새 내용으로 바뀝니다.',
  ]);
  assert.equal(owConfirmLines([{ key: 'main', n: 3, txtOld: 5 }])[1], '메인도로 txt를 고르지 않아 지금 txt 5개도 휴지통으로 옮깁니다(현황 표의 [txt] 버튼이 사라짐).');
  const link = owConfirmLines([{ key: 'link', n: 2 }]);
  assert.equal(link[0], '링크 파일 2묶음: 지도에 보이는 링크 SHP·경량 파일을 새 것으로 바꿉니다 — 일일 계산은 KSA 도로망 파일 기준이라 영향이 없습니다.');
  assert.equal(link.some((l) => l.includes('일일 기록') || l.includes('다음 계산부터')), false);
});

test('ow_confirm_ok_city_name_or_word', () => {
  assert.equal(owConfirmOk('제다', '제다'), true);
  assert.equal(owConfirmOk(' 덮어쓰기 ', '제다'), true);
  assert.equal(owConfirmOk('제다'.normalize('NFD'), '제다'), true);
  assert.equal(owConfirmOk('', '제다'), false);
  assert.equal(owConfirmOk('리야드', '제다'), false);
});

test('ow_summary_line_per_kind', () => {
  const ow = { alley: { result: { deleted: 94, inserted: 80, skipped: 0 } } };
  assert.equal(owSummaryLine(ow, { key: 'main', n: 3, addOnly: true }), '골목길: 덮어씀 94→80개 · 메인도로: 3개 추가');
  assert.equal(owSummaryLine(ow, { key: 'main', n: 0, addOnly: true }), '골목길: 덮어씀 94→80개');
  assert.equal(owSummaryLine(ow, null), '골목길: 덮어씀 94→80개');
  assert.equal(owSummaryLine({ main: { result: { deleted: 3, inserted: 4, skipped: 1 } } }, { key: 'alley', n: 2, addOnly: false }),
    '메인도로: 덮어씀 3→4개(다른 종류와 이름이 겹쳐 빠진 것 1개) · 골목길: 2개 저장');
  assert.equal(owSummaryLine({}, null), null);
  assert.equal(/기존 바운더리는 그대로/.test(owSummaryLine(ow, { key: 'main', n: 3, addOnly: true })), false);
});

test('ow_result_lines_and_trash_fail', () => {
  const trash = [{ key: 'alley', trashed: 4, failed: 0 }, { key: 'link', trashed: 3, failed: 0 }];
  assert.deepEqual(owResultLines(trash), [
    '링크 파일을 새 것으로 바꿨습니다 — 지도와 다음 가져오기 연장 계산에 쓰입니다(일일 계산은 KSA 도로망 기준이라 영향 없음)',
    '드라이브 휴지통으로 옮긴 파일 7개',
  ]);
  assert.equal(owTrashFailText(trash), null);
  assert.match(owTrashFailText([{ key: 'alley', trashed: 1, failed: 2 }]), /^Drive 휴지통으로 옮기지 못한 파일 2개가 있습니다/);
  assert.match(owTrashFailText([{ key: 'link', error: true }]), /옮기지 못한 옛 파일\(링크 파일\)이 있습니다/);
  const sup = [{ key: 'alley', trashed: 0, failed: 0, error: false, superseded: true }];
  assert.equal(owTrashFailText(sup), null, '낡은 확정은 실패가 아님');
  assert.match(owResultLines(sup)[1], /^골목길: 그 뒤에 다른 덮어쓰기가 있어 옛 파일 정리는 그쪽 가져오기가 합니다/);
  assert.deepEqual(['boundary', 'boundary_txt', 'boundary_main', 'network', 'network_ksa'].map(owKeyOfFile), ['alley', 'alley', 'main', 'link', null]);
});

// 56차 수정 1(I2): [추가]에서 같은 ID(대소문자 무시) 기존 바운더리 연장만 SHP 속성으로 — attr 행만, 지금 이름으로.
test('attr_updates_existing_ids_only', () => {
  const rows = [
    { bid: 'zd_001', length_src: 'attr', length_m: 1500, rk4_length_m: 500, alley_length_m: 1000 },
    { bid: 'ZD_002', length_src: 'txt', length_m: 900 },
    { bid: 'NEW', length_src: 'attr', length_m: 10 },
    { bid: 'M-1', length_src: 'attr', length_m: 70, rk4_length_m: 0, alley_length_m: null },
  ];
  const u = attrUpdates(rows, { ZD_001: 400, ZD_002: 300, 'M-1': 60 });
  assert.deepEqual(u, [
    { bid: 'ZD_001', length_m: 1500, rk4_length_m: 500, alley_length_m: 1000, from: 400 },
    { bid: 'M-1', length_m: 70, rk4_length_m: 0, alley_length_m: null, from: 60 },
  ]);
  assert.equal(attrUpdLine(2, 460, 1570), '기존 바운더리 2개: 연장을 SHP 속성 값으로 바꿈 (전 0.46 km → 후 1.57 km)');
});

// 63차 메인 링크 묶음 — 다시 가져오기 기본 방식, 같은 ID 바꾸기(링크·연장), txt(껍질 + 오프셋), 파일 읽기(도로망 SHP 그대로 + ROUTE 열).
test('b63_link_groups_reimport_mode_and_updates', () => {
  assert.deepEqual(reimportExisting([{ bid: 'M-R1', kind: 'main', polygon: [], link_idx: [1] }, { bid: 'S1', kind: 'alley', polygon: [] }], true),
    [{ bid: 'M-R1', kind: 'main', links: true }]); // 시트 도시여도 링크 묶음은 "있던 것"
  assert.equal(mainModeFromExisting(['M-1'], true), 'links');
  assert.equal(mainModeFromExisting(['M-1'], false), 'mesh');
  const upd = attrUpdates([{ bid: 'm-r1', length_m: 300, rk4_length_m: 0, alley_length_m: null, length_src: 'links', link_idx: [1, 2], link_box: [0, 0, 1, 1], link_count: 2 },
    { bid: 'M-NEW', length_m: 1, length_src: 'links', link_idx: [3] }], { 'M-R1': 100 });
  assert.deepEqual(upd, [{ bid: 'M-R1', length_m: 300, rk4_length_m: 0, alley_length_m: null, from: 100, link_idx: [1, 2], link_box: [0, 0, 1, 1], link_count: 2 }]);
  assert.match(attrUpdLine(1, 100, 300, true), /링크·연장을 새 링크 파일로 바꿈/);
});

test('b63_link_group_txt_hull_and_offsets', () => {
  const links = { xy: Float64Array.from([0, 0, 2, 0, 2, 2, 0, 2]), off: Uint32Array.from([0, 2, 4]) };
  const t = linkGroupTxt({ link_idx: [0, 1] }, links);
  const p = parseKsaTxt(t);
  assert.deepEqual(p.offsets, [0, 1]);
  assert.equal(p.polygon.length, 5); // 네 점 껍질 + 닫는 점
});

test('b63_read_link_group_files_record_match_and_route_groups', () => {
  const net = readLinkShp(buf('link.shp'), buf('link.dbf'));
  const d = openDbf(buf('link.dbf'));
  // 도로망 DBF의 ROAD_K를 묶음 값으로(ROUTE 대신) — 같은 SHP라 레코드 번호로 맞는다
  const g = readLinkGroupFiles([{ label: 'link.shp', tag: 'RK', shp: buf('link.shp'), d, f1: 'ROAD_K', f2: null, idField: null }], net, d, null);
  assert.equal(g.files[0].how, 'record');
  assert.equal(g.files[0].unmatched, 0);
  const total = g.units.reduce((n, u) => n + u.link_count, 0);
  assert.equal(total, g.files[0].matched - g.dups.n);
  assert.ok(g.units.every((u) => u.bid.startsWith('M-') && u.length_src === 'links' && u.polygon.length === 0));
  // ID 열을 골랐는데 도시 링크 DBF에 없으면 레코드 번호로 대신
  const g2 = readLinkGroupFiles([{ label: 'link.shp', tag: 'RK', shp: buf('link.shp'), d, f1: 'ROAD_K', f2: null, idField: 'ROAD_K' }], net, null, null);
  assert.deepEqual([g2.files[0].how, g2.files[0].noNetId], ['record', true]);
});
