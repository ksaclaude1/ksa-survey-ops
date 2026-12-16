import os

import pytest

KSA_DIR = r'D:\00_KSA_현지조사관련 프로그램\조사도우미\Install_KSA_Explorer_리야드'
TXT_DIR = r'D:\01_KSA_조사데이터\조사구역\txt'
CSV_DIR = r'D:\01_KSA_조사데이터\조사구역\csv'
GPS_ROOT = r'D:\01_KSA_조사데이터\##조사데이터'
GPS_SAMPLE_DIR = r'D:\01_KSA_조사데이터\##조사데이터\20260915_배준호(조사DB)\20260915bbaebae123'

real_data = pytest.mark.skipif(not os.path.isdir(KSA_DIR), reason='실데이터 없음')
real_gps = pytest.mark.skipif(not all(os.path.isdir(d) for d in (KSA_DIR, TXT_DIR, GPS_ROOT)),
                              reason='실데이터(도로망·rst·GPSLog) 없음')

@pytest.fixture(autouse=True)
def _min_off_one(monkeypatch):
    """148차: 골목 진행중 기준(꺼진 링크 16개)은 링크 8개짜리 시험 도로망에선 못 넘는다 — 시험은 1개(예전 규칙)로 보고,
    기준 자체는 test_b148_*가 monkeypatch로 따로 본다."""
    import engine.compute_city as cc
    monkeypatch.setattr(cc, "MIN_OFF", 1)
