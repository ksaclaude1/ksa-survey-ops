"""ci.compute 러너 — 메모리 Drive·Supabase로 (진짜 Drive/Supabase 안 부름)."""
import datetime as dt
import hashlib
import io
import json
import logging
import os
import urllib.error

import numpy as np
import pytest

import ci.compute as cc
from ci.google import Drive, Google
from ci.supa import Supa
from engine.ksa_core.shp_lib import DbfField, write_dbf
from engine.rst import _REC
from tests.fakes_ci import FakeDrive, FakeSupa
from tests.helpers import m2deg, write_gps, write_ksa_net

DAY, DDAY = '2026-11-05', '20261105'
R = 'KSA_조사관리'
SQUARE = [[list(m2deg(x, y)) for x, y in [(0, 0), (0, 300), (300, 300), (300, 0), (0, 0)]]]
# 링크(미터, 100 m): 0 = 골목 ROAD_K 6, 1 = 골목 RK4, 2 = 골목 ROAD_K 6 (B시만)
LINES = [[(10, 10), (110, 10)], [(10, 50), (110, 50)], [(10, 100), (110, 100)]]
ROADK = [6, 4, 6]


def _net_bytes(tmp_path, tag, n, link_len=100, k_control=None):
    d = write_ksa_net(tmp_path / tag, LINES[:n], [100] * n)
    write_dbf(os.path.join(d, 'LINK.dbf'),
              [DbfField('ROAD_K', 'N', 5), DbfField('LINK_K', 'N', 5), DbfField('LINK_LEN', 'N', 10, 4),
               DbfField('K_CONTROL', 'N', 5)],
              [{'ROAD_K': ROADK[i], 'LINK_K': 1, 'LINK_LEN': link_len, 'K_CONTROL': (k_control or {}).get(i, 0)}
               for i in range(n)])
    out = {}
    for f in ('_link.dat', '_vertex.dat', '_linkBound.dat', 'LINK.dbf'):
        with open(os.path.join(d, f), 'rb') as fh:
            out[f] = fh.read()
    return out


def _rst_bytes(*idx_st):
    rec = np.zeros(len(idx_st), dtype=_REC)
    for k, (i, st) in enumerate(idx_st):
        rec[k]['idx'], rec[k]['st'] = i, st
        rec[k]['lon'], rec[k]['lat'] = m2deg(*LINES[i][0])
    return rec.tobytes()


def _city(cid, name, md5):
    return {'id': cid, 'name': name, 'main_road_k': [1, 2, 3], 'main_calc': 'rst', 'network_md5': md5,
            'boundaries': [{'bid': f'{name}_B1', 'kind': 'alley', 'polygon': SQUARE, 'length_m': 999.0,
                            'status_auto': None, 'start_auto': None, 'end_auto': None, 'manual_done': False,
                            'manual_day': None, 'assignee': None}]}


def _surveyor(drive, name, md5, rst, gps=None, fn=None):
    """fn = rst 파일 이름(115차: 바운더리 이름이어야 센다, 기본 '{조사자}.txt.rst' = 안 셈)."""
    if md5 is not None:
        drive.put([R, '조사DB', DDAY, f'{DDAY}_{name}(조사DB)', 'link_md5.txt'], md5 + '\n')
    drive.put([R, '계산용', 'rst', DDAY, name, fn or f'{name}.txt.rst'], rst)
    if gps:
        with open(gps, 'rb') as f:
            drive.put([R, '조사DB', DDAY, f'{DDAY}_{name}(조사DB)', 'GPSLog', f'{DDAY}acct', 'GPS1.txt'], f.read())


@pytest.fixture
def world(tmp_path):
    """A시(링크 2개)·B시(링크 3개) — _link.dat이 달라 md5가 다르다. 김 → A, 이 → B, 박 → 어느 쪽도 아님, 최 → link_md5 없음."""
    drive = FakeDrive()
    nets = {'A시': _net_bytes(tmp_path, 'a', 2, k_control={0: 4}), 'B시': _net_bytes(tmp_path, 'b', 3)}
    md5 = {c: hashlib.md5(n['_link.dat']).hexdigest() for c, n in nets.items()}
    for c, n in nets.items():
        for f, data in n.items():
            drive.put([R, '네트워크_링크', c, 'KSA', f], data)
    gps = write_gps(tmp_path / 'g.txt', [(x, 50) for x in range(10, 111)])
    _surveyor(drive, '김', md5['A시'], _rst_bytes((0, 2), (1, 0)), gps, 'A시_B1.txt.rst')
    _surveyor(drive, '이', md5['B시'], _rst_bytes((0, 2), (2, 0)), fn='B시_B1.txt.rst')
    _surveyor(drive, '박', 'f' * 32, _rst_bytes((0, 2)))
    _surveyor(drive, '최', None, _rst_bytes((0, 2)))
    supa = FakeSupa([_city(1, 'A시', md5['A시']), _city(2, 'B시', md5['B시'])])
    return drive, supa, nets, md5


@pytest.fixture
def calls(monkeypatch):
    seen = []
    real = cc.compute_city

    def spy(net, *a, **kw):
        seen.append({'n': len(net.links), 'rst': sorted(a[5]), 'gps': {k: len(v) for k, v in a[6].items()}, **kw})
        return real(net, *a, **kw)
    monkeypatch.setattr(cc, 'compute_city', spy)
    return seen


def _run(world, tmp_path, day=DAY, run_id=None, **kw):
    drive, supa, *_ = world
    return cc.run(day, 'manual', run_id, drive, supa, kw.get('sheets'), str(tmp_path / 'work'), today=kw.get('today', DAY))


def test_surveyor_split_by_network_md5(world, tmp_path, calls):
    res = _run(world, tmp_path)
    assert res['status'] == 'ok', res
    by_n = {c['n']: c for c in calls}
    assert by_n[2]['rst'] == ['김'] and by_n[2]['gps'] == {'김': 1}
    assert by_n[3]['rst'] == ['이']  # 다른 도시 도로망으로 계산하지 않음
    assert any('박' in w and '어느 도시와도 맞지 않음' in w for w in res['warnings'])
    assert any('최' in w and 'link_md5.txt 없음' in w for w in res['warnings'])
    _, supa, *_ = world
    assert {d['name'] for r in supa.records for d in r['daily']} == {'김', '이'}



def test_no_link_md5_uses_the_one_assigned_city(world, tmp_path, calls):
    """97차: link_md5.txt 없는 조사자(최) — 담당 바운더리가 있는 도시가 하나면 그 도시 도로망으로 계산, 둘이면 제외."""
    _, supa, *_ = world
    supa.cities[1]['boundaries'][0]['assignee'] = '최'
    res = _run(world, tmp_path)
    assert res['status'] == 'ok', res
    assert next(c for c in calls if c['n'] == 3)['rst'] == ['이', '최']
    assert not any('최' in w and 'link_md5' in w and '제외' not in w for w in res['warnings'])  # 164차: 계산되면 안 띄움
    supa.cities[0]['boundaries'][0]['assignee'] = '최'
    calls.clear()
    res = _run(world, tmp_path)
    assert all('최' not in c['rst'] for c in calls)
    assert any('최' in w and '여럿' in w for w in res['warnings'])

def test_db_only_surveyor_with_gps_is_computed(world, tmp_path, calls):
    """98차: 메인도로 조사자(정)는 rst가 없다 — 조사DB에 GPSLog가 있으면 rst 없이 계산에 넣는다. [오늘 조사 없음](한)은 GPSLog가 없어 뺀다."""
    drive, _, _, md5 = world
    db = [R, '조사DB', DDAY, f'{DDAY}_정(조사DB)']
    drive.put([*db, 'link_md5.txt'], md5['A시'] + '\n')
    with open(write_gps(tmp_path / 'j.txt', [(x, 10) for x in range(10, 111)]), 'rb') as f:
        drive.put([*db, 'GPSLog', f'{DDAY}acct', 'GPS1.txt'], f.read())
    drive.put([R, '조사DB', DDAY, f'{DDAY}_한(조사DB)', '_manifest.json'], '{}')
    res = _run(world, tmp_path)
    assert res['status'] == 'ok', res
    a = next(c for c in calls if c['n'] == 2)
    assert a['rst'] == ['김', '정'] and a['gps'] == {'김': 1, '정': 1}
    assert not any('한' in w for w in res['warnings'])


def test_oneway_and_link_len_passed_from_link_dbf(world, tmp_path, calls):
    _run(world, tmp_path)
    a = next(c for c in calls if c['n'] == 2)
    assert a['oneway'].tolist() == [1, 0]  # A시 LINK.dbf K_CONTROL 4 = 정방향 일방통행
    assert a['link_len'].tolist() == [100, 100]


def test_rerun_same_day_idempotent(world, tmp_path):
    _, supa, *_ = world
    first = _run(world, tmp_path)
    snap = (dict(supa.counted), dict(supa.daily), dict(supa.rows))
    second = _run(world, tmp_path)
    assert first['status'] == second['status'] == 'ok'
    assert (dict(supa.counted), dict(supa.daily), dict(supa.rows)) == snap
    assert supa.records[0] == supa.records[2] and supa.records[1] == supa.records[3]
    # A시: 링크 0 rst 2 → 'rst' → 바운더리 완료 → RK4 링크 1은 'done'(37차: GPS로 안 셈)
    assert sorted((k[2], v['reason']) for k, v in supa.counted.items() if k[0] == 1) == [(0, 'rst'), (1, 'done')]


def test_one_city_fails_other_recorded(world, tmp_path, calls):
    drive, supa, nets, md5 = world
    bad = _net_bytes(tmp_path, 'bad', 3, link_len=55)  # LINK.dbf 길이가 _link.dat과 다름 → 엔진 ValueError
    drive.put([R, '네트워크_링크', 'B시', 'KSA', 'LINK.dbf'], bad['LINK.dbf'])
    res = _run(world, tmp_path)
    assert res['status'] == 'failed'
    assert 'B시' in res['error'] and '길이 불일치' in res['error']
    assert res['cities']['A시']['rows'] == 1 and 'error' in res['cities']['B시']
    assert {r['city'] for r in supa.records} == {1}
    assert {k[0] for k in supa.counted} == {1}
    run = supa.runs[res['run_id']]
    assert run['status'] == 'failed' and 'B시' in run['error']
    assert not any(p[3:5] == (DDAY, 'B시') for p in drive.uploads)  # 실패 도시는 결과도 안 올림


