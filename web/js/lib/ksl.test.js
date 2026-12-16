import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeLinks, decodeLinks, compactName, compactVersion, gzip, linkJob } from './ksl.js';
import { packLinks } from './mapgeo.js';
import { md5Hex } from './md5.js';
import { buf } from './fixtures.helper.js';

const SRC = ['0123456789abcdef0123456789abcdef', 'fedcba9876543210fedcba9876543210'];

function same(a, b, tol = 1e-6) {
  assert.equal(a.n, b.n);
  assert.deepEqual([...a.roadK], [...b.roadK]);
  assert.deepEqual([...a.partOff], [...b.partOff]);
  assert.deepEqual([...a.linkPart], [...b.linkPart]);
  assert.deepEqual([...(a.rec ?? [])], [...(b.rec ?? [])]); // 45차 링크 번호표
  assert.equal(a.nRec, b.nRec);
  for (const k of ['coords', 'ends', 'bbox']) {
    assert.equal(a[k].length, b[k].length, k);
    for (let i = 0; i < a[k].length; i++) assert.ok(Math.abs(a[k][i] - b[k][i]) <= tol, `${k}[${i}] ${a[k][i]} ${b[k][i]}`);
  }
}

// 링크 n개, 파트 1~2, 점 2~5. jump면 몇 점은 멀리(차이가 i16을 넘어 표시+i32).
function synth(n, jump = false) {
  const roadK = new Uint8Array(n), linkPart = new Uint32Array(n + 1), parts = [0], xy = [];
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let k = 0; k < n; k++) {
    roadK[k] = 1 + (k % 8);
    linkPart[k] = parts.length - 1;
    for (let p = 0, np = 1 + (k % 2); p < np; p++) {
      let x = 46.5 + rnd(), y = 24.5 + rnd();
      for (let j = 0, m = 2 + (k % 4); j < m; j++) {
        xy.push(x, y);
        x += (rnd() - 0.5) * (jump && j === 1 ? 0.5 : 0.002);
        y += (rnd() - 0.5) * 0.002;
      }
      parts.push(xy.length / 2);
    }
  }
  linkPart[n] = parts.length - 1;
  const coords = Float64Array.from(xy), partOff = Uint32Array.from(parts);
  const bbox = new Float64Array(n * 4), ends = new Float64Array(n * 4);
  for (let k = 0; k < n; k++) {
    const a = partOff[linkPart[k]], b = partOff[linkPart[k + 1]];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let j = a; j < b; j++) {
      x0 = Math.min(x0, coords[j * 2]);
      x1 = Math.max(x1, coords[j * 2]);
      y0 = Math.min(y0, coords[j * 2 + 1]);
      y1 = Math.max(y1, coords[j * 2 + 1]);
    }
    bbox.set([x0, y0, x1, y1], k * 4);
    ends.set([coords[a * 2], coords[a * 2 + 1], coords[(b - 1) * 2], coords[(b - 1) * 2 + 1]], k * 4);
  }
  // 45차: 번호표 — 레코드 번호에 틈(지운 행·LINK_K 4·5처럼), 가끔 큰 틈(varint 여러 바이트)
  const rec = Uint32Array.from({ length: n }, (_, k) => k * 2 + (k > n / 2 ? 300 : 0));
  return { n, roadK, bbox, ends, coords, partOff, linkPart, rec, nRec: n * 2 + 301 };
}

test('ksl: 픽스처 링크 SHP → 경량 → packLinks와 같음(점 1e-6 안, ROAD_K·순서 그대로), 원본 md5도', () => {
  const pk = packLinks(buf('link.shp'), buf('link.dbf'));
  const { pk: back, src } = decodeLinks(encodeLinks(pk, SRC));
  same(back, pk);
  assert.deepEqual(src, SRC);
});

test('ksl: 합성 2만 링크(파트 둘 섞임) 왕복, Float64 좌표보다 작다', () => {
  const pk = synth(20_000);
  const raw = encodeLinks(pk, SRC);
  same(decodeLinks(raw).pk, pk);
  assert.ok(raw.length < pk.coords.byteLength, String(raw.length));
});

test('ksl: 차이가 i16을 넘는 점(표시 + i32) 왕복', () => {
  const pk = synth(500, true);
  const raw = encodeLinks(pk, SRC);
  same(decodeLinks(raw).pk, pk);
  const plain = encodeLinks(synth(500), SRC);
  assert.ok(raw.length > plain.length); // 표시+i32 길이만큼 더 길다 = 그 길을 탔다
});

