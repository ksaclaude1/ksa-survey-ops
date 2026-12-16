import fnmatch
import os
import sys

from uploader.paths import state_dir
from uploader.rules import KIND_ORDER, load_rules


def test_rules_load_has_all_kinds():
    rules = load_rules()
    assert list(rules['kinds'].keys()) == KIND_ORDER


def test_rules_load_frozen_uses_meipass(tmp_path, monkeypatch):
    (tmp_path / 'upload_rules.json').write_text('{"kinds": {}}', encoding='utf-8')
    monkeypatch.setattr(sys, 'frozen', True, raising=False)
    monkeypatch.setattr(sys, '_MEIPASS', str(tmp_path), raising=False)
    assert load_rules() == {'kinds': {}}


def test_state_dir_creates_in_tmp(tmp_path, monkeypatch):
    monkeypatch.setenv('LOCALAPPDATA', str(tmp_path))
    d = state_dir()
    assert os.path.isdir(d) and d == os.path.join(str(tmp_path), 'KSA_Uploader')


def test_gpslog_collect_pattern_only_picks_hourly_gps_files():
    # collect.py가 고르는 GPSLog 파일 = 중개 함수 rel_patterns가 받는 GPS{날짜}{시}.txt 모양뿐이어야 한다.
    pattern = load_rules()['kinds']['GPSLog']['patterns']
    assert pattern == ['GPSLog/{day}*/GPS{day}??.txt']
    glob_rel = pattern[0].format(day='20261031')
    assert fnmatch.fnmatchcase('GPSLog/20261031bbaebae123/GPS2026103107.txt', glob_rel)
    assert not fnmatch.fnmatchcase('GPSLog/20261031bbaebae123/other.txt', glob_rel)
    assert not fnmatch.fnmatchcase('GPSLog/20261031bbaebae123/GPS2026103007.txt', glob_rel)
