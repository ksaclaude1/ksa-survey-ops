"""Windows 시작 프로그램 등록. 시작 폴더 .cmd가 아니라 Run 레지스트리 값으로 등록한다 — cmd.exe는
.cmd를 CP949(OEM) 코드페이지로 읽어, `D:\\02_KSA 프로그램\\...`처럼 한글이 든 경로를 깨뜨린다(실측 확인됨,
BOM을 붙여도 그대로 깨짐). 레지스트리 문자열(REG_SZ)은 UTF-16이라 코드페이지가 끼어들 일이 없다."""
from __future__ import annotations

import re
import winreg

RUN_KEY = r'Software\Microsoft\Windows\CurrentVersion\Run'
_VALUE_NAME = 'KSA_Uploader'


def register_startup(exe_path: str, key_path: str = RUN_KEY) -> None:
    if '"' in exe_path:  # 명령 문자열에 그대로 끼워 넣으므로 인용부호만 깨뜨릴 수 있다
        raise ValueError(exe_path)
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, key_path) as key:
        winreg.SetValueEx(key, _VALUE_NAME, 0, winreg.REG_SZ, f'"{exe_path}" --resume')


def startup_target(key_path: str = RUN_KEY) -> str | None:
    """55차: 등록된 Run 값이 가리키는 exe 경로("<exe>" --resume의 <exe>). 등록 안 됨(키·값 없음) = None, 모양이 이상하면
    ''(없는 파일처럼 다룬다). 그 밖의 읽기 오류(권한 등)는 그대로 던진다 — '등록 안 됨'으로 보면 cleanup이 Run 대상을 지울 수 있다(리뷰 I1)."""
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key_path) as key:
            value, _ = winreg.QueryValueEx(key, _VALUE_NAME)
    except FileNotFoundError:
        return None
    m = re.match(r'"([^"]+)"', value) if isinstance(value, str) else None
    return m[1] if m else ''
