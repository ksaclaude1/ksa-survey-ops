"""12-16 텔레그램 PC로 받기(업로더): 받는 곳 밑 정해진 자리 또는 요청 폴더에 — ETC 병합본·통제정보·SHP·위클리, 다시 받으면 덮어씀,
폴더 검사(드라이브부터·시스템 폴더 안 됨), 결과·실패는 서버로."""
import base64
import io
import os
import zipfile

import pytest

from uploader.webui import controller as ctl


def fake_download(listing, root, fetch, relist, progress):
    for f in listing['files']:
        p = os.path.join(root, *f['path'].split('/'))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as out:
            out.write(f['id'].encode())
    return {'got': len(listing['files']), 'skipped': 0, 'failed': [], 'conflicts': []}


class B:
    def __init__(self):
        self.updates = []
        self.job = None

    def etc_merged_file(self, day):
        return {'id': f'etc-{day}', 'size': 1, 'md5': 'm', 'access_token': 't'} if day == '2026-12-15' else None

    def control_info_mine(self):
        return {'city_id': 3, 'city': '리야드', 'days': [{'day': '2026-12-16', 'size': 9}, {'day': '2026-12-15', 'size': 7}]}

    def shp_list(self, day):
        if not (len(day) == 8 and day.isdigit()):  # 서버(validateDownloadDay)처럼 — 'YYYY-MM-DD'는 400
            raise ctl.BrokerError('bad', 400)
        return {'files': [{'id': 'shp-a', 'path': f'{day}_SHP/가/a.shp', 'size': 1, 'md5': 'm'}], 'access_token': 't'}

    def pc_job_files(self, id):
        return [{'name': 'weekly_20261215_3_main.png', 'data': base64.b64encode(b'PNG').decode()}]

    def pc_job_claim(self, worker):
        job, self.job = self.job, None
        return job

    def pc_job_update(self, id, status, result=None, error=None):
        self.updates.append((id, status, result, error))


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'download_day', fake_download)
    z = io.BytesIO()
    with zipfile.ZipFile(z, 'w') as f:
        f.writestr('in/dig.shp', 'S')
        f.writestr('dig.dbf', 'D')
    from uploader import control_info
    monkeypatch.setattr(control_info, 'fetch_zip', lambda b, city, day, size: z.getvalue() if (city, day, size) == (3, '2026-12-15', 7) else 1 / 0)
    return tmp_path


def job(kind, folder=None, id=1, day='2026-12-15'):
    return {'id': id, 'kind': kind, 'day': day, 'folder': folder, 'params': {}}


def test_each_kind_goes_to_its_place_under_root(env):
    root, b = str(env / 'dl'), B()
    assert ctl._pc_fetch(b, job('etc'), root) == os.path.join(root, 'ETC', '20261215_ETC', '20261215_ETC_병합본.db')
    with open(os.path.join(root, 'ETC', '20261215_ETC', '20261215_ETC_병합본.db'), 'rb') as f:
        assert f.read() == b'etc-2026-12-15'
    assert ctl._pc_fetch(b, job('control'), root) == os.path.join(root, '통제정보', '20261215_리야드') + ' (2개)'
    assert sorted(os.listdir(os.path.join(root, '통제정보', '20261215_리야드'))) == ['dig.dbf', 'dig.shp']
    assert ctl._pc_fetch(b, job('shp'), root) == os.path.join(root, '20261215_SHP') + ' (1개)'
    assert os.path.isfile(os.path.join(root, '20261215_SHP', '가', 'a.shp'))
    assert ctl._pc_fetch(b, job('weekly'), root) == os.path.join(root, '위클리') + ' (1장)'
    with open(os.path.join(root, '위클리', 'weekly_20261215_3_main.png'), 'rb') as f:
        assert f.read() == b'PNG'
    assert not [p for p in os.listdir(os.path.join(root, 'ETC', '20261215_ETC')) if p.startswith('.ksa_tg_')]  # 임시 폴더 안 남김


def test_shp_zip_lands_directly_under_root(env):
    """12-17: 실행기 v21~ 서버가 YYYYMMDD_survey_Data.zip 하나만 주면 받는 곳\\SHP\\ 밑(항목별), 폴더를 정했으면 그 폴더 바로 밑."""
    root, b = str(env / 'dl'), B()
    b.shp_list = lambda day: {'files': [{'id': 'z', 'path': f'{day}_survey_Data.zip', 'size': 1, 'md5': 'm'}], 'access_token': 't'}
    assert ctl._pc_fetch(b, job('shp'), root) == os.path.join(root, 'SHP', '20261215_survey_Data.zip')
    assert os.path.isfile(os.path.join(root, 'SHP', '20261215_survey_Data.zip'))
    mine = str(env / 'mine')
    assert ctl._pc_fetch(b, job('shp', folder=mine), root) == os.path.join(mine, '20261215_survey_Data.zip')


