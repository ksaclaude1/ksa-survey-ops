"""업로더가 쓰는 고정 경로 (Global Constraints 값)."""
from __future__ import annotations

import os

ROMIO_BASE = r'D:\00_KSA_현지조사관련 프로그램\#ROMIO'
EXPLORER_BASE = r'D:\00_KSA_현지조사관련 프로그램\조사도우미'
RST_DIR = r'D:\01_KSA_조사데이터\조사구역\txt'


def state_dir() -> str:
    """%LOCALAPPDATA%\\KSA_Uploader (없으면 생성)."""
    path = os.path.join(os.environ['LOCALAPPDATA'], 'KSA_Uploader')
    os.makedirs(path, exist_ok=True)
    return path
