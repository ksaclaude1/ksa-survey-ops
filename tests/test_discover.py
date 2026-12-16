import os
import time

from uploader.discover import find_link_dat, find_romio


def _make_etc_db(base, name, mtime):
    d = os.path.join(base, name, 'DB')
    os.makedirs(d)
    p = os.path.join(d, 'etc.db')
    open(p, 'w').close()
    os.utime(p, (mtime, mtime))
    return p


def test_find_romio_picks_newest_etc_db(tmp_path):
    base = str(tmp_path)
    now = time.time()
    _make_etc_db(base, 'v1', now - 300)
    _make_etc_db(base, 'v2', now - 100)
    newest = _make_etc_db(base, 'v3', now)
    assert find_romio(base) == os.path.dirname(os.path.dirname(newest))


def test_find_romio_none_when_absent(tmp_path):
    assert find_romio(str(tmp_path)) is None


def test_find_link_dat_newest(tmp_path):
    base = str(tmp_path)
    now = time.time()
    old = os.path.join(base, 'Install_old', '_link.dat')
    os.makedirs(os.path.dirname(old))
    open(old, 'w').close()
    os.utime(old, (now - 100, now - 100))

    new = os.path.join(base, 'Install_new', '_link.dat')
    os.makedirs(os.path.dirname(new))
    open(new, 'w').close()
    os.utime(new, (now, now))

    assert find_link_dat(base) == new


def test_find_romio_korean_hash_path(tmp_path):
    base = os.path.join(str(tmp_path), '#ROMIO')
    found = _make_etc_db(base, '##romeo_ksa_v3.3.5', time.time())
    assert find_romio(base) == os.path.dirname(os.path.dirname(found))


def test_romio_running_sees_open_ldb(tmp_path, monkeypatch):
    """12-14: ROMIO 경고 — etc.ldb를 누가 열고 있으면 True, 닫혀(비정상 종료로 남은 파일) 있으면 False."""
    import subprocess
    import sys

    import pytest
    from uploader import discover
    if sys.platform != 'win32':
        pytest.skip('Windows only')
    monkeypatch.setattr(subprocess, 'run', lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout='INFO: none'))
    (tmp_path / 'DB').mkdir()
    ldb = tmp_path / 'DB' / 'etc.ldb'
    ldb.write_bytes(b'x')
    assert discover.romio_running(str(tmp_path)) is False
    with open(ldb, 'rb'):
        assert discover.romio_running(str(tmp_path)) is True
    monkeypatch.setattr(subprocess, 'run', lambda *a, **k: subprocess.CompletedProcess(a, 0, stdout='"Romeo.exe","1","Console","1","9 K"'))
    assert discover.romio_running(None) is True