test('ksl: 투영 좌표(큰 범위)도 i32에 들어가게 눈금을 키운다', () => {
  const pk = synth(50);
  for (let i = 0; i < pk.coords.length; i++) pk.coords[i] *= 1e5;
  for (const k of ['ends', 'bbox']) for (let i = 0; i < pk[k].length; i++) pk[k][i] *= 1e5;
  same(decodeLinks(encodeLinks(pk, SRC)).pk, pk, 1e-3);
});

test('ksl: 빈 도시(0 링크)도 왕복', () => {
  const pk = synth(0);
  same(decodeLinks(encodeLinks(pk, SRC)).pk, pk);
});

test('ksl: 깨진·짧은·다른 판·꼬리 붙은 파일은 bad_ksl', () => {
  const raw = encodeLinks(synth(300), SRC);
  const bad = (u8) => assert.throws(() => decodeLinks(u8), (e) => e.code === 'bad_ksl');
  bad(new Uint8Array(10));
  bad(raw.subarray(0, raw.length - 1));
  bad(new Uint8Array([...raw, 0]));
  const v3 = raw.slice();
  v3[4] = 3;
  bad(v3);
  const mg = raw.slice();
  mg[0] ^= 1;
  bad(mg);
  // 개수 구역을 망가뜨리면(파트 수 0) 모양 검사에 걸린다
  const cnt = raw.slice();
  cnt[84 + 300] = 0;
  bad(cnt);
  bad([1, 2, 3]);
});

test('compactName: 원본 md5 두 개로 이름(서버 COMPACT_RE와 같은 모양)', () => {
  assert.equal(compactName(SRC), `links-v2-${SRC[0]}-${SRC[1]}.ksl`);
  assert.match(compactName(SRC), /^links-v2-[0-9a-f]{32}-[0-9a-f]{32}\.ksl$/);
  assert.equal(compactVersion(compactName(SRC), SRC), 2);
  assert.equal(compactVersion(`links-v1-${SRC[0]}-${SRC[1]}.ksl`, SRC), 1);
  assert.equal(compactVersion(`links-v1-${SRC[1]}-${SRC[0]}.ksl`, SRC), 0);
});

