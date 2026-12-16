// 81차(사용자 "메인도로 연장을 링크 shp으로 계산했으면 메인도로 바운더리 내려 받기는 해당하는 링크를 shp으로 다운 받을 수 있게해줘"):
// 링크 묶음 메인 바운더리(63차 — 폴리곤 없음, link_idx) [내려받기] = txt 대신 그 묶음 링크 SHP(.shp·.shx·.dbf·.prj·.cpg).
// 속성 = 올린 링크 SHP(Drive boundary_main) 그 레코드의 칸 전부 + BID. 가져오기 때 고른 묶음 칸은 저장하지 않았으니 되짚는다:
// 파일마다 칸 하나(없으면 둘 — groupValues와 같이)로 묶어 63차 bid 규칙(linkgroup.js firstBid·nthBid)이 그 도시 링크 묶음 bid를
// 가장 많이 만드는 칸(같으면 레코드 수가 link_count에 가까운 것). 고른 칸은 세션 동안 기억(파일 md5로) — 여러 개 받기도 한 번만 훑는다.
// 못 찾으면 최소 속성(LINK_REC·BID·LEN_M·STATUS) + 지도가 받아 둔 도시 링크(.ksl rec 번호표)의 모양. 그것도 없으면 실패(이유).
import { openDbf, eachShpRecord, shpParts, dbfDecoder } from './shp.js';
import { readLineShp, groupValues, sanitizeValue, firstBid, nthBid, isLinkGroup } from './linkgroup.js';
import { shapeLen } from './linkmatch.js';
import { recToMap, mapIdx } from './mapdaily.js';
import { writeShp, writeDbf, polyLine, WGS84_PRJ, utf8Cut } from './shpwrite.js';

const stemOf = (name) => name.replace(/\.[^.]*$/, '');
const extOf = (name) => (/\.[^.]*$/.exec(name)?.[0] ?? '').toLowerCase();

// 지도(ui/map.js useLinks)가 받아 둔 도시 링크 — 최소 속성 길의 모양. 지도 모듈은 늦게 불러오니 여기에 넣어 둔다.
let cityLinkData = null;
export function setCityLinks(cityId, pk) {
  cityLinkData = pk ? { cityId, pk } : null;
}

/**
 * 한 파일(DBF) 칸 고르기 → 그 칸 묶음 bid → 레코드들. tag = 파일 이름 몸통(가져오기 태그 기본값).
 * 'M-값'을 먼저, 그다음 'M-값_태그'(이미 있으면 안 덮음). 겹침 '_k'는 lookup이 본다.
 */
export function bidGroups(d, f1, f2, tag) {
  const groups = new Map();
  groupValues(d, f1, f2).forEach((v, i) => {
    const base = sanitizeValue(v);
    if (!base) return;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(i);
  });
  const keys = new Map();
  for (const [base, recs] of groups) keys.set(firstBid(base), recs);
  const t = sanitizeValue(tag);
  if (t) for (const [base, recs] of groups) if (!keys.has(firstBid(base, t))) keys.set(firstBid(base, t), recs);
  return keys;
}

/** bid → 레코드들 | null. 그대로 없으면 '_k' 겹침 모양(nthBid)인지. ponytail: 60자로 잘린 첫 모양의 겹침은 못 되짚는다(최소 속성으로). */
export function lookup(keys, bid) {
  return keys.get(bid) ?? dedupe(keys, bid);
}
function dedupe(keys, bid) {
  const m = /_(\d+)$/.exec(bid);
  if (!m || Number(m[1]) < 2) return null;
  const first = bid.slice(0, -m[0].length);
  return keys.has(first) && nthBid(first, Number(m[1])) === bid ? keys.get(first) : null;
}