def test_city_without_network_skipped_with_warning(world, tmp_path):
    _, supa, *_ = world
    supa.cities.append({**_city(3, 'C시', None)})
    res = _run(world, tmp_path)
    assert res['status'] == 'ok'
    assert 'C시: KSA 도로망 없음 — 계산 건너뜀' in res['warnings']
    assert 'C시' not in res['cities'] and 3 not in {r['city'] for r in supa.records}
    assert supa.runs[res['run_id']]['warnings'] == res['warnings']


def test_sheet_only_city_skipped_silently(world, tmp_path):
    _, supa, *_ = world
    supa.cities.append({**_city(3, 'C시', None)})
    supa.sheet_only = [3]
    res = _run(world, tmp_path)
    assert res['status'] == 'ok'
    assert not any('C시' in w for w in res['warnings'])  # 도로망 없음 경고도 없이
    assert 'C시' not in res['cities'] and 3 not in {r['city'] for r in supa.records}


def test_results_uploaded_to_drive(world, tmp_path):
    drive, *_ = world
    _run(world, tmp_path)
    base = (R, cc.SYSTEM_DIR, '결과', DDAY, 'A시')  # 14차: 옛 결과 폴더가 없으면 시스템 밑에
    names = {p[-1] for p in drive.uploads if p[:5] == base}
    assert names == {f'{s}.{e}' for s in ('완료링크', '진행중링크') for e in ('shp', 'shx', 'dbf', 'prj', 'cpg')} | {'summary.json'}
    s = json.loads(drive.files[(*base, 'summary.json')])
    assert s['day'] == DAY and s['surveyors'] == ['김']
    assert [(c['link_idx'], c['reason']) for c in s['counted']] == [(0, 'rst'), (1, 'done')]
    shp = drive.files[(*base, '완료링크.shp')]
    assert len(shp) > 100  # 링크 2개짜리 선 SHP


def test_upload_failure_is_warning_after_record(world, tmp_path):
    drive, supa, *_ = world

    def boom(*a):
        raise RuntimeError('drive POST 500 INTERNAL')
    drive.upload = boom
    res = _run(world, tmp_path)
    assert res['status'] == 'ok' and {r['city'] for r in supa.records} == {1, 2}  # DB 기록이 먼저
    assert any('결과 파일 올리기 실패' in w for w in res['warnings'])


@pytest.mark.parametrize('bad', [{'start': '20261105'}, {'done_rk4_m': None}, {'status': '끝'}])
def test_fake_record_checks_like_sql(world, bad):
    _, supa, *_ = world
    rid = supa.compute_run_start(DAY, 'manual', None)
    row = {'bid': 'B', 'status': '진행중', 'done_m': 1.0, 'done_rk4_m': 0.0, 'start': None, 'end': None, **bad}
    with pytest.raises(Exception, match='bad_request'):
        supa.rpc('compute_record', {'p_run': rid, 'p_city': 1, 'p_day': DAY, 'p_rows': [row], 'p_daily': [],
                                    'p_counted': []})


def test_given_run_id_marked_running_then_ok(world, tmp_path):
    _, supa, *_ = world
    rid = supa.compute_run_start(DAY, 'all_done', None)
    res = _run(world, tmp_path, run_id=rid)
    assert res['run_id'] == rid and supa.runs[rid]['status'] == 'ok' and len(supa.runs) == 1


def test_day_ok_true_only_for_ok_status(world):
    """--if-not-done이 쓰는 Supa.day_ok — 'ok'만, 'failed'·'running'은 아직 안 끝난/실패한 것(견고성: 다시 시도해야 함)."""
    _, supa, *_ = world
    assert supa.day_ok(DAY) is False
    supa.runs[1] = {'day': DAY, 'reason': 'manual', 'status': 'failed', 'warnings': [], 'error': None}
    assert supa.day_ok(DAY) is False
    supa.runs[2] = {'day': DAY, 'reason': 'manual', 'status': 'running', 'warnings': [], 'error': None}
    assert supa.day_ok(DAY) is False
    supa.runs[3] = {'day': DAY, 'reason': 'manual', 'status': 'ok', 'warnings': [], 'error': None}
    assert supa.day_ok(DAY) is True
    assert supa.day_ok('2026-11-06') is False


def _envsetup(monkeypatch):
    for k, v in [('SUPABASE_URL', 'https://x.supabase.co'), ('SUPABASE_SERVICE_KEY', 'k'),
                 ('GOOGLE_CLIENT_ID', 'cid'), ('GOOGLE_CLIENT_SECRET', 'sec'), ('GOOGLE_REFRESH_TOKEN', 'ref')]:
        monkeypatch.setenv(k, v)
    monkeypatch.delenv('SHEET_ID', raising=False)


def test_if_not_done_skips_before_compute_targets_when_already_ok(monkeypatch):
    """cron deadline: 오늘 이미 'ok' 실행이 있으면 Google 클라이언트조차 안 만들고(= compute_targets 전에) 끝."""
    _envsetup(monkeypatch)

    class _Supa:
        def __init__(self, url, key):
            pass

        def queued_runs(self):
            return []

        def day_ok(self, day):
            assert day == DAY
            return True

    monkeypatch.setattr('ci.supa.Supa', _Supa)
    monkeypatch.setattr('ci.google.Google', lambda *a, **kw: (_ for _ in ()).throw(
        AssertionError('이미 ok인 날엔 Google 클라이언트를 만들면 안 됨')))
    monkeypatch.setattr(cc, 'run', lambda *a, **kw: (_ for _ in ()).throw(AssertionError('run()을 부르면 안 됨')))

    rc = cc.main(['--day', DAY, '--reason', 'deadline', '--if-not-done'])
    assert rc == 0


def test_if_not_done_runs_when_not_done(monkeypatch):
    """오늘 'ok' 실행이 아직 없으면 평소처럼 run()이 불린다(인자: day, reason, run_id 그대로)."""
    _envsetup(monkeypatch)

    class _Supa:
        def __init__(self, url, key):
            pass

        def queued_runs(self):
            return []

        def day_ok(self, day):
            return False

        def late_manual(self, after, until):
            return []

    monkeypatch.setattr('ci.supa.Supa', _Supa)
    monkeypatch.setattr('ci.google.Google', lambda *a, **kw: object())
    monkeypatch.setattr('ci.google.Drive', lambda g: object())

    calls = []

    def fake_run(day, reason, run_id, drive, supa, sheets, workdir, **kw):
        calls.append((day, reason, run_id))
        return {'run_id': 1, 'day': day, 'status': 'ok', 'warnings': [], 'error': None}

    monkeypatch.setattr(cc, 'run', fake_run)
    rc = cc.main(['--day', DAY, '--reason', 'deadline', '--if-not-done'])
    assert rc == 0 and calls == [(DAY, 'deadline', None)]


def test_without_if_not_done_runs_even_if_already_ok(monkeypatch):
    """--if-not-done 없이 부르면(수동·repository_dispatch) day_ok는 안 보고 그냥 run() — 기존 동작 그대로."""
    _envsetup(monkeypatch)

    class _Supa:
        def __init__(self, url, key):
            pass

        def queued_runs(self):
            return []

        def day_ok(self, day):
            raise AssertionError('--if-not-done 없으면 day_ok를 보면 안 됨')

        def late_manual(self, after, until):
            return []

    monkeypatch.setattr('ci.supa.Supa', _Supa)
    monkeypatch.setattr('ci.google.Google', lambda *a, **kw: object())
    monkeypatch.setattr('ci.google.Drive', lambda g: object())

    calls = []

    def fake_run(day, reason, run_id, drive, supa, sheets, workdir, **kw):
        calls.append((day, reason, run_id))
        return {'run_id': 1, 'day': day, 'status': 'ok', 'warnings': [], 'error': None}

    monkeypatch.setattr(cc, 'run', fake_run)
    rc = cc.main(['--day', DAY, '--reason', 'manual'])
    assert rc == 0 and calls == [(DAY, 'manual', None)]


def test_old_day_without_rst_refused(world, tmp_path):
    _, supa, *_ = world
    res = _run(world, tmp_path, day='2026-10-20')  # rst 폴더 없음 + 보관 7일 지남
    assert res['status'] == 'skipped' and '보관 기간' in res['error']
    assert supa.records == []


def test_day_older_than_cutoff_skipped_even_with_some_rst(world, tmp_path):
    """43차 리뷰 C1: 오늘−6보다 앞선 날은 rst가 일부 남아 있어도(지난 날로 다시 올린 한 사람 몫) 계산하지 않는다 — 계산하면 그날
    daily_done·센 링크를 통째로 지우고 그 사람 것만 남긴다. 아무것도 안 쓰고 run은 skipped + 이유."""
    _, supa, *_ = world
    for reason in ('late', 'all_done', 'deadline', 'manual', 'late_manual'):
        res = cc.run(DAY, reason, None, world[0], supa, None, str(tmp_path / 'work'), today='2026-11-13')  # DAY = 8일 전
        assert res['status'] == 'skipped' and '보관 기간' in res['error'], reason
        assert res['cities'] == {}
    assert supa.records == []
    assert {r['status'] for r in supa.runs.values()} == {'skipped'}
    ok = cc.run(DAY, 'late', None, world[0], supa, None, str(tmp_path / 'work'), today='2026-11-12')  # 7일 전(rst 보관)은 계산
    assert ok['status'] == 'ok' and supa.records


