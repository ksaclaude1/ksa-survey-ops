import test from 'node:test';
import assert from 'node:assert/strict';
import { cityAt, labelPoint, linksInPolygons, pointGrid, defaultLinkClasses, packLinks, packChecked, boundaryTxt, boundaryTxtAuto, placeLabels, toScreen } from './mapgeo.js';
import { md5Hex } from './md5.js';
import { parseKsaTxt } from './ksatxt.js';
import { readFileSync } from 'node:fs';
import { buf } from './fixtures.helper.js';
import { eachShpRecord, shpParts } from './shp.js';
import { pointInRing } from './linkmatch.js';

// ㄷ자(오목) — 무게중심(가운데 빈 곳)은 바깥이다.
const U = [[0, 0], [10, 0], [10, 10], [7, 10], [7, 3], [3, 3], [3, 10], [0, 10], [0, 0]];

test('labelPoint: 오목 폴리곤도 이름 자리는 안쪽', () => {
  const p = labelPoint([U]);
  assert.ok(pointInRing(p[0], p[1], U), String(p));
});

test('labelPoint: 볼록이면 무게중심, 여러 ring이면 가장 큰 ring', () => {
  const sq = [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]];
  const small = [[10, 10], [11, 10], [11, 11], [10, 11], [10, 10]];
  assert.deepEqual(labelPoint([small, sq]).map((v) => Math.round(v * 1e9) / 1e9), [2, 2]);
  assert.equal(labelPoint([]), null);
});

test('linksInPolygons: 두 끝 점이 다 한 바운더리 안일 때만', () => {
  const sq = [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]];
  const links = Float64Array.from([
    1, 1, 3, 3, // 안
    1, 1, 5, 5, // 한 끝만
    8, 1, 9, 1, // 오목 폴리곤 다리 둘에 걸침 → 같은 바운더리 다른 ring이라도 안
    5, 5, 6, 6, // 밖
  ]);
  const leg1 = [[7, 0], [8.5, 0], [8.5, 2], [7, 2], [7, 0]];
  const leg2 = [[8.6, 0], [10, 0], [10, 2], [8.6, 2], [8.6, 0]];
  assert.deepEqual([...linksInPolygons(links, [[sq], [leg1, leg2]])], [1, 0, 1, 0]);
  assert.deepEqual([...linksInPolygons(links, [])], [0, 0, 0, 0]);
});

// 20차: 격자 색인 — 무작위 링크·바운더리로 예전 전수 비교와 같은 답
test('linksInPolygons: 격자 색인 결과 = 전수 비교', () => {
  let seed = 3;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const n = 5000;
  const ends = new Float64Array(n * 4);
  for (let i = 0; i < n; i++) {
    const x = rnd() * 10, y = rnd() * 10;
    ends.set([x, y, x + (rnd() - 0.5) * 0.4, y + (rnd() - 0.5) * 0.4], i * 4);
  }
  const polys = [];
  for (let k = 0; k < 30; k++) {
    const cx = rnd() * 10, cy = rnd() * 10, r = 0.2 + rnd();
    const ring = [];
    for (let a = 0; a <= 12; a++) ring.push([cx + r * Math.cos((a / 12) * 2 * Math.PI), cy + r * 0.7 * Math.sin((a / 12) * 2 * Math.PI)]);
    polys.push(k % 5 ? [ring] : [ring, ring.map(([x, y]) => [x + 3, y])]);
  }
  const want = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const inP = (x, y, rings) => rings.some((r) => pointInRing(x, y, r));
    want[i] = polys.some((rings) => inP(ends[i * 4], ends[i * 4 + 1], rings) && inP(ends[i * 4 + 2], ends[i * 4 + 3], rings)) ? 1 : 0;
  }
  const got = linksInPolygons(ends, polys);
  assert.deepEqual([...got], [...want]);
  assert.ok(want.reduce((a, b) => a + b, 0) > 100);
});

test('pointGrid: bbox 안 점은 빠짐없이, 한 번씩', () => {
  const pts = Float64Array.from([0, 0, 1, 1, 2, 2, 3, 3, 9, 9, 5, 5, 5, 5]);
  const g = pointGrid(pts);
  const seen = [];
  g.each(0.5, 0.5, 5, 5, (i) => seen.push(i));
  for (const i of [1, 2, 3, 5, 6]) assert.equal(seen.filter((x) => x === i).length, 1, String(i));
  const none = [];
  g.each(20, 20, 30, 30, (i) => none.push(i));
  assert.deepEqual(none, []);
  pointGrid(new Float64Array(0)).each(0, 0, 1, 1, () => assert.fail());
});

