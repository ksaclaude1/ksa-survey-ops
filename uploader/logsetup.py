"""로컬 로그 설정. uploader.log에 토큰·Authorization·업로드 URL을 남기지 않는다(S7).
마스킹은 Formatter에서 한다 — Filter에서 했다면 record.getMessage()가 emit()의 try/except 밖(필터 단계)에서
호출돼 잘못된 로그 인자가 앱 코드로 새나가고, exc_info/stack_info로 덧붙는 트레이스백은 필터가 끝난 뒤
Formatter가 추가해 마스킹을 piggyback 못 한다. format()에서 최종 문자열(메시지+트레이스백 전체)에 치환한다."""
from __future__ import annotations

import logging
import os
import re
from logging.handlers import RotatingFileHandler

LOGGER_NAME = 'ksa_uploader'
LOG_FILENAME = 'uploader.log'

_MASKS = (
    (re.compile(r'Bearer \S+'), 'Bearer ***'),
    # secrets.token_urlsafe(32) 모양(43자) — 경계 밖까지 같은 문자클래스가 이어지면 그 긴 구간 전체를 가린다
    (re.compile(r'(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43,}(?![A-Za-z0-9_-])'), '***'),
    (re.compile(r'upload_id=\S+'), 'upload_id=***'),
)


class _MaskingFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        text = super().format(record)  # 메시지 + 트레이스백/스택까지 합쳐진 최종 문자열
        for pattern, repl in _MASKS:
            text = pattern.sub(repl, text)
        return text


def setup_logging(state_dir: str) -> logging.Logger:
    logger = logging.getLogger(LOGGER_NAME)
    if not logger.handlers:  # 재호출 시 핸들러 중복 추가 방지
        handler = RotatingFileHandler(
            os.path.join(state_dir, LOG_FILENAME), maxBytes=1_000_000, backupCount=3, encoding='utf-8')
        handler.setFormatter(_MaskingFormatter('%(asctime)s %(levelname)s %(message)s'))
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
    return logger
