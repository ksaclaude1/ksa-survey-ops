// [조사자 여러 명 추가] 입력 — 줄바꿈·쉼표로 나누고 trim·NFC, 빈 칸 버림, 처음 나온 순서로 중복 제거. 순수 함수.
export function parseNames(text) {
  const names = String(text ?? '').split(/[\n,，]/).map((s) => s.trim().normalize('NFC')).filter(Boolean);
  return [...new Set(names)];
}
