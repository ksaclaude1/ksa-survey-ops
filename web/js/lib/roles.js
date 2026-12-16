// 171차 열람자(is_viewer): 관리자와 조사자 사이 — 고치기 빼고 다(172차): 현황·계획 보기·내려받기·iWizard 요청·실패 로그·오류 이유.
// 관리자는 열람자 권한을 다 가진다. 서버도 같은 규칙(SQL is_viewer, app_me.is_viewer).
export const canView = (me) => !!(me?.is_admin || me?.is_viewer);