test('45차 ksl 판 2: 번호표 왕복(51차: 픽스처 레코드 전부), 판 1 파일은 번호표 없이 그대로 푼다, 번호표 없는 pk는 안 만든다', () => {
  const pk = packLinks(buf('link.shp'), buf('link.dbf'));
  const back = decodeLinks(encodeLinks(pk, SRC)).pk;
  assert.deepEqual([...back.rec], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(back.nRec, 10);
  // 판 1 = 같은 앞부분, 판 표시 1, 번호표 구역 없음
  const raw = encodeLinks(pk, SRC);
  const base = raw.length - 4 - 10; // 번호표: u32 + varint 10개(모두 1바이트)
  const v1 = raw.slice(0, base);
  new DataView(v1.buffer).setUint16(4, 1, true);
  const old = decodeLinks(v1).pk;
  assert.equal(old.n, pk.n);
  assert.equal(old.rec, undefined);
  const { rec, ...noRec } = pk;
  assert.throws(() => encodeLinks(noRec, SRC), /bad_rec/);
  void rec;
});

test('linkJob: SHP + encode → pk·경량(gzip, md5) → 경량만으로 같은 pk; md5·원본이 다르면 bad_ksl', async () => {
  const shp = buf('link.shp'), dbf = buf('link.dbf');
  const src = [md5Hex(new Uint8Array(shp)), md5Hex(new Uint8Array(dbf))];
  const a = await linkJob({ shp, dbf, md5s: src, encode: src });
  assert.equal(a.ksl.name, compactName(src));
  assert.equal(a.ksl.md5, md5Hex(a.ksl.bytes));
  assert.deepEqual([...a.ksl.bytes.subarray(0, 2)], [0x1f, 0x8b]); // gzip
  const b = await linkJob({ ksl: a.ksl.bytes.buffer, md5: a.ksl.md5, src });
  same(b.pk, a.pk);
  assert.equal((await linkJob({ ksl: a.ksl.bytes.buffer, md5: null, src })).pk.n, a.pk.n); // 보관본은 md5 다시 안 잰다
  const rej = (m) => assert.rejects(linkJob(m), (e) => e.code === 'bad_ksl');
  await rej({ ksl: a.ksl.bytes.buffer, md5: '0'.repeat(32), src });
  await rej({ ksl: a.ksl.bytes.buffer, md5: null, src: [src[0], SRC[1]] }); // SHP는 같은데 DBF가 바뀜 = 낡음
  await rej({ ksl: new Uint8Array([1, 2, 3]).buffer, md5: null, src }); // gzip 아님
  await rej({ ksl: (await gzip(new Uint8Array(5))).buffer, md5: null, src }); // 풀리지만 짧음
  assert.equal((await linkJob({ shp, dbf, md5s: [] })).ksl, undefined); // encode 없으면 안 만든다
});

// ---- 리뷰 1차 ----
const shpWith = (patch) => {
  const shp = buf('link.shp').slice(0);
  patch(new DataView(shp));
  return shp;
};

test('리뷰 I1·M5: 못 푸는 모양(파트 0·점 0·파트가 첫 점에서 시작 안 함)은 만들지 않는다', () => {
  const pk = synth(10);
  const bad = (mut) => {
    const p = { ...pk, partOff: pk.partOff.slice(), linkPart: pk.linkPart.slice(), ends: pk.ends.slice() };
    mut(p);
    assert.throws(() => encodeLinks(p, SRC), /bad_parts/);
  };
  bad((p) => { p.linkPart[1] = p.linkPart[0]; }); // 링크 0의 파트 0개
  bad((p) => { p.partOff[1] = p.partOff[0]; p.partOff[2] = p.partOff[0]; p.linkPart[1] = 2; }); // 링크 0의 점 0개
  bad((p) => { p.ends[0] += 1; }); // 끝점이 첫 파트 첫 점과 다름(파트 시작이 0이 아닌 SHP)
});

test('리뷰 I1: SHP 첫 레코드 파트 시작 = 점 수(점 없는 링크) → linkJob이 경량을 안 만든다(지도용 pk는 그대로)', async () => {
  const shp = shpWith((dv) => dv.setInt32(100 + 8 + 44, dv.getInt32(100 + 8 + 40, true), true));
  const dbf = buf('link.dbf');
  const src = [md5Hex(new Uint8Array(shp)), md5Hex(new Uint8Array(dbf))];
  const out = await linkJob({ shp, dbf, md5s: [], encode: src });
  assert.ok(out.pk.n > 0);
  assert.equal(out.ksl, undefined);
  assert.equal(out.kslError, 'bad_parts'); // 29차: 이유를 화면에 보인다(조용히 삼키지 않음)
});

test('리뷰 M3: 유한하지 않은 좌표면 bad_coords', () => {
  const pk = synth(5);
  pk.coords[3] = NaN;
  assert.throws(() => encodeLinks(pk, SRC), /bad_coords/);
});

test('리뷰 M4: 머리의 점 수가 좌표 구역보다 크면 할당 전에 bad_ksl', () => {
  const raw = encodeLinks(synth(20), SRC);
  const dv = new DataView(raw.buffer);
  dv.setUint32(16, 2 ** 31, true);
  assert.throws(() => decodeLinks(raw), (e) => e.code === 'bad_ksl');
});

test('리뷰 M8: 소수 8자리 이하(실제 리야드 LINK 모양) 좌표는 비트까지 같다(바운더리 선 위 끝점도 같은 완료 색)', () => {
  const pk = synth(300);
  for (let i = 0; i < pk.coords.length; i++) pk.coords[i] = Math.round(pk.coords[i] * 1e8) / 1e8;
  for (let k = 0; k < pk.n; k++) {
    const a = pk.partOff[pk.linkPart[k]], b = pk.partOff[pk.linkPart[k + 1]];
    pk.ends.set([pk.coords[a * 2], pk.coords[a * 2 + 1], pk.coords[(b - 1) * 2], pk.coords[(b - 1) * 2 + 1]], k * 4);
  }
  const back = decodeLinks(encodeLinks(pk, SRC)).pk;
  assert.deepEqual([...back.coords], [...pk.coords]);
  assert.deepEqual([...back.ends], [...pk.ends]);
});

test('리뷰 M8: 원본이 full double이어도 링크 끝점(완료 색 판정)은 비트까지 같다, 중간 점은 1e-8 안', () => {
  const pk = synth(2000); // 46.5~47.5, 24.5~25.5 무작위 double
  const back = decodeLinks(encodeLinks(pk, SRC)).pk;
  assert.deepEqual([...back.ends], [...pk.ends]);
  same(back, pk, 5.1e-9);
  for (let k = 0; k < pk.n; k++) for (let i = 0; i < 4; i++) {
    const lo = back.bbox[k * 4 + (i & 1)], hi = back.bbox[k * 4 + 2 + (i & 1)];
    assert.ok(pk.ends[k * 4 + i] >= lo && pk.ends[k * 4 + i] <= hi); // bbox가 끝점을 품는다
  }
});
