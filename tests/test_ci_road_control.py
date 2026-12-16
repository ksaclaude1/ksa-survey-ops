"""90·91·96차 공사정보(네이버 납품 GeoJSON) — ci.road_control 규칙 + 병합 뒤 Drive ETC/공사정보/ 누적본(안) + 그날 새 건만 납품 파일."""
from __future__ import annotations

import json

from ci import etc_merge, road_control
from ci.road_control import END_OPEN, append, parse_type, same
from tests.fakes_ci import FakeDrive
from tests.test_ci_etc_merge import PW, ROOT, FakeEtcSupa, FakeRunner, etc

FOLDER = [ROOT, 'ETC', '공사정보']


def row(oid, info, when, code='I', x=None, rt='{AB}'):
    return dict(OBJECTID=oid, X=x or -6266874 - oid * 50, Y=-1007273, ETCCODE='', ETCINFO=info, EDITCODE=code,
                EDITDATE=when, EDITUSER='u', RUNTIME_ID=rt)


def test_parse_type_cleans_typing():
    assert parse_type('공사중/장기/도로폐쇄') == ('장기', '도로폐쇄')
    assert parse_type(' 공사중 / 임시 / 차로폐쇄 ') == ('임시', '차로폐쇄')
    assert parse_type('공사중／중기／도로폐쇄') == ('중기', '도로폐쇄')
    assert parse_type('공사중통불') is None and parse_type('공사중임시폐쇄') is None


