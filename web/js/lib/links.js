// 링크 SHP의 DBF → 링크마다 길이(m). 행 번호 = _link.dat 레코드 번호 = KSA txt 오프셋.
import { openDbf } from './shp.js';

/**
 * DBF의 LINK_LEN 열만 읽어 행마다 Math.round (= _link.dat 식 길이).
 * 삭제 표시 행도 자리는 남기고 길이 0 — 행 번호가 엔진·KSA Explorer 인덱스와 어긋나지 않게.
 */
export function readLinkLengths(dbf) {
  const d = openDbf(dbf);
  const f = d.field('LINK_LEN');
  if (!f) throw new Error('no_link_len');
  const out = new Float64Array(d.count);
  for (let i = 0; i < d.count; i++) out[i] = d.deleted(i) ? 0 : Math.round(d.num(i, f));
  return out;
}

/**
 * txt 오프셋들의 길이 합. 51차 보정 4(사용자 2026-11-09 "바운더리 txt가 있으면 그 파일에 있는 연장을 사용하면 돼"): txt를 그대로 —
 * 등급·LINK_K 거르기 없이 적힌 링크 전부(같은 오프셋은 한 번 — parseKsaTxt도 이미 한 번만 준다). 범위 밖(또는 정수 아님)은 bad.
 * roadK(옵션)를 주면 by_k = {ROAD_K: m}(RK4 = by_k[4]). count = 센 오프셋 수.
 */
export function sumLengthM(lengths, offsets, roadK = null) {
  let length_m = 0;
  let count = 0;
  const bad = [];
  const seen = new Set();
  const by_k = {};
  for (const o of offsets) {
    if (!(Number.isInteger(o) && o >= 0 && o < lengths.length)) {
      bad.push(o);
      continue;
    }
    if (seen.has(o)) continue;
    seen.add(o);
    length_m += lengths[o];
    count++;
    if (roadK) by_k[roadK[o]] = (by_k[roadK[o]] ?? 0) + lengths[o];
  }
  return { length_m, bad, count, by_k };
}
