"""중개 함수 오류 + 공용 HTTP 호출. str()/repr()에는 kind·status만 담는다 — 토큰·URL·응답 본문은
절대 넣지 않는다 (S7/S8)."""
from __future__ import annotations

import errno
import http.client
import json
import re
import urllib.error
import urllib.request
from typing import Literal
from urllib.parse import urlparse

Kind = Literal['offline', 'server_wait', 'quota', 'auth', 'bad', 'server', 'update']

# 429 = 하루 상한 초과, 409 = 이미 완료된 지난날 덮어쓰기 — 둘 다 다시 해도 같으니 자동 재시도하지 않는다.
# 111차: 426 = 등록된 업로더보다 옛 판(update_required) — 인터넷 문제(offline)가 아니다. job은 두고 새 판이 이어 올린다.
_STATUS_KIND: dict[int, Kind] = {401: 'auth', 507: 'quota', 400: 'bad', 413: 'bad', 429: 'bad', 409: 'bad', 426: 'update',
                                 # 12-17 점검: 403(권한 없음)·422(내용이 틀림)는 다시 해도 같다 — 예전엔 offline으로 끝없이 '인터넷 확인'.
                                 # 404(액션·파일 아직 없음 — 서버 배포 중 등)·408(시간 초과)은 잠시 뒤 다시.
                                 403: 'bad', 422: 'bad', 404: 'server_wait', 408: 'offline'}
_DEV_HOSTS = {'127.0.0.1', 'localhost'}
_REASON = re.compile(r'[\w .,:()\-]{1,80}')  # 서버 오류 코드(upstream_busy 등) — 경로·주소·토큰이 섞일 글자는 버린다


def status_to_kind(status: int) -> Kind:
    """브로커 HTTP 상태 코드 → kind. 3xx(리다이렉트는 따라가지 않음)는 bad, 매핑에 없는 5xx(503 google_auth·upstream_busy
    포함)는 server_wait — 인터넷 문제로 보이지 않게 따로 둔다. 12-17 점검: 매핑에 없는 4xx는 bad(다시 해도 같음), 그 밖은 offline."""
    if 300 <= status < 400:
        return 'bad'
    return _STATUS_KIND.get(status, 'server_wait' if status >= 500 else 'bad' if status >= 400 else 'offline')


def reason_of(body: bytes) -> str | None:
    """12-17 점검: 오류 응답 JSON의 error·code(짧은 서버 코드)만 — 80자, 허용 글자만. 없거나 이상하면 None."""
    try:
        d = json.loads(body[:4096].decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        return None
    if isinstance(d, dict) and isinstance(d.get('error'), dict):
        d = d['error']  # Drive {error: {message, ...}}
    for k in ('error', 'code', 'reason'):
        v = d.get(k) if isinstance(d, dict) else None
        if isinstance(v, str) and 'http' not in v.lower() and 'bearer' not in v.lower():
            v = v.strip()[:80]
            if _REASON.fullmatch(v):
                return v
    return None


def os_cause(e: OSError) -> str:
    """12-17 점검: 로컬 파일 오류 → 사람이 할 일 한 줄(경로·메시지는 안 넣는다 — 부르는 쪽이 파일 이름만)."""
    if e.errno == errno.ENOSPC or getattr(e, 'winerror', None) in (39, 112):
        return '디스크 공간이 부족합니다. 필요 없는 파일을 지워 공간을 만든 뒤 다시 해 주세요'
    if isinstance(e, PermissionError) or getattr(e, 'winerror', None) in (32, 33):
        return '다른 프로그램(ROMIO 등)이 파일을 쓰고 있습니다. 그 프로그램을 끄고 다시 해 주세요'
    if isinstance(e, FileNotFoundError):
        return '파일이 없어졌습니다. 폴더를 확인하고 다시 해 주세요'
    return f'파일을 읽거나 쓰지 못했습니다(errno {e.errno}). 잠시 뒤 다시 해 주세요'


class UserError(ValueError):
    """args[0] = 화면에 그대로 보일 messages.py 문구. 그 밖의 ValueError 글자는 화면에 내보내지 않는다.
    12-17 점검: transfer(업로드 중 로컬 파일 오류)도 쓰게 여기로 옮김 — controller가 그대로 다시 내보낸다."""


def is_dev_broker(url: str) -> bool:
    """개발용 주소 = http(s) + 로컬 루프백 호스트. 호스트는 urlparse로 뽑아 정확히 비교한다 — 접두사 비교면
    `http://127.0.0.1evil.com`이나 `http://127.0.0.1:80@evil.com`(진짜 호스트는 evil.com)도 통과한다."""
    parsed = urlparse(url)
    return parsed.scheme in ('http', 'https') and parsed.hostname in _DEV_HOSTS


class BrokerError(Exception):
    def __init__(self, kind: Kind, status: int | None = None, reason: str | None = None):
        self.kind = kind
        self.status = status
        self.reason = reason  # 12-17 점검: 서버가 준 짧은 오류 코드(reason_of) — 로그·텔레그램 글에
        super().__init__(kind, status)

    def __str__(self) -> str:
        s = f'{self.kind} ({self.status})' if self.status is not None else self.kind
        return f'{s} {self.reason}' if self.reason else s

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
        if e.code == 403 and b'ateLimitExceeded' in body:  # Drive userRateLimitExceeded·rateLimitExceeded: 잠시 뒤 다시
            raise BrokerError('server_wait', e.code, 'rateLimitExceeded') from None
        raise BrokerError(status_to_kind(e.code), e.code, reason_of(body)) from None
    except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException):
        raise BrokerError('offline') from None  # HTTPException: 응답이 중간에 끊김(IncompleteRead 등)
    if raw:  # 176차 통제정보 zip 바이트
        return body
    try:
        return json.loads(body.decode('utf-8'))
    except ValueError:  # 2xx인데 JSON이 아님(중간 프록시의 안내 페이지 등): 연결 문제로 보고 다시 시도
        raise BrokerError('offline') from None
