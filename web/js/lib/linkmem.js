// 29차: 푼 링크(packLinks 모양)를 메모리에 몇 도시 들고 있는다 — 탭을 오갈 때 다시 받거나(보관본 읽기) 다시 풀지(worker) 않게.
// 도시 수(max)와 합친 크기(maxBytes) 둘 다 넘지 않게, 가장 오래 안 쓴 것부터 놓는다. key = 그 도시 원본 쌍으로 정해지는 경량 파일
// 이름(compactName) — 원본이 바뀌면 key가 달라 다시 받는다.
// ponytail: 메모리 압박 신호(브라우저 표준 API 없음) 대신 고정 상한 — 리야드급 한 도시 ≈ 52 MB, 기본 3곳·200 MB.

/** packLinks 결과가 차지하는 바이트(typed array 합). */
export const pkBytes = (pk) => Object.values(pk).reduce((s, v) => s + (ArrayBuffer.isView(v) ? v.byteLength : 0), 0);

export function linkLru({ max = 3, maxBytes = 200e6 } = {}) {
  const m = new Map(); // cityId → {key, pk, bytes} (뒤가 최근)
  let total = 0;
  const drop = (id) => {
    const e = m.get(id);
    if (!e) return;
    total -= e.bytes;
    m.delete(id);
  };
  return {
    /** 있으면 최근으로 올리고 {key, pk, bytes}, 없으면 null. */
    get(id) {
      const e = m.get(id);
      if (!e) return null;
      m.delete(id);
      m.set(id, e);
      return e;
    },
    put(id, key, pk) {
      drop(id);
      const bytes = pkBytes(pk);
      if (bytes > maxBytes) return; // 혼자서 상한을 넘는 도시는 들고 있지 않는다
      m.set(id, { key, pk, bytes });
      total += bytes;
      while (m.size > max || total > maxBytes) drop(m.keys().next().value);
    },
    /** 29차 리뷰 I1: 순서를 안 올리고 보기만('전체 도시'가 도시 탭의 최근 도시를 밀어내지 않게). */
    peek: (id) => m.get(id) ?? null,
    drop,
    clear() {
      m.clear();
      total = 0;
    },
    get bytes() {
      return total;
    },
    ids: () => [...m.keys()],
  };
}
