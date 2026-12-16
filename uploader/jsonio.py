"""JSON 원자적 저장. 임시파일 → os.replace로 쓰다 중단돼도(정전·강제종료) 깨진 파일이 남지 않는다.
job.json(store.py)·config.json(config.py)·last_done.json(history.py)이 공유한다."""
from __future__ import annotations

import json
import os
import time
from typing import Any


def write_json_atomic(path: str, obj: Any) -> None:
    tmp_path = path + '.tmp'
    with open(tmp_path, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False)
    # Windows는 누가 path를 읽느라 열어 둔 순간엔 replace를 거부한다(WinError 5). 화면과 --resume이
    # 같은 job.json을 읽고 쓰므로, 읽기(수 ms)가 끝나길 잠깐 기다렸다 다시 시도한다.
    for _ in range(20):
        try:
            os.replace(tmp_path, path)
            return
        except PermissionError:
            time.sleep(0.05)
    os.replace(tmp_path, path)