// 리뷰 M1: NaN·Infinity 좌표 점이 섞여도 정상 점이 색인에서 빠지지 않는다
test('pointGrid·linksInPolygons: 유한하지 않은 점은 빼고 나머지는 그대로', () => {
  const ends = new Float64Array(41 * 4);
  for (let i = 0; i < 40; i++) ends.set([0.1 + (i % 8) * 0.1, 0.1 + Math.floor(i / 8) * 0.1, 0.15 + (i % 8) * 0.1, 0.12 + Math.floor(i / 8) * 0.1], i * 4);
  ends.set([NaN, 0.5, 0.5, Infinity], 40 * 4);
  const sq = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
  assert.equal(linksInPolygons(ends, [[sq]]).reduce((a, b) => a + b, 0), 40);
  const seen = new Set();
  pointGrid(ends, 4).each(-1, -1, 2, 2, (i) => seen.add(i));
  assert.equal(seen.size, 40);
  assert.equal(seen.has(40), false);
});

test('defaultLinkClasses: 있는 등급 중 메인 ∪ 골목(4~9)만', () => {
  assert.deepEqual([...defaultLinkClasses(new Set([1, 2, 3, 6, 8, 9, 10]), [1, 2])].sort((a, b) => a - b), [1, 2, 6, 8, 9]); // 47차: 3은 메인이 아니면 골목도 아님
  assert.deepEqual([...defaultLinkClasses(new Set([8, 9]), [8])].sort(), [8, 9]); // 메인 8 ∪ 골목 9
});

test('packLinks: 쓸 수 있는 링크만(51차: LINK_K 4·5도 넣음), 좌표·끝점·bbox가 SHP 그대로', () => {
  const shp = buf('link.shp');
  const p = packLinks(shp, buf('link.dbf'));
  assert.equal(p.n, 10); // 51차: LINK_K 4·5(인덱스 5·6)도 지도에
  assert.deepEqual([...p.roadK], [3, 7, 5, 2, 8, 4, 4, 6, 3, 5]);
  const want = [];
  eachShpRecord(shp, (type, start, dv, i, end) => want.push(shpParts(type, start, dv, end)));
  want.forEach((parts, k) => {
    const got = [];
    for (let q = p.linkPart[k]; q < p.linkPart[k + 1]; q++) {
      const ring = [];
      for (let j = p.partOff[q]; j < p.partOff[q + 1]; j++) ring.push([p.coords[j * 2], p.coords[j * 2 + 1]]);
      got.push(ring);
    }
    assert.deepEqual(got, parts);
    const first = parts[0][0];
    const last = parts.at(-1).at(-1);
    assert.deepEqual([...p.ends.slice(k * 4, k * 4 + 4)], [first[0], first[1], last[0], last[1]]);
    const xs = parts.flat().map((v) => v[0]);
    assert.equal(p.bbox[k * 4], Math.min(...xs));
    assert.equal(p.bbox[k * 4 + 2], Math.max(...xs));
  });
});

// 45차 리뷰 C1: 계산 엔진 counted_links.link_idx = LINK 레코드 번호, 지도 번호 = packLinks 순서 — 번호표 rec가 잇는다
test('packLinks rec: 지운 행·빈 모양을 건너뛴 지도 번호 → 레코드 번호, nRec = 레코드 수', () => {
  assert.deepEqual([...packLinks(buf('link.shp'), buf('link.dbf')).rec], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]); // 51차: LINK_K 4·5(5·6)도
  // 레코드 2를 빈 모양(null shape)으로, DBF는 레코드 3이 지운 행(link_deleted.dbf)
  const shp = buf('link.shp').slice(0);
  const dv = new DataView(shp);
  let at = 100;
  for (let i = 0; i < 2; i++) at += 8 + dv.getInt32(at + 4, false) * 2;
  dv.setInt32(at + 8, 0, true);
  const p = packLinks(shp, buf('link_deleted.dbf'));
  assert.deepEqual([...p.rec], [0, 1, 4, 5, 6, 7, 8, 9]);
  assert.equal(p.nRec, 10);
  assert.equal(p.n, 8);
});

test('boundaryTxt: 폴리곤만(오프셋 없음), 여러 ring이면 가장 넓은 ring', () => {
  const small = [[0, 0], [1, 0], [1, 1], [0, 0]];
  const big = [[5, 5], [9, 5], [9, 9], [5, 5]];
  assert.deepEqual(parseKsaTxt(boundaryTxt([small, big])), { polygon: big, offsets: [] });
  assert.deepEqual(parseKsaTxt(boundaryTxt([U])).polygon, U);
  assert.throws(() => boundaryTxt([]), { message: 'no_polygon' });
  assert.throws(() => boundaryTxt([[[0, 0], [1, 1]]]), { message: 'no_polygon' });
});

