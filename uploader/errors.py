"""중개 함수 오류 + 공용 HTTP 호출. str()/repr()에는 kind·status만 담는다 — 토큰·URL·응답 본문은
절대 넣지 않는다 (S7/S8)."""
from __future__ import annotations

import http.client
import json
import urllib.error
import urllib.request
from typing import Literal
from urllib.parse import urlparse

Kind = Literal['offline', 'server_wait', 'quota', 'auth', 'bad', 'server', 'update']

# 429 = 하루 상한 초과, 409 = 이미 완료된 지난날 덮어쓰기 — 둘 다 다시 해도 같으니 자동 재시도하지 않는다.
# 111차: 426 = 등록된 업로더보다 옛 판(update_required) — 인터넷 문제(offline)가 아니다. job은 두고 새 판이 이어 올린다.
_STATUS_KIND: dict[int, Kind] = {401: 'auth', 507: 'quota', 400: 'bad', 413: 'bad', 429: 'bad', 409: 'bad', 426: 'update'}
_DEV_HOSTS = {'127.0.0.1', 'localhost'}


def status_to_kind(status: int) -> Kind:
    """브로커 HTTP 상태 코드 → kind. 3xx(리다이렉트는 따라가지 않음)는 bad, 매핑에 없는 5xx(503 google_auth
    포함)는 server_wait — 인터넷 문제로 보이지 않게 따로 둔다. 그 밖의 것은 offline."""
    if 300 <= status < 400:
        return 'bad'
    return _STATUS_KIND.get(status, 'server_wait' if status >= 500 else 'offline')


def is_dev_broker(url: str) -> bool:
    """개발용 주소 = http(s) + 로컬 루프백 호스트. 호스트는 urlparse로 뽑아 정확히 비교한다 — 접두사 비교면
    `http://127.0.0.1evil.com`이나 `http://127.0.0.1:80@evil.com`(진짜 호스트는 evil.com)도 통과한다."""
    parsed = urlparse(url)
    return parsed.scheme in ('http', 'https') and parsed.hostname in _DEV_HOSTS


class BrokerError(Exception):
    def __init__(self, kind: Kind, status: int | None = None):
        self.kind = kind
        self.status = status
        super().__init__(kind, status)

    def __str__(self) -> str:
        return f'{self.kind} ({self.status})' if self.status is not None else self.kind

    def __repr__(self) -> str:
        return f'BrokerError({self.kind!r}, {self.status!r})'


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # 따라가면 Authorization이 리다이렉트 대상으로 넘어간다 → 3xx HTTPError로 떨어진다


# file:/ftp:/data: 처리기와 환경변수 프록시 없이 http(s)만 다루는 opener
_OPENER = urllib.request.OpenerDirector()
for _handler in (urllib.request.HTTPSHandler(), urllib.request.HTTPHandler(),
                 urllib.request.HTTPDefaultErrorHandler(), urllib.request.HTTPErrorProcessor(), _NoRedirect()):
    _OPENER.add_handler(_handler)


def call(req: urllib.request.Request, timeout: float, raw: bool = False):
    """req(POST든 PUT이든)를 실행해 성공 시 JSON 응답을 dict로 돌려준다. 실패 시 HTTP 상태를 kind로
    매핑해 BrokerError를 던진다 — urllib 예외(토큰·URL이 메시지에 들어있을 수 있음)는 체이닝하지 않는다
    (from None, S7/S8). Broker._post·transfer.put_file이 공유하는 유일한 오류 매핑 경로."""
    try:
        with _OPENER.open(req, timeout=timeout) as resp:
            body = resp.read()
    except urllib.error.HTTPError as e:  # URLError의 하위클래스라 먼저 잡는다
        body = e.read()
        e.close()  # 소켓을 열어두지 않음
        # Drive PUT(transfer.put_file) 응답용. 중개 함수는 403을 내지 않고 quota를 507로 바꿔 보낸다.
        if e.code == 403 and b'storageQuotaExceeded' in body:
            raise BrokerError('quota', e.code) from None
        raise BrokerError(status_to_kind(e.code), e.code) from None
    except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException):
        raise BrokerError('offline') from None  # HTTPException: 응답이 중간에 끊김(IncompleteRead 등)
    if raw:  # 176차 통제정보 zip 바이트
        return body
    try:
        return json.loads(body.decode('utf-8'))
    except ValueError:  # 2xx인데 JSON이 아님(중간 프록시의 안내 페이지 등): 연결 문제로 보고 다시 시도
        raise BrokerError('offline') from None