def test_replay_forward_runs_later_days_in_order(world, tmp_path):
    drive, supa, *_ = world
    for d, st in [('2026-11-08', 'ok'), ('2026-11-06', 'ok'), ('2026-11-07', 'failed'), ('2026-11-06', 'ok'),
                  ('2026-11-04', 'ok'), ('2026-11-12', 'ok')]:
        supa.runs[len(supa.runs) + 1] = {'day': d, 'reason': 'deadline', 'status': st, 'warnings': [], 'error': None}
    supa.runs[len(supa.runs) + 1] = {'day': '2026-11-09', 'reason': 'deadline', 'status': 'queued', 'warnings': [],
                                     'error': None}  # 아직 안 끝난 실행은 대상 아님
    before = len(supa.runs)
    out = cc.replay_forward(DAY, 'manual', drive, supa, None, str(tmp_path / 'work'), today='2026-11-09')
    want = ['2026-11-06', '2026-11-07', '2026-11-08']  # failed인 날도(성공 도시는 기록됐다)
    assert [r['day'] for r in out] == want
    assert [supa.runs[i]['day'] for i in range(before + 1, len(supa.runs) + 1)] == want
    assert all(r['status'] == 'ok' for r in out)


def test_drive_paths_match_paths_ts():
    here = os.path.dirname(__file__)
    with open(os.path.join(here, '..', 'supabase', 'functions', 'upload-session', 'paths.ts'), encoding='utf-8') as f:
        ts = f.read()
    with open(os.path.join(here, '..', 'supabase', 'functions', 'upload-session', 'actions', 'assets.ts'),
              encoding='utf-8') as f:
        assets = f.read()
    assert f"const ROOT = '{cc.ROOT}';" in ts
    assert f"export const SYSTEM_DIR = '{cc.SYSTEM_DIR}';" in ts
    assert "export const SYSTEM_MOVED = [" + ', '.join(f"'{x}'" for x in cc.SYSTEM_MOVED) + "];" in ts
    assert "return [ROOT, '조사DB', day, `${day}_${name}(조사DB)`];" in ts
    assert "return [ROOT, '계산용', 'rst'];" in ts
    assert "return [...rstRoot(), day, name];" in ts
    assert "return [ROOT, '네트워크_링크', city];" in ts and "return [...networkDir(city), 'KSA'];" in ts
    assert "export const KSA_NAMES = ['_link.dat', '_vertex.dat', '_linkBound.dat', 'LINK.dbf'];" in assets
    with open(os.path.join(here, '..', 'supabase', 'functions', 'upload-session', 'validate.ts'), encoding='utf-8') as f:
        assert r'export const DAY_RE = /^\d{8}$/;' in f.read()  # Drive 날짜 폴더 = YYYYMMDD
    with open(os.path.join(here, '..', 'supabase', 'functions', 'upload-session', 'actions', 'complete.ts'),
              encoding='utf-8') as f:
        assert "putSmall(dbDirId, 'link_md5.txt'" in f.read()  # link_md5.txt = 조사DB 폴더 바로 밑
    assert cc.db_dir(DDAY, '김') == [R, '조사DB', DDAY, f'{DDAY}_김(조사DB)']
    assert cc.rst_root() == [R, '계산용', 'rst']
    assert cc.network_ksa_dir('A시') == [R, '네트워크_링크', 'A시', 'KSA']
    # 88차: 링크 txt 폴더 = 바운더리 폴더(골목·메인도로) 밑 txt_auto — assets.ts GET_KINDS와 같다
    assert "return [ROOT, '조사구역_바운더리', city];" in ts and "return [...boundaryDir(city), '메인도로'];" in ts
    assert f"boundary_txt_auto: {{ dir: (c) => [...boundaryDir(c), '{cc.AUTO_TXT_DIR}'], ext: ['.txt'] }}," in assets
    assert f"boundary_main_txt_auto: {{ dir: (c) => [...mainBoundaryDir(c), '{cc.AUTO_TXT_DIR}'], ext: ['.txt'] }}," in assets
    assert cc.boundary_dir('A시') == [R, '조사구역_바운더리', 'A시'] and cc.main_boundary_dir('A시')[-1] == '메인도로'


@pytest.mark.parametrize('x', cc.SYSTEM_MOVED)
@pytest.mark.parametrize('layout,want', [('old', 'old'), ('new', 'new'), ('both', 'new')])
def test_system_folders_three_states(x, layout, want):
    """14차: 시스템/X가 있으면 그것(둘 다 있어도), 옛 X만 있으면 옛 X — 읽기·쓰기 같은 자리, 옛 자리면 시스템 밑에 빈 X 안 만듦."""
    d = FakeDrive()
    if layout != 'new':
        d.ensure_path([R, x])
    if layout != 'old':
        d.ensure_path([R, cc.SYSTEM_DIR, x])
    base = [R, x] if want == 'old' else [R, cc.SYSTEM_DIR, x]
    sf = cc.SystemFolders(d)
    assert sf.find_path([R, x]) == '/'.join(base)
    assert sf.ensure_path([R, x, 'a', 'b']) == '/'.join([*base, 'a', 'b'])
    assert sf.find_path([R, x, 'a', 'b']) == '/'.join([*base, 'a', 'b'])
    assert ((R, cc.SYSTEM_DIR, x) in d.folders) == (layout != 'old')
    assert (R, cc.SYSTEM_DIR) in d.folders  # 쓰기 뒤엔 앱이 만든 시스템 폴더가 있다(옛 배치여도)


def test_system_folders_fresh_drive_and_untouched_paths():
    d = FakeDrive()
    sf = cc.SystemFolders(d)
    assert sf.find_path(cc.rst_root()) is None and not d.folders  # 읽기는 아무것도 안 만든다
    assert sf.ensure_path(cc.result_dir(DDAY, 'A시')) == '/'.join([R, cc.SYSTEM_DIR, '결과', DDAY, 'A시'])
    assert sf.ensure_path(cc.db_dir(DDAY, '김')) == '/'.join(cc.db_dir(DDAY, '김'))  # 조사DB는 그대로
    assert sf.ensure_path([R, 'ETC']) == f'{R}/ETC'
    assert (R, '결과') not in d.folders


class IdDrive:
    """id가 고정되는 가짜 Drive(폴더만) — 실제 Drive처럼 옮겨도 id는 그대로. hidden 부모 = drive.file로 앱에 안 보이는 폴더."""

    def __init__(self):
        self.nodes: dict[str, tuple[str, str]] = {}  # id → (이름, 부모 id), 만든 순서 = createdTime 순서
        self.hidden: set[str] = set()

    def add(self, fid: str, name: str, parent: str) -> str:
        self.nodes[fid] = (name, parent)
        return fid

    def find_folders(self, name, parents=None):
        return [i for i, (n, p) in self.nodes.items() if n == name and i not in self.hidden
                and (parents is None or p in parents)]

    def create_folder(self, parent, name):
        return self.add(f'n{len(self.nodes)}', name, parent)

    def find_folders_any(self, name):
        return [(i, p) for i, (n, p) in self.nodes.items() if n == name and i not in self.hidden]

    def visible(self, fid):
        return fid in self.nodes and fid not in self.hidden

    def _walk(self, names, make):
        parent = 'root'
        for n in names:
            got = self.find_folders(n, [parent])
            parent = got[0] if got else (self.create_folder(parent, n) if make else None)
            if parent is None:
                return None
        return parent

    def find_path(self, names):
        return self._walk(names, False)

    def ensure_path(self, names):
        return self._walk(names, True)

    def path(self, fid):
        out = []
        while fid in self.nodes:
            out.insert(0, self.nodes[fid][0])
            fid = self.nodes[fid][1]
        return '/'.join(out)


def test_system_folders_cache_folder_id_so_a_move_mid_run_does_not_split():
    """F2: run 도중 사람이 결과를 시스템으로 옮겨도 다음 도시 결과는 같은 결과 폴더(id)로 — 옛 자리에 새 결과가 안 생긴다."""
    d = IdDrive()
    d.add('r', R, 'root')
    d.add('res', '결과', 'r')
    d.add('sys', cc.SYSTEM_DIR, 'r')
    sf = cc.SystemFolders(d)
    a = sf.ensure_path(cc.result_dir(DDAY, 'A시'))
    d.nodes['res'] = ('결과', 'sys')  # 사람이 끌어다 옮김
    b = sf.ensure_path(cc.result_dir(DDAY, 'B시'))
    assert d.path(a) == f'{R}/{cc.SYSTEM_DIR}/결과/{DDAY}/A시' and d.path(b) == f'{R}/{cc.SYSTEM_DIR}/결과/{DDAY}/B시'
    assert d.find_folders('결과') == ['res']
    assert sf.find_path(cc.result_dir(DDAY, 'A시')) == a


def test_system_folders_two_systems_prefer_the_one_with_x():
    d = IdDrive()
    d.add('r', R, 'root')
    d.add('s1', cc.SYSTEM_DIR, 'r')
    d.add('s2', cc.SYSTEM_DIR, 'r')
    d.add('calc', '계산용', 's2')
    sf = cc.SystemFolders(d)
    assert sf.find_path([R, '계산용']) == 'calc'
    sf.ensure_path([*cc.rst_root(), DDAY])
    assert d.find_folders('계산용') == ['calc']


def test_system_folders_x_in_hand_made_system_found_by_name():
    d = IdDrive()
    d.add('r', R, 'root')
    d.add('hand', cc.SYSTEM_DIR, 'r')
    d.hidden.add('hand')  # 사람이 Drive 웹에서 만든 시스템 — 앱에 안 보인다
    d.add('inst', '설치', 'hand')
    sf = cc.SystemFolders(d)
    assert sf.find_path([R, '설치']) == 'inst'
    assert d.nodes[sf.ensure_path([R, '설치', 'x'])][1] == 'inst'
    assert d.find_folders('설치') == ['inst']


def test_system_folders_city_named_like_x_is_ignored():
    """N1: 이름이 '설치'인 도시 폴더(앱 자기 트리 안)는 설치 폴더로 잡지 않는다 — 시스템/설치를 새로 만든다."""
    d = IdDrive()
    d.add('r', R, 'root')
    d.add('sys', cc.SYSTEM_DIR, 'r')
    d.add('bnd', '조사구역_바운더리', 'sys')
    d.add('city', '설치', 'bnd')
    sf = cc.SystemFolders(d)
    assert sf.find_path([R, '설치']) is None
    made = sf.ensure_path([R, '설치'])
    assert made != 'city' and d.nodes[made] == ('설치', 'sys')


