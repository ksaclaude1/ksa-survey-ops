// 메인도로 바운더리 = 고른 locals의 3x3 메시 칸. 칸마다 메인 등급 링크(양 끝점 칸 안) 합. 순수 함수.
import { openDbf, eachShpRecord, shpParts } from './shp.js';
import { gradeMask, endFlags } from './linkmatch.js';

/**
 * 메시 SHP+DBF에서 DBF local ∈ locals 칸마다 {bid, polygon, link_count, length_m, kind:'main'}.
 * bid = 'M-' + 메시 id의 정수들 '-' 이음. 메시 id = 기본: 텍스트 열 `id`(예: "(10474, 6962, 14)" → M-10474-6962-14),
 * 그 행의 id가 없거나 비면 숫자 열 `mesh`(예: 1047406962), 둘 다 없으면 Error('no_mesh_id'). idFields를 주면 그 열들
 * (순서대로) 값의 정수들. (실제 메시 DBF엔 motorway·SUM_LEN 등 숫자 연장 열이 많아 "숫자 열 전부"는 안 된다.)
 * 같은 id가 또 나오면 '_2', '_3'…을 붙인다(PK 충돌 대신). 칸 순서 = DBF 행 순서(결정적).
 * crossing_m = 고른 칸 합집합 안(양 끝점)인데 어느 한 칸에도 안 든 메인 링크 합 — 칸 경계에 걸친 링크(화면 표시용).
 */
export function meshMainUnits(meshShp, meshDbf, locals, links, mainRoadK, cpg, idFields) {
  const d = openDbf(meshDbf, cpg);
  const localF = d.field('local');
  if (!localF) throw new Error('no_field');
  const ints = (i, f) => String(d.value(i, f)).match(/-?\d+/g) ?? [];
  let meshId;
  if (idFields) {
    const fs = idFields.map((n) => d.field(n));
    if (!fs.length || fs.some((f) => !f)) throw new Error('no_mesh_id');
    meshId = (i) => fs.flatMap((f) => ints(i, f));
  } else {
    const idF = d.field('id');
    const meshF = d.field('mesh');
    meshId = (i) => {
      const a = idF ? ints(i, idF) : [];
      return a.length ? a : meshF && d.str(i, meshF).trim() ? ints(i, meshF) : [];
    };
  }
  const recs = [];
  for (let i = 0; i < d.count; i++) if (!d.deleted(i)) recs.push(i);
  const feats = [];
  eachShpRecord(meshShp, (type, start, dv, _n, end) => feats.push(shpParts(type, start, dv, end)));
  if (feats.length !== recs.length) throw new Error('shp_dbf_mismatch');

  const want = new Set(locals.map((l) => l.normalize('NFC')));
  const ok = gradeMask(links, new Set(mainRoadK));
  const inCell = new Uint8Array(ok.length);
  const seen = new Map();
  const units = [];
  const allRings = [];
  feats.forEach((rings, k) => {
    const i = recs[k];
    if (!rings || !rings.length || !want.has(String(d.str(i, localF)).trim().normalize('NFC'))) return;
    const id = meshId(i);
    if (!id.length) throw new Error('no_mesh_id');
    const base = 'M-' + id.join('-');
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const flags = endFlags(rings, links, ok);
    let length_m = 0;
    let link_count = 0;
    for (let j = 0; j < flags.length; j++) {
      if (flags[j] !== 3) continue;
      length_m += links.len[j];
      link_count++;
      inCell[j] = 1;
    }
    units.push({ bid: n === 1 ? base : `${base}_${n}`, polygon: rings, link_count, length_m, kind: 'main' });
    allRings.push(...rings);
  });
  const union = endFlags(allRings, links, ok);
  let crossing_m = 0;
  for (let j = 0; j < union.length; j++) if (union[j] === 3 && !inCell[j]) crossing_m += links.len[j];
  return { units, crossing_m };
}
