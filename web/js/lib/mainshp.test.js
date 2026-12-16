import test from 'node:test';
import assert from 'node:assert/strict';
import { writeShp, writeDbf, polyLine, WGS84_PRJ } from './shpwrite.js';
import { openDbf, eachShpRecord } from './shp.js';
import { readLineShp } from './linkgroup.js';
import { bidGroups, lookup, pickField, sourceFile, buildShp, fallbackShp, mainShpFiles, resetMainShpMemo, setCityLinks } from './mainshp.js';
import { packLinks } from './mapgeo.js';

const ab = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
const line = (i) => [[[46 + i * 1e-3, 24], [46 + i * 1e-3 + 5e-4, 24.0005]]];
// 선 n개 + DBF(칸, 값 배열들) → sourceFile 입력
function src(name, n, fields, cols) {
  const { shp } = writeShp(3, Array.from({ length: n }, (_, i) => polyLine(line(i))));
  const dbf = writeDbf(fields, Array.from({ length: n }, (_, i) => cols.map((c) => c[i])));
  return { shp: ab(shp), dbf: ab(dbf) };
}
const C = (name, len = 10) => ({ name, type: 'C', len, dec: 0 });

test('shpwrite: SHP·SHX·DBF 되읽기 — 한글 값, 숫자 칸, shx 위치·길이, 머리 상자', () => {
  const recs = [polyLine(line(0)), polyLine([[[1, 2], [3, 4], [5, 1]], [[0, 0], [1, 1]]])];
  const { shp, shx } = writeShp(3, recs);
  const r = readLineShp(ab(shp));
  assert.equal(r.n, 2);
  assert.deepEqual([...r.ends.subarray(4, 8)], [1, 2, 1, 1]);
  const dv = new DataView(ab(shp));
  assert.deepEqual([dv.getInt32(0, false), dv.getInt32(24, false) * 2, dv.getInt32(32, true)], [9994, shp.length, 3]);
  assert.deepEqual([0, 1, 2, 3].map((k) => dv.getFloat64(36 + k * 8, true)), [0, 0, 46.0005, 24.0005]);
  const xv = new DataView(ab(shx));
  assert.equal(xv.getInt32(24, false) * 2, 100 + 16);
  let off = 100;
  eachShpRecord(ab(shp), (_t, start, _dv, i, end) => {
    assert.deepEqual([xv.getInt32(100 + i * 8, false) * 2, xv.getInt32(104 + i * 8, false) * 2], [off, end - start]);
    off = end;
  });
  const fields = [C('NAME', 6), { name: 'LEN', type: 'N', len: 8, dec: 2 }, { name: 'RAW', type: 'N', len: 5, dec: 0 }];
  const d = openDbf(ab(writeDbf(fields, [['도로가나다', 12.345, new TextEncoder().encode('  42 ')], [null, 1e9, null]])), 'UTF-8');
  assert.equal(d.count, 2);
  assert.equal(d.str(0, d.field('NAME')), '도로'); // 6바이트 — 글자 중간에서 안 자른다
  assert.equal(d.numOrNull(0, d.field('LEN')), 12.35);
  assert.equal(d.numOrNull(0, d.field('RAW')), 42);
  assert.equal(d.numOrNull(1, d.field('LEN')), null); // 넘침 '*'
  assert.equal(d.str(1, d.field('NAME')), '');
});