def test_system_folders_candidate_without_parent_is_accepted():
    """N5: 이름 검색 후보에 부모가 없으면(앱이 부모를 못 봄 — 사람이 만든 폴더 밑) 받는다."""
    d = IdDrive()
    d.add('r', R, 'root')
    d.add('inst', '설치', None)
    sf = cc.SystemFolders(d)
    assert sf.find_path([R, '설치']) == 'inst'
    assert d.nodes[sf.ensure_path([R, '설치', 'x'])][1] == 'inst'


def test_google_drive_top_candidate_primitives():
    """parity(drive.ts topCandidates): 이름으로 어디서든 + 부모, 부모가 앱에 보이는지(404는 오류가 아니라 False)."""
    import urllib.parse as up
    seen = []

    def g_open(req, timeout):
        if req.full_url.startswith('https://oauth2'):
            return _Resp(json.dumps({'access_token': TOKEN, 'expires_in': 3600}).encode())
        u = up.urlsplit(req.full_url)
        q = dict(up.parse_qsl(u.query))
        seen.append(q)
        if u.path.endswith('/hidden'):
            raise urllib.error.HTTPError(req.full_url, 404, 'nf', {}, io.BytesIO(b'{}'))
        if u.path.endswith('/boom'):
            raise urllib.error.HTTPError(req.full_url, 500, 'x', {}, io.BytesIO(b'{}'))
        if u.path.endswith('/noauth'):
            body = json.dumps({'error': {'errors': [{'reason': 'appNotAuthorizedToFile'}]}}).encode()
            raise urllib.error.HTTPError(req.full_url, 403, 'x', {}, io.BytesIO(body))
        if u.path.endswith('/forbidden'):
            body = json.dumps({'error': {'errors': [{'reason': 'insufficientFilePermissions'}]}}).encode()
            raise urllib.error.HTTPError(req.full_url, 403, 'x', {}, io.BytesIO(body))
        if u.path.endswith('/limited'):
            raise urllib.error.HTTPError(req.full_url, 429, 'x', {}, io.BytesIO(b'{}'))
        if u.path.endswith('/seen'):
            return _Resp(b'{"id": "seen"}')
        return _Resp(json.dumps({'files': [{'id': 'A', 'parents': ['P']}, {'id': 'B'}, {'id': 'C', 'parents': []}]}).encode())

    d = Drive(Google('cid', SECRET, REFRESH, urlopen=g_open))
    assert d.find_folders_any('설치') == [('A', 'P'), ('B', None), ('C', None)]  # 부모 없음·빈 목록 = None
    fol = 'application/vnd.google-apps.folder'
    assert seen[-1]['q'] == f"name='설치' and mimeType='{fol}' and trashed=false"
    assert seen[-1]['fields'] == 'files(id,parents,createdTime)' and seen[-1]['orderBy'] == 'createdTime'
    assert d.visible('seen') is True and seen[-1]['fields'] == 'id'
    assert d.visible('hidden') is False
    assert d.visible('noauth') is False  # 403 appNotAuthorizedToFile = drive.file이라 앱이 모름(N5)
    for bad, code in (('boom', '500'), ('forbidden', '403'), ('limited', '429')):
        with pytest.raises(Exception, match=code):
            d.visible(bad)
    with open(os.path.join(os.path.dirname(__file__), '..', 'supabase', 'functions', 'upload-session', 'drive.ts'),
              encoding='utf-8') as f:
        ts = f.read()
    assert 'fields=files(id,parents,createdTime)&orderBy=createdTime' in ts
    assert '?fields=id`' in ts and 'res.status === 404' in ts
    assert "res.status === 403 && reason === 'appNotAuthorizedToFile'" in ts
    assert '!parent || known.has(parent) || !(await visible(parent))' in ts


def test_google_drive_find_folders_query_matches_drive_ts():
    """parity: drive.ts findFolders와 같은 검색어(여러 부모는 or, 없으면 어디든, 가장 먼저 만들어진 것부터)."""
    import urllib.parse as up
    seen = []

    def g_open(req, timeout):
        if req.full_url.startswith('https://oauth2'):
            return _Resp(json.dumps({'access_token': TOKEN, 'expires_in': 3600}).encode())
        seen.append(dict(up.parse_qsl(up.urlsplit(req.full_url).query)))
        if req.get_method() == 'POST':
            assert json.loads(req.data) == {'name': 'x', 'mimeType': 'application/vnd.google-apps.folder', 'parents': ['P']}
            return _Resp(b'{"id": "N"}')
        return _Resp(json.dumps({'files': [{'id': 'A'}, {'id': 'B'}]}).encode())

    d = Drive(Google('cid', SECRET, REFRESH, urlopen=g_open))
    assert d.find_folders("시'스템", ['p1', 'p2']) == ['A', 'B']
    fol = 'application/vnd.google-apps.folder'
    assert seen[-1]['q'] == "name='시\\'스템'" + f" and ('p1' in parents or 'p2' in parents) and mimeType='{fol}' and trashed=false"
    assert seen[-1]['orderBy'] == 'createdTime'
    d.find_folders('x')
    assert seen[-1]['q'] == f"name='x' and mimeType='{fol}' and trashed=false"
    assert d.find_folders('x', []) == []
    assert d.create_folder('P', 'x') == 'N'
    with open(os.path.join(os.path.dirname(__file__), '..', 'supabase', 'functions', 'upload-session', 'drive.ts'),
              encoding='utf-8') as f:
        ts = f.read()
    assert "const q = `name='${escapeQ(name)}'${inParents} and mimeType='${FOLDER_MIME}' and trashed=false`;" in ts
    assert "parents.map((p) => `'${escapeQ(p)}' in parents`).join(' or ')" in ts


def test_run_reads_old_layout_and_writes_results_next_to_moved_folders(world, tmp_path):
    """world(옛 자리)에서 계산 → 결과도 옛 결과가 없으니 시스템/결과로. 이어서 계산용·네트워크_링크를 시스템 밑으로 옮겨도 다음 run이 찾는다."""
    drive = world[0]
    r = _run(world, tmp_path)
    assert r['status'] == 'ok'
    # 88차 링크 txt(txt_auto)는 바운더리 폴더로, 100차 웹 링크 SHP는 네트워크_링크/{도시}로
    res_up = [p for p in drive.uploads if cc.AUTO_TXT_DIR not in p and '네트워크_링크' not in p]
    assert res_up and all(p[:3] == (R, cc.SYSTEM_DIR, '결과') for p in res_up)
    moved = lambda p: (R, cc.SYSTEM_DIR, *p[1:]) if p[:2] in {(R, '계산용'), (R, '네트워크_링크')} else p  # 사람이 끌어다 옮김
    drive.files = {moved(k): v for k, v in drive.files.items()}
    drive.folders = {moved(f) for f in drive.folders} | {(R, cc.SYSTEM_DIR)}
    r2 = _run(world, tmp_path)
    assert r2['status'] == 'ok' and r2['cities'] == r['cities']


def test_network_cache_reused_and_refreshed(world, tmp_path):
    drive, supa, nets, md5 = world
    work = str(tmp_path / 'work')
    got = []
    real = drive.download
    drive.download = lambda f, dest: (got.append(f['name']), real(f, dest))
    cc.fetch_network(drive, 'A시', md5['A시'], work)
    cc.fetch_network(drive, 'A시', md5['A시'], work)
    assert got.count('LINK.dbf') == 1  # 두 번째는 캐시
    drive.put([R, '네트워크_링크', 'A시', 'KSA', 'LINK.dbf'], nets['A시']['LINK.dbf'] + b'\x1a')
    d = cc.fetch_network(drive, 'A시', md5['A시'], work)
    assert got.count('LINK.dbf') == 2 and d == os.path.join(work, 'cache', md5['A시'])


# ---- 비밀값: 진짜 Google·Supa 클라이언트 + 가짜 urlopen ----
TOKEN, SECRET, REFRESH, KEY = 'FAKE-ACCESS-TOKEN-xyz', 'CLIENT-SECRET-abc', 'REFRESH-TOKEN-def', 'SERVICE-KEY-ghi'


class _Resp(io.BytesIO):
    headers: dict = {}


def _http_error(url, body: bytes):
    return urllib.error.HTTPError(url, 500, 'err', {}, io.BytesIO(body))


def test_tokens_never_logged(tmp_path, caplog):
    sent = []

    def g_open(req, timeout):
        sent.append(req)
        if req.full_url.startswith('https://oauth2'):
            return _Resp(json.dumps({'access_token': TOKEN, 'expires_in': 3600}).encode())
        # 구글 오류 본문이 토큰을 되울려도 메시지에 안 나와야 한다
        raise _http_error(req.full_url, json.dumps({'error': {'message': TOKEN + REFRESH, 'status': 'INTERNAL'}}).encode())

    finish = []

    def s_open(req, timeout):
        body = json.loads(req.data) if req.data else {}
        if req.full_url.endswith('/compute_run_start'):
            return _Resp(b'7')
        if req.full_url.endswith('/compute_run_finish'):
            finish.append(body)
            return _Resp(b'')
        raise _http_error(req.full_url, json.dumps({'message': 'boom', 'hint': KEY}).encode())

    caplog.set_level(logging.DEBUG)
    drive = Drive(Google('cid', SECRET, REFRESH, urlopen=g_open))
    supa = Supa('https://x.supabase.co', KEY, urlopen=s_open)
    res = cc.run(DAY, 'manual', None, drive, supa, None, str(tmp_path / 'w'), today=DAY)
    assert res['status'] == 'failed' and 'drive GET 500 INTERNAL' in res['error']
    assert sent[1].get_header('Authorization') == f'Bearer {TOKEN}'  # 토큰은 실제로 쓰였다
    everything = caplog.text + json.dumps(res, ensure_ascii=False) + json.dumps(finish, ensure_ascii=False)
    for s in (TOKEN, SECRET, REFRESH, KEY):
        assert s not in everything
    with pytest.raises(Exception) as e:
        supa.rpc('compute_targets', {'p_day': DAY})
    assert KEY not in str(e.value) and 'boom' in str(e.value)