// 88차: tests/fixtures/b88_auto.txt = 엔진(engine/autotxt.py)이 이 폴리곤·가짜 도로망으로 만든 링크 txt(tests/test_autotxt.py가 같은 바이트인지 본다).
// 화면이 만든 [Polygon]까지가 글자까지 같아야 '지금 폴리곤 것'으로 알아본다(1/64 배수 = 반올림 경계 좌표 포함).
test('boundaryTxtAuto: 엔진 링크 txt가 지금 폴리곤 것이면 그대로, 아니면 폴리곤만', () => {
  const poly = [[[45.999, 23.999], [45.999, 24.015625], [46.015625, 24.015625], [46.015625, 23.999]]];
  const auto = readFileSync(new URL('../../../tests/fixtures/b88_auto.txt', import.meta.url), 'utf8');
  assert.deepEqual(boundaryTxtAuto(poly, auto), { text: auto, links: 7 });
  assert.deepEqual(parseKsaTxt(auto).offsets, [0, 1, 8, 10, 11, 12, 13]);
  const only = boundaryTxt(poly);
  assert.ok(auto.startsWith(only) && !only.includes('[SelectedLinkOffsets]'));
  const moved = [[[45.999, 23.999], [45.999, 24.02], [46.015625, 24.015625], [46.015625, 23.999]]];
  assert.deepEqual(boundaryTxtAuto(moved, auto), { text: boundaryTxt(moved), links: 0 }, '폴리곤이 바뀌면 낡은 링크 목록을 안 쓴다');
  assert.deepEqual(boundaryTxtAuto(poly, null), { text: only, links: 0 }, '못 받음');
  assert.deepEqual(boundaryTxtAuto(poly, only), { text: only, links: 0 }, '엔진도 링크 0개');
  assert.deepEqual(boundaryTxtAuto(poly, `${only}[SelectedLinkOffsets]\r\n`), { text: only, links: 0 }, '빈 머리줄은 안 쓴다');
  assert.throws(() => boundaryTxtAuto([], auto), { message: 'no_polygon' });
});

test('packChecked: md5가 맞거나 없으면 packLinks, 다르면 md5(offline)', () => {
  const shp = buf('link.shp');
  const dbf = buf('link.dbf');
  const m = [md5Hex(new Uint8Array(shp)), md5Hex(new Uint8Array(dbf))];
  assert.equal(packChecked(shp, dbf, m).n, 10);
  assert.equal(packChecked(shp, dbf, [null, null]).n, 10);
  assert.equal(packChecked(shp, dbf).n, 10);
  assert.throws(() => packChecked(shp, dbf, [m[0], '0'.repeat(32)]), (e) => e.message === 'md5' && e.code === 'offline');
});

test('cityAt: 점이 든 바운더리의 도시, 없으면 가장 가까운 바운더리의 도시', () => {
  const sq = (x, y) => [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]];
  const bs = [{ city_id: 1, polygon: [sq(0, 0)] }, { city_id: 2, polygon: [[], sq(10, 0)] }, { city_id: 3, polygon: [] }];
  assert.equal(cityAt(bs, 10.5, 0.5), 2); // 안
  assert.equal(cityAt(bs, 0.2, 0.9), 1);
  assert.equal(cityAt(bs, 7, 0.5), 2); // 밖 — 더 가까운 쪽
  assert.equal(cityAt(bs, -3, 0), 1);
  assert.equal(cityAt([], 0, 0), null);
  assert.equal(cityAt([{ city_id: 3, polygon: [] }], 0, 0), null);
});

test('placeLabels: 겹치는 이름은 뒤의 것을 뺀다, 안 겹치면 둘 다', () => {
  assert.deepEqual(placeLabels([{ x: 0, y: 0, w: 40, h: 12 }, { x: 30, y: 2, w: 40, h: 12 }, { x: 100, y: 0, w: 40, h: 12 }]), [true, false, true]);
  assert.deepEqual(placeLabels([{ x: 0, y: 0, w: 40, h: 12 }, { x: 0, y: 12, w: 40, h: 12 }]), [true, true]); // 맞닿기만
  assert.deepEqual(placeLabels([]), []);
});

test('toScreen: 화면 모서리·가운데', () => {
  const v = [0, -10, 20, 10];
  assert.deepEqual(toScreen([10, 0], v, 200, 100).map(Math.round), [0, 0]);
  assert.deepEqual(toScreen([-10, 20], v, 200, 100).map(Math.round), [200, 100]);
  assert.deepEqual(toScreen([0, 10], v, 200, 100).map(Math.round), [100, 50]);
});
