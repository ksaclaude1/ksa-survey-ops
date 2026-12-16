"""136차 업로더 [ETC 다운받기]·176차 [통제정보 다운받기]: 가짜 broker, Drive 받기는 가짜 fetch. tmp 폴더만(실데이터 폴더 안 씀).
176차: ETC는 ROMIO\\DB\\etc.db에 덮어쓰기, 통제정보는 내 도시 최신 zip을 ROMIO\\shape에 풀어 덮어쓰기."""
import hashlib
import io
import re
import zipfile

import pytest

from uploader import config, control_info
from uploader.errors import BrokerError
from uploader.messages import CI_GET_NONE, ETC_GET_FAILED, ETC_GET_NONE, NO_ROMIO_FOR_GET
from uploader.webui import controller as ctl
from uploader.webui.controller import Busy, Controller, UserError

DAY = '20261125'
BYTES = b'etc-merged-bytes'
MD5 = hashlib.md5(BYTES).hexdigest()


def _zip(files: dict) -> bytes:
    b = io.BytesIO()
    with zipfile.ZipFile(b, 'w') as z:
        for name, data in files.items():
            z.writestr(name, data)
    return b.getvalue()


ZIP = _zip({'제다_공사구간/a.shp': b'shp', 'a.dbf': b'dbf', '../../evil.txt': b'x', 'sub/': b''})


class Stub:
    def __init__(self, have, ci=None):
        self.have = have  # 병합본이 있는 날('YYYY-MM-DD')
        self.asked = []
        self.ci = ci
        self.chunks = []

    def etc_merged_file(self, day):
        self.asked.append(day)
        if day in self.have:
            return {'day': day, 'id': 'fid', 'size': len(BYTES), 'md5': MD5, 'access_token': 'tok'}
        return None

    def control_info_mine(self):
        return self.ci

    def control_info_get(self, city_id, day, offset, length, size):
        self.chunks.append((city_id, day, offset, length, size))
        return ZIP[offset:offset + length]


@pytest.fixture
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    monkeypatch.setattr(ctl, 'drive_fetch', lambda fid, tok: iter([BYTES]))
    started = []
    monkeypatch.setattr(ctl.threading, 'Thread', lambda target, args, daemon: started.append((target, args)) or
                        type('T', (), {'start': lambda self: None})())
    state = tmp_path / 'state'
    state.mkdir()
    romio = tmp_path / 'ROMIO'
    (romio / 'DB').mkdir(parents=True)
    made = []

    def _make(have, ci=None, with_romio=True):
        config.save(str(state), {'name': '가', 'token': 't', **({'romio': str(romio)} if with_romio else {})})
        stub = Stub(have, ci)
        c = Controller(str(state), lambda tok: stub, lambda: DAY)
        made.append(c)
        return c, stub, started
    yield _make
    for c in made:
        c.close()


def _run(c, started, fn='etc_get'):
    getattr(c, fn)()
    target, args = started.pop()
    target(*args)
    return c.state()


def test_etc_overwrites_romio_db_etc(make, tmp_path):
    c, stub, started = make({'2026-11-24'})  # 오늘(25일) 병합본 없음 → 어제 것
    out = tmp_path / 'ROMIO' / 'DB' / 'etc.db'
    out.write_bytes(b'my-own-etc')
    st = _run(c, started)
    assert stub.asked[:2] == ['2026-11-25', '2026-11-24']
    assert out.read_bytes() == BYTES and st['etc_busy'] is False and '덮어썼습니다' in st['etc_note']
    assert sorted(p.name for p in (tmp_path / 'ROMIO' / 'DB').iterdir()) == ['etc.db', 'etc_백업']  # 임시 폴더 안 남음
    # 12-09: 덮어쓰기 전 원래 파일을 백업
    assert [p.read_bytes() for p in (tmp_path / 'ROMIO' / 'DB' / 'etc_백업').iterdir()] == [b'my-own-etc']
    st = _run(c, started)  # 다시 눌러도 덮어쓴다
    assert out.read_bytes() == BYTES and '덮어썼습니다' in st['etc_note']


def test_etc_bad_download_keeps_old_file(make, tmp_path, monkeypatch):
    c, stub, started = make({'2026-11-25'})
    out = tmp_path / 'ROMIO' / 'DB' / 'etc.db'
    out.write_bytes(b'my-own-etc')
    monkeypatch.setattr(ctl, 'drive_fetch', lambda fid, tok: iter([b'broken']))  # md5가 안 맞음
    st = _run(c, started)
    assert out.read_bytes() == b'my-own-etc' and st['etc_note'] == ETC_GET_FAILED


def test_etc_none_in_week(make):
    c, stub, started = make(set())
    st = _run(c, started)
    assert len(stub.asked) == ctl.ETC_GET_DAYS and st['etc_note'] == ETC_GET_NONE


def test_etc_second_press_while_busy_and_no_romio(make):
    c, stub, started = make({'2026-11-25'})
    c.etc_get()
    with pytest.raises(Busy):
        c.etc_get()
    c2, _, _ = make({'2026-11-25'}, with_romio=False)
    with pytest.raises(UserError, match=re.escape(NO_ROMIO_FOR_GET)):
        c2.etc_get()


def test_control_info_extracts_flat_into_shape(make, tmp_path, monkeypatch):
    monkeypatch.setattr(control_info, 'CHUNK', 100)  # 조각으로 받는지
    ci = {'city_id': 11, 'city': '제다', 'latest': None,
          'days': [{'day': '2026-11-29', 'size': len(ZIP)}, {'day': '2026-11-28', 'size': 5}]}
    c, stub, started = make(set(), ci)
    shape = tmp_path / 'ROMIO' / 'shape'
    shape.mkdir()
    (shape / 'a.shp').write_bytes(b'old')
    for n in ('제다_통제구간_20261128.shp', '제다_통제구간_20261128.dbf', '리야드_통제구간_20261101.cpg',  # 이전 날짜 → 지움
              '제다_통제구간_20261129.shp', '내도로.shp'):  # 같은 날·다른 파일 → 남김
        (shape / n).write_bytes(b'x')
    (shape / '보관_통제구간_20260101.d').mkdir()  # 폴더는 안 건드림
    st = _run(c, started, 'control_info_get')
    assert sorted(p.name for p in shape.iterdir()) == sorted(['a.dbf', 'a.shp', 'evil.txt', '내도로.shp',
                                                              '보관_통제구간_20260101.d', '제다_통제구간_20261129.shp'])
    assert '이전 날짜 파일 3개를 지웠습니다' in st['etc_note']
    assert (shape / 'a.shp').read_bytes() == b'shp' and (shape / 'a.dbf').read_bytes() == b'dbf'
    assert (shape / 'evil.txt').exists() and not (tmp_path / 'evil.txt').exists()  # 밖으로 안 나감
    assert '11-29' in st['etc_note'] and '3개' in st['etc_note'] and st['ci_last'] == '11-29' and st['ci_busy'] is False
    assert len(stub.chunks) > 1 and all(ch[:2] == (11, '2026-11-29') for ch in stub.chunks)


def test_control_info_none_and_failure(make):
    c, stub, started = make(set(), {'city_id': 11, 'days': []})
    assert _run(c, started, 'control_info_get')['etc_note'] == CI_GET_NONE
    c2, stub2, _ = make(set(), None)
    stub2.control_info_mine = lambda: (_ for _ in ()).throw(BrokerError('bad', 400))  # 옛 중개 함수
    st = _run(c2, started, 'control_info_get')
    assert '받지 못했습니다' in st['etc_note'] and st['ci_busy'] is False
