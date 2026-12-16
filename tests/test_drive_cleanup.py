"""182차 Drive 자동 정리 고르기(pick): 계산이 쓰는 txt·최근 날·시스템 파일은 절대 안 고른다."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'scripts'))
from drive_cleanup import pick  # noqa: E402


def f(path, trashed=False):
    return {'id': path, 'path': 'KSA_조사관리/' + path, 'size': 1, 'trashed': trashed}


def test_pick_only_old_big_files():
    files = [
        f('조사DB/20261120/20261120_가(조사DB)/a.db'),        # 고름
        f('조사DB/20261120/20261120_가(조사DB)/a.link'),      # 고름
        f('조사DB/20261120/20261120_가(조사DB)/GPSLog/x.txt'),  # 계산이 씀 — 남김
        f('조사DB/20261120/20261120_가(조사DB)/link_md5.txt'),  # 남김
        f('조사DB/20261128/20261128_가(조사DB)/a.db'),        # 최근 — 남김
        f('조사DB/shp/20261101/a.shp'),                       # 날짜 폴더 아님 — 남김
        f('ETC/20261120_ETC/20261120_가_etc.db'),              # 고름
        f('ETC/20261128_ETC/20261128_가_etc.db'),              # 남김
        f('ETC/ETC_병합/20261120_ETC/etc.db'),                 # 고름
        f('ETC/ETC_병합/기준/base.db'),                        # 남김
        f('ETC/ETC_병합/20261128_ETC/etc.db'),                 # 남김
        f('시스템/네트워크_링크/제다/LINK.dbf'),                 # 남김
        f('시스템/설치/old.exe', trashed=True),                # 휴지통 — 고름
    ]
    assert set(pick(files, '20261128')) == {'조사DB/20261120/20261120_가(조사DB)/a.db', '조사DB/20261120/20261120_가(조사DB)/a.link',
                   'ETC/20261120_ETC/20261120_가_etc.db', 'ETC/ETC_병합/20261120_ETC/etc.db', '시스템/설치/old.exe'}
