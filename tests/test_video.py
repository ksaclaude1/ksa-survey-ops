"""127차 [영상 변환]: 영상 프로그램 설정 병합·GPS ID·띄우기(가짜 popen, tmp 폴더만)."""
import json

import pytest

from uploader import video
from uploader.video import LAUNCHER, SETTINGS, VideoError, find_gps_id, launch, merge_settings

DAY = '20261125'


def test_find_gps_id(tmp_path):
    assert find_gps_id(str(tmp_path / 'none'), DAY) is None
    (tmp_path / f'{DAY}gundam').mkdir()
    (tmp_path / '20261124other').mkdir()
    assert find_gps_id(str(tmp_path), DAY) == 'gundam'
    (tmp_path / f'{DAY}+zaku').mkdir()
    assert find_gps_id(str(tmp_path), DAY) is None  # 둘이면 어느 ID인지 모름
    p = tmp_path / 'plus'
    (p / f'{DAY}+zaku').mkdir(parents=True)
    assert find_gps_id(str(p), DAY) == 'zaku'


def test_merge_replaces_same_id_keeps_rest():
    cfg = {'Converter': 'C:/x.exe', 'Mode': 2, 'Mapping': 'a=김\r\ngundam=옛이름\r\nb=이'}
    out = merge_settings(cfg, 'B', 'gundam', '최호진')
    assert out['Converter'] == 'C:/x.exe' and out['Mode'] == 2
    assert out['GpsBase'] == 'B' and out['AutoGps'] is True
    assert out['Mapping'] == 'a=김\r\ngundam=최호진\r\nb=이'
    assert cfg['Mapping'] == 'a=김\r\ngundam=옛이름\r\nb=이'  # 원본은 그대로


def test_merge_appends_and_no_id_keeps_mapping():
    assert merge_settings({'Mapping': 'a=김'}, 'B', 'z', '이')['Mapping'] == 'a=김\r\nz=이'
    assert merge_settings({}, 'B', 'z', '이')['Mapping'] == 'z=이'
    assert merge_settings({'Mapping': 'a=김'}, 'B', None, '이')['Mapping'] == 'a=김'


def _setup(tmp_path, settings=None):
    vd = tmp_path / 'video'
    vd.mkdir()
    (vd / LAUNCHER).write_text('@echo off', encoding='ascii')
    if settings is not None:
        (vd / SETTINGS).write_text(settings, encoding='utf-8-sig')
    romio = tmp_path / 'romio'
    (romio / 'GPSLog' / f'{DAY}gundam').mkdir(parents=True)
    calls = []
    return str(vd), str(romio), calls, lambda args, **kw: calls.append((args, kw))


def test_launch_writes_and_starts(tmp_path):
    vd, romio, calls, popen = _setup(tmp_path, json.dumps({'Mode': 1, 'Mapping': 'x=y'}))
    assert launch(vd, romio, DAY, '최호진', popen=popen) is None
    with open(f'{vd}/{SETTINGS}', encoding='utf-8-sig') as f:
        cfg = json.load(f)
    assert cfg['GpsBase'].endswith('GPSLog') and cfg['AutoGps'] is True and cfg['Mode'] == 1
    assert cfg['Mapping'] == 'x=y\r\ngundam=최호진'
    assert len(calls) == 1 and calls[0][0][-1].endswith(LAUNCHER) and calls[0][1]['cwd'] == vd


def test_launch_no_gps_folder_note(tmp_path):
    vd, romio, calls, popen = _setup(tmp_path)
    assert launch(vd, romio, '20261101', '이', popen=popen) == video.VIDEO_NO_GPS
    assert len(calls) == 1


def test_launch_broken_json_untouched(tmp_path):
    vd, romio, calls, popen = _setup(tmp_path, '{oops')
    with pytest.raises(VideoError):
        launch(vd, romio, DAY, '이', popen=popen)
    with open(f'{vd}/{SETTINGS}', encoding='utf-8-sig') as f:
        assert f.read() == '{oops'
    assert not calls


def test_launch_no_bat(tmp_path):
    with pytest.raises(VideoError):
        launch(str(tmp_path), str(tmp_path), DAY, '이', popen=lambda *a, **k: None)


def test_launch_popen_fails(tmp_path):
    vd, romio, _, _ = _setup(tmp_path)

    def boom(*a, **k):
        raise OSError
    with pytest.raises(VideoError):
        launch(vd, romio, DAY, '이', popen=boom)