/**
 * 파일 하나의 묶음 칸 되짚기. want = Map(bid → link_count)(그 도시 링크 묶음 전부). 점수 = 그대로 맞은 bid 수 → '_k' 겹침으로 맞은 수 →
 * 레코드 수가 link_count에 가까운 것. 칸 하나에서 그대로 맞은 게 없으면 칸 둘(groupValues '첫째 둘째')도 본다.
 * → {f1, f2, keys} | null. ponytail: 칸 둘은 칸 수² 번 훑는다 — 칸이 아주 많은 DBF면 느릴 수 있다.
 */
export function pickField(d, tag, want) {
  const names = d.fields.map((f) => f.name);
  const better = (a, b) => !b || a.exact > b.exact || (a.exact === b.exact && (a.dup > b.dup || (a.dup === b.dup && a.off < b.off)));
  const best = (pairs, out) => {
    for (const [f1, f2] of pairs) {
      const keys = bidGroups(d, f1, f2, tag);
      const s = { f1, f2, keys, exact: 0, dup: 0, off: 0 };
      for (const [bid, n] of want) {
        const r = keys.get(bid) ?? dedupe(keys, bid);
        if (!r) continue;
        if (keys.has(bid)) s.exact++;
        else s.dup++;
        s.off += Math.abs(r.length - n);
      }
      if (s.exact + s.dup && better(s, out)) out = s;
    }
    return out;
  };
  let out = best(names.map((n) => [n, null]), null);
  if (!out?.exact) out = best(names.flatMap((a) => names.filter((b) => b !== a).map((b) => [a, b])), out);
  return out && { f1: out.f1, f2: out.f2, keys: out.keys };
}

/** 올린 링크 SHP 묶음 하나 → {name, type, zm, recs: 레코드 내용 바이트[], d(openDbf), dbf, prj, cpg} — 선 SHP가 아니면 null. */
export function sourceFile(name, shp, dbf, cpg = null, prj = null) {
  try {
    readLineShp(shp);
  } catch {
    return null;
  }
  const dv = new DataView(shp);
  const recs = [];
  eachShpRecord(shp, (_t, start, _dv, i, end) => (recs[i] = new Uint8Array(shp, start, end - start)));
  return { name, type: dv.getInt32(32, true), zm: [0, 1, 2, 3].map((k) => dv.getFloat64(68 + k * 8, true)), recs, d: openDbf(dbf, cpg), dbf, prj, cpg };
}

const BID_FIELD = { name: 'BID', type: 'C', len: 60, dec: 0 };

/**
 * 묶음 하나의 SHP 다섯 파일. parts = [{src: sourceFile, recs: 레코드 번호[]}](파일 여럿이면 다 — 칸은 이름(대소문자 무시)으로 합침).
 * 도형 종류가 다 같으면 원래 바이트 그대로(Z·M 유지), 섞였으면 모두 PolyLine(3)으로. 글 칸은 UTF-8로 다시 쓰고 칸 폭을 넓힌다(254까지).
 * → [{name, data}](bid.shp·.shx·.dbf·.prj·.cpg)
 */
