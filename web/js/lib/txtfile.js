// 바운더리 → 가져오기 때 올린 KSA txt 파일 — 순수 함수. 가져오기(city_import.js)는 txt 이름의 확장자 앞부분을
// 바운더리 ID로 쓴다(메인도로는 'M-'를 붙인다, mainBid). 그 반대 방향을 이름만으로 되짚는다(따로 저장하지 않는다).

const stemOf = (name) => (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name);
const mainBid = (id) => (id.startsWith('M-') ? id : `M-${id}`);

/**
 * @param {{bid: string, kind?: string}} b
 * @param {{alley: string[], main: string[]} | null} lists  txt_files 응답(Drive 대소문자 무시 — 비교도 무시)
 * @returns {{kind: 'boundary_txt'|'boundary_main_txt', name: string} | null}
 */
export function txtFor(b, lists) {
  if (!lists) return null;
  const main = (b.kind ?? 'alley') === 'main';
  const want = b.bid.toLowerCase();
  const name = (main ? lists.main : lists.alley).find((n) => (main ? mainBid(stemOf(n)) : stemOf(n)).toLowerCase() === want);
  return name ? { kind: main ? 'boundary_main_txt' : 'boundary_txt', name } : null;
}

/**
 * 88차: 내려받기용 — 올린 txt(txt/)가 있으면 그것, 없으면 엔진이 만든 링크 txt(txt_auto/ — txt_files의 alley_auto·main_auto, 옛 Edge면 없음)
 * {kind: '…_auto', name, auto: true}, 둘 다 없으면 null(폴리곤으로 만든다). 다시 계산 연장(51차)은 txtFor만 — 엔진 txt를 안 읽는다.
 */
export function dlTxtFor(b, lists) {
  const own = txtFor(b, lists);
  if (own || !lists) return own;
  const f = txtFor(b, { alley: lists.alley_auto ?? [], main: lists.main_auto ?? [] });
  return f && { kind: `${f.kind}_auto`, name: f.name, auto: true };
}

/** 88차: 폴리곤만 담은 txt를 받았을 때 대화상자 한 줄. */
export const POLY_ONLY_NOTE = '링크 목록이 아직 없어 폴리곤만 담았습니다 — KSA Explorer가 열 때 폴리곤 안 링크를 고릅니다';

/**
 * txt가 없는 바운더리를 만들어 내려받을 때의 파일 이름 — 다시 가져오기에서 같은 bid로 돌아오게(txtFor·가져오기 규칙).
 * 메인은 'M-'를 뗀다: 메인 바운더리 SHP 가져오기는 SHP ID(보통 'M-' 없음)와 txt 이름을 맞추고, txtFor는 떼든 말든 같은 bid로 본다.
 * ponytail: SHP ID 자체가 'M-'로 시작하던 메인 바운더리는 다시 가져올 때 이 이름으로 안 맞는다 — 그런 도시가 생기면 원래 ID를 저장.
 */
export function txtName(b) {
  return `${(b.kind ?? 'alley') === 'main' ? b.bid.replace(/^M-/, '') : b.bid}.txt`;
}

