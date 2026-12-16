// 20차: 링크 SHP+DBF 읽기(packLinks)를 화면 스레드 밖에서 — 리야드급(30만)이면 md5 확인 1초+·읽기 0.3~0.7초 화면이 멈췄다.
// 21차: 경량 파일(.ksl) 풀기·만들기도 여기서(lib/ksl.js linkJob — 메시지 모양은 거기). 결과 typed array들은 넘겨줌(복사 없음),
// 오류는 {error, code}. ui/linkcompact.js runLinkJob이 부른다.
import { linkJob, transfers } from './ksl.js';

self.onmessage = async ({ data }) => {
  try {
    const out = await linkJob(data);
    self.postMessage(out, transfers(out));
  } catch (e) {
    self.postMessage({ error: String(e?.message ?? e), code: e?.code });
  }
};