export function buildShp(bid, parts) {
  const types = new Set(parts.map((p) => p.src.type));
  const same = types.size === 1;
  const type = same ? [...types][0] : 3;
  const fields = [];
  const at = new Map();
  for (const { src } of parts) {
    const u8 = new Uint8Array(src.dbf);
    src.d.fields.forEach((f, k) => {
      const key = f.name.toUpperCase();
      if (key === 'BID') return;
      if (!at.has(key)) {
        at.set(key, fields.length);
        fields.push({ name: f.name, type: f.type, len: f.len, dec: u8[32 + k * 32 + 17] });
      } else fields[at.get(key)].len = Math.max(fields[at.get(key)].len, f.len);
    });
  }
  const rows = [];
  const shapes = [];
  for (const { src, recs } of parts) {
    const u8 = new Uint8Array(src.dbf);
    const head = new DataView(src.dbf).getUint16(8, true);
    const recLen = 1 + src.d.fields.reduce((s, f) => s + f.len, 0);
    for (const i of recs) {
      const row = new Array(fields.length + 1).fill(null);
      if (i < src.d.count && !src.d.deleted(i)) {
        for (const f of src.d.fields) {
          const k = at.get(f.name.toUpperCase());
          if (k == null) continue;
          if (f.type === 'C') {
            const s = src.d.str(i, f).trim();
            row[k] = s;
            fields[k].len = Math.min(254, Math.max(fields[k].len, utf8Cut(s, 254).length));
          } else row[k] = u8.subarray(head + i * recLen + f.pos, head + i * recLen + f.pos + f.len);
        }
      }
      row[fields.length] = bid;
      rows.push(row);
      const c = src.recs[i] ?? new Uint8Array(4); // 없으면 빈 도형(0)
      const cv = new DataView(c.buffer, c.byteOffset, c.byteLength);
      const xy = same || c.length < 4 ? null : shpParts(cv.getInt32(0, true), 0, cv, c.length);
      shapes.push(same ? c : xy ? polyLine(xy) : new Uint8Array(4));
    }
  }
  const zm = same ? parts[0].src.zm : [0, 0, 0, 0];
  return shpSet(bid, type, shapes, zm, [...fields, BID_FIELD], rows, parts[0].src.prj);
}

function shpSet(bid, type, shapes, zm, fields, rows, prj) {
  const { shp, shx } = writeShp(type, shapes, zm);
  return [
    { name: `${bid}.shp`, data: shp },
    { name: `${bid}.shx`, data: shx },
    { name: `${bid}.dbf`, data: writeDbf(fields, rows) },
    { name: `${bid}.prj`, data: prj || WGS84_PRJ },
    { name: `${bid}.cpg`, data: 'UTF-8' },
  ];
}

/** 최소 속성 길: 지도 링크(pk — packLinks/.ksl, rec 번호표 있어야)에서 b.link_idx 모양. 못 하면 Error(code: no_links | no_members). */
export function fallbackShp(b, pk) {
  const fail = (code) => Object.assign(new Error(code), { code });
  const inv = recToMap(pk);
  if (!inv) throw fail('no_links');
  const shapes = [];
  const rows = [];
  for (const rec of b.link_idx ?? []) {
    const [k] = mapIdx(inv, [rec]);
    if (k == null) continue;
    const parts = [];
    let len = 0;
    for (let q = pk.linkPart[k]; q < pk.linkPart[k + 1]; q++) {
      const pts = [];
      for (let p = pk.partOff[q]; p < pk.partOff[q + 1]; p++) pts.push([pk.coords[p * 2], pk.coords[p * 2 + 1]]);
      parts.push(pts);
      len += shapeLen(pk.coords, pk.partOff[q] * 2, pk.partOff[q + 1] * 2);
    }
    shapes.push(polyLine(parts));
    rows.push([rec, b.bid, Math.round(len * 10) / 10, b.status ?? '']);
  }
  if (!shapes.length) throw fail('no_members');
  const fields = [{ name: 'LINK_REC', type: 'N', len: 10, dec: 0 }, BID_FIELD, { name: 'LEN_M', type: 'N', len: 12, dec: 1 }, { name: 'STATUS', type: 'C', len: 20, dec: 0 }];
  return shpSet(b.bid, 3, shapes, [0, 0, 0, 0], fields, rows, null);
}

// 세션 보관: Drive 파일(이름·md5) → sourceFile + 고른 칸(또는 선 SHP 아님). 도시가 바뀌면 비운다.
// ponytail: 그 도시 메인도로 링크 SHP 바이트를 메모리에 둔다 — 수십 MB 넘는 도시가 생기면 칸만 남기고 바이트는 버릴 것.
let memo = { cityId: undefined, files: new Map() };
export const resetMainShpMemo = () => (memo = { cityId: undefined, files: new Map() });

const callReason = (e) => (e?.code === 'drive_busy' ? 'rate_limited' : e?.code ?? 'drive_error');
const text = (buf) => dbfDecoder('utf-8').decode(buf);

