"""34차 ci/digging.py — SDI 굴착 통제정보: 거르기·갱신 없음·도시별 자르기·SHP zip·PAR 가리기·Drive 자리. 진짜 OCI/Drive/Supabase 안 씀."""
from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import os
import urllib.error
import zipfile

import pytest

gpd = pytest.importorskip('geopandas')
from shapely.geometry import LineString, MultiLineString  # noqa: E402

from ci import digging  # noqa: E402
from ci.compute import SystemFolders  # noqa: E402
from tests.fakes_ci import FakeDrive  # noqa: E402

TOKEN = 'SECRETTOKEN_abc-123xyz'
PAR = f'https://ns1.objectstorage.me-jeddah-1.oci.customer-oci.com/p/{TOKEN}/n/ns1/b/prod_partner_common/o/'
DAY = '2026-11-07'
DDAY = '20261107'
ARABIC = 'شركة الحفر المحدودة'

# 39차: 도시는 아마나(ammana 칸)로 나눈다. A·B·D = 관리자가 고른 아마나, C = 고른 것 없음·이름 낱말 없음(→ '없음' + 이유),
# D = 원본엔 있지만 진행 중 공사가 없는 아마나(→ '없음').
AM_A, AM_B, AM_D, AM_X = 'أمانة محافظة جدة', 'أمانة منطقة المدينة المنورة', 'أمانة منطقة تبوك', 'أمانة المنطقة الشرقية'
STARTED = 'بدأ الحفر'
CITIES = [
    {'id': 1, 'name': 'A시', 'ammana': AM_A},
    {'id': 2, 'name': 'B/시', 'ammana': AM_B},
    {'id': 3, 'name': 'C시', 'ammana': None},
    {'id': 4, 'name': 'D시', 'ammana': AM_D},
]


def line(x, y):
    return MultiLineString([[(x, y), (x + 0.01, y + 0.01)]])


def feature(rid, x, y, status=2, issue='2026-11-01', dur=6, close='إغلاق جزئي', prog=STARTED, ammana=AM_A, **extra):
    return {'request_id': rid, 'lic_status_code': status, 'issue_date': issue, 'digging_duration': dur, 'status': prog,
            'street_close_type': close, 'ammana': ammana, 'executor_name': ARABIC, 'request_kind_description': '설명', 'request_kind_descr_x': 'x', **extra,
            'geometry': line(x, y)}


def write_gpkg(path, feats):
    gdf = gpd.GeoDataFrame(feats, geometry='geometry', crs=4326)
    gdf.to_file(path, driver='GPKG', engine='pyogrio')
    with open(path, 'rb') as f:
        return f.read()


class Oci:
    """가짜 OCI urlopen — rel → 바이트 | HTTP 상태(int). 요청한 rel을 남긴다."""

    def __init__(self, files):
        self.files, self.asked = files, []

    def __call__(self, req, timeout):
        assert req.full_url.startswith(PAR)
        rel = req.full_url[len(PAR):]
        self.asked.append(rel)
        v = self.files.get(rel, 404)
        if isinstance(v, int):
            raise urllib.error.HTTPError(req.full_url, v, 'err', {}, io.BytesIO(b''))
        return io.BytesIO(v)


class Supa:
    """control_info_* RPC 메모리 흉내(20261107000100 계약 — 같은 검사는 TS PGlite 테스트가 진짜 SQL로)."""

    def __init__(self, cities=CITIES, par=PAR):
        self.cities, self.par = cities, par
        self.runs: dict[str, dict] = {}
        self.rows: dict[tuple, dict] = {}
        self.calls: list[tuple] = []
        self.ammana: list[dict] = []

    def rpc(self, name, params):
        self.calls.append((name, json.dumps(params, ensure_ascii=False)))
        return getattr(self, name)(**params)

    def control_info_par(self):
        return self.par

    def control_info_run_start(self, p_day):
        self.runs[p_day] = {'status': '받는 중'}

    def control_info_cities(self):
        return self.cities

    def control_info_last(self):
        done = [d for d, r in sorted(self.runs.items()) if r['status'] == '완료']
        r = self.runs[done[-1]] if done else {}
        return {'release': r.get('release'), 'md5': r.get('md5')}

    def control_info_record(self, p_day, p_status, p_error, p_release, p_md5, p_total, p_kept, p_cities):
        assert p_status in ('완료', '실패')
        self.runs[p_day] = {'status': p_status, 'error': p_error, 'release': p_release, 'md5': p_md5, 'total': p_total,
                            'kept': p_kept}
        for c in p_cities:
            assert c['status'] in ('완료', '실패', '없음')
            assert c['status'] != '완료' or c.get('file_id')
            old = self.rows.get((p_day, c['city_id']))
            if old and old['status'] in ('완료', '없음') and c['status'] not in ('완료', '없음'):
                continue  # 리뷰 I1 — SQL control_info_record와 같은 가드
            self.rows[(p_day, c['city_id'])] = c
        return len(p_cities)

    def control_info_ammana_record(self, p_day, p_values):
        self.ammana = p_values
        return len(p_values)

    def control_info_today(self, p_day):
        r = self.runs.get(p_day)
        return {'status': r['status'] if r else None,
                'cities': sorted(c for (d, c), x in self.rows.items() if d == p_day and x['status'] in ('완료', '없음'))}

    def control_info_abort(self, p_day, p_error):
        n = 0
        for d, r in self.runs.items():
            if r['status'] in ('대기', '받는 중') and d == p_day:  # 리뷰 m6: 그 날(오늘) 것만
                r.update(status='실패', error=p_error)
                n += 1
        return n


