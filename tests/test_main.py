"""명령줄 인자(--day 검증)와 check_broker_url. 실행 방식(서버·--resume)은 test_main_serve."""
import pytest

import uploader
from uploader.__main__ import build_parser
from uploader.resume import check_broker_url, resolve_broker_url


def test_day_accepts_valid_date():
    args = build_parser().parse_args(['--day', '20261101'])
    assert args.day == '20261101'


def test_day_rejects_bad_format():
    with pytest.raises(SystemExit):
        build_parser().parse_args(['--day', '2026-11-01'])


def test_day_rejects_nonexistent_date():
    with pytest.raises(SystemExit):
        build_parser().parse_args(['--day', '20261332'])  # 13월은 실제 날짜가 아님


def test_non_https_broker_refused():
    with pytest.raises(ValueError):
        check_broker_url('http://evil.example', dev=False)
    check_broker_url('https://good.example', dev=False)  # 예외 없음 = 통과
    check_broker_url('http://127.0.0.1:8080', dev=True)
    check_broker_url('http://localhost:8080', dev=True)
    with pytest.raises(ValueError):
        check_broker_url('http://127.0.0.1:8080', dev=False)  # dev 아니면 루프백도 거부


def test_dev_broker_url_rejects_hostname_prefix_trick():
    # 문자열 접두사 비교였다면 호스트 이름이 '127.0.0.1'로 시작만 해도 통과했을 것 — urlparse로 정확히 비교
    with pytest.raises(ValueError):
        check_broker_url('http://127.0.0.1evil.com', dev=True)
    with pytest.raises(ValueError):
        check_broker_url('http://localhost.evil.com', dev=True)


def test_resolve_broker_url_frozen_ignores_arg(monkeypatch):
    # 운영 exe에서 --broker-url을 받아 주면 인자 하나로 DPAPI 토큰을 아무 https 서버로 보낼 수 있다
    monkeypatch.setattr(uploader, 'BROKER_URL', 'https://x.supabase.co/functions/v1/upload-session')
    assert resolve_broker_url('https://evil.example', frozen=True) == (uploader.BROKER_URL, False)
    assert resolve_broker_url(None, frozen=True) == (uploader.BROKER_URL, False)


def test_resolve_broker_url_frozen_empty_is_config_empty(monkeypatch):
    # main은 ValueError의 url이 비었으면 CONFIG_EMPTY를 보여 준다 — --broker-url을 줘도 운영 exe에선 그대로
    monkeypatch.setattr(uploader, 'BROKER_URL', '')
    with pytest.raises(ValueError) as exc:
        resolve_broker_url('http://127.0.0.1:8080', frozen=True)
    assert exc.value.args == ('',)


def test_resolve_broker_url_dev_loopback_only(monkeypatch):
    monkeypatch.setattr(uploader, 'BROKER_URL', 'https://x.supabase.co/functions/v1/upload-session')
    assert resolve_broker_url('http://127.0.0.1:8080', frozen=False) == ('http://127.0.0.1:8080', True)
    assert resolve_broker_url('https://localhost:8443', frozen=False) == ('https://localhost:8443', True)
    assert resolve_broker_url(None, frozen=False) == (uploader.BROKER_URL, False)
    for bad in ('https://evil.example', 'http://127.0.0.1evil.com', 'file:///C:/x', 'http://127.0.0.1:80@evil.com/'):
        with pytest.raises(ValueError):
            resolve_broker_url(bad, frozen=False)