def test_drive_client_requests(tmp_path):
    """진짜 Drive 클라이언트: 목록 페이지 넘김·폴더 만들기·재개형 업로드·md5 대조 (가짜 urlopen)."""
    import urllib.parse as up
    log = []

    def g_open(req, timeout):
        u = req.full_url
        if u.startswith('https://oauth2'):
            return _Resp(json.dumps({'access_token': TOKEN, 'expires_in': 3600}).encode())
        log.append((req.get_method(), u.split('?')[0]))
        q = dict(up.parse_qsl(up.urlsplit(u).query))
        if req.get_method() == 'GET' and q.get('alt') == 'media':
            return _Resp(b'hello')
        if req.get_method() == 'GET':
            if "'root' in parents" in q['q'] and 'pageToken' not in q:
                return _Resp(json.dumps({'files': [], 'nextPageToken': 'p2'}).encode())
            if "'root' in parents" in q['q']:
                return _Resp(json.dumps({'files': [{'id': 'F1', 'name': 'KSA_조사관리',
                                                    'mimeType': 'application/vnd.google-apps.folder'}]}).encode())
            return _Resp(b'{"files": []}')
        if u.startswith('https://www.googleapis.com/drive/v3/files') and req.get_method() == 'POST':
            assert json.loads(req.data) == {'name': '결과', 'mimeType': 'application/vnd.google-apps.folder',
                                            'parents': ['F1']}
            return _Resp(b'{"id": "F2"}')
        if 'uploadType=resumable' in u:
            assert json.loads(req.data) == {'name': 's.json', 'parents': ['F2']}
            r = _Resp(b'')
            r.headers = {'Location': 'https://upload.example/session'}
            return r
        assert (req.get_method(), u) == ('PUT', 'https://upload.example/session')
        assert req.data.read() == b'{}'
        return _Resp(b'{"id": "F3"}')

    d = Drive(Google('cid', SECRET, REFRESH, urlopen=g_open))
    assert d.ensure_path(['KSA_조사관리', '결과']) == 'F2'
    p = tmp_path / 's.json'
    p.write_bytes(b'{}')
    assert d.upload('F2', 's.json', str(p)) == 'F3'  # 34차: 파일 id를 돌려준다
    assert log[-1][0] == 'PUT'
    d.download({'id': 'X', 'name': 'a', 'md5': hashlib.md5(b'hello').hexdigest()}, str(tmp_path / 'a'))
    assert (tmp_path / 'a').read_bytes() == b'hello'
    with pytest.raises(Exception, match='md5'):
        d.download({'id': 'X', 'name': 'b', 'md5': '0' * 32}, str(tmp_path / 'b'))
    assert not (tmp_path / 'b').exists() and not (tmp_path / 'b.part').exists()


def test_sheet_written_and_failure_is_warning(world, tmp_path):
    from tests.test_ci_sheet import FakeSheets, _grid
    sheets = FakeSheets({'A시': _grid()})
    sheets.sheet_id = 'sid'
    r = _run(world, tmp_path, sheets=sheets)
    assert r['status'] == 'ok'
    assert len(sheets.calls) == 1 and any('A시_B1' in str(row) for row in sheets.tabs['A시'])
    assert any(w.startswith('B시: 시트: 시트 탭 없음') for w in r['warnings'])

    class Broken(FakeSheets):
        def get(self, sheet_id, rng):
            raise RuntimeError('sheets 403 PERMISSION_DENIED')
    broken = Broken({'A시': _grid(), 'B시': _grid()})
    broken.sheet_id = 'sid'
    r = _run(world, tmp_path, sheets=broken)
    _, supa, *_ = world
    assert r['status'] == 'ok' and supa.runs[r['run_id']]['status'] == 'ok'
    assert {'A시', 'B시'} <= {w.split(':')[0] for w in r['warnings'] if '시트 기록 실패' in w}


def test_sheet_alley_only_and_unknown_names_dropped(world, tmp_path):
    from tests.test_ci_sheet import FakeSheets, _grid
    _, supa, *_ = world
    cb, rec = supa.compute_city_boundaries, supa.compute_record
    supa.compute_city_boundaries = lambda p_city: cb(p_city) + [
        {'bid': 'M-0001', 'kind': 'main', 'assignee': None, 'length_m': 5000.0, 'status': '진행중',
         'start_date': None, 'end_date': None}]
    supa.compute_record = lambda **kw: {**rec(**kw), 'unknown_names': ['김']}
    sheets = FakeSheets({'A시': _grid()})
    sheets.sheet_id = 'sid'
    r = _run(world, tmp_path, sheets=sheets)
    assert r['status'] == 'ok'
    cells = str(sheets.tabs['A시'])
    assert 'A시_B1' in cells and 'M-0001' not in cells  # 메인 칸은 시트 표에 안 붙인다
    assert '김' not in cells  # DB가 거절한 이름은 시트에도 없음


def _main_on_world(monkeypatch, world, tmp_path, argv):
    drive, supa, *_ = world
    _envsetup(monkeypatch)
    monkeypatch.setattr('ci.supa.Supa', lambda url, key: supa)
    monkeypatch.setattr('ci.google.Google', lambda *a, **kw: object())
    monkeypatch.setattr('ci.google.Drive', lambda g: drive)
    monkeypatch.setattr(cc, 'riyadh_today', lambda: DAY)
    return cc.main([*argv, '--workdir', str(tmp_path / 'work')])


def test_main_drains_queued_runs_left_by_cancelled_jobs(monkeypatch, world, tmp_path):
    """리뷰 I1: concurrency가 취소한 대기 job의 run은 'queued'로 남는다 — 다음 job의 main 한 번이 id 순으로 다 집는다."""
    _, supa, *_ = world
    own = supa.compute_run_start(DAY, 'late', None)
    b = supa.compute_run_start('2026-11-04', 'manual', '관리자')  # 취소된 [다시 계산]
    c = supa.compute_run_start(DAY, 'late', None)
    rc = _main_on_world(monkeypatch, world, tmp_path, ['--day', DAY, '--reason', 'late', '--run-id', str(own),
                                                       '--replay-forward'])
    assert rc == 0
    assert [supa.runs[i]['status'] for i in (own, b, c)] == ['ok', 'ok', 'ok']
    assert supa.compute_queued_runs() == []
    assert [r['day'] for r in supa.records if r['city'] == 1] == [DAY, '2026-11-04', DAY, DAY]  # b 뒤 replay로 오늘 다시


def test_if_not_done_skip_still_drains_queued(monkeypatch, world, tmp_path):
    _, supa, *_ = world
    supa.runs[1] = {'day': DAY, 'reason': 'all_done', 'status': 'ok', 'warnings': [], 'error': None}
    q = supa.compute_run_start(DAY, 'manual', '관리자')
    rc = _main_on_world(monkeypatch, world, tmp_path, ['--day', DAY, '--reason', 'deadline', '--if-not-done'])
    assert rc == 0 and supa.runs[q]['status'] == 'ok' and len(supa.runs) == 2


def test_stale_run_id_starts_new_run(world, tmp_path):
    """리뷰 M2: Edge가 dispatch 시간 초과로 failed 처리한 run을 Actions가 받아도 계산은 새 run으로 계속."""
    _, supa, *_ = world
    rid = supa.compute_run_start(DAY, 'all_done', None)
    supa.compute_run_finish(rid, 'failed', [], 'dispatch_failed')
    res = _run(world, tmp_path, run_id=rid)
    assert res['status'] == 'ok' and res['run_id'] != rid
    assert supa.runs[rid]['status'] == 'failed' and supa.runs[res['run_id']]['status'] == 'ok'
    assert {r['city'] for r in supa.records} == {1, 2}


def test_counted_prior_only_earlier_days(world, tmp_path, calls):
    """리뷰 M1: 다시 세지 않기는 다른 날 전부, 판정·완료 연장(counted_prior)은 앞 날 것만 — 이유도 같이 넘긴다."""
    _, supa, *_ = world
    supa.counted[(1, 'alley', 0)] = {'bid': 'A시_B1', 'first_day': '2026-11-06', 'name': '김', 'reason': 'rst'}
    supa.counted[(1, 'alley', 1)] = {'bid': 'A시_B1', 'first_day': '2026-11-04', 'name': '김', 'reason': 'gps'}
    _run(world, tmp_path)
    a = next(c for c in calls if c['n'] == 2)
    assert a['counted_prior'] == {('alley', 1): 'gps'}


# ---- 6차 C: 계산 뒤 늦은 완료 처리 → 다음 계산 때 그날 몫으로 ----
D1 = '2026-11-06'


def _late_world(world):
    """김의 GPS를 빼고 링크 0을 덜 끝낸 rst로 — A시_B1(담당 김)이 D에 자동 완료되지 않아 RK4 링크 1이 안 센다."""
    drive, supa, *_ = world
    drive.put([R, '계산용', 'rst', DDAY, '김', 'A시_B1.txt.rst'], _rst_bytes((0, 1), (1, 0)))
    del drive.files[(R, '조사DB', DDAY, f'{DDAY}_김(조사DB)', 'GPSLog', f'{DDAY}acct', 'GPS1.txt')]
    b = supa.cities[0]['boundaries'][0]
    b['assignee'] = '김'
    return drive, supa, b


def _main_today(monkeypatch, world, tmp_path, today, argv):
    drive, supa, *_ = world
    _envsetup(monkeypatch)
    monkeypatch.setattr('ci.supa.Supa', lambda url, key: supa)
    monkeypatch.setattr('ci.google.Google', lambda *a, **kw: object())
    monkeypatch.setattr('ci.google.Drive', lambda g: drive)
    monkeypatch.setattr(cc, 'riyadh_today', lambda: today)
    return cc.main([*argv, '--workdir', str(tmp_path / 'work')])