def world(tmp_path, feats=None, manifest=None, release='2026-11-07T02:00:00Z'):
    feats = feats if feats is not None else [
        feature('R1', 46.05, 24.05),                              # A, 11-07 끝 = 기준일 당일 → 남음
        feature('R2', 46.02, 24.02, dur=5),                       # A, 11-06 끝 → 빠짐
        feature('R3', 46.03, 24.03, status=1, dur=99, ammana=AM_D),  # D, 상태 1 → 빠짐(D는 원본엔 있지만 0건)
        feature('R4', 30.0, 30.0, dur=30, ammana=f' {AM_A} '),    # A(끝 공백), 자리는 멀어도 아마나로 → 남음
        feature('R5', 40.05, 21.05, dur=30, ammana=AM_B),         # B
        feature('R6', 50.0, 25.0, dur=30, ammana=AM_X),           # 어느 도시도 고르지 않은 아마나
    ]
    data = write_gpkg(str(tmp_path / 'src.gpkg'), feats)
    md5 = hashlib.md5(data).hexdigest()
    m = manifest if manifest is not None else {'files': [{'path': 'current/sdi_balady_digging_request.gpkg', 'md5': md5, 'count': len(feats)},
                                                         {'path': 'changelog/x.json', 'md5': '0' * 32}]}
    files = {digging.MANIFEST: json.dumps(m).encode(), digging.GPKG: data}
    if release:
        files[digging.RELEASE] = json.dumps({'completed_at': release}).encode()
    return Oci(files), Supa(), SystemFolders(FakeDrive())


def run(tmp_path, oci, supa, drive, day=DAY):
    return digging.run(day, supa, drive, str(tmp_path / 'work'), opener=oci)


def zip_path(drive, city, dday=DDAY):
    return (digging.ROOT, '시스템', '통제정보', dday, f'{city}_통제구간_{dday}.zip')


def test_slow_download_fails_after_deadline_not_hang(tmp_path):
    """12-07: 조금씩 오는 응답에 45분 멈춤 — 전체 시간 상한을 넘으면 '실패'로 끝나 다음 cron이 다시 받는다."""
    oci, supa, drive = world(tmp_path)
    oci.files[digging.GPKG] = bytes(5 << 20)  # 1MB 조각 다섯 개
    t = [0.0]

    class Trickle(io.BytesIO):
        def read(self, n=-1):
            t[0] += 200  # 조각마다 200초 — 소켓 TIMEOUT(120초)엔 안 걸리는 느림
            return super().read(n)

    def slow(req, timeout):
        return Trickle(oci(req, timeout).getvalue())

    p = str(tmp_path / 'x.gpkg')
    with pytest.raises(digging.DiggingError, match='분을 넘었습니다'):
        digging.fetch(PAR, digging.GPKG, dest=p, opener=slow, clock=lambda: t[0])
    assert not os.path.exists(p)
    t[0] = 0.0
    assert digging.fetch(PAR, digging.MANIFEST, opener=slow, clock=lambda: t[0]) == oci.files[digging.MANIFEST]  # 빠른 것은 그대로


def test_filter_rule_edges():
    gdf = gpd.GeoDataFrame([
        feature('keep_today', 0, 0, issue='2026-11-01', dur=6),         # 11-07 = 기준일 → 남음
        feature('drop_yesterday', 0, 0, issue='2026-11-01', dur=5),     # 11-06 → 빠짐
        feature('keep_str_status', 0, 0, status='2', issue='2026-11-07T10:30:00', dur=0),  # 시각은 날짜로, '2' 글자도 2
        feature('drop_status', 0, 0, status=3, dur=100),
        feature('drop_no_issue', 0, 0, issue=None, dur=100),
        feature('drop_no_dur', 0, 0, dur=None),
        feature('drop_bad_issue', 0, 0, issue='모름', dur=100),
    ], geometry='geometry', crs=4326)
    got = digging.active(gdf, DAY)
    assert list(got['request_id']) == ['keep_today', 'keep_str_status']


def test_filter_missing_columns_fails_clearly(tmp_path):
    feats = [{k: v for k, v in feature('R1', 46.05, 24.05).items() if k != 'digging_duration'}]
    oci, supa, drive = world(tmp_path, feats)
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and '필요한 칸이 없습니다: digging_duration' in r['error']
    assert supa.runs[DAY]['status'] == '실패' and not drive._drive.uploads
    with pytest.raises(digging.DiggingError, match='issue_date, digging_duration'):
        digging.check_columns(['lic_status_code'])