/**
 * 링크 묶음 바운더리들(wanted)의 SHP → Map(bid → {files: [{name, data}], how: 'source'|'fallback'} | {fail: 이유}).
 * all = 그 도시 바운더리 전부(칸 되짚기 기준). deps = {call, callBytes}(api.js — 테스트는 가짜).
 */
export async function mainShpFiles(cityId, all, wanted, { call, callBytes }) {
  const out = new Map();
  if (memo.cityId !== cityId) memo = { cityId, files: new Map() };
  const want = new Map(all.filter(isLinkGroup).map((b) => [b.bid, b.link_count ?? b.link_idx.length]));
  let srcs = [];
  try {
    const { files } = await call('main_files', { city_id: cityId }, { timeout: 60_000 });
    const sets = new Map();
    for (const f of files ?? []) {
      const key = stemOf(f.name).toLowerCase();
      if (!sets.has(key)) sets.set(key, {});
      sets.get(key)[extOf(f.name)] = f;
    }
    const get = async (f) => new Uint8Array(await callBytes('asset_get', { city_id: cityId, kind: 'boundary_main', name: f.name }, { timeout: 60_000 })).buffer;
    for (const s of sets.values()) {
      if (!s['.shp'] || !s['.dbf']) continue;
      const key = ['.shp', '.dbf', '.cpg', '.prj'].map((e) => (s[e] ? `${s[e].name}:${s[e].md5}` : '')).join('|');
      if (!memo.files.has(key)) {
        const shp = await get(s['.shp']);
        let entry = { src: null };
        if (readLineOk(shp)) { // 폴리곤 메인 SHP 등은 받지 않는다
          const [dbf, cpg, prj] = await Promise.all([get(s['.dbf']), s['.cpg'] && get(s['.cpg']).then(text), s['.prj'] && get(s['.prj']).then(text)]);
          const src = sourceFile(s['.shp'].name, shp, dbf, cpg || null, prj || null);
          entry = { src, pick: src && pickField(src.d, stemOf(s['.shp'].name), want) };
        }
        memo.files.set(key, entry);
      }
      const e = memo.files.get(key);
      if (e.src && e.pick) srcs.push(e);
    }
  } catch (e) {
    if (e?.code !== 'bad_request') {
      // 목록·받기 실패(Drive·연결) — 최소 속성으로 몰래 바꾸지 않고 이유를 알린다(다시 받기로 나을 수 있음)
      for (const b of wanted) out.set(b.bid, { fail: callReason(e) });
      return out;
    }
    srcs = []; // 옛 Edge(main_files 모름) — 최소 속성
  }
  for (const b of wanted) {
    try {
      const parts = srcs.map((e) => ({ src: e.src, recs: lookup(e.pick.keys, b.bid) })).filter((p) => p.recs?.length);
      if (parts.length) out.set(b.bid, { files: buildShp(b.bid, parts), how: 'source' });
      else {
        const pk = cityLinkData?.cityId === cityId ? cityLinkData.pk : null;
        out.set(b.bid, { files: fallbackShp(b, pk), how: 'fallback' });
      }
    } catch (e) {
      out.set(b.bid, { fail: e?.code ?? 'shp_error' });
    }
  }
  return out;
}

function readLineOk(shp) {
  try {
    readLineShp(shp);
    return true;
  } catch {
    return false;
  }
}

const FAIL_TEXT = {
  no_links: '올린 링크 SHP에서 이 묶음을 못 찾았고 지도 링크도 아직 없음 — 지도에서 링크를 불러온 뒤 다시 시도하세요',
  no_members: '올린 링크 SHP에서 이 묶음을 못 찾았고 지도 링크에도 그 링크가 없음 — 메인도로 링크 파일을 다시 올려 주세요',
  shp_error: '링크 SHP를 만들지 못함',
};
export const mainShpFailText = (reason) => FAIL_TEXT[reason];
