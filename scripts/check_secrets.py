"""커밋 전 비밀값 패턴 검사 (S12). 인자 없으면 git 추적 파일 전체, 있으면 그 경로들만 검사한다."""
from __future__ import annotations

import os
import subprocess
import sys

PATTERNS = ('GOCSPX-', '1//0', '"refresh_token"', 'ya29.')

_REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# 이 스크립트와 그 테스트는 패턴 샘플을 그대로 담고 있어 기본 스캔에서 제외한다.
_EXCLUDE_DEFAULT = {'scripts/check_secrets.py', 'tests/test_check_secrets.py'}


def _tracked_files() -> list[str]:
    # -z: 한글 경로를 인용부호·8진수 이스케이프로 감싸지 않고 UTF-8 그대로 내보낸다
    out = subprocess.run(['git', 'ls-files', '-z'], cwd=_REPO, capture_output=True, encoding='utf-8',
                         check=True).stdout
    return [os.path.normpath(os.path.join(_REPO, p)) for p in out.split('\0') if p and p not in _EXCLUDE_DEFAULT]


def scan(paths: list[str]) -> list[str]:
    hits = []
    for path in paths:
        try:
            with open(path, encoding='utf-8', errors='ignore') as f:
                for n, line in enumerate(f, 1):
                    if any(p in line for p in PATTERNS):
                        hits.append(f'{path}:{n}')
        except OSError as e:
            print(f'건너뜀 (읽을 수 없음): {path} ({type(e).__name__})', file=sys.stderr)
    return hits


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    hits = scan(argv if argv else _tracked_files())
    for h in hits:
        print(h)
    return 1 if hits else 0


if __name__ == '__main__':
    sys.exit(main())
