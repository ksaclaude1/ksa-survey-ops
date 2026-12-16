import datetime
import os

from uploader.collect import Item, collect, missing_kinds
from uploader.rules import load_rules

RULES = load_rules()


def _touch(path, content=b'x'):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(content)
    return path


def test_collect_day_only(tmp_path):
    romio = str(tmp_path)
    _touch(os.path.join(romio, 'DB', 'etc.db'))
    _touch(os.path.join(romio, 'GPSLog', '20261030bbaebae123', 'GPS2026103007.txt'))
    _touch(os.path.join(romio, 'GPSLog', '20261031bbaebae123', 'GPS2026103107.txt'))
    _touch(os.path.join(romio, 'Log', '20261030_bbaebae123.gwl'))
    _touch(os.path.join(romio, 'Log', '20261031_bbaebae123.gwl'))

    items, _ = collect('20261031', romio, None, RULES)
    assert {it.rel for it in items} == {
        'DB/etc.db',
        'GPSLog/20261031bbaebae123/GPS2026103107.txt',
        'Log/20261031_bbaebae123.gwl',
    }


def test_collect_rst_today_with_txt_pair(tmp_path):
    romio = str(tmp_path / 'romio')
    os.makedirs(romio)
    rst_dir = str(tmp_path / 'rst')
    rst_path = _touch(os.path.join(rst_dir, '20261031_배준호.txt.rst'))
    txt_path = _touch(os.path.join(rst_dir, '20261031_배준호.txt'))
    ts = datetime.datetime(2026, 10, 31, 12, 0, 0).timestamp()
    os.utime(rst_path, (ts, ts))

    items, _ = collect('20261031', romio, rst_dir, RULES)
    assert {it.rel for it in items} == {'rst/20261031_배준호.txt.rst', 'rst/20261031_배준호.txt'}
    assert {it.src for it in items} == {rst_path, txt_path}


def test_collect_skips_disallowed_ext(tmp_path):
    romio = str(tmp_path)
    _touch(os.path.join(romio, 'GPSLog', '20261031x', 'a.exe'))
    _touch(os.path.join(romio, 'GPSLog', '20261031x', 'a.txt'))
    # 패턴이 확장자를 안 거르게 넓혀서, a.exe를 막는 게 허용목록(ext)인지 확인한다
    rules = {**RULES, 'kinds': {**RULES['kinds'], 'GPSLog': {'patterns': ['GPSLog/{day}*/*'], 'ext': ['.txt'],
                                                              'rel_patterns': ['^GPSLog/{day}x/[^/]+$']}}}

    items, _ = collect('20261031', romio, None, rules)
    assert {it.rel for it in items} == {'GPSLog/20261031x/a.txt'}


def test_collect_korean_paths(tmp_path):
    romio = str(tmp_path / '조사자료' / '##romeo_ksa_v3.3.5')
    link = _touch(os.path.join(romio, 'Link', '20261031_bbaebae123.link'))

    items, _ = collect('20261031', romio, None, RULES)
    assert items == [Item(src=link, rel='Link/20261031_bbaebae123.link')]


def test_missing_kinds_reported(tmp_path):
    romio = str(tmp_path)
    _touch(os.path.join(romio, 'DB', 'etc.db'))
    _touch(os.path.join(romio, 'GPSLog', '20261031bbaebae123', 'GPS2026103107.txt'))
    _touch(os.path.join(romio, 'Log', '20261031_bbaebae123.gwl'))

    items, _ = collect('20261031', romio, None, RULES)
    assert missing_kinds(items) == ['Link', 'rst']


def test_collect_drops_what_the_broker_would_refuse(tmp_path):
    # 중개 함수가 400/413으로 거절할 파일이 하나라도 섞이면 그날 업로드 전체가 실패로 끝난다: 미리 뺀다
    romio = str(tmp_path)
    _touch(os.path.join(romio, 'DB', 'etc.db'))
    empty = _touch(os.path.join(romio, 'Log', '20261031_a.gwl'), b'')
    big = _touch(os.path.join(romio, 'Log', '20261031_b.gwl'), b'xx')
    odd = _touch(os.path.join(romio, 'GPSLog', '20261031-a', 'GPS2026103107.txt'))  # 폴더 이름에 '-'
    _touch(os.path.join(romio, 'Link', '20261031_A.LINK'))  # 대소문자는 가리지 않는다

    items, dropped = collect('20261031', romio, None, {**RULES, 'max_file_bytes': 1})
    assert {it.rel for it in items} == {'DB/etc.db', 'Link/20261031_A.LINK'}
    assert {it.src for it in dropped} == {empty, big, odd}
