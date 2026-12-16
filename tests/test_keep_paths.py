"""139차 업로더 경로 유지: 저장한 ROMIO는 잠깐 etc.db가 없어도 다른 폴더로 안 바뀜 · [찾기]로 고르면 바로 저장. tmp 폴더만."""
import pytest

from uploader import config
from uploader.webui import controller as ctl
from uploader.webui.controller import Controller

DAY = '20261126'


def romio(base, name):
    d = base / name / 'DB'
    d.mkdir(parents=True)
    (d / 'etc.db').write_bytes(b'x')
    return str(base / name)


@pytest.fixture
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    other = romio(tmp_path / 'base', 'other')  # 기본 위치의 다른(더 최근) ROMIO
    monkeypatch.setattr(ctl, 'find_romio', lambda: other)
    state = tmp_path / 'state'
    state.mkdir()
    made = []

    def _make(**cfg):
        config.save(str(state), {'name': '가', 'token': 't', **cfg})
        c = Controller(str(state), lambda tok: None, lambda: DAY)
        made.append(c)
        return c, str(state), other
    yield _make
    for c in made:
        c.close()


def test_saved_romio_kept_even_if_etc_db_missing(make, tmp_path):
    mine = romio(tmp_path, 'mine')
    c, sd, other = make(romio=mine)
    assert c.state()['romio'] == mine
    (tmp_path / 'mine' / 'DB' / 'etc.db').unlink()  # ETC 바꾸는 중
    st = c.state()
    assert st['romio'] == mine and other != mine  # 다른 폴더로 안 바뀜(화면도 내 폴더)
    assert c.romio is None  # 올리기는 ROMIO 못 찾음으로 막힌다(남의 폴더를 올리지 않게)


def test_no_saved_romio_still_discovers(make):
    c, sd, other = make()
    assert c.state()['romio'] == other


def test_pick_saves_each_field(make, tmp_path):
    c, sd, other = make(romio=romio(tmp_path, 'mine'))
    vid = tmp_path / 'video'
    vid.mkdir()
    dl = tmp_path / 'dl'
    dl.mkdir()
    new = romio(tmp_path, 'new')
    assert c.remember_folder('video-dir', str(vid)) and c.remember_folder('download-root', str(dl))
    assert c.remember_folder('paths-romio', new) and c.romio == new
    assert not c.remember_folder('paths-romio', str(vid))  # etc.db 없는 폴더는 ROMIO로 저장 안 함
    assert not c.remember_folder('nope', str(vid)) and not c.remember_folder('video-dir', str(tmp_path / 'missing'))
    cfg = config.load(sd)
    assert (cfg['video_dir'], cfg['download_root'], cfg['romio']) == (str(vid), str(dl), new)