def test_late_manual_done_counted_on_its_day_next_run(monkeypatch, world, tmp_path):
    drive, supa, b = _late_world(world)
    assert _run(world, tmp_path)['status'] == 'ok'  # D 17:00 계산
    assert (1, 'alley', 1) not in supa.counted and supa.daily[(1, DAY, '김')]['done_m'] == 0
    b.update(manual_done=True, manual_day=DAY, manual_at=supa.now())  # D 18:00 사람이 완료
    n = len(supa.runs)
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    new = [supa.runs[i] for i in range(n + 1, len(supa.runs) + 1)]
    assert [(r['day'], r['reason']) for r in new] == [(DAY, 'late_manual'), (D1, 'deadline')]  # D 먼저
    assert supa.counted[(1, 'alley', 1)] == {'bid': 'A시_B1', 'first_day': DAY, 'name': '김', 'reason': 'done'}
    assert supa.daily[(1, DAY, '김')]['done_m'] == 200  # 37차 A3-3: 사람 완료 = 남은 배정 링크 전부(RK4 1 + 덜 끝난 링크 0)
    d1 = [r for r in supa.records if r['day'] == D1 and r['city'] == 1]
    assert d1 and all(r['counted'] == [] and r['daily'] == [] for r in d1)  # 요청한 날은 그대로
    # 다시 돌려도 이미 다시 계산한 D는 늦은 날이 아니다 — 추가 계산 없음
    n = len(supa.runs)
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    assert [supa.runs[i]['day'] for i in range(n + 1, len(supa.runs) + 1)] == [D1]
    assert b['manual_rk4_day'] == DAY
    # 사람이 D1 계산 뒤 다시 완료(다른 날) → manual_day가 바뀌어 다시 늦은 날
    b.update(manual_day=D1, manual_at=supa.now())
    n = len(supa.runs)
    assert _main_today(monkeypatch, world, tmp_path, '2026-11-07', ['--day', '2026-11-07', '--reason', 'deadline']) == 0
    assert [(supa.runs[i]['day'], supa.runs[i]['reason']) for i in range(n + 1, len(supa.runs) + 1)] == [
        (D1, 'late_manual'), ('2026-11-07', 'deadline')]
    assert b['manual_rk4_day'] == D1


def test_late_manual_failed_city_retried_next_run(monkeypatch, world, tmp_path):
    """늦은 날 다시 계산이 그 도시에서 실패하면 처리 표시가 안 남아 다음 계산이 다시 한다."""
    _, supa, b = _late_world(world)
    _run(world, tmp_path)
    b.update(manual_done=True, manual_day=DAY, manual_at=supa.now())
    supa.fail_record = {1}
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 1
    assert 'manual_rk4_day' not in b and (1, 'alley', 1) not in supa.counted
    supa.fail_record = set()
    n = len(supa.runs)
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    assert [(supa.runs[i]['day'], supa.runs[i]['reason']) for i in range(n + 1, len(supa.runs) + 1)] == [
        (DAY, 'late_manual'), (D1, 'deadline')]
    assert supa.counted[(1, 'alley', 1)]['reason'] == 'done' and b['manual_rk4_day'] == DAY


def test_no_late_manual_no_extra_run(monkeypatch, world, tmp_path):
    _, supa, b = _late_world(world)
    b.update(manual_done=True, manual_day=DAY, manual_at=supa.now())  # D 계산 전에 완료 — 그날 계산이 이미 셈
    _run(world, tmp_path)
    assert supa.counted[(1, 'alley', 1)]['reason'] == 'done'
    n = len(supa.runs)
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    assert [supa.runs[i]['day'] for i in range(n + 1, len(supa.runs) + 1)] == [D1]


def test_late_manual_replays_days_between(world, tmp_path, monkeypatch):
    """늦은 D와 요청한 날 사이에 끝난 실행이 있던 날도 다시(D의 센 링크가 바뀜) — 오래된 날 먼저."""
    _, supa, b = _late_world(world)
    for d in (DAY, D1, '2026-11-08'):
        supa.runs[len(supa.runs) + 1] = {'day': d, 'reason': 'deadline', 'status': 'ok', 'warnings': [], 'error': None}
    b.update(manual_done=True, manual_day=DAY)  # 처리 표시 없음
    seen = []
    monkeypatch.setattr(cc, 'run', lambda d, reason, *a, **kw: seen.append((d, reason)) or {'day': d})
    out, notes = cc.catch_up_late(None, supa, None, str(tmp_path), today='2026-11-08')
    assert seen == [(DAY, 'late_manual'), (D1, 'late_manual')] and notes == []


def test_late_manual_too_old_warns(monkeypatch, world, tmp_path):
    _, supa, b = _late_world(world)
    b.update(manual_done=True, manual_day='2026-10-25', manual_at=supa.now())
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    assert [r['day'] for r in supa.runs.values()] == [D1]  # 지난 rst로 다시 계산하지 않음
    assert 'A시_B1 완료 처리가 늦어 RK4를 셀 수 없습니다(rst 보관 7일 지남)' in supa.runs[1]['warnings']
    assert b['manual_rk4_day'] == '2026-10-25'  # 한 번 경고하고 처리됨(리뷰 M4)
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    assert not any('완료 처리가 늦어' in w for w in supa.runs[2]['warnings'])


def test_late_manual_skips_sheet_only_city(monkeypatch, world, tmp_path):
    """6차 통합(C1): 시트 도시(sheet_only)는 가져온 날 완료가 찍혀도 따라잡기 대상이 아니다 — 다시 계산·경고 없음."""
    _, supa, b = _late_world(world)
    b.update(manual_done=True, manual_day=DAY, manual_at=supa.now())
    supa.sheet_only = [1]
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    assert [(r['day'], r['reason']) for r in supa.runs.values()] == [(D1, 'deadline')]
    b.update(manual_day='2026-10-25')  # 보관 기간이 지나도 경고 없음
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    assert not any('완료 처리가 늦어' in w for r in supa.runs.values() for w in r['warnings'])
    assert 'manual_rk4_day' not in b


def test_late_catch_up_once_per_invocation(monkeypatch, world, tmp_path):
    """리뷰 I1: 계속 실패하는 도시가 있어도 main 한 번에 따라잡기는 한 번 — 대기 run마다 되풀이하지 않는다."""
    _, supa, b = _late_world(world)
    _run(world, tmp_path)
    b.update(manual_done=True, manual_day=DAY, manual_at=supa.now())
    supa.fail_record = {1}
    q1 = supa.compute_run_start(D1, 'manual', '관리자')
    q2 = supa.compute_run_start(DAY, 'manual', '관리자')
    n = len(supa.runs)
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 1
    reasons = [supa.runs[i]['reason'] for i in range(n + 1, len(supa.runs) + 1)]
    assert reasons == ['late_manual', 'deadline']  # 따라잡기 1번 + 요청한 날; 대기 run은 자기 id로
    assert supa.runs[q1]['status'] == supa.runs[q2]['status'] == 'failed'


def test_main_accepts_late_manual_reason(monkeypatch, world, tmp_path):
    """리뷰 M1: 늦은 완료 따라잡기 run의 reason 'late_manual' — 대기 run으로 남았다 집혀도 러너가 받는다."""
    _, supa, *_ = world
    assert _main_on_world(monkeypatch, world, tmp_path, ['--day', DAY, '--reason', 'late_manual']) == 0
    assert supa.runs[1]['reason'] == 'late_manual'
    with pytest.raises(Exception):
        supa.compute_run_start(DAY, 'bogus', None)


def test_frozen_boundary_not_recounted(world, tmp_path):
    """기존 문제(리뷰): 서버가 동결하는 완료 바운더리는 그날 새로 세지 않고 조사 연장·완료 수에도 안 넣는다.
    그 바운더리의 그날 이미 센 링크(frozen_counted)는 지난 날 다시 계산 때도 조사 연장에 남는다."""
    _, supa, *_ = world
    _run(world, tmp_path)
    assert supa.daily[(1, DAY, '김')]['done_m'] == 200  # 링크 0 rst + RK4 링크 1 done(자동 완료)
    for c in supa.cities:
        c['boundaries'][0]['frozen'] = True  # D 뒤 다른 날 완료됨 → D 다시 계산
    _run(world, tmp_path)
    assert supa.records[-2]['counted'] == [] and supa.records[-1]['counted'] == []
    assert supa.daily[(1, DAY, '김')] == {'name': '김', 'km': supa.daily[(1, DAY, '김')]['km'], 'done_m': 200.0,
                                         'main_m': 0.0, 'rk4_m': 100.0, 'alley_m': 100.0,
                                         'done_boundaries': 0}  # 그날 센 링크는 남고, 완료 수는 그날 몫 아님
    assert sorted(k[2] for k in supa.counted if k[0] == 1) == [0, 1]
    # 다른 날(D1) rst가 같은 바운더리를 또 2로 올려도 세지 않는다
    drive, *_ = world
    drive.put([R, '조사DB', '20261106', '20261106_김(조사DB)', 'link_md5.txt'], world[3]['A시'] + '\n')
    drive.put([R, '계산용', 'rst', '20261106', '김', 'A시_B1.txt.rst'], _rst_bytes((0, 2), (1, 2)))
    supa.counted.clear()
    _run(world, tmp_path, day=D1, today=D1)
    assert (1, D1, '김') not in supa.daily or supa.daily[(1, D1, '김')]['done_m'] == 0
    assert all(k[0] != 1 for k in supa.counted)


def test_frozen_link_reassigned_not_double_counted(world, tmp_path):
    """리뷰 m1: 동결 바운더리의 그날 센 링크가 이제 다른 바운더리에 배정돼도 다시 세지 않는다(조사 연장 중복 없음)."""
    _, supa, *_ = world
    _run(world, tmp_path)
    assert supa.daily[(1, DAY, '김')]['done_m'] == 200  # 링크 0 rst + 링크 1 gps, A시_B1
    bs = supa.cities[0]['boundaries']
    low = [[list(m2deg(x, y)) for x, y in [(0, 0), (0, 30), (300, 30), (300, 0), (0, 0)]]]
    high = [[list(m2deg(x, y)) for x, y in [(0, 40), (0, 300), (300, 300), (300, 40), (0, 40)]]]
    bs[0].update(frozen=True, polygon=low)  # 링크 0만 남음
    bs.append({**bs[0], 'bid': 'A시_B2', 'polygon': high, 'frozen': False})  # 링크 1을 새로 맡음
    _run(world, tmp_path)
    assert [r['counted'] for r in supa.records if r['city'] == 1][-1] == []
    assert supa.daily[(1, DAY, '김')]['done_m'] == 200
    assert supa.counted[(1, 'alley', 1)]['bid'] == 'A시_B1'


