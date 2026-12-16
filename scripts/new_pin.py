"""조사자 PIN 등록 줄 만들기.

사용법(관리자): `python scripts/new_pin.py <조사자 이름>` — PIN은 인자로 주지 말고 묻는 창에 두 번 입력한다
(인자로 주면 PowerShell 기록에 남는다). `<이름> <PIN>` 두 인자 형태는 테스트 전용이다.

stdout 한 줄 = `"<이름>": "<salt>:<sha256 hex(salt + pin)>"` → 중개 함수 SURVEYOR_PINS(Supabase secrets) JSON에 넣는다.
PIN 자체는 어디에도 출력하지 않는다. PIN은 조사자에게 따로 알려 준다. 매번 새 salt라, 같은 숫자로 다시 발급해도
그 사람의 기존 토큰(모든 기기)은 폐기된다."""
from __future__ import annotations

import getpass
import hashlib
import json
import re
import secrets
import sys
import unicodedata

# 중개 함수 validate.ts의 validSegment와 같은 규칙 — 이름이 Drive 폴더 이름이 되므로 경로 한 칸으로 안전해야 한다.
_SEGMENT_RE = re.compile(r'[^/\\:*?"<>|\x00-\x1f]{1,120}')
_DEVICE_RE = re.compile(r'(con|prn|aux|nul|com\d|lpt\d)(\..*)?', re.IGNORECASE | re.DOTALL)
_PIN_RE = re.compile(r'\d{1,6}', re.ASCII)  # 중개 함수 login.ts의 /^\d{1,6}$/와 같게 ASCII 숫자만


def valid_name(name: str) -> bool:
    return (
        name not in ('.', '..')
        and _SEGMENT_RE.fullmatch(name) is not None
        and not name.endswith(('.', ' '))
        and not name[:1].isspace()
        and _DEVICE_RE.fullmatch(name) is None
        and not any(unicodedata.category(c) == 'Cf' for c in name)
    )


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) not in (1, 2):
        print('usage: new_pin.py <조사자 이름>   (PIN은 묻는 창에 입력)', file=sys.stderr)
        return 1

    name = argv[0]
    if not valid_name(name):
        print('쓸 수 없는 이름입니다 (폴더 이름으로 쓸 수 없는 글자·장치 이름·앞뒤 공백·끝 점)', file=sys.stderr)
        return 2
    if len(argv) == 2:
        pin = argv[1]
    else:
        pin = getpass.getpass('PIN (숫자 1~6자리): ')
        if getpass.getpass('PIN 다시 입력: ') != pin:
            print('두 번 입력한 PIN이 다릅니다', file=sys.stderr)
            return 2
    if _PIN_RE.fullmatch(pin) is None:
        print('PIN은 숫자 1~6자리여야 합니다', file=sys.stderr)
        return 2
    salt = secrets.token_hex(16)
    digest = hashlib.sha256((salt + pin).encode('utf-8')).hexdigest()
    print(f'{json.dumps(name, ensure_ascii=False)}: "{salt}:{digest}"')
    return 0


if __name__ == '__main__':
    sys.exit(main())
