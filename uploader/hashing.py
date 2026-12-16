"""파일 md5 (1MB씩 읽어 큰 파일도 메모리에 한 번에 올리지 않는다)."""
from __future__ import annotations

import hashlib


def md5_file(path: str) -> str:
    h = hashlib.md5()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()