def test_requested_folder_and_overwrite(env):
    b, folder = B(), str(env / '보고서')
    assert ctl._pc_fetch(b, job('etc', folder), 'unused') == os.path.join(folder, '20261215_ETC_병합본.db')
    with open(os.path.join(folder, '20261215_ETC_병합본.db'), 'wb') as f:
        f.write(b'old')
    ctl._pc_fetch(b, job('etc', folder, id=2), 'unused')  # 다시 받으면 덮어쓴다
    with open(os.path.join(folder, '20261215_ETC_병합본.db'), 'rb') as f:
        assert f.read() == b'etc-2026-12-15'


def test_missing_and_bad_folder(env, monkeypatch):
    b = B()
    with pytest.raises(ctl.UserError, match='2026-12-14 ETC 병합본이 없습니다'):
        ctl._pc_fetch(b, job('etc', day='2026-12-14'), str(env))
    with pytest.raises(ctl.UserError, match=r'2026-12-14 통제정보가 없습니다\(가장 최근 2026-12-16\)'):
        ctl._pc_fetch(b, job('control', day='2026-12-14'), str(env))
    with pytest.raises(ctl.UserError, match='폴더를 쓸 수 없습니다'):
        ctl._pc_fetch(b, job('etc', 'reports'), str(env))
    monkeypatch.setenv('WINDIR', str(env / 'Windows'))
    with pytest.raises(ctl.UserError, match='시스템 폴더'):
        ctl._pc_fetch(b, job('etc', str(env / 'Windows' / 'x')), str(env))


def test_poll_runs_job_and_reports(env, tmp_path, monkeypatch):
    from uploader import config
    from uploader.webui.controller import Controller
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    ran = []
    monkeypatch.setattr(ctl.threading, 'Thread', lambda target, args=(), daemon=None: ran.append((target, args)) or
                        type('T', (), {'start': lambda self: None})())
    state = tmp_path / 'state'
    state.mkdir()
    config.save(str(state), {'name': '조사자', 'token': 't', 'download_root': str(tmp_path / 'dl')})
    b = B()
    c = Controller(str(state), lambda tok: b, lambda: '20261216')
    assert c.pc_poll() is False  # 요청 없음
    b.job = job('etc', id=7)
    assert c.pc_poll() is True
    target, args = [r for r in ran if r[0].__name__ == '_pc_work'][0]
    target(*args)
    assert b.updates[-1][:2] == (7, 'done') and b.updates[-1][2].endswith('20261215_ETC_병합본.db — ROMIO 폴더가 정해지지 않아 받는 곳에 저장')
    b.job = job('etc', id=8, day='2026-12-14')
    ran.clear()
    c.pc_poll()
    target, args = [r for r in ran if r[0].__name__ == '_pc_work'][0]
    target(*args)
    assert b.updates[-1][:2] == (8, 'failed') and '병합본이 없습니다' in b.updates[-1][3]
    assert c.pc_busy is False
    c.cfg['pc_jobs'] = False  # 끈 PC는 묻지도 않는다
    b.job = job('etc', id=9)
    assert c.pc_poll() is False and b.job is not None


def _controller(tmp_path, monkeypatch, b):
    from uploader import config
    from uploader.webui.controller import Controller
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    state = tmp_path / 'state'
    state.mkdir()
    config.save(str(state), {'name': '조사자', 'token': 't'})
    return Controller(str(state), lambda tok: b, lambda: '20261216')


def test_1216_upload_job_runs_normal_upload_and_reports(tmp_path, monkeypatch):
    """12-16 「텔레그램으로 조사db 업로드 — 본인 컴퓨터에서만」: 그날로 바꿔 [조사DB 올리기]와 똑같이 → 끝까지 기다려 결과 글, 고른 날은 되돌림."""
    c = _controller(tmp_path, monkeypatch, B())
    c.set_day('20261214')  # 이 PC 화면에서 고르던 날
    seen = []

    def fake_upload():
        seen.append(c._day())
        c.busy = True
        import threading
        threading.Timer(0.5, lambda: setattr(c, 'busy', False)).start()
    monkeypatch.setattr(c, 'upload', fake_upload)
    monkeypatch.setattr(c, 'state', lambda: {'tone': 'ok', 'title': '올렸습니다', 'detail': '파일 12개'})
    assert c._pc_upload({'id': 3, 'kind': 'upload', 'day': '2026-12-15'}) == '올렸습니다 — 파일 12개'
    assert seen == ['20261215'] and c._day() == '20261214'

    monkeypatch.setattr(c, 'state', lambda: {'tone': 'err', 'title': '올리지 못했습니다', 'detail': '링크 파일이 없습니다'})
    with pytest.raises(ctl.UserError, match='올리지 못했습니다 — 링크 파일이 없습니다'):
        c._pc_upload({'id': 4, 'kind': 'upload', 'day': '2026-12-15'})

    def busy():
        raise ctl.Busy('이미 올리는 중입니다')
    monkeypatch.setattr(c, 'upload', busy)
    with pytest.raises(ctl.UserError, match='이미 올리는 중'):
        c._pc_upload({'id': 5, 'kind': 'upload', 'day': '2026-12-15'})
    assert c._day() == '20261214'
    with pytest.raises(ctl.UserError):
        c._pc_upload({'id': 6, 'kind': 'upload', 'day': '2026-11-01'})  # 14일 넘게 전(set_day가 막음)


