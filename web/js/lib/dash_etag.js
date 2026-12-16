// 176차 egress: 가벼운 대시보드는 지난 응답의 지문(etag)을 같이 보내고, 서버가 unchanged면 받아 둔 내용(복사본)을 그대로 쓴다 —
// 화면은 평소처럼 다시 그린다. 한 시간에 한 번은 지문 없이 전체를 다시 받는다(브라우저 보관본이 꼬였을 때 대비). 쓰기 바로 뒤(force)도 전체.
export const ETAG_MAX_MS = 60 * 60_000;

/** send(etag) = 서버 호출(etag 문자열 — ''이면 서버는 unchanged를 안 준다). 돌려주는 함수(key, send, force) → 대시보드 응답. */
export function makeEtagLoader(now = () => Date.now()) {
  const last = new Map(); // key → {etag, data, at}
  async function load(key, send, force = false) {
    const prev = force ? null : last.get(key);
    const usable = prev && now() - prev.at < ETAG_MAX_MS ? prev : null;
    const res = await send(usable?.etag ?? '');
    if (res?.unchanged) {
      if (usable && res.etag === usable.etag) return structuredClone(usable.data);
      return load(key, send, true); // 받아 둔 게 없는데 unchanged — 지문 없이 다시
    }
    if (typeof res?.etag === 'string') last.set(key, { etag: res.etag, data: structuredClone(res), at: now() });
    return res;
  }
  return load;
}