def test_late_catch_up_failure_does_not_block_requested_day(monkeypatch, world, tmp_path):
    """리뷰 m2: 따라잡기 RPC가 실패해도 경고만 남기고 요청한 날은 계산한다."""
    _, supa, *_ = world

    def boom(after, until):
        raise cc.SupaError('supabase compute_late_manual_days 500 -')
    monkeypatch.setattr(supa, 'late_manual', boom)
    assert _main_today(monkeypatch, world, tmp_path, D1, ['--day', D1, '--reason', 'deadline']) == 0
    (r,) = supa.runs.values()
    assert r['day'] == D1 and r['status'] == 'ok'
    assert any(w.startswith('늦은 완료 따라잡기 실패') for w in r['warnings'])


def test_sheet_written_to_city_sheet_tab(world, tmp_path):
    """11차 B: 도시에 연결된 시트 탭(cities.sheet_tab)이 있으면 그 탭에, 없으면 도시 이름 탭에(sheet_write_context)."""
    from tests.test_ci_sheet import FakeSheets, _grid
    _, supa, *_ = world
    a = next(c for c in supa.cities if c['name'] == 'A시')
    supa.sheet_tabs = {str(a['id']): 'A시 V37 2차'}
    sheets = FakeSheets({'A시 V37 2차': _grid(), 'A시': [['손대면 안 됨']]})
    sheets.sheet_id = 'sid'
    r = _run(world, tmp_path, sheets=sheets)
    assert r['status'] == 'ok'
    assert any('A시_B1' in str(row) for row in sheets.tabs['A시 V37 2차'])
    assert sheets.tabs['A시'] == [['손대면 안 됨']]


def test_sheet_context_failure_does_not_fail_compute(world, tmp_path):
    """재리뷰 R2: 001600 전에 코드가 배포돼 sheet_write_context가 없어도 계산은 성공, 도시 이름 탭에 쓰고 경고만."""
    from ci.supa import SupaError
    from tests.test_ci_sheet import FakeSheets, _grid
    _, supa, *_ = world

    def broken():
        raise SupaError('supabase sheet_write_context 404')
    supa.sheet_write_context = broken
    sheets = FakeSheets({'A시': _grid()})
    sheets.sheet_id = 'sid'
    r = _run(world, tmp_path, sheets=sheets)
    assert r['status'] == 'ok' and supa.runs[r['run_id']]['status'] == 'ok'
    assert any('A시_B1' in str(row) for row in sheets.tabs['A시'])
    assert any('시트 탭 연결 정보 못 읽음' in w for w in r['warnings'])


def test_field_boundary_auto_check_needs_fresh_rst(world, tmp_path, calls):
    """37차 A6(114차: 현장 조사자 바운더리도 자동 완료 — [현장 완료]는 그때 DB 트리거가). 담당자가 그날 새로 연 rst(앞 날 rst와 md5가 다름)를 올렸는데 그 rst에 바운더리
    링크가 없으면(다른 곳으로 넘어감) [현장 완료]만 자동 체크. 옛 rst를 다시 보내면(같은 md5)·rst에 바운더리 링크가 있으면 체크 안 함."""
    drive, supa, *_ = world
    b = supa.cities[0]['boundaries'][0]
    b.update(assignee='김', field=True, status_auto='진행중', start_auto='2026-11-03')
    same = drive.files[(R, '계산용', 'rst', DDAY, '김', 'A시_B1.txt.rst')]
    # 1) rst에 바운더리 링크가 있음(아직 하는 중) — 새 rst여도 자동 체크 안 함. 114차: 링크가 다 2면 남들처럼 자동 완료
    drive.put([R, '계산용', 'rst', '20261104', '김', 'old.txt.rst'], _rst_bytes((0, 0)))
    _run(world, tmp_path)
    assert next(c for c in calls if c['n'] == 2)['fresh_links'] == {'김': {0, 1}}
    row = dict(supa.rows[(1, 'A시_B1')])
    assert row['status'] == '완료' and not b.get('field_done')  # 현장 완료 체크는 DB 트리거(가짜 DB엔 없음)
    assert (1, 'alley', 1) in supa.counted  # 자동 완료 날 RK4 'done'
    # 2) 바운더리를 링크 밖으로(= 그날 rst에 이 바운더리 링크 없음 — 다른 곳으로 넘어감)
    b['polygon'] = [[list(m2deg(x, y)) for x, y in [(200, 200), (200, 290), (290, 290), (290, 200), (200, 200)]]]
    drive.put([R, '계산용', 'rst', '20261104', '김', 'old.txt.rst'], same)  # 옛 rst를 다시 보냄(같은 md5) → 체크 안 함
    _run(world, tmp_path)
    assert calls[-2]['fresh_links'] == {'김': set()} and not b.get('field_done')
    drive.put([R, '계산용', 'rst', '20261104', '김', 'old.txt.rst'], _rst_bytes((0, 0)))  # 오늘 것은 새것 → 체크
    _run(world, tmp_path)
    assert b['field_done'] is True and b['field_done_by'] == '자동'


def test_late_manual_at_retention_edge(monkeypatch, world, tmp_path):
    """43차 리뷰 R1: 바운더리 완료는 오늘−7까지 받는다 — 오늘−7 사람 완료는 다음 계산이 그날로 RK4를 센다, 오늘−8은 경고하고 건너뜀."""
    drive, supa, b = _late_world(world)
    assert _run(world, tmp_path)['status'] == 'ok'
    b.update(manual_done=True, manual_day=DAY, manual_at=supa.now())
    n = len(supa.runs)
    assert _main_today(monkeypatch, world, tmp_path, '2026-11-12', ['--day', '2026-11-12', '--reason', 'deadline']) == 0  # DAY = 7일 전
    new = [supa.runs[i] for i in range(n + 1, len(supa.runs) + 1)]
    assert [(r['day'], r['reason'], r['status']) for r in new][0] == (DAY, 'late_manual', 'ok')
    assert supa.counted[(1, 'alley', 1)]['reason'] == 'done' and b['manual_rk4_day'] == DAY


def test_late_manual_beyond_retention_skipped(monkeypatch, world, tmp_path):
    _, supa, b = _late_world(world)
    assert _run(world, tmp_path)['status'] == 'ok'
    b.update(manual_done=True, manual_day=DAY, manual_at=supa.now())
    n = len(supa.runs)
    assert _main_today(monkeypatch, world, tmp_path, '2026-11-13', ['--day', '2026-11-13', '--reason', 'deadline']) == 0  # 8일 전
    new = [supa.runs[i] for i in range(n + 1, len(supa.runs) + 1)]
    assert [r['day'] for r in new] == ['2026-11-13']  # DAY는 다시 계산하지 않음
    assert any('완료 처리가 늦어' in w for w in new[0]['warnings']) and (1, 'alley', 1) not in supa.counted


def test_alley_rule_first_run_flag_and_mark(world, tmp_path, calls):
    """47차 리뷰 I4: settings 'alley_rule_v2'에 없는 도시만 migrate=True로 계산하고, 기록이 끝나면 그 도시를 남긴다 — 다음 실행은 보통."""
    _, supa, *_ = world
    supa.alley_rule = {}
    assert _run(world, tmp_path)['status'] == 'ok'
    assert [c['migrate'] for c in calls] == [True, True]
    assert supa.alley_rule == {1: DAY, 2: DAY}
    snap = (dict(supa.counted), dict(supa.daily))
    calls.clear()
    # 재리뷰 N1: 같은 날 다시(late·manual 등) — 여전히 migrate, 기록도 그대로(첫날 튐이 돌아오지 않음)
    assert _run(world, tmp_path)['status'] == 'ok'
    assert [c['migrate'] for c in calls] == [True, True]
    assert (dict(supa.counted), dict(supa.daily)) == snap
    assert supa.alley_rule == {1: DAY, 2: DAY}
    # 첫 날 다음 날은 보통, 첫 날보다 앞 날을 다시 계산하면 migrate
    nxt = (dt.date.fromisoformat(DAY) + dt.timedelta(days=1)).isoformat()
    prev = (dt.date.fromisoformat(DAY) - dt.timedelta(days=1)).isoformat()
    assert [cc._alley_migrate(supa.alley_rule, 1, d) for d in (prev, DAY, nxt)] == [True, True, False]
    assert cc._alley_migrate({}, 1, nxt) is True and cc._alley_migrate(None, 1, DAY) is False


def test_alley_rule_rpc_missing_runs_without_migrate(world, tmp_path, calls, monkeypatch):
    """migration 전(함수 없음) — 첫날 막기 없이 그대로 계산하고 경고만."""
    _, supa, *_ = world

    def missing():
        raise cc.SupaError('supabase compute_alley_rule_done 404 -')
    monkeypatch.setattr(supa, 'compute_alley_rule_done', missing)
    res = _run(world, tmp_path)
    assert res['status'] == 'ok'
    assert [c['migrate'] for c in calls] == [False, False]
    assert any('골목 규칙 첫 실행 기록을 못 읽음' in w for w in res['warnings'])


