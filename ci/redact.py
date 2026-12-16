"""서버로 보내기 전에 주소·토큰·비밀번호를 가린다 — iWizard 실행기 실시간·실패 로그와 업로더 N1 로그가 같이 쓴다."""
import re


def redact(text):
    text = re.sub(r'https?://\S+', '[URL]', text)
    text = re.sub(r'(?i)(bearer\s+|(?:access_token|refresh_token|token|password|secret)\s*[=:]\s*)[^\s,;]+',
                  r'\1[가림]', text)
    return re.sub(r'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', '[토큰]', text)