def test_1216_etc_control_go_to_romio_like_buttons(env, monkeypatch):
    """12-16 사용자 「etc나 통제정보는 업로더에 기본으로 등록한 폴더에 자동으로」: 폴더를 안 정했으면 버튼과 같은 자리 —
    ETC = ROMIO\\DB\\etc.db(백업 뒤), 통제정보 = ROMIO\\shape. 안 올린 etc.db 입력 · 가장 최근이 아닌 통제정보 · /받기 폴더 → 받는 곳."""
    from uploader import config, control_info
    romio, root = env / 'ROMIO', str(env / 'dl')
    (romio / 'DB').mkdir(parents=True)
    zips = {}
    for day in ('2026-12-15', '2026-12-16'):
        z = io.BytesIO()
        with zipfile.ZipFile(z, 'w') as f:
            f.writestr(f'dig_{day.replace("-", "")}.shp', day)
        zips[day] = z.getvalue()
    monkeypatch.setattr(control_info, 'fetch_zip', lambda b, city, day, size: zips[day])
    b = B()
    c = _controller(env, monkeypatch, b)
    c.cfg.update(romio=str(romio), download_root=root)
    config.save(c.sd, c.cfg)
    etc = romio / 'DB' / 'etc.db'

    c._pc_work(b, job('etc', id=1), root)  # etc.db 없음 → 바로 ROMIO에
    assert b.updates[-1][:2] == (1, 'done') and '덮어썼습니다' in b.updates[-1][2]
    assert etc.read_bytes() == b'etc-2026-12-15'
    c._pc_work(b, job('etc', id=2), root)  # 방금 받은 그대로(안전) → 다시 덮어씀 + 백업
    assert b.updates[-1][:2] == (2, 'done') and os.listdir(romio / 'DB' / ctl.ETC_BACKUP_DIR)

    etc.write_bytes(b'my unsent input')  # 아직 안 올린 입력 → etc.db는 그대로, 받는 곳에
    c._pc_work(b, job('etc', id=3), root)
    assert b.updates[-1][:2] == (3, 'done') and '안 올린 입력' in b.updates[-1][2]
    assert etc.read_bytes() == b'my unsent input'
    assert os.path.isfile(os.path.join(root, 'ETC', '20261215_ETC', '20261215_ETC_병합본.db'))

    c._pc_work(b, job('control', id=4, day='2026-12-16'), root)  # 가장 최근 → ROMIO\shape
    assert b.updates[-1][:2] == (4, 'done') and os.listdir(romio / 'shape') == ['dig_20261216.shp']
    c._pc_work(b, job('control', id=5, day='2026-12-15'), root)  # 옛날 것 → shape는 그대로, 받는 곳에
    assert b.updates[-1][:2] == (5, 'done') and '가장 최근 통제정보만' in b.updates[-1][2]
    assert os.listdir(romio / 'shape') == ['dig_20261216.shp']

    c._pc_work(b, job('etc', str(env / '보고서'), id=6), root)  # 폴더를 정하면 그 폴더
    assert b.updates[-1][2] == os.path.join(str(env / '보고서'), '20261215_ETC_병합본.db')
    assert c.etc_busy is False and c.ci_busy is False


def test_1216_server_error_reason_says_why(env, monkeypatch):
    """12-16 SHP 1번 「받기 실패(BrokerError)」 — 원인을 몰랐다: 서버 답 종류·상태를 텔레그램 글에."""
    b = B()

    def broken(day):
        raise ctl.BrokerError('server', 500)
    b.shp_list = broken
    c = _controller(env, monkeypatch, b)
    c._pc_work(b, job('shp', id=9), str(env / 'dl'))
    assert b.updates[-1][:2] == (9, 'failed') and '서버 server 500' in b.updates[-1][3]


def test_1216_pc_jobs_switch_saved(tmp_path, monkeypatch):
    from uploader import config
    c = _controller(tmp_path, monkeypatch, B())
    assert c.pc_jobs_on() is True  # 없으면 켜짐
    c.set_pc_jobs(False)
    assert config.load(str(tmp_path / 'state'))['pc_jobs'] is False and c.pc_jobs_on() is False