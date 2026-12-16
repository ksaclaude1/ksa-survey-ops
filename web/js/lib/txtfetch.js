// 52차: Drive txt 여러 개를 txt_texts로 묶어 받는다(예전: asset_get 한 장씩 — 수백 번 부르다 일부가 조용히 빠졌다).
// 실패는 이름마다 이유 코드로 남긴다 — 화면은 txtFailText로 보여 주고 [실패한 것만 다시 받기]로 그 이름만 다시 보낸다.

export const TXT_BATCH = 50; // 서버 상한 100(MAX_TXT_NAMES)보다 작게 — 한 응답이 Edge 시간 안에 끝나게

const REASON_TEXT = {
  not_found: 'Drive txt 폴더 목록에 없음 — 화면을 새로 고친 뒤 다시 시도하세요',
  not_ready: '내용이 없음 — 아직 올라가는 중이거나 Google 문서 형식입니다(txt로 다시 올려 주세요)',
  too_large: '1 MB가 넘어 받지 않았습니다',
  rate_limited: 'Drive 요청 한도, 다시 시도하세요',
  drive_error: 'Drive 오류, 다시 시도하세요',
  timeout: '서버 응답이 늦음, 다시 시도하세요',
  offline: '인터넷 연결 끊김, 다시 시도하세요',
  old_server: '서버가 아직 52차 이전 판입니다 — Edge 배포 뒤 다시 시도하세요',
  forbidden: '권한이 없습니다',
  // 받은 뒤 내용 검사(alleyRecalcPlan txt_bad)
  bad_txt: 'KSA txt 형식이 아님([Polygon]·[SelectedLinkOffsets] 줄 확인)',
  bad_offsets: '링크 번호가 지금 링크 SHP 범위 밖 — 다른 도로망 판으로 만든 txt입니다',
};
export const txtFailText = (reason) => REASON_TEXT[reason] ?? `받지 못함(${reason})`;
/** 다시 받으면 나을 수 있는 이유인가(내용·형식 문제는 다시 받아도 같다). */
export const txtRetryable = (reason) => !['bad_txt', 'bad_offsets', 'too_large', 'not_ready'].includes(reason);

const callReason = (e) => (e?.code === 'drive_busy' ? 'rate_limited' : e?.code === 'bad_request' ? 'old_server' : e?.code ?? 'drive_error');

/**
 * names(같은 kind 폴더의 txt 이름) → {texts: Map(이름 → 글), failed: Map(이름 → 이유 코드), meta: Map(이름 → {encoding, bytes})}.
 * meta(54차) = 서버가 알아본 인코딩·바이트 수 — 52·53차 서버면 비어 있다.
 * call = api.js call(테스트는 가짜). 묶음 하나가 통째로 실패하면 그 묶음 이름 전부 그 이유로. budget(응답 상한)은 다음 묶음에 다시 넣는다.
 * onProgress(받음+실패, 전체).
 */
export async function fetchTxtTexts(call, cityId, kind, names, { onProgress = () => {}, batch = TXT_BATCH } = {}) {
  const texts = new Map();
  const failed = new Map();
  const meta = new Map();
  const queue = [...new Set(names)];
  const total = queue.length;
  while (queue.length) {
    onProgress(texts.size + failed.size, total);
    const part = queue.splice(0, batch);
    let r;
    try {
      r = await call('txt_texts', { city_id: cityId, kind, names: part }, { timeout: 120_000 });
    } catch (e) {
      for (const n of part) failed.set(n, callReason(e));
      continue;
    }
    const got = r?.texts ?? {};
    const progressed = part.some((n) => Object.hasOwn(got, n));
    for (const n of part) {
      if (Object.hasOwn(got, n)) {
        texts.set(n, got[n]);
        if (r?.meta?.[n]) meta.set(n, r.meta[n]);
      } else {
        const why = r?.failed?.[n] ?? 'drive_error';
        if (why === 'budget' && progressed) queue.push(n);
        else failed.set(n, why === 'budget' ? 'too_large' : why);
      }
    }
  }
  onProgress(total, total);
  return { texts, failed, meta };
}

/**
 * 다시 계산 모달의 txt 실패 목록. txtBad = alleyRecalcPlan txt_bad [{bid, reason}], want = txtToFetch [{bid, name}],
 * failed = fetchTxtTexts의 failed(이름 → 이유). 못 받은 것(missing)은 받기 실패 이유로 바꾼다.
 * detail(이름) = bad_txt에 붙일 단서(54차 ksatxt.js txtPreview — 첫 줄·인코딩·크기), 없으면 ''.
 * → [{name, reason, text: '이름 — 이유', retry}] (이름 순)
 */
export function txtFailList(txtBad, want, failed, detail = () => '') {
  const nameOf = new Map(want.map((w) => [w.bid.toLowerCase(), w.name]));
  return txtBad
    .map(({ bid, reason }) => {
      const name = nameOf.get(bid.toLowerCase()) ?? `${bid}.txt`;
      const why = reason === 'missing' ? failed.get(name) ?? 'drive_error' : reason;
      const hint = why === 'bad_txt' ? detail(name) : '';
      const text = hint ? `${name} — KSA txt 형식이 아님 (${hint})` : `${name} — ${txtFailText(why)}`;
      return { name, reason: why, text, retry: reason === 'missing' && txtRetryable(why) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