test('칸 되짚기: 칸 하나 · 칸 둘 · 태그 붙은 bid · _2 겹침 · 안 맞으면 null', () => {
  const one = sourceFile('RK1.shp', ...Object.values(src('RK1', 4, [C('ROUTE'), C('X')], [['R1', 'R1', 'R2', ''], ['a', 'b', 'c', 'd']])));
  const p = pickField(one.d, 'RK1', new Map([['M-R1', 2], ['M-R2', 1]]));
  assert.deepEqual([p.f1, p.f2, lookup(p.keys, 'M-R1'), lookup(p.keys, 'M-R2')], ['ROUTE', null, [0, 1], [2]]);
  // 태그: 두 파일에 같은 값이면 M-값_태그
  assert.deepEqual(lookup(pickField(one.d, 'RK1', new Map([['M-R1_RK1', 2]])).keys, 'M-R1_RK1'), [0, 1]);
  // 칸 둘('첫째 둘째' → 빈칸은 '_')
  const two = sourceFile('P.shp', ...Object.values(src('P', 3, [C('A'), C('B')], [['N', 'N', 'S'], ['1', '2', '1']])));
  const q = pickField(two.d, 'P', new Map([['M-N_1', 1], ['M-N_2', 1], ['M-S_1', 1]]));
  assert.deepEqual([q.f1, q.f2, lookup(q.keys, 'M-N_2')], ['A', 'B', [1]]);
  // 대소문자만 다른 값 → 둘째는 _2
  const k = bidGroups(sourceFile('c.shp', ...Object.values(src('c', 2, [C('V')], [['R1', 'r1']]))).d, 'V', null, 'c');
  assert.deepEqual([lookup(k, 'M-R1'), lookup(k, 'M-r1_2'), lookup(k, 'M-R9'), lookup(k, 'M-r1_1')], [[0], [1], null, null]);
  assert.equal(pickField(one.d, 'RK1', new Map([['M-ZZ', 1]])), null);
  // 선 SHP가 아니면(폴리곤 메인 SHP) null
  const poly = writeShp(5, []);
  assert.equal(sourceFile('poly.shp', ab(poly.shp), ab(writeDbf([C('ID')], []))), null);
});

test('buildShp: 원래 칸 전부 + BID, 레코드 = 그 묶음, 원본 prj, cpg UTF-8 · 파일 둘이면 칸 합침', () => {
  const fields = [C('ROUTE'), { name: 'LINK_LEN', type: 'N', len: 10, dec: 0 }, C('NOTE', 4)];
  const a = sourceFile('RK1.shp', ...Object.values(src('RK1', 3, fields, [['R1', 'R2', 'R1'], [10, 20, 30], ['가', '나', '긴메모입니다']])), 'UTF-8', 'PRJTEXT');
  const files = buildShp('M-R1', [{ src: a, recs: [0, 2] }]);
  assert.deepEqual(files.map((f) => f.name), ['M-R1.shp', 'M-R1.shx', 'M-R1.dbf', 'M-R1.prj', 'M-R1.cpg']);
  assert.deepEqual([files[3].data, files[4].data], ['PRJTEXT', 'UTF-8']);
  assert.equal(readLineShp(ab(files[0].data)).n, 2);
  const d = openDbf(ab(files[2].data), 'UTF-8');
  assert.deepEqual(d.fields.map((f) => f.name), ['ROUTE', 'LINK_LEN', 'NOTE', 'BID']);
  assert.deepEqual([0, 1].map((i) => [d.str(i, d.field('ROUTE')), d.num(i, d.field('LINK_LEN')), d.str(i, d.field('BID'))]), [['R1', 10, 'M-R1'], ['R1', 30, 'M-R1']]);
  assert.equal(d.str(1, d.field('NOTE')), '긴'); // 원본(4바이트 칸)에 든 글 그대로
  const b = sourceFile('RK2.shp', ...Object.values(src('RK2', 1, [C('ROUTE'), C('EXTRA')], [['R1'], ['x']])));
  const d2 = openDbf(ab(buildShp('M-R1', [{ src: a, recs: [0] }, { src: b, recs: [0] }])[2].data), 'UTF-8');
  assert.deepEqual(d2.fields.map((f) => f.name), ['ROUTE', 'LINK_LEN', 'NOTE', 'EXTRA', 'BID']);
  assert.deepEqual([d2.count, d2.str(0, d2.field('EXTRA')), d2.str(1, d2.field('EXTRA'))], [2, '', 'x']);
});

// 지도 링크(packLinks) 픽스처: 선 3개
function net() {
  const { shp } = writeShp(3, [0, 1, 2].map((i) => polyLine(line(i))));
  const N = (name) => ({ name, type: 'N', len: 8, dec: 0 });
  const dbf = writeDbf([N('ROAD_K'), N('LINK_LEN'), N('LINK_K')], [[1, 70, 1], [1, 70, 1], [1, 70, 1]]);
  return packLinks(ab(shp), ab(dbf));
}