def test_split_by_ammana_zip_and_counts(tmp_path):
    oci, supa, drive = world(tmp_path)
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '완료' and r['error'] is None
    assert (r['total'], r['kept']) == (6, 4)  # R1·R4·R5·R6
    rows = {c['city_id']: c for c in r['cities']}
    assert set(rows) == {1, 2, 3, 4}  # 39차: 바운더리 없이 도시 전부
    assert (rows[3]['status'], rows[3]['count'], rows[3]['error']) == ('없음', 0, digging.NO_AMMANA)  # 고를 아마나 없음
    assert (rows[1]['status'], rows[1]['count']) == ('완료', 2)
    assert (rows[2]['status'], rows[2]['count'], rows[2]['file_name']) == ('완료', 1, f'B_시_통제구간_{DDAY}.zip')  # 파일 이름에 못 쓰는 글자
    assert (rows[4]['status'], rows[4]['count'], rows[4].get('error')) == ('없음', 0, None)
    assert rows[1]['file_id'] == '/'.join(zip_path(drive, 'A시'))
    assert rows[1]['size'] == len(drive._drive.files[zip_path(drive, 'A시')])
    assert supa.runs[DAY] == {'status': '완료', 'error': None, 'release': '2026-11-07T02:00:00Z',
                              'md5': supa.runs[DAY]['md5'], 'total': 6, 'kept': 4}
    assert oci.asked == [digging.MANIFEST, digging.RELEASE, digging.GPKG]


def test_zip_contents_fields_csv_and_arabic_roundtrip(tmp_path):
    oci, supa, drive = world(tmp_path)
    run(tmp_path, oci, supa, drive)
    data = drive._drive.files[zip_path(drive, 'A시')]
    p = tmp_path / 'a.zip'
    p.write_bytes(data)
    base = f'A시_통제구간_{DDAY}'
    with zipfile.ZipFile(p) as zf:
        assert sorted(zf.namelist()) == sorted([base + e for e in digging.SHP_EXT] + ['fields.csv'])
        assert zf.read(base + '.cpg').decode().strip().upper() in ('UTF-8', 'UTF8')
        rows = list(csv.reader(io.StringIO(zf.read('fields.csv').decode('utf-8-sig'))))
    assert rows[0] == ['shp_field', 'original_name']
    mapping = dict(rows[1:])
    assert mapping['request_id'] == 'request_id' and mapping['issue_date'] == 'issue_date'
    assert mapping['request_ki'] == 'request_kind_description' and mapping['request__2'] == 'request_kind_descr_x'
    assert all(len(k) <= 10 for k in mapping)
    got = gpd.read_file(f'zip://{p}!{base}.shp', engine='pyogrio')
    assert sorted(got['request_id']) == ['R1', 'R4']
    assert set(got['executor_n']) == {ARABIC}  # 아랍어 값 그대로
    assert got.crs.to_epsg() == 4326


def test_unchanged_source_refilters_every_day(tmp_path, caplog):
    """리뷰 I2: 원본이 그대로여도 날마다 다시 받아 그날 기준일로 다시 거른다(끝난 공사가 남지 않게). md5는 대조·로그용."""
    caplog.set_level(logging.INFO)
    oci, supa, drive = world(tmp_path)
    r6 = run(tmp_path, oci, supa, drive, day='2026-11-06')
    assert {c['city_id']: c.get('count') for c in r6['cities']}[1] == 3  # R1·R2(11-06 끝)·R4
    oci.asked.clear()
    r7 = run(tmp_path, oci, supa, drive)
    assert r7['status'] == '완료'
    assert digging.GPKG in oci.asked  # 다시 받았다
    assert {c['city_id']: c.get('count') for c in r7['cities']}[1] == 2  # R2는 11-06에 끝나 빠짐
    assert zip_path(drive, 'A시', '20261106') in drive._drive.files and zip_path(drive, 'A시') in drive._drive.files
    assert '원본 갱신 없음(필터만 다시)' in caplog.text


def test_if_not_done_skips_only_when_today_complete(tmp_path):
    """리뷰 m8: 두 번째 cron(09:30)은 오늘이 이미 '완료'(모든 도시 결과 있음)면 건너뛴다 — 아니면 다시 돈다."""
    oci, supa, drive = world(tmp_path)
    good = oci.files[digging.GPKG]
    oci.files[digging.GPKG] = 500  # 06:30 실패(반출 중 등)
    assert run(tmp_path, oci, supa, drive)['status'] == '실패'
    oci.files[digging.GPKG] = good
    w = str(tmp_path / 'w')
    assert digging.run(DAY, supa, drive, w, opener=oci, if_not_done=True)['status'] == '완료'  # 09:30 복구
    oci.asked.clear()
    r = digging.run(DAY, supa, drive, w, opener=oci, if_not_done=True)
    assert r['status'] == '건너뜀' and oci.asked == [] and supa.runs[DAY]['status'] == '완료'
    supa.cities = [*CITIES, {'id': 5, 'name': 'E시', 'ammana': AM_B}]  # 결과 없는 새 도시 → 다시
    assert digging.run(DAY, supa, drive, w, opener=oci, if_not_done=True)['status'] == '완료'


