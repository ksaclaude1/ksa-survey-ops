"""106차 전체 다시 계산: 7일 창 없이 그 도시만 · 첫날 자동(Drive 폴더 + link_md5) · 비움 뒤 첫날부터 하루씩 오름차순, 시트 안 씀."""
import ci.compute as cc
from tests.test_ci_compute import DAY, R, world  # noqa: F401 — pytest fixture

OLD_TODAY = '2026-11-13'  # DAY(11-05) = 8일 전 → 보통 run은 skipped


def test_run_no_cutoff_only_city(world, tmp_path):
    drive, supa, *_ = world
    res = cc.run(DAY, 'manual', None, drive, supa, None, str(tmp_path / 'w'), today=OLD_TODAY, no_cutoff=True, only_city=1)
    assert res['status'] == 'ok'
    assert list(res['cities']) == ['A시']  # B시(이)는 건너뜀
    assert supa.records and {r['city'] for r in supa.records} == {1}


def test_first_city_day_from_drive_folders(world, tmp_path):
    drive, supa, *_ = world
    drive.put([R, '계산용', 'rst', '20261101', '정', 'x.txt.rst'], b'')  # 앞 날이지만 link_md5 없음·담당 없음 → 어느 도시도 아님
    drive.put([R, '조사DB', '20261199', 'junk'], b'')  # 날짜가 아닌 이름(달력에 없는 날 아님 — 오늘 뒤라 무시)
    assert cc.first_city_day(drive, supa, 1, str(tmp_path / 'w'), today=OLD_TODAY) == DAY
    assert cc.first_city_day(drive, supa, 2, str(tmp_path / 'w'), today=OLD_TODAY) == DAY
    assert cc.first_city_day(drive, supa, 1, str(tmp_path / 'w'), today='2026-11-04') is None


def test_recompute_resets_then_each_day_ascending(world, tmp_path, monkeypatch):
    drive, supa, *_ = world
    resets, calls = [], []
    supa.admin_recompute_reset = lambda p_city, p_first: resets.append((p_city, p_first)) or {'counted_links': 0}

    def fake_run(day, reason, run_id, drive_, supa_, sheets, workdir, **kw):
        calls.append((day, sheets, kw))
        return {'run_id': 1, 'day': day, 'status': 'ok', 'cities': {}, 'warnings': [], 'error': None}

    monkeypatch.setattr(cc, 'run', fake_run)
    sheets = object()
    out = cc.recompute(1, None, drive, supa, str(tmp_path / 'w'), today='2026-11-08', sheets=sheets)
    assert resets == [(1, DAY)]  # 첫날 = Drive에서 자동
    assert [c[0] for c in calls] == ['2026-11-05', '2026-11-06', '2026-11-07']  # 오늘(11-08)은 안 넣음(리뷰 M2)
    # 날마다 기존 시트에 그날 km를 쓰도록 시트를 넘긴다(사용자 「기존 시트에 반영」)
    assert all(s is sheets and kw['no_cutoff'] and kw['only_city'] == 1 for _, s, kw in calls)
    assert len(out) == 3


def test_recompute_cli_needs_day_or_city(monkeypatch):
    monkeypatch.delenv('SUPABASE_URL', raising=False)
    import pytest
    with pytest.raises(SystemExit):
        cc.main([])
    assert cc.main(['--recompute-city', '11']) == 2  # 환경 변수 없음 → 2(인자는 통과)


def test_sheet_km_wins_when_writing_sheet(world, tmp_path, monkeypatch):
    """사용자 11-24 「시트로 밀어넣는 건 시트 값 사용」: 기존 시트에 쓰는 그날 km = [시트 가져오기] 값(있으면), 없으면 계산 km."""
    from tests.test_ci_sheet import FakeSheets, _grid
    drive, supa, *_ = world
    supa.sheet_km = {(1, DAY): {'김': 999.5}}
    seen = []
    monkeypatch.setattr(cc, 'write_city', lambda sheets, sid, city, rows, km, **kw: seen.append((city, dict(km))) or [])
    sheets = FakeSheets({'A시': _grid()})
    sheets.sheet_id = 'sid'
    res = cc.run(DAY, 'manual', None, drive, supa, sheets, str(tmp_path / 'w'), today=DAY)
    assert res['status'] == 'ok'
    a = dict(seen)['A시']
    assert a[(DAY, '김')] == 999.5
