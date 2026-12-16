import test from 'node:test';
import assert from 'node:assert/strict';
import { statusAsOf, dailyCounts, undelta, dailyMask, dailyLegend, dailyPref, saveDailyPref, recToMap, mapIdx, linksLength } from './mapdaily.js';
import { geoLen } from './linkmatch.js';
import { packLinks } from './mapgeo.js';
import { buf } from './fixtures.helper.js';

const T = '2026-11-08';
const b = (status, start_date = null, end_date = null) => ({ status, start_date, end_date });

test('b45 statusAsOf: 완료일 ≤ D → 완료, 시작일 ≤ D → 진행중, 그 밖 진행예정 — 지금 상태보다 높게는 안 간다, D ≥ 오늘이면 지금 상태', () => {
  const done = b('완료', '2026-11-03', '2026-11-06');
  assert.equal(statusAsOf(done, '2026-11-02', T), '진행예정');
  assert.equal(statusAsOf(done, '2026-11-03', T), '진행중');
  assert.equal(statusAsOf(done, '2026-11-05', T), '진행중');
  assert.equal(statusAsOf(done, '2026-11-06', T), '완료');
  assert.equal(statusAsOf(done, T, T), '완료');
  const doing = b('진행중', '2026-11-06');
  assert.equal(statusAsOf(doing, '2026-11-05', T), '진행예정');
  assert.equal(statusAsOf(doing, '2026-11-07', T), '진행중');
  // 사람이 진행예정으로 내렸는데 날짜는 남음 → 지난 날도 진행예정(지금보다 높게 칠하지 않는다)
  assert.equal(statusAsOf(b('진행예정', '2026-11-01', '2026-11-02'), '2026-11-05', T), '진행예정');
  // 완료인데 완료일이 없음(수동 상태) — 지난 날은 시작일 규칙, 오늘은 완료
  assert.equal(statusAsOf(b('완료', '2026-11-01'), '2026-11-05', T), '진행중');
  assert.equal(statusAsOf(b('완료'), '2026-11-05', T), '진행예정');
  assert.equal(statusAsOf(b('완료'), T, T), '완료');
  assert.equal(statusAsOf(b('진행예정'), '2026-11-05', T), '진행예정');
});

test('b45 dailyCounts·dailyLegend: 상태별 개수 + 그날 링크 수(아직 모르면 …)', () => {
  const list = [b('완료', '2026-11-03', '2026-11-06'), b('진행중', '2026-11-06'), b('진행예정'), b('완료', '2026-11-01', '2026-11-04')];
  assert.deepEqual(dailyCounts(list, '2026-11-05', T), { 완료: 1, 진행중: 1, 진행예정: 2 });
  assert.deepEqual(dailyCounts(list, T, T), { 완료: 2, 진행중: 1, 진행예정: 1 });
  // 58차: 그날 끝난 링크 N개 · X km 먼저, 바운더리 개수는 그 뒤
  assert.equal(dailyLegend('2026-11-05', { 완료: 1, 진행중: 2, 진행예정: 1 }, 1234, 5678), '11/05 그날 끝난 링크 1,234개 · 5.68 km — 바운더리 완료 1 · 진행중 2 · 진행예정 1');
  assert.equal(dailyLegend('2026-11-05', { 완료: 0, 진행중: 0, 진행예정: 0 }, null, null), '11/05 그날 끝난 링크 …개 · … km — 바운더리 완료 0 · 진행중 0 · 진행예정 0');
});

test('b45 undelta·dailyMask: 차이 압축 풀기, 링크 수 밖 번호는 버림', () => {
  assert.deepEqual(undelta([3, 4, 3]), [3, 7, 10]);
  assert.deepEqual(undelta([]), []);
  assert.deepEqual([...dailyMask(8, [0, 3, 7, 9, -1])], [1, 0, 0, 1, 0, 0, 0, 1]);
});

test('b45 리뷰 C1 recToMap·mapIdx: 엔진 레코드 번호 → 지도 번호(지운 행·빈 모양 뒤 링크도), 번호표 없으면 null', () => {
  const pk = packLinks(buf('link.shp'), buf('link.dbf')); // 51차: 레코드 5·6(LINK_K 4·5)도 지도에
  const inv = recToMap(pk);
  assert.deepEqual(mapIdx(inv, [0, 4, 5, 6, 7, 9, 10, -1]), [0, 4, 5, 6, 7, 9]); // 범위 밖은 버림
  // 빈 모양(레코드 2) + 지운 행(레코드 3)
  const shp = buf('link.shp').slice(0);
  const dv = new DataView(shp);
  let at = 100;
  for (let i = 0; i < 2; i++) at += 8 + dv.getInt32(at + 4, false) * 2;
  dv.setInt32(at + 8, 0, true);
  const pk2 = packLinks(shp, buf('link_deleted.dbf'));
  assert.deepEqual(mapIdx(recToMap(pk2), [1, 2, 3, 4, 8]), [1, 2, 6]);
  assert.deepEqual([...dailyMask(pk2.n, mapIdx(recToMap(pk2), [4]))], [0, 0, 1, 0, 0, 0, 0, 0]);
  assert.equal(recToMap({ n: 2, bbox: [] }), null); // v1 경량 파일
});

test('b45 dailyPref: 사람마다 켬/끔 기억, 막힌 저장소·깨진 값도 끔', () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(dailyPref('김봉근'), false);
  saveDailyPref('김봉근', true);
  assert.equal(dailyPref('김봉근'), true);
  assert.equal(dailyPref('배준호'), false);
  saveDailyPref('김봉근', false);
  assert.equal(dailyPref('김봉근'), false);
  store.set('ksa_map_daily', '{broken');
  assert.equal(dailyPref('김봉근'), false);
  globalThis.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(dailyPref('김봉근'), false);
  saveDailyPref('김봉근', true); // 던지지 않는다
  delete globalThis.localStorage;
});

test('b58 linksLength: 고른 링크(지도 번호) 모양 길이 합(m, EPSG:4326 haversine — 파트마다)', () => {
  const pk = packLinks(buf('link.shp'), buf('link.dbf'));
  const one = (i) => {
    let m = 0;
    for (let q = pk.linkPart[i]; q < pk.linkPart[i + 1]; q++) {
      for (let k = pk.partOff[q]; k + 1 < pk.partOff[q + 1]; k++) m += geoLen(pk.coords[k * 2], pk.coords[k * 2 + 1], pk.coords[k * 2 + 2], pk.coords[k * 2 + 3]);
    }
    return m;
  };
  assert.equal(linksLength(pk, []), 0);
  assert.ok(one(0) > 0);
  assert.equal(linksLength(pk, [0, 2]), one(0) + one(2));
});

test('b61 linkPref: 처음(또는 v52 전 사람)은 끔으로 한 번 맞추고 표시를 남긴다 → 그 뒤엔 고른 값 · 저장소가 막히면 끔', async () => {
  const { linkPref, saveLinkPref, LINKS_FLAG } = await import('./mapdaily.js');
  const mem = (init = {}) => {
    const m = new Map(Object.entries(init));
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
  };
  const s = mem({ ksa_map_links: '1' }); // 옛 값이 켬이어도 v52에서 한 번 끔
  assert.equal(linkPref(s), false);
  assert.equal(s.m.get(LINKS_FLAG), '1');
  saveLinkPref(true, s);
  assert.equal(linkPref(s), true);
  saveLinkPref(false, s);
  assert.equal(linkPref(s), false);
  assert.equal(linkPref(mem()), false);
  const broken = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); } };
  assert.equal(linkPref(broken), false);
  saveLinkPref(true, broken); // 던지지 않는다
});