def test_append_rules_no_dupes_ids_continue_and_reuse_guard():
    day1 = [
        row(1, '공사중/장기/도로폐쇄', '2026-11-11T09:00:01.0000000'),
        row(2, '공사중/장기/도로폐쇄', '2026-11-11T10:00:00.0000000', x=-6266874 - 50),  # 1과 같은 자리·유형 → 최신(2)만
        row(3, '공사중/임시/차로폐쇄', '2026-11-10T12:30:00.0000000'),  # 지난 임시도 넣는다(91차)
        row(4, '공사중/중기/도로폐쇄', '2026-11-11T12:31:00.0000000', code='D'),
        row(5, '바리케이트', '2026-11-11T12:30:00.0000000'),
        row(8, '공사중임시폐쇄', '2026-11-11T12:30:00.0000000'),  # 오타 → 경고
    ]
    feats, ledger = [], {}
    added, warns = append(feats, ledger, day1)
    P = {f['properties']['raw_id']: f['properties'] for f in feats}
    assert sorted(P) == [300001, 300002] and {k: e['raw_id'] for k, e in ledger.items()} == {'3': 300001, '2': 300002}
    assert ledger['2']['etcinfo'] == '공사중/장기/도로폐쇄'
    # 96차 규칙: 차로폐쇄 = 통제 0·바로 투입 1(임시도), 도로폐쇄 = 통제 1·link_mids 없으면 TMT 확인 0, 시각은 초 없이
    assert (P[300001]['restriction'], P[300001]['checked_ticket'], P[300001]['end_time_expect']) == (0, 1, '2026-11-10 23:59')
    assert P[300001]['start_time_expect'] == '2026-11-10 12:30'
    assert (P[300002]['restriction'], P[300002]['checked_ticket'], P[300002]['end_time_expect']) == (1, 0, END_OPEN) == (1, 0, '2199-12-31 23:59')
    assert P[300002]['start_time_expect'] == '2026-11-11 10:00' and P[300002]['link_mids'] == []
    lon, lat = feats[0]['geometry']['coordinates']
    assert 46 < lon < 47.5 and 24 < lat < 25.5 and feats[0]['properties']['point'] == f'POINT({lon} {lat})'
    assert any('공사중임시폐쇄' in w for w in warns) and any('중복 정제' in w for w in warns)
    before = json.dumps(feats)

    # 다음 날: 고친 건(다른 세션·옮김·유형 변경 — 같은 OBJECTID) = 같은 건, 새 건만 이어서, 같은 내용 다른 번호는 중복
    day2 = [dict(r) for r in day1]
    day2[1] = dict(day2[1], ETCINFO='공사중/중기/차로폐쇄', X=-6266874 - 50 - 150, EDITCODE='U',
                   RUNTIME_ID='{EDITOR}', EDITDATE='2026-11-12 07:00:00')
    day2 += [row(6, '공사중/장기/차로폐쇄', '2026-11-12 08:00:00'),
             dict(row(7, '공사중/장기/도로폐쇄', '2026-11-12 09:00:00', x=-6266874 - 50), RUNTIME_ID='{CD}')]
    added, warns = append(feats, ledger, day2)
    assert json.dumps(feats[:2]) == before  # 이미 나간 건은 한 글자도 안 바뀐다
    assert [f['properties']['raw_id'] for f in feats] == [300001, 300002, 300003]
    assert any('중복이라 안 넣음: OBJECTID=7' in w for w in warns)
    assert len({same(f['properties']) for f in feats}) == len(feats)
    assert append(feats, ledger, day2)[0] == []  # 같은 DB를 또 돌려도 늘지 않는다

    # 158차 번호 겹침: 장부의 OBJECTID 6이 3 km 떨어진 다른 공사로 → 건너뛰지 않고 새 건(장부 키 '6~300004')
    day3 = [dict(r) for r in day2]
    day3[-2] = dict(day3[-2], X=-6266874 + 3000)
    added, warns = append(feats, ledger, day3, '20261127')
    assert [f['properties']['raw_id'] for f in added] == [300004] and len(feats) == 4
    assert ledger['6~300004'] == {'raw_id': 300004, 'etcinfo': '공사중/장기/차로폐쇄', 'day': '20261127', 'pub': False}
    assert any('번호 겹침' in w and 'OBJECTID=6' in w for w in warns)
    assert append(feats, ledger, day3)[0] == []  # 또 돌려도 늘지 않는다(그 자리 근처 = 같은 건)
    assert not any('병합본에 OBJECTID=6' in w for w in append(feats, ledger, day3)[1])  # 겹침 키도 OBJECTID 6으로 본다
    # 예전 자리의 원래 공사가 병합 도구에서 새 번호(9)를 받아 나타나면 = 같은 좌표·같은 내용 → 중복(두 번 안 넣음)
    day4 = day3 + [dict(day2[-2], OBJECTID=9)]
    added, warns = append(feats, ledger, day4)
    assert added == [] and any('중복이라 안 넣음: OBJECTID=9' in w for w in warns)


def test_rules_96_all_six_types():
    """96차 NEW 표(공사중데이터 가공 규칙_261112.xlsx) 6줄 그대로."""
    want = {  # (restriction, checked_ticket, 끝 시각)
        ('임시', '도로폐쇄'): (1, 0, '2026-11-12 23:59'), ('임시', '차로폐쇄'): (0, 1, '2026-11-12 23:59'),
        ('중기', '도로폐쇄'): (1, 0, END_OPEN), ('중기', '차로폐쇄'): (0, 1, END_OPEN),
        ('장기', '도로폐쇄'): (1, 0, END_OPEN), ('장기', '차로폐쇄'): (0, 1, END_OPEN),
    }
    for i, (t, exp) in enumerate(want.items()):
        f, ledger = [], {}
        append(f, ledger, [row(i + 1, f'공사중/{t[0]}/{t[1]}', '2026-11-12 08:05:59')])
        p = f[0]['properties']
        assert (p['restriction'], p['checked_ticket'], p['end_time_expect']) == exp, t
        assert p['start_time_expect'] == '2026-11-12 08:05'