def test_alley_rule_v3_first_run_flag_and_mark(world, tmp_path, calls, monkeypatch):
    """51차 보정 3: settings 'alley_rule_v3'에 없는 도시만 migrate_v3=True, 기록 뒤 남긴다. 47차 표시와 따로 — v2는 이미 끝났어도.
    함수가 없으면(migration 전) 막기 없이 계산하고 경고."""
    _, supa, *_ = world
    supa.alley_rule_v3 = {}
    assert _run(world, tmp_path)['status'] == 'ok'
    assert [(c['migrate'], c['migrate_v3']) for c in calls] == [(False, True), (False, True)]
    assert supa.alley_rule_v3 == {1: DAY, 2: DAY}
    calls.clear()
    nxt = (dt.date.fromisoformat(DAY) + dt.timedelta(days=1)).isoformat()
    assert _run(world, tmp_path, day=nxt, today=nxt)['status'] == 'ok'
    assert [c['migrate_v3'] for c in calls] == [False, False]

    def missing():
        raise cc.SupaError('supabase compute_alley_rule_v3_done 404 -')
    monkeypatch.setattr(supa, 'compute_alley_rule_v3_done', missing)
    calls.clear()
    res = _run(world, tmp_path)
    assert [c['migrate_v3'] for c in calls] == [False, False]
    assert any('LINK_K 규칙 첫 실행 기록을 못 읽음' in w for w in res['warnings'])


def test_compute_record_gets_rk4_total_for_every_boundary(world, tmp_path):
    """49차 D: 러너는 매 실행 도시의 모든 바운더리 rk4_total_m(배정 RK4 길이 합)을 compute_record p_rk4로 넘긴다."""
    _, supa, *_ = world
    assert _run(world, tmp_path)['status'] == 'ok'
    by_city = {r['city']: r['rk4'] for r in supa.records}
    assert by_city == {1: {'A시_B1': 100.0}, 2: {'B시_B1': 100.0}}  # 링크 1 = ROAD_K 4


def test_fake_record_rejects_bad_rk4(world):
    _, supa, *_ = world
    rid = supa.compute_run_start(DAY, 'manual', None)
    for bad in ({'B': -1}, {'B': '1'}, [1]):
        with pytest.raises(Exception, match='bad_request'):
            supa.rpc('compute_record', {'p_run': rid, 'p_city': 1, 'p_day': DAY, 'p_rows': [], 'p_daily': [],
                                        'p_counted': [], 'p_rk4': bad})


def test_compute_record_without_p_rk4_before_db_push(world, tmp_path, caplog):
    """49차 리뷰 M1: GitHub(새 러너)이 db push보다 먼저 — PGRST202(404)면 p_rk4 빼고 한 번 더, 경고만. 다른 오류는 그대로 실패."""
    from ci.supa import SupaError
    _, supa, *_ = world
    real = supa.compute_record
    calls = []

    def old_db(**kw):
        calls.append('p_rk4' in kw)
        if 'p_rk4' in kw:
            raise SupaError('supabase compute_record 404 Could not find the function public.compute_record(p_city, p_counted) in the schema cache')
        return real(**kw)
    supa.compute_record = old_db
    caplog.set_level(logging.WARNING)
    res = _run(world, tmp_path)
    assert res['status'] == 'ok', res
    assert calls == [True, False, True, False]  # 도시마다 한 번 더
    assert all(r['rk4'] is None for r in supa.records) and len(supa.records) == 2
    assert any('RK4 총 연장 기록 생략' in w for w in res['warnings'])
    assert 'p_rk4 없음' in caplog.text

    def broken(**kw):
        raise SupaError('supabase compute_record 400 bad_request')
    supa.compute_record = broken
    assert _run(world, tmp_path)['status'] == 'failed'  # 404가 아니면 다시 안 함


def test_1219_rebuild_bids_forced_then_cleared_only_on_success(world, tmp_path, calls):
    """12-19 다시 쌓기(compute_rebuild): 그 도시·그날 목록을 엔진 force로 넘기고, 도시 기록이 끝나야 그 목록만 지운다(실패면 남김)."""
    _, supa, *_ = world
    far = [[list(m2deg(x, y)) for x, y in [(500, 500), (500, 600), (600, 600), (600, 500), (500, 500)]]]
    supa.cities[0]['boundaries'].append({**supa.cities[0]['boundaries'][0], 'bid': 'A시_B2', 'polygon': far})
    supa.rebuild = {(1, DAY): {'A시_B2'}, (1, '2026-11-04'): {'A시_B2'}}
    supa.fail_record = {1}
    assert _run(world, tmp_path)['status'] == 'failed'
    assert supa.rebuild[(1, DAY)] == {'A시_B2'}  # 기록 실패 → 남겨서 다시 계산할 때 쓴다
    supa.fail_record = set()
    calls.clear()
    res = _run(world, tmp_path)
    assert res['status'] == 'ok', res
    assert next(c for c in calls if c['n'] == 2)['force'] == {'A시_B2'}
    assert next(c for c in calls if c['n'] == 3)['force'] == set()
    rows = {r['bid']: r for r in [x for x in supa.records if x['city'] == 1][-1]['rows']}
    assert rows['A시_B2'] == {'bid': 'A시_B2', 'status': '진행예정', 'done_m': 0.0, 'done_rk4_m': 0.0, 'start': None, 'end': None}
    assert 'A시_B1' in rows
    assert supa.rebuild == {(1, '2026-11-04'): {'A시_B2'}}  # 그 도시·그날 것만 지움


def test_1219_rebuild_rpc_missing_before_db_push(world, tmp_path):
    """DB 20261219000300 전(GitHub이 db push보다 먼저) — 목록 없음으로 보고 예전처럼 계산. 다른 오류는 도시 실패(다음 계산이 다시)."""
    from ci.supa import SupaError
    _, supa, *_ = world

    def missing(**kw):
        raise SupaError('supabase compute_rebuild_bids 404 Could not find the function public.compute_rebuild_bids(p_city, p_day) in the schema cache')
    supa.compute_rebuild_bids = missing
    assert _run(world, tmp_path)['status'] == 'ok'

    def broken(**kw):
        raise SupaError('supabase compute_rebuild_bids 400 bad_request')
    supa.compute_rebuild_bids = broken
    assert _run(world, tmp_path)['status'] == 'failed'


def test_main_link_group_from_targets(world, tmp_path):
    """63차: compute_targets의 link_idx(폴리곤 없는 메인 링크 묶음)가 엔진에 그대로 — 목록 링크만 그 바운더리 것."""
    _, supa, *_ = world
    supa.cities[0]['boundaries'].append({'bid': 'M-R1', 'kind': 'main', 'polygon': [], 'length_m': 100.0, 'link_idx': [0],
                                         'status_auto': None, 'start_auto': None, 'end_auto': None, 'manual_done': False,
                                         'manual_day': None, 'assignee': None})
    world[0].put([R, '계산용', 'rst', DDAY, '김', 'M-R1.txt.rst'], _rst_bytes((0, 2)))  # 115차: 묶음 이름 rst만 센다
    res = _run(world, tmp_path)
    assert res['status'] == 'ok', res
    rows = {r['bid']: r for rec in supa.records if rec['city'] == 1 for r in rec['rows']}
    assert rows['M-R1']['status'] == '완료' and rows['M-R1']['done_m'] == 100.0  # 김의 rst 링크 0 = 2


def test_stale_link_group_from_targets_not_recorded(world, tmp_path):
    """63차 리뷰: compute_targets link_stale = 옛 링크망 묶음 — 기록에 행이 없고 실행 경고에 남는다."""
    _, supa, *_ = world
    supa.cities[0]['boundaries'].append({'bid': 'M-R1', 'kind': 'main', 'polygon': [], 'length_m': 100.0, 'link_idx': [0], 'link_stale': True,
                                         'status_auto': None, 'start_auto': None, 'end_auto': None, 'manual_done': False,
                                         'manual_day': None, 'assignee': None})
    res = _run(world, tmp_path)
    assert res['status'] == 'ok', res
    assert not any(r['bid'] == 'M-R1' for rec in supa.records for r in rec['rows'])
    assert any('옛 링크 기준 메인도로 링크 묶음 1개' in w for w in res['warnings'])


def test_web_link_shp_synced_from_ksa(world, tmp_path):
    """100차 기준: 웹 링크 SHP(네트워크_링크/{도시}/LINK.*)는 KSA 도로망으로 만든 것 — 다르면 덮고, 같으면 다시 안 올린다."""
    drive = world[0]
    assert _run(world, tmp_path)['status'] == 'ok'
    web = [p for p in drive.uploads if '네트워크_링크' in p]
    assert len(web) == len(set(web)) and {p[-1] for p in web} == {'LINK.dbf', 'LINK.prj', 'LINK.shp', 'LINK.shx'}
    for city in {p[:-1] for p in web}:  # 도시마다 한 번 · KSA LINK.dbf 그대로
        assert drive.files[city + ('LINK.dbf',)] == drive.files[city + ('KSA', 'LINK.dbf')]
    assert len(world[1].web_links_synced) == len({p[:-1] for p in web})  # 덮은 도시마다 link_rev 올림(옛 묶음 → 옛 링크 기준)
    drive.uploads.clear()
    _run(world, tmp_path)
    assert not [p for p in drive.uploads if '네트워크_링크' in p]


def test_snapshot_day_after_record(world, tmp_path):
    """101차: 도시 기록 뒤 그 날 기준 바운더리 상태를 찍는다(조사자별 진행 현황 날짜별 누적)."""
    assert _run(world, tmp_path)['status'] == 'ok'
    snaps = world[1].snapshots
    assert snaps and len(snaps) == len(set(snaps)) and len({d for _, d in snaps}) == 1
    assert isinstance(world[1].snapshot_bids, list)  # 그 날 기록한 바운더리만(Codex 101 2차)


def test_upload_waiting_skips_notice_only_when_db_says_so():
    """12-17: 텔레그램 올리기가 기다리면 확인할 경고를 관리자에게 따로 안 보냄 — RPC 모르면(옛 DB) 예전처럼 보냄."""
    class S:
        def __init__(self, v): self.v = v
        def rpc(self, name, args):
            assert name == 'compute_upload_waiting' and args == {'p_day': '2026-12-17'}
            if isinstance(self.v, Exception): raise self.v
            return self.v
    assert cc._upload_waiting(S(True), '2026-12-17') is True
    assert cc._upload_waiting(S(False), '2026-12-17') is False
    assert cc._upload_waiting(S(RuntimeError('404')), '2026-12-17') is False
