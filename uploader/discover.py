"""ROMIO 설치 폴더·_link.dat 자동 탐지 (가장 최근 수정 기준)."""
from __future__ import annotations

import glob
import os
import subprocess
import sys

from uploader.paths import EXPLORER_BASE, ROMIO_BASE

ROMIO_EXE = 'romeo.exe'


def _locked(path: str) -> bool:
    """누가 열고 있는 파일인가(공유 없이 열기 → 32 공유 위반). Access는 DB를 여는 동안 .ldb를 열어 둔다 — 비정상 종료로 남은 .ldb는 안 잡힌다."""
    import ctypes
    k = ctypes.WinDLL('kernel32', use_last_error=True)
    k.CreateFileW.restype = ctypes.c_void_p
    h = k.CreateFileW(path, 0x80000000, 0, None, 3, 0, None)
    if h in (None, ctypes.c_void_p(-1).value):
        return ctypes.get_last_error() == 32
    k.CloseHandle(ctypes.c_void_p(h))
    return False


def romio_running(romio: str | None) -> bool:
    """12-14: ROMIO(Romeo.exe)가 켜져 있거나 etc.db를 누가 열고 있나. 못 알아내면 False(업로드를 막지 않는다)."""
    if sys.platform != 'win32':
        return False
    try:
        out = subprocess.run(['tasklist', '/FI', f'IMAGENAME eq {ROMIO_EXE}', '/FO', 'CSV', '/NH'], capture_output=True,
                             text=True, errors='replace', timeout=5, creationflags=0x08000000).stdout
        if f'"{ROMIO_EXE}"' in out.lower():
            return True
    except (OSError, subprocess.SubprocessError):
        pass
    if not romio:
        return False
    return any(os.path.isfile(p) and _locked(p) for p in (os.path.join(romio, 'DB', 'etc' + e) for e in ('.ldb', '.laccdb')))


def find_romio(base: str = ROMIO_BASE) -> str | None:
    """`<base>/*/DB/etc.db` 중 가장 최근 수정의 상위(ROMIO 폴더). 없으면 None."""
    matches = glob.glob(os.path.join(glob.escape(base), '*', 'DB', 'etc.db'))
    if not matches:
        return None
    newest = max(matches, key=os.path.getmtime)
    return os.path.dirname(os.path.dirname(newest))


def find_link_dat(base: str = EXPLORER_BASE) -> str | None:
    """`<base>/*/_link.dat` 중 가장 최근 수정. 없으면 None."""
    matches = glob.glob(os.path.join(glob.escape(base), '*', '_link.dat'))
    if not matches:
        return None
    return max(matches, key=os.path.getmtime)
