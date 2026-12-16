// 여러 화면이 비슷한 모양으로 따로 들고 있던 API 오류 문구(code → 한국어) 한 곳(리뷰 fix round 1, Task
// 20b). 'offline'만 모든 화면이 토씨까지 같은 문구를 써서 기본값으로 둔다 — forbidden·not_found·
// bad_request·too_large·stale·conflict 등은 화면마다 뜻·문구가 달라 overrides로 넘긴다. 공유 사전에 걸리는
// 코드를 늘리지 않는 이유: 화면이 그 코드를 처음 맞닥뜨렸을 때 자기 문구를 안 챙기면 조용히 다른 화면
// 문구가 새 나갈 수 있어서 — 화면마다 명시적으로 적게 한다.
// 12-17 점검: 어느 화면에서 나도 뜻이 같은 코드(응답 깨짐·만료·몰림·점검)를 기본값에 더했다 — 화면 문구(overrides)가 늘 먼저.
const UNAVAILABLE = '서버 점검 중이거나 잠시 멈췄습니다 — 몇 분 뒤 다시 해 주세요';
const DEFAULT_TEXT = {
  offline: '인터넷 연결을 확인해 주세요',
  timeout: '서버 응답이 늦습니다 — 다시 시도해 주세요',
  bad_response: '서버 응답이 올바르지 않습니다 — 와이파이 로그인 화면이 떠 있는지 확인하고 새로고침해 주세요',
  unauthorized: '로그인이 만료됐습니다 — 다시 로그인해 주세요',
  forbidden: '권한이 없습니다 — 관리자에게 문의해 주세요',
  busy: '요청이 많습니다 — 잠시 뒤 다시 해 주세요',
  unavailable: UNAVAILABLE,
  upstream_busy: UNAVAILABLE,
};

/** GitHub 실행 요청 실패(dispatch_failed)의 이유 한 줄 — 서버가 준 detail(github_401 등). 모르면 ''. */
export function githubFailReason(err) {
  const d = err?.detail ?? '';
  if (d === 'github_401') return ' (GitHub 토큰이 만료됐거나 잘못됐습니다 — 관리자가 서버의 GITHUB_TOKEN을 새로 넣어야 합니다)';
  if (d === 'github_403') return ' (GitHub 토큰 권한이 부족합니다 — Contents 읽기·쓰기 권한이 필요합니다)';
  if (d === 'github_404') return ' (GitHub 저장소를 찾지 못했습니다 — 서버의 GITHUB_REPO 확인)';
  if (d === 'github_unreachable') return ' (GitHub에 연결하지 못했습니다)';
  if (d === 'github_timeout') return ' (GitHub 응답이 10초 안에 오지 않았습니다 — 잠시 뒤 다시)';
  if (d === 'github_bad_token') return ' (서버의 GITHUB_TOKEN 값에 쓸 수 없는 글자가 있습니다 — 토큰을 다시 넣어 주세요)';
  if (/^github_\d+$/.test(d)) return ` (GitHub 응답 ${d.slice(7)})`;
  return '';
}

/**
 * err?.code로 문구를 고른다: overrides[code] → DEFAULT_TEXT[code] → overrides.fallback(기본 '서버 오류로
 * 멈췄습니다'). overrides는 코드별 문구와 선택적 fallback을 한 객체로 받는다(예:
 * `apiErrorText(e, { forbidden: '...', stale: '...', fallback: '...' })`).
 */
export function apiErrorText(err, overrides = {}) {
  const { fallback = '서버 오류로 멈췄습니다', ...codeText } = overrides;
  return codeText[err?.code] ?? DEFAULT_TEXT[err?.code] ?? fallback;
}

/** 74차: assign_undo 결과의 unassigned_deleted — 되돌릴 담당자가 지워진 사람이라 미배정으로 되돌린 수. 0이면 ''. */
export const undoGoneText = (n) => (n ? ` · 삭제된 조사자 ${n}개는 미배정으로 되돌렸습니다` : '');