test('최소 속성: LINK_REC·BID·LEN_M·STATUS, WGS84 prj · 번호표 없으면 no_links · 링크 없으면 no_members', () => {
  const pk = net();
  const files = fallbackShp({ bid: 'M-X', link_idx: [2, 0, 99], status: '진행예정' }, pk);
  const d = openDbf(ab(files[2].data), 'UTF-8');
  assert.deepEqual(d.fields.map((f) => f.name), ['LINK_REC', 'BID', 'LEN_M', 'STATUS']);
  assert.deepEqual([d.count, d.num(0, d.field('LINK_REC')), d.str(1, d.field('BID')), d.str(0, d.field('STATUS'))], [2, 2, 'M-X', '진행예정']);
  assert.ok(Math.abs(d.num(0, d.field('LEN_M')) - 75.3) < 0.2, String(d.num(0, d.field('LEN_M')))); // 0.0005° 대각선 ≈ 75 m
  assert.equal(files[3].data, WGS84_PRJ);
  assert.equal(readLineShp(ab(files[0].data)).n, 2);
  assert.throws(() => fallbackShp({ bid: 'M-X', link_idx: [0] }, { ...pk, rec: undefined }), { code: 'no_links' });
  assert.throws(() => fallbackShp({ bid: 'M-X', link_idx: [7] }, pk), { code: 'no_members' });
});

test('mainShpFiles: Drive 링크 SHP에서 되짚기(파일 칸은 한 번만 받음) · 못 찾으면 최소 속성 · 목록 실패면 이유 · 옛 서버면 최소 속성', async () => {
  resetMainShpMemo();
  const s = src('RK1', 3, [C('ROUTE')], [['R1', 'R1', 'R2']]);
  const drive = { 'RK1.shp': s.shp, 'RK1.dbf': s.dbf, 'poly.shp': ab(writeShp(5, []).shp), 'poly.dbf': ab(writeDbf([C('ID')], [])) };
  const log = [];
  const deps = {
    call: async (action) => {
      log.push(action);
      return { files: Object.keys(drive).map((name) => ({ name, md5: 'm' })) };
    },
    callBytes: async (_a, { name }) => {
      log.push(name);
      return drive[name];
    },
  };
  const all = [{ bid: 'M-R1', link_idx: [0, 1], link_count: 2 }, { bid: 'M-R2', link_idx: [2], link_count: 1 }, { bid: 'M-Q', link_idx: [1], status: '완료' }, { bid: 'Z1' }];
  setCityLinks(7, net());
  const r = await mainShpFiles(7, all, all.slice(0, 3), deps);
  assert.deepEqual([...r].map(([bid, v]) => [bid, v.how, v.files.length]), [['M-R1', 'source', 5], ['M-R2', 'source', 5], ['M-Q', 'fallback', 5]]);
  assert.equal(openDbf(ab(r.get('M-R1').files[2].data), 'UTF-8').count, 2);
  const again = await mainShpFiles(7, all, [all[0]], deps);
  assert.equal(again.get('M-R1').how, 'source');
  assert.deepEqual(log.filter((x) => x.endsWith('.shp')), ['RK1.shp', 'poly.shp'], '두 번째는 받지 않는다');
  setCityLinks(8, net()); // 다른 도시 링크 — 이 도시엔 못 쓴다
  assert.equal((await mainShpFiles(7, all, [all[2]], deps)).get('M-Q').fail, 'no_links');
  const down = { call: async () => Promise.reject(Object.assign(new Error('x'), { code: 'drive_busy' })), callBytes: deps.callBytes };
  assert.equal((await mainShpFiles(7, all, [all[0]], down)).get('M-R1').fail, 'rate_limited');
  setCityLinks(7, net());
  const old = { call: async () => Promise.reject(Object.assign(new Error('x'), { code: 'bad_request' })), callBytes: deps.callBytes };
  assert.equal((await mainShpFiles(7, all, [all[0]], old)).get('M-R1').how, 'fallback');
});
