import logging
import secrets

from uploader.logsetup import LOGGER_NAME, setup_logging


def _teardown(logger):
    for h in logger.handlers[:]:
        h.close()
        logger.removeHandler(h)


def test_log_masks_secrets(tmp_path):
    logger = setup_logging(str(tmp_path))
    token = secrets.token_urlsafe(32)
    try:
        logger.info('Authorization: Bearer %s', token)
        logger.info('token=%s', token)
        logger.info('upload_id=https://example.com/upload/xyz')
        for h in logger.handlers:
            h.flush()

        log_text = (tmp_path / 'uploader.log').read_text(encoding='utf-8')
        assert token not in log_text
        assert 'Bearer ***' in log_text
        assert 'upload_id=***' in log_text
    finally:
        _teardown(logger)


def test_setup_logging_idempotent(tmp_path):
    logger = setup_logging(str(tmp_path))
    try:
        setup_logging(str(tmp_path))
        assert len(logger.handlers) == 1
    finally:
        _teardown(logger)


def test_log_masks_exception_traceback(tmp_path):
    logger = setup_logging(str(tmp_path))
    token = secrets.token_urlsafe(32)
    try:
        try:
            raise ValueError(f'token={token}')
        except ValueError:
            logger.exception('upload failed')  # 트레이스백에 토큰이 섞여 들어간다
        for h in logger.handlers:
            h.flush()

        log_text = (tmp_path / 'uploader.log').read_text(encoding='utf-8')
        assert token not in log_text
        assert 'upload failed' in log_text
    finally:
        _teardown(logger)


def test_log_child_logger_masked(tmp_path):
    logger = setup_logging(str(tmp_path))
    child = logging.getLogger(f'{LOGGER_NAME}.sub')  # 핸들러 없음 → 부모로 전파
    token = secrets.token_urlsafe(32)
    try:
        child.info('Authorization: Bearer %s', token)
        for h in logger.handlers:
            h.flush()

        log_text = (tmp_path / 'uploader.log').read_text(encoding='utf-8')
        assert token not in log_text
        assert 'Bearer ***' in log_text
    finally:
        _teardown(logger)


def test_log_masks_token_adjacent_to_other_chars(tmp_path):
    logger = setup_logging(str(tmp_path))
    token = secrets.token_urlsafe(32)
    try:
        logger.info('x=%s;', 'prefix-' + token + '-suffix')  # 토큰 앞뒤로 같은 문자클래스가 이어짐
        for h in logger.handlers:
            h.flush()

        log_text = (tmp_path / 'uploader.log').read_text(encoding='utf-8')
        assert token not in log_text
        assert 'prefix' not in log_text
        assert 'suffix' not in log_text
    finally:
        _teardown(logger)
