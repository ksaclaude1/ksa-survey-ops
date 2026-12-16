// 중개 함수 오류. message = code만 담는다 — 구글 원문·입력값 등 비밀/민감정보는 절대 넣지 않는다 (S7).
export class HttpError extends Error {
  status: number;
  code: string;
  detail?: string; // 화면에 이유를 보여 줄 짧은 값(예: 'github_401') — 비밀값·URL은 절대 넣지 않는다
  constructor(status: number, code: string, detail?: string) {
    super(code);
    this.status = status;
    this.code = code;
    if (detail) this.detail = detail;
  }
}