def test_b142_done_with_yesterdays_release_runs_again(tmp_path):
    """142차: 05:07 cron이 반출(05:00) 전에 돌아 어제 원본으로 '완료' → 다음 cron은 건너뛰지 않고 다시, 오늘 반출이면 그다음은 건너뜀."""
    oci, supa, drive = world(tmp_path, release='2026-11-06T02:00:00Z')  # 어제 05:00 반출
    w = str(tmp_path / 'w')
    assert digging.run(DAY, supa, drive, w, opener=oci, if_not_done=True)['status'] == '완료'
    oci.files[digging.RELEASE] = json.dumps({'completed_at': '2026-11-07T02:03:00Z'}).encode()  # 오늘 반출됨
    oci.asked.clear()
    assert digging.run(DAY, supa, drive, w, opener=oci, if_not_done=True)['status'] == '완료' and digging.GPKG in oci.asked
    oci.asked.clear()
    assert digging.run(DAY, supa, drive, w, opener=oci, if_not_done=True)['status'] == '건너뜀' and oci.asked == []
    assert digging.release_day('2026-11-06T21:30:00Z') == '2026-11-07' and digging.release_day(None) is None


def test_same_day_rerun_failure_keeps_done_rows(tmp_path):
    """리뷰 I1: 같은 날 다시 돌려 도시가 실패해도 그날 '완료' 행(파일)은 그대로 — 기록 계약(SQL 가드는 TS 테스트가 진짜 SQL로)."""
    oci, supa, drive = world(tmp_path)
    run(tmp_path, oci, supa, drive)
    before = dict(supa.rows[(DAY, 1)])

    def boom(*a):
        raise RuntimeError('drive down')

    real = drive._drive.upload
    drive._drive.upload = boom
    r = run(tmp_path, oci, supa, drive)
    drive._drive.upload = real
    assert r['status'] == '실패' and {c['city_id']: c['status'] for c in r['cities']}[1] == '실패'
    assert supa.rows[(DAY, 1)] == before  # 내려가지 않음


def test_accumulates_day_folders_never_trashes(tmp_path):
    """사용자 2026-11-07 "통제정보는 지우지 말고 쌓아줘" — 날마다 폴더가 쌓이고 지난 것은 그대로."""
    oci, supa, drive = world(tmp_path)
    for i, day in enumerate(['2026-10-01', '2026-10-20', DAY]):
        oci.files[digging.RELEASE] = json.dumps({'completed_at': f'r{i}'}).encode()  # 매번 새 원본
        assert run(tmp_path, oci, supa, drive, day=day)['status'] == '완료'
    for dday in ('20261001', '20261020', DDAY):
        assert zip_path(drive, 'A시', dday) in drive._drive.files
    assert not hasattr(drive._drive, 'trashed')


def test_drive_path_follows_system_folder_rules(tmp_path):
    """14차 규칙: 시스템이 없으면 만들고 그 밑 통제정보/{YYYYMMDD}/. 조사DB·ETC처럼 ROOT 바로 밑에 만들지 않는다."""
    oci, supa, drive = world(tmp_path)
    run(tmp_path, oci, supa, drive)
    paths = set(drive._drive.files)
    assert zip_path(drive, 'A시') in paths
    assert not any(p[:2] == (digging.ROOT, '통제정보') for p in paths)


def test_par_expired_and_missing(tmp_path):
    oci, supa, drive = world(tmp_path)
    for code in (401, 403):
        oci.files[digging.MANIFEST] = code
        r = run(tmp_path, oci, supa, drive)
        assert (r['status'], r['error']) == ('실패', 'PAR 만료')
    oci.files[digging.MANIFEST] = 404  # 리뷰 m7: 404는 경로 문제일 수도 — 따로 알린다
    assert run(tmp_path, oci, supa, drive)['error'].startswith('원본 경로를 찾지 못했습니다')
    supa.par = None
    assert run(tmp_path, oci, supa, drive)['error'] == digging.NO_PAR
    supa.par = PAR.replace('prod_partner_common', 'stg_partner_common')
    assert run(tmp_path, oci, supa, drive)['error'] == digging.BAD_PAR
    assert supa.runs[DAY]['status'] == '실패'


def test_md5_mismatch_fails_without_upload(tmp_path):
    oci, supa, drive = world(tmp_path)
    m = json.loads(oci.files[digging.MANIFEST])
    m['files'][0]['md5'] = 'f' * 32
    oci.files[digging.MANIFEST] = json.dumps(m).encode()
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and 'md5' in r['error'] and not drive._drive.uploads


