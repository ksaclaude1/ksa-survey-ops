"""업로드 URL(파일 하나에만 쓰는 1회성 권한)로 PUT. URL은 메모리에서만 쓰고 저장하지 않는다 (S8)."""
from __future__ import annotations

import urllib.request

from uploader.errors import BrokerError, call, is_dev_broker

_DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/'


# ponytail: 파일 단위 재시작 — 100MB 넘는 파일이 생기면 Content-Range 청크로
def put_file(url: str, path: str, md5: str, dev: bool = False, timeout: float = 300) -> None:
    """url은 중개 함수가 준 것이지만 그대로 믿지 않는다: Drive 업로드 주소만 (dev면 로컬 루프백 http(s)도) 연다."""
    if not (url.startswith(_DRIVE_UPLOAD) or dev and is_dev_broker(url)):
        raise BrokerError('bad')
    with open(path, 'rb') as f:
        data = f.read()

    req = urllib.request.Request(url, data=data, method='PUT', headers={'Content-Length': str(len(data))})
    body = call(req, timeout)

    if body.get('md5Checksum') != md5:
        raise BrokerError('server')
