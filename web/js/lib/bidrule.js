// 16차 바운더리 이름(bid) 바꾸기 규칙 — 순수 함수. 서버(actions/boundary_edit.ts newBidArg + SQL app_boundary_rename)와 같은 규칙을
// 화면이 먼저 본다: 앞뒤 공백 정리·NFC, 1~60자, 파일 이름으로 못 쓰는 글자 없음({bid}.txt), 'M-'로 시작 ⇔ 메인도로,
// 그 도시 안에서 겹치지 않음(두 종류 합쳐, 대소문자 무시 — 자기 자신은 빼고).

const BAD_CHARS = /[/\\:*?"<>|\x00-\x1f]/;
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i; // {bid}.txt — 서버 validSegment와 같게
const FORMAT_CHAR = /\p{Cf}/u;

/**
 * @param {string} input  입력 칸 값
 * @param {{bid: string, kind?: string}} b  바꿀 바운더리
 * @param {{bid: string}[]} boundaries  그 도시 바운더리 전부
 * @returns {{value: string, error: string | null}}  value = 보낼 이름(정리된 값)
 */
export function checkNewBid(input, b, boundaries) {
  const value = String(input ?? '').trim().normalize('NFC');
  const fail = (error) => ({ value, error });
  if (value === b.bid) return { value, error: null }; // 같은 이름 = 저장 안 함 — 규칙보다 먼저(리뷰 N2)
  if (!value) return fail('이름을 입력해 주세요');
  if (value.length > 60) return fail('60자 이하로 입력해 주세요');
  if (BAD_CHARS.test(value)) return fail('/ \\ : * ? " < > | 는 쓸 수 없습니다');
  if (DEVICE.test(value) || FORMAT_CHAR.test(value)) return fail('쓸 수 없는 이름입니다');
  const main = (b.kind ?? 'alley') === 'main';
  if (main && !value.startsWith('M-')) return fail('메인도로 이름은 M-로 시작해야 합니다');
  if (!main && value.startsWith('M-')) return fail('골목길 이름은 M-로 시작할 수 없습니다');
  // txt 이름은 'M-'를 뗀 것 — 비거나('M-') 다른 메인 bid와 겹치지('M-M-1' → 1.txt… M-1) 않게(리뷰 M4)
  if (value === 'M-') return fail('메인도로 이름은 M- 뒤에 이름이 있어야 합니다');
  if (value.startsWith('M-M-')) return fail('M-M-로 시작할 수 없습니다');
  const low = value.toLowerCase();
  if (boundaries.some((x) => x.bid !== b.bid && x.bid.toLowerCase() === low)) return fail('이미 있는 이름입니다');
  return { value, error: null };
}