def test_par_never_logged(tmp_path, caplog, capsys, monkeypatch):
    monkeypatch.delenv('GITHUB_ACTIONS', raising=False)  # 147차: CI 러너에선 ::add-mask::(가리라는 지시) 줄이 찍힌다 — 그건 아래 테스트가 본다
    caplog.set_level(logging.DEBUG)
    oci, supa, drive = world(tmp_path)
    oci.files[digging.GPKG] = 500
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and r['error'] == f'OCI {digging.GPKG} 500'
    run(tmp_path, *world(tmp_path)[:1], supa, drive)  # 성공 실행의 로그도
    everything = caplog.text + capsys.readouterr().out + json.dumps(supa.calls, ensure_ascii=False) + json.dumps(r, ensure_ascii=False)
    assert TOKEN not in everything and 'customer-oci.com' not in everything
    # 예외 글에 PAR가 섞여도 가린다
    assert digging.mask(f'boom {PAR} {TOKEN}', PAR) == 'boom *** ***'


def test_par_masked_in_actions(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv('GITHUB_ACTIONS', 'true')
    oci, supa, drive = world(tmp_path)
    run(tmp_path, oci, supa, drive)
    out = capsys.readouterr().out
    assert out.splitlines()[:2] == [f'::add-mask::{PAR}', f'::add-mask::{TOKEN}']  # GitHub가 로그에서 가린다


def test_manifest_md5_shapes():
    h1, h2 = 'a' * 32, 'b' * 32
    assert digging.manifest_md5({'md5': h1}) == (h1, False)
    assert digging.manifest_md5({'gpkg': {'md5': h1}, 'changelog': {'md5': h2}}) == (h1, True)
    assert digging.manifest_md5({'files': [{'name': 'a.gpkg', 'md5': h1.upper()}, {'name': 'c.json', 'md5': h2}]}) == (h1, True)
    assert digging.manifest_md5({'x': {'md5': h1}, 'y': {'md5': h2}}) == (None, False)
    key, sure = digging.source_key({'count': 3})
    assert key.startswith('manifest:') and not sure


def test_shp_names_unique_ascii():
    assert digging.shp_names(['request_id', 'اسم', 'abcdefghijXX', 'abcdefghijYY', 'ABCDEFGHIJ']) == \
        ['request_id', 'F02', 'abcdefghij', 'abcdefgh_2', 'ABCDEFGH_3']


def test_main_abort_and_env(monkeypatch, capsys):
    supa = Supa()
    supa.runs = {'2026-11-06': {'status': '받는 중'}, '2026-11-05': {'status': '완료'}, '2026-11-04': {'status': '대기'}}
    monkeypatch.setattr(digging, 'riyadh_today', lambda: '2026-11-06')
    monkeypatch.setattr(digging, 'make_supa', lambda url, key: supa)
    for k in ('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'):
        monkeypatch.delenv(k, raising=False)
    assert digging.main(['--abort']) == 2
    monkeypatch.setenv('SUPABASE_URL', 'https://x.supabase.co')
    monkeypatch.setenv('SUPABASE_SERVICE_KEY', 'k')
    assert digging.main(['--abort']) == 0
    assert supa.runs['2026-11-06'] == {'status': '실패', 'error': digging.ABORT_ERROR} and supa.runs['2026-11-05']['status'] == '완료'
    assert supa.runs['2026-11-04']['status'] == '대기'  # 리뷰 m6: 오늘 것만
    assert digging.main([]) == 2  # Google 키 없음
    assert 'GOOGLE_CLIENT_ID' in capsys.readouterr().err


def test_main_runs_and_exit_code(tmp_path, monkeypatch):
    oci, supa, drive = world(tmp_path)
    monkeypatch.setattr(digging, 'make_supa', lambda url, key: supa)
    monkeypatch.setattr(digging, 'make_drive', lambda *a: drive)
    monkeypatch.setattr(digging, 'riyadh_today', lambda: DAY)
    real = digging.run
    monkeypatch.setattr(digging, 'run', lambda day, s, d, w, **kw: real(day, s, d, str(tmp_path / 'w'), opener=oci, **kw))
    for k in ('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'):
        monkeypatch.setenv(k, 'x')
    assert digging.main([]) == 0
    oci.files[digging.MANIFEST] = 404
    assert digging.main([]) == 1
    assert os.path.isdir(tmp_path / 'w')


def test_read_active_text_status_column(tmp_path):
    """lic_status_code가 글자 칸이어도 읽을 때 거르기(CAST)가 맞다."""
    feats = [feature('A', 0, 0, status='2'), feature('B', 0, 0, status='1'), feature('C', 0, 0, status='2', dur=1)]
    write_gpkg(str(tmp_path / 't.gpkg'), feats)
    total, valid, gdf = digging.read_active(str(tmp_path / 't.gpkg'), DAY)
    assert (total, valid, list(gdf['request_id'])) == (3, 2, ['A'])


# ---- 리뷰 I3: 값 형식이 가정과 다르면 '조용히 0건 완료'가 아니라 크게 실패 ----

def test_status_not_numeric_fails(tmp_path):
    feats = [feature(f'R{i}', 46.05, 24.05, status='صالح') for i in range(3)] + [feature('X', 46.05, 24.05, status='2')]
    oci, supa, drive = world(tmp_path, feats)
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and 'lic_status_code 값이 숫자가 아닙니다' in r['error'] and not drive._drive.uploads


def test_no_valid_rows_fails(tmp_path):
    oci, supa, drive = world(tmp_path, [feature('R1', 46.05, 24.05, status=1), feature('R2', 46.05, 24.05, status=3)])
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and 'lic_status_code = 2인 행이 없습니다' in r['error']


def test_unparseable_dates_fail(tmp_path):
    feats = [feature(f'R{i}', 46.05, 24.05, issue='١٤٤٨/٠٥/٠٥') for i in range(3)] + [feature('X', 46.05, 24.05)]
    oci, supa, drive = world(tmp_path, feats)
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and 'issue_date·digging_duration을 읽지 못했습니다' in r['error']


def test_nothing_in_progress_fails(tmp_path):
    oci, supa, drive = world(tmp_path, [feature('R1', 46.05, 24.05, issue='2020-01-01', dur=3)])
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and '진행 중인 공사가 0건' in r['error']


def test_epoch_seconds_and_ms_by_magnitude():
    import pandas as pd
    ts = pd.Timestamp('2026-11-01').timestamp()
    sec = digging._dates(pd.Series([ts, ts + 86400]))
    ms = digging._dates(pd.Series([ts * 1000, (ts + 86400) * 1000]))
    assert [d.date().isoformat() for d in sec] == ['2026-11-01', '2026-11-02']
    assert [d.date().isoformat() for d in ms] == ['2026-11-01', '2026-11-02']


def test_dbf_254_byte_truncation_counted(tmp_path, caplog):
    """리뷰 m2: 글자 칸은 254바이트까지(아랍어 약 127자) — 잘린 값 수를 로그로."""
    caplog.set_level(logging.INFO)
    long = 'ح' * 200  # 400바이트
    oci, supa, drive = world(tmp_path, [feature('R1', 46.05, 24.05, note=long), feature('R2', 46.06, 24.06, note='짧음')])
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '완료'
    assert '254바이트를 넘어 잘린 글자 값 1개' in caplog.text


# ---- 39차: 칸 정리 + 규칙 버전 / 49차: 도로 통제 유형(street_close_type)은 거르지 않음 — 통제 없음도 포함 ----

NONE, PART, FULL = 'بدون إغلاق', 'إغلاق جزئي', 'إغلاق كلي'  # 통제 없음·부분 통제·전면 통제(제공 스키마 ⑤)


def test_constants_match_schema_values():
    assert (digging.CLOSE_NONE, digging.CLOSE_PARTIAL, digging.CLOSE_FULL) == (NONE, PART, FULL)
    assert not hasattr(digging, 'CLOSE_KEEP')
    assert digging.RULE_VERSION == 3
    assert digging.DROP_COLS == ('is_traffic_plan_required', 'digdate', 'outfitdate', 'gis_riskiness', 'road_riskiness_name',
                                 'project_desc')


def test_street_close_type_not_filtered_includes_none():
    gdf = gpd.GeoDataFrame([
        feature('part', 0, 0, close=PART),
        feature('full', 0, 0, close=FULL),
        feature('none', 0, 0, close=NONE),
        feature('part_ws', 0, 0, close=f' {PART}  \n'),  # 원천 텍스트 끝 공백·줄바꿈(제공 스키마 '사용 시 주의')
        feature('blank', 0, 0, close=None),
        feature('full_ended', 0, 0, close=FULL, dur=1),  # 통제여도 기간이 지났으면 빠짐
    ], geometry='geometry', crs=4326)
    assert list(digging.active(gdf, DAY)['request_id']) == ['part', 'full', 'none', 'part_ws', 'blank']


def test_street_close_missing_column_fails_clearly(tmp_path):
    feats = [{k: v for k, v in feature('R1', 46.05, 24.05).items() if k != 'street_close_type'}]
    oci, supa, drive = world(tmp_path, feats)
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and '필요한 칸이 없습니다: street_close_type' in r['error'] and not drive._drive.uploads


def test_street_close_unknown_values_kept_and_logged(tmp_path, caplog):
    """49차: 거르지 않으므로 처음 보는 값도 남기고 로그의 유형별 건수에 그대로 찍는다."""
    caplog.set_level(logging.INFO)
    feats = [feature(f'R{i}', 46.05, 24.05, close='CLOSED') for i in range(3)] + [feature('X', 46.05, 24.05)]
    oci, supa, drive = world(tmp_path, feats)
    r = run(tmp_path, oci, supa, drive)
    assert (r['status'], r['kept']) == ('완료', 4)
    assert "'CLOSED': 3" in caplog.text


def test_close_counts_logged(tmp_path, caplog):
    caplog.set_level(logging.INFO)
    feats = [feature('R1', 46.05, 24.05), feature('R2', 46.06, 24.06, close=NONE), feature('R3', 46.07, 24.07, close=FULL)]
    oci, supa, drive = world(tmp_path, feats)
    r = run(tmp_path, oci, supa, drive)
    assert (r['status'], r['kept']) == ('완료', 3)  # 49차: 통제 없음(R2)도 남는다
    assert '기간 안 3건 → 굴착 시작·재개 3건 (도로 통제 유형별 — 거르지 않음: ' in caplog.text
    assert all(f"'{k}': 1" in caplog.text for k in ('부분 통제', '통제 없음', '전면 통제'))


def test_dropped_columns_absent_from_shp_and_fields_csv(tmp_path):
    extra = {'is_traffic_plan_required': 'x', 'digdate': '2021-01-01', 'outfitdate': '2021-01-02', 'gis_riskiness': 'Critical',
             'road_riskiness_name': 'y', 'project_desc': 'ح' * 500, 'project_name': '사업', 'road_type': 'z'}
    oci, supa, drive = world(tmp_path, [feature('R1', 46.05, 24.05, **extra), feature('R2', 46.06, 24.06, close=NONE, **extra)])
    assert run(tmp_path, oci, supa, drive)['status'] == '완료'
    p = tmp_path / 'a.zip'
    p.write_bytes(drive._drive.files[zip_path(drive, 'A시')])
    base = f'A시_통제구간_{DDAY}'
    with zipfile.ZipFile(p) as zf:
        rows = list(csv.reader(io.StringIO(zf.read('fields.csv').decode('utf-8-sig'))))[1:]
    originals = [o for _, o in rows]
    assert not set(digging.DROP_COLS) & set(originals)
    assert {'project_name', 'road_type', 'street_close_type', 'request_id'} <= set(originals)
    got = gpd.read_file(f'zip://{p}!{base}.shp', engine='pyogrio')
    assert not set(digging.DROP_COLS) & {o for s, o in rows if s in got.columns}
    assert set(got.columns) == {s for s, _ in rows} | {'geometry'}
    assert list(got['request_id']) == ['R1', 'R2']  # 49차: 통제 없음(R2)도 남고 street_close_type 칸으로 GIS에서 거른다
    assert [v.strip() for v in got[next(s for s, o in rows if o == 'street_close_type')]] == [PART, NONE]


def test_rule_version_rebuilds_once_then_unchanged(tmp_path, caplog):
    """규칙이 바뀌면(RULE_VERSION) 원본 md5가 그대로여도 오늘 파일을 한 번 다시 만든다 — 그다음엔 '갱신 없음'·건너뜀."""
    caplog.set_level(logging.INFO)
    oci, supa, drive = world(tmp_path)
    assert run(tmp_path, oci, supa, drive)['status'] == '완료'
    key = supa.runs[DAY]['md5']
    assert key.endswith(f'#rule{digging.RULE_VERSION}')
    supa.runs[DAY]['md5'] = key.rsplit('#', 1)[0]  # 옛 규칙(38차)으로 만든 오늘 결과 흉내
    w = str(tmp_path / 'w')
    oci.asked.clear()
    caplog.clear()
    r = digging.run(DAY, supa, drive, w, opener=oci, if_not_done=True)
    assert r['status'] == '완료' and digging.GPKG in oci.asked  # 다시 만들었다
    assert '원본 갱신 없음' not in caplog.text
    assert supa.runs[DAY]['md5'] == key
    oci.asked.clear()
    assert digging.run(DAY, supa, drive, w, opener=oci, if_not_done=True)['status'] == '건너뜀' and oci.asked == []
    caplog.clear()  # 다음 날(같은 원본·같은 규칙) — 비교 대상은 지난 '완료' 실행(같은 날 다시 돌면 그날 행은 '받는 중'이 된다)
    assert digging.run('2026-11-08', supa, drive, w, opener=oci)['status'] == '완료'
    assert '원본 갱신 없음(필터만 다시)' in caplog.text


# ---- 39차 A1: 공사 진행 상태(status) = 굴착 시작·재개만 ----

def test_progress_status_started_and_resume_only(caplog):
    caplog.set_level(logging.INFO)
    gdf = gpd.GeoDataFrame([
        feature('started', 0, 0),
        feature('started_ws', 0, 0, prog=f'{STARTED} \n'),        # 끝 공백·줄바꿈
        feature('resume', 0, 0, prog='استئناف الحفر'),             # 재개 — 'استئناف'이 든 값
        feature('cancelled', 0, 0, prog='تم إلغاء الحفر'),
        feature('no_status', 0, 0, prog=None),
        feature('resume_no_close', 0, 0, prog='استئناف', close=NONE),  # 49차: 통제 없음도 남는다
        feature('started_ended', 0, 0, dur=1),                     # 기간 지남 → 빠짐
    ], geometry='geometry', crs=4326)
    assert list(digging.active(gdf, DAY)['request_id']) == ['started', 'started_ws', 'resume', 'resume_no_close']
    assert '유효 7건 → 기간 안 6건 → 굴착 시작·재개 4건 (' in caplog.text
    assert STARTED in caplog.text and 'تم إلغاء الحفر' in caplog.text  # status 값·건수 목록(재개 글자를 첫 실행에서 확인)


def test_progress_status_missing_column_fails(tmp_path):
    feats = [{k: v for k, v in feature('R1', 46.05, 24.05).items() if k != 'status'}]
    oci, supa, drive = world(tmp_path, feats)
    r = run(tmp_path, oci, supa, drive)
    assert r['status'] == '실패' and '필요한 칸이 없습니다: status' in r['error']


# ---- 39차 A2: 도시 → 아마나 ----

def test_norm_ar():
    assert digging.norm_ar(' أمانة  محافظة جـدة\n') == 'امانه محافظه جده'
    assert digging.norm_ar('إآى') == 'ااي' and digging.norm_ar(None) == ''


def test_pick_ammana_auto_override_and_none():
    values = [AM_A, AM_B, AM_D, AM_X, 'أمانة العاصمة المقدسة', 'أمانة محافظة الطائف']
    assert digging.pick_ammana('제다', None, values) == (AM_A, None)              # 실제 값 'أمانة محافظة جدة'
    assert digging.pick_ammana('제 다 시', '', values) == (AM_A, None)           # 띄어쓰기 무시
    assert digging.pick_ammana('제다', None, ['أمانة محافظه جـده']) == ('أمانة محافظه جـده', None)  # ة→ه·타트윌
    assert digging.pick_ammana('메디나', None, values) == (AM_B, None)
    assert digging.pick_ammana('동부', None, values) == (AM_X, None)
    assert digging.pick_ammana('타이프', None, values) == ('أمانة محافظة الطائف', None)
    assert digging.pick_ammana('테스트시', None, values) == (None, digging.NO_AMMANA)  # 낱말 없음
    assert digging.pick_ammana('제다', None, [AM_A, 'أمانة جدة الجديدة']) == (None, digging.NO_AMMANA)  # 둘 → 모호
    assert digging.pick_ammana('리야드', None, values) == (None, digging.NO_RIYADH)
    assert digging.pick_ammana('테스트시', f' {AM_D} ', values) == (AM_D, None)  # 관리자 고름이 먼저
    assert digging.pick_ammana('제다', AM_B, values) == (AM_B, None)            # 자동보다 관리자
    assert digging.pick_ammana('리야드', AM_A, values) == (AM_A, None)
    assert digging.pick_ammana('제다', 'أمانة غير موجودة', values) == (None, digging.AMMANA_GONE)


def test_run_auto_matches_real_jeddah_and_records_ammana_list(tmp_path):
    oci, supa, drive = world(tmp_path)
    supa.cities = [{'id': 1, 'name': '제다', 'ammana': None}, {'id': 2, 'name': '리야드', 'ammana': None},
                   {'id': 3, 'name': '메디나', 'ammana': AM_A}]  # 3 = 관리자가 제다 아마나로 바꿈
    r = run(tmp_path, oci, supa, drive)
    rows = {c['city_id']: c for c in r['cities']}
    assert (rows[1]['status'], rows[1]['count']) == ('완료', 2)  # R1·R4
    assert (rows[2]['status'], rows[2]['error']) == ('없음', digging.NO_RIYADH)
    assert (rows[3]['status'], rows[3]['count']) == ('완료', 2)
    assert zip_path(drive, '제다') in drive._drive.files and zip_path(drive, '메디나') in drive._drive.files
    got = {a['value']: a['count'] for a in supa.ammana}
    assert got == {AM_A: 3, AM_D: 1, AM_B: 1, AM_X: 1}  # 원본 전체(거르기 전), 앞뒤 공백 다듬어 합침


def test_ammana_spelling_variants_all_land_in_city(tmp_path):
    """리뷰 I1: 같은 아마나가 원본에 두 표기(أ/ا·ة/ه·끝 공백)로 있으면 — 관리자가 하나를 골라도, 자동이어도 — 둘 다 그 도시 zip에(조용히 빠지지 않게)."""
    alt = 'امانة محافظه جده '  # AM_A와 أ/ا·ة/ه·끝 공백만 다름
    feats = [feature('R1', 46.05, 24.05), feature('R2', 46.06, 24.06, ammana=alt), feature('R3', 46.07, 24.07, ammana=AM_B)]
    assert digging.pick_ammana('제다', None, [AM_A, alt.strip(), AM_B]) == (AM_A, None)  # 표기 둘 = 아마나 하나 → 모호 아님
    for city in ({'id': 1, 'name': 'A시', 'ammana': alt.strip()}, {'id': 1, 'name': '제다', 'ammana': None}):
        oci, supa, drive = world(tmp_path, feats)
        supa.cities = [city]
        r = run(tmp_path, oci, supa, drive)
        assert (r['cities'][0]['status'], r['cities'][0]['count']) == ('완료', 2), city
