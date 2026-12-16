"""업로드 URL(파일 하나에만 쓰는 1회성 권한)로 PUT. URL은 메모리에서만 쓰고 저장하지 않는다 (S8)."""
from __future__ import annotations

import logging
import os
import urllib.request

from uploader.errors import BrokerError, UserError, call, is_dev_broker, os_cause
from uploader.logsetup import LOGGER_NAME

_DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/'


# ponytail: 파일 단위 재시작 — 100MB 넘는 파일이 생기면 Content-Range 청크로
def put_file(url: str, path: str, md5: str, dev: bool = False, timeout: float = 300) -> None:
    """url은 중개 함수가 준 것이지만 그대로 믿지 않는다: Drive 업로드 주소만 (dev면 로컬 루프백 http(s)도) 연다."""
    if not (url.startswith(_DRIVE_UPLOAD) or dev and is_dev_broker(url)):
        raise BrokerError('bad')
    try:
        with open(path, 'rb') as f:
            data = f.read()
    except OSError as e:  # 12-17 점검: 잠김·지워짐·읽기 오류 — 예전엔 이름 없는 '실패'. 어느 파일·무엇을 하면 되는지
        logging.getLogger(LOGGER_NAME).error('올릴 파일 못 읽음: %s errno=%s', type(e).__name__, e.errno)
        raise UserError(f'{os.path.basename(path)}: {os_cause(e)}') from None

    req = urllib.request.Request(url, data=data, method='PUT', headers={'Content-Length': str(len(data))})
    body = call(req, timeout)

    if body.get('md5Checksum') != md5:
        raise BrokerError('server')
