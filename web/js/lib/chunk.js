// 여러 번 나눠 보내는 요청(boundaries_upsert·sheet_import·asset_sessions)을 본문 바이트로 자른다 — 순수 함수.
// 서버 handler.ts는 본문이 262,144바이트(UTF-8)를 넘으면 413 too_large로 끊는다. 행 개수만으로 자르면
// 도형이 큰 도시(실제 제다: 94개 = 684 KB)에서 첫 묶음부터 413이 나므로, 여유를 두고 200,000바이트 미만 +
// 서버의 행 개수 상한까지만 한 묶음에 담는다.
const enc = new TextEncoder();
export const MAX_CALL_BYTES = 200_000;
// 12-14(사용자 「오차가 있으면 안돼. 그냥 한도를 올려」): 혼자서도 200 KB 넘는 행(긴 메인도로 폴리곤)은 그 행만 따로 보낸다 —
// 서버 MAX_BODY_BYTES(4 MiB)보다 여유 있게. 여러 행 묶음은 예전처럼 200 KB(느린 회선에서 한 요청이 너무 길지 않게).
export const MAX_ROW_BYTES = 4_000_000;

/** JSON 본문의 UTF-8 바이트 수(서버가 세는 것과 같은 단위). */
export const jsonBytes = (v) => enc.encode(JSON.stringify(v)).length;

/**
 * items를 순서대로 묶음 parts로 나눈다. makeBody(part) = 그 묶음을 실어 보낼 본문(배열 하나가 part).
 * 묶음마다 jsonBytes(makeBody(part)) < maxBytes, part.length ≤ maxItems.
 * 한 개만으로 maxBytes를 넘지만 maxItemBytes 안이면 그 item 혼자 한 묶음. maxItemBytes도 넘으면 tooBig에 모은다
 * (호출자가 문제로 보여 준다) — 나머지는 그대로 나눈다.
 * 본문 크기 = 빈 배열 본문 + item 바이트 합 + 쉼표(item 사이) — JSON.stringify의 배열 모양과 정확히 같다.
 */
export function splitByBytes(items, makeBody, { maxItems, maxBytes = MAX_CALL_BYTES, maxItemBytes = maxBytes }) {
  const base = jsonBytes(makeBody([]));
  const parts = [];
  const tooBig = [];
  let part = [];
  let size = base;
  for (const item of items) {
    const n = jsonBytes(item);
    if (base + n >= maxBytes) {
      if (base + n >= maxItemBytes) tooBig.push(item);
      else parts.push([item]); // 큰 행은 혼자(앞 묶음은 그대로 이어서 채운다 — 순서는 상관없는 upsert)
      continue;
    }
    if (part.length && (part.length === maxItems || size + 1 + n >= maxBytes)) {
      parts.push(part);
      part = [];
      size = base;
    }
    size += n + (part.length ? 1 : 0);
    part.push(item);
  }
  if (part.length) parts.push(part);
  return { parts, tooBig };
}

// ---- 업로드 조각 크기 (asset_chunk, 운영 피드백 2026-11-04) ----
// 느린 현장 회선(실측 26 KB/s)에서 4 MiB 조각은 160초 — Supabase 게이트웨이(약 150초)가 503으로 끊었다. 직전 조각의
// 속도로 다음 조각이 targetMs 안팎에 끝나게 정한다. Drive: 마지막이 아닌 조각은 256 KiB 배수.
export const CHUNK_UNIT = 262_144;

/** 직전 조각 bytes를 ms에 보냈을 때 다음 조각 크기 — 256 KiB 배수로 내림, [min, max]로 자름. 측정이 이상하면 min. */
export function nextChunkSize(bytes, ms, min, max, targetMs = 20_000) {
  if (!(ms > 0) || !(bytes > 0)) return min;
  const ideal = Math.floor((bytes / ms) * targetMs / CHUNK_UNIT) * CHUNK_UNIT;
  return Math.min(max, Math.max(min, ideal));
}