def test_old_rule_feature_still_counts_as_duplicate():
    """96차 전 규칙(임시 통제 0·초 있음)으로 누적본에 들어간 건과 같은 자리·같은 종류면 새 번호로 또 넣지 않는다."""
    feats, ledger = [], {}
    append(feats, ledger, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00')])
    feats[0]['properties'].update(end_time_expect='2199-12-31 23:59:00', start_time_expect='2026-11-11 09:00:00', checked_ticket=1)
    added, warns = append(feats, ledger, [row(2, '공사중/장기/도로폐쇄', '2026-11-12 09:00:00', x=-6266874 - 50)])
    assert added == [] and any('중복이라 안 넣음: OBJECTID=2' in w for w in warns)


def test_day_feats_and_master_source():
    feats, ledger = [], {}
    append(feats, ledger, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00')], day='20261111')
    append(feats, ledger, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00'), row(2, '공사중/중기/차로폐쇄', '2026-11-12 09:00:00')],
           day='20261112')
    assert [f['properties']['raw_id'] for f in road_control.day_feats(feats, ledger, '20261112')] == [300002]
    assert [f['properties']['raw_id'] for f in road_control.day_feats(feats, ledger, '20261111')] == [300001]
    assert road_control.master_source([]) is None
    old = ['road_control_ids.json', 'N1_road_control_v20261113_all.geojson', 'N1_road_control_v20261112_all.geojson']
    assert road_control.master_source(old) == 'N1_road_control_v20261112_all.geojson'  # 96차 전 누적 파일에서 넘겨받는다
    assert road_control.master_source([*old, road_control.MASTER_NAME]) == road_control.MASTER_NAME
    # 96차: D(삭제)는 안 본다 — 다음 날 D가 와도 누적본·그날 파일 그대로, 91차 장부(정수)도 읽는다
    added, _ = append(feats, ledger, [dict(row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00'), EDITCODE='D')], day='20261113')
    assert added == [] and [f['properties']['raw_id'] for f in road_control.day_feats(feats, ledger, '20261111')] == [300001]
    old = {'1': 300001}
    append([], old, [])
    assert old == {'1': {'raw_id': 300001}}


def test_missing_master_feature_is_restored_with_same_id():
    """Codex 리뷰: 장부만 올라가고 누적본 올리기가 실패했으면, 다음 실행이 같은 번호로 되살리고 그날 파일도 다시 올리게 한다."""
    feats, ledger = [], {}
    append(feats, ledger, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00')], day='20261111')
    ledger['1']['pub'] = True
    lost = []  # 누적본 없이 장부만 남은 상태
    added, warns = append(lost, ledger, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00'), row(2, '공사중/중기/차로폐쇄', '2026-11-12 09:00:00')],
                          day='20261112')
    assert [f['properties']['raw_id'] for f in lost] == [300001, 300002] and [f['properties']['raw_id'] for f in added] == [300002]
    assert ledger['1']['pub'] is False and road_control.pending_days(ledger) == ['20261111', '20261112']
    assert any('같은 번호로 되살림' in w for w in warns)


def _run(tmp_path, drive, rows, day):
    import pytest
    mp = pytest.MonkeyPatch()
    mp.setattr(etc_merge, 'riyadh_today', lambda: day)
    mp.setattr(etc_merge, 'read_etcinfo', lambda db, pw, tmp: rows)
    try:
        etc(drive, day.replace('-', ''), '가', day.encode())
        return etc_merge.run_all(day, False, drive, FakeEtcSupa(), FakeRunner(), str(tmp_path / 'w'), PW)
    finally:
        mp.undo()


def test_merge_writes_master_and_daily_delivery(tmp_path):
    """96차: 누적본(road_control_master.geojson, 안에서만)에 새 건을 붙이고, 납품 파일 N1_road_control_{그날}(121차)은 그날 새 건만."""
    drive = FakeDrive()
    assert etc_merge.road_control_dir() == FOLDER
    drive.put([*FOLDER, road_control.IDS_NAME], json.dumps({'OLDRT|9': 300009}))  # 90차 장부 → OBJECTID 키로
    [r] = _run(tmp_path, drive, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00')], '2026-11-11')
    assert r['status'] == '완료'
    d1 = (*FOLDER, 'N1_road_control_20261111.geojson')
    assert [f['properties']['raw_id'] for f in json.loads(drive.files[d1].decode())['features']] == [300010]
    rows2 = [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00', rt='{X}'), row(2, '공사중/중기/차로폐쇄', '2026-11-12 09:00:00')]
    _run(tmp_path, drive, rows2, '2026-11-12')
    d2 = (*FOLDER, 'N1_road_control_20261112.geojson')
    assert [f['properties']['raw_id'] for f in json.loads(drive.files[d2].decode())['features']] == [300011]  # 그날 새 건만
    assert [f['properties']['raw_id'] for f in json.loads(drive.files[d1].decode())['features']] == [300010]  # 지난 날 파일 그대로
    master = json.loads(drive.files[(*FOLDER, road_control.MASTER_NAME)].decode())
    assert [f['properties']['raw_id'] for f in master['features']] == [300010, 300011]
    led = json.loads(drive.files[(*FOLDER, road_control.IDS_NAME)].decode())
    assert {k: (e['raw_id'], e.get('day'), e.get('pub')) for k, e in led.items()} == {
        '9': (300009, None, None), '1': (300010, '20261111', True), '2': (300011, '20261112', True)}
    _run(tmp_path, drive, rows2, '2026-11-12')  # 같은 날 다시 병합해도 그날 건 그대로
    assert [f['properties']['raw_id'] for f in json.loads(drive.files[d2].decode())['features']] == [300011]
    raw = drive.files[d2]
    assert raw[:1] == b'{' and 'إنشاء'.encode() in raw  # UTF-8, BOM 없음, 아랍어 원문
    import io
    import zipfile
    z = zipfile.ZipFile(io.BytesIO(drive.files[(*FOLDER, 'N1_road_control_20261112.zip')]))
    assert sorted(z.namelist()) == sorted(['N1_road_control_20261112/N1_road_control_20261112.geojson',  # 160차: geojson도 폴더에
                                           *(f'N1_road_control_20261112_SHP/N1_road_control_20261112{e}' for e in ('.shp', '.shx', '.dbf', '.prj', '.cpg'))])
    assert z.read('N1_road_control_20261112/N1_road_control_20261112.geojson') == raw
    dbf = z.read('N1_road_control_20261112_SHP/N1_road_control_20261112.dbf')
    assert b'etcinfo' in dbf and '공사중/중기/차로폐쇄'.encode() in dbf and b'2199-12-31 23:59' in dbf
    assert b'WGS_1984' in z.read('N1_road_control_20261112_SHP/N1_road_control_20261112.prj')


def test_merge_takes_over_91_cumulative_file(tmp_path):
    """96차 전 누적 파일(N1_road_control_v20261111_all.geojson)이 있으면 그걸 누적본으로 넘겨받는다 — 번호·중복 판정이 이어진다."""
    drive = FakeDrive()
    feats, ledger = [], {}
    append(feats, ledger, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00')])
    drive.put([*FOLDER, 'N1_road_control_v20261111_all.geojson'], json.dumps({'type': 'FeatureCollection', 'features': feats}))
    drive.put([*FOLDER, road_control.IDS_NAME], json.dumps(ledger))
    _run(tmp_path, drive, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00'), row(2, '공사중/임시/도로폐쇄', '2026-11-12 09:00:00')],
         '2026-11-12')
    d2 = json.loads(drive.files[(*FOLDER, 'N1_road_control_20261112.geojson')].decode())['features']
    assert [(f['properties']['raw_id'], f['properties']['restriction']) for f in d2] == [(300002, 1)]
    master = json.loads(drive.files[(*FOLDER, road_control.MASTER_NAME)].decode())
    assert [f['properties']['raw_id'] for f in master['features']] == [300001, 300002]


def _day(drive, d):
    return [f['properties']['raw_id'] for f in json.loads(drive.files[(*FOLDER, f'N1_road_control_{d}.geojson')].decode())['features']]


def test_91_cumulative_file_not_overwritten_on_remerge(tmp_path):
    """Codex 리뷰 2: 91차 누적 파일(v20261111, 장부에 day 없음)의 날을 다시 병합해도 그 파일이 비지 않는다."""
    drive = FakeDrive()
    feats, ledger = [], {}
    append(feats, ledger, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00'), row(2, '공사중/중기/차로폐쇄', '2026-11-11 09:01:00')])
    drive.put([*FOLDER, 'N1_road_control_v20261111_all.geojson'], json.dumps({'type': 'FeatureCollection', 'features': feats}))
    drive.put([*FOLDER, road_control.IDS_NAME], json.dumps(ledger))
    _run(tmp_path, drive, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00'), row(2, '공사중/중기/차로폐쇄', '2026-11-11 09:01:00'),
                           row(3, '공사중/임시/도로폐쇄', '2026-11-11 10:00:00')], '2026-11-11')
    assert _day(drive, '20261111') == [300001, 300002, 300003]


def test_failed_delivery_upload_is_retried_next_run(tmp_path):
    """Codex 리뷰 3: 장부 저장 뒤 그날 파일 올리기가 실패하면, 다음 실행이 그날 파일을 다시 올린다(pub False)."""
    drive = FakeDrive()
    real = drive.upload

    def flaky(folder, name, path):
        if name.startswith('N1_road_control_20261111'):
            raise RuntimeError('upload failed')
        return real(folder, name, path)
    drive.upload = flaky
    _run(tmp_path, drive, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00')], '2026-11-11')
    assert not any(k[-1].startswith('N1_road_control_20261111') for k in drive.files)
    assert road_control.pending_days(json.loads(drive.files[(*FOLDER, road_control.IDS_NAME)].decode())) == ['20261111']
    drive.upload = real
    _run(tmp_path, drive, [row(1, '공사중/장기/도로폐쇄', '2026-11-11 09:00:00'), row(2, '공사중/중기/차로폐쇄', '2026-11-12 09:00:00')],
         '2026-11-12')
    assert _day(drive, '20261111') == [300001] and _day(drive, '20261112') == [300002]
    assert road_control.pending_days(json.loads(drive.files[(*FOLDER, road_control.IDS_NAME)].decode())) == []
    assert (*FOLDER, 'N1_road_control_20261111.zip') in drive.files


def test_road_control_failure_keeps_merge_done(tmp_path, monkeypatch, caplog):
    def boom(db, pw, tmp):
        raise RuntimeError(f'odbc Pwd={pw}')
    monkeypatch.setattr(etc_merge, 'riyadh_today', lambda: '2026-11-11')
    monkeypatch.setattr(etc_merge, 'read_etcinfo', boom)
    drive, supa = FakeDrive(), FakeEtcSupa()
    etc(drive, '20261111', '가', b'A')
    [r] = etc_merge.run_all('2026-11-11', False, drive, supa, FakeRunner(), str(tmp_path / 'w'), PW)
    assert r['status'] == '완료' and '공사정보 실패' in caplog.text and PW not in caplog.text
    assert not any(k[-1].endswith('.geojson') for k in drive.files)


def test_paths_match_edge():
    import os
    here = os.path.dirname(__file__)
    with open(os.path.join(here, '..', 'supabase', 'functions', 'upload-session', 'paths.ts'), encoding='utf-8') as f:
        ts = f.read()
    assert f"return [ROOT, 'ETC', '{road_control.ROAD_DIR}'];" in ts
    assert r'ROAD_CONTROL_RE = /^N1_road_control_v\d{8}_all\.geojson$/;' in ts
    assert road_control.MASTER_RE.pattern == r'^N1_road_control_v\d{8}_all\.geojson$'


