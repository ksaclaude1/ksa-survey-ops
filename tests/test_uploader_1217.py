"""12-17 업로더 점검: 멈춰도 말없이 굳지 않기 — busy 플래그 풀림, 끝 알림 다시 보내기, 이유 있는 실패 글, 설정 깨짐, N1 임시 풀기."""
import errno
import os
import time
import zipfile

import pytest

from uploader import config
from uploader.job import FileEntry, Job
from uploader.runner import _stop
from uploader.webui import controller as ctl
from tests.test_pc_jobs import B, _controller, job


class Flaky(B):
    """pc_job_update가 앞 n번 실패."""
    def __init__(self, fail):
        super().__init__()
        self.fail = fail

    def pc_job_update(self, id, status, result=None, error=None):
        if self.fail:
            self.fail -= 1
            raise ctl.BrokerError('offline')
        super().pc_job_update(id, status, result, error)


@pytest.fixture
def quick(monkeypatch):
    monkeypatch.setattr(ctl.Controller, 'PC_FINISH_WAIT', 0)


def test_done_update_retried_not_reported_as_failed(tmp_path, monkeypatch, quick):
    """7: 일은 됐는데 'done' 알림이 한 번 실패해도 실패로 바꾸지 않고 다시 보낸다."""
    b = Flaky(2)
    c = _controller(tmp_path, monkeypatch, b)
    monkeypatch.setattr(c, '_pc_romio', lambda broker, j: ('잘 받음', None))
    c._pc_work(b, job('etc', id=1), str(tmp_path))
    assert [u[1] for u in b.updates] == ['done'] and c.pc_busy is False


def test_done_update_never_sent_still_not_failed(tmp_path, monkeypatch, quick):
    b = Flaky(99)
    c = _controller(tmp_path, monkeypatch, b)
    reports = []
    monkeypatch.setattr(c, 'report', lambda *a: reports.append(a))
    monkeypatch.setattr(c, '_pc_romio', lambda broker, j: ('잘 받음', None))
    c._pc_work(b, job('etc', id=1), str(tmp_path))
    assert b.updates == [] and reports and reports[0][0] == '텔레그램 요청 결과 보내기'


def test_pc_romio_bad_day_does_not_stick_busy(tmp_path, monkeypatch):
    """5: 이상한 요청 날짜 — etc_busy를 잡기 전에 막는다(예전엔 영영 True)."""
    b = B()
    c = _controller(tmp_path, monkeypatch, b)
    (tmp_path / 'ROMIO').mkdir()
    c.cfg['romio'] = str(tmp_path / 'ROMIO')
    for bad in ({'id': 1, 'kind': 'etc', 'day': None}, {'id': 2, 'kind': 'etc', 'day': 'x'}):
        c._pc_work(b, bad, str(tmp_path))
        assert b.updates[-1][1] == 'failed'
    assert c.etc_busy is False and c.pc_busy is False


def test_pc_poll_guards_claim_and_shows_repeated_failure(tmp_path, monkeypatch):
    """6: claim 동안 pc_busy(두 건 겹침 막기), 잇달아 못 물으면 화면 한 줄, 되면 사라짐."""
    b = B()
    c = _controller(tmp_path, monkeypatch, b)
    seen = []

    def claim(worker):
        seen.append(c.pc_busy)
        raise ctl.BrokerError('server_wait', 503, 'upstream_busy')
    b.pc_job_claim = claim
    for _ in range(ctl.Controller.PC_POLL_WARN):
        assert c.pc_poll() is False
    assert seen == [True] * 3 and c.pc_busy is False
    assert 'upstream_busy' in c.pc_note and c.state()['auto_note'] == c.pc_note
    b.pc_job_claim = lambda worker: None
    assert c.pc_poll() is False and c.pc_note is None


def test_pc_poll_thread_start_failure_reports_failed(tmp_path, monkeypatch, quick):
    b = B()
    c = _controller(tmp_path, monkeypatch, b)
    b.job = job('etc', id=5)

    class NoThread:
        def __init__(self, *a, **k):
            pass

        def start(self):
            raise RuntimeError('can\'t start new thread')
    monkeypatch.setattr(ctl.threading, 'Thread', NoThread)
    assert c.pc_poll() is True
    assert b.updates[-1][:2] == (5, 'failed') and c.pc_busy is False


def test_fetch_notice_save_error_does_not_stick(tmp_path, monkeypatch):
    """2: 공지 스레드가 설정 저장에서 터져도 _notice_busy·refreshing이 풀린다."""
    c = _controller(tmp_path, monkeypatch, B())
    c._notice_busy, c.refreshing = True, True

    def boom(token):
        raise OSError(errno.EACCES, 'locked')
    monkeypatch.setattr(c, '_fetch_notice_work', boom)
    c._fetch_notice('t')
    assert c._notice_busy is False and c.refreshing is False and c.refreshed


def test_etc_get_disk_full_says_so(tmp_path, monkeypatch):
    """8: ETC 받기 실패 이유 — 디스크 꽉 참이면 그대로(예전엔 '인터넷 확인'), 관리자 알림."""
    c = _controller(tmp_path, monkeypatch, B())
    romio = tmp_path / 'ROMIO'
    (romio / 'DB').mkdir(parents=True)
    reports = []
    monkeypatch.setattr(c, 'report', lambda *a: reports.append(a))
    monkeypatch.setattr(ctl, 'download_day', lambda *a: {'got': 0, 'failed': ['etc.db'], 'conflicts': [],
                                                          'cause': 'OSError errno=28', 'os_error': OSError(errno.ENOSPC, 'x')})
    assert c._etc_get_work(B(), str(romio), '20261215') is False
    assert '공간이 부족' in c.etc_note and c.etc_busy is False and reports


def test_etc_get_bookkeeping_error_still_success(tmp_path, monkeypatch):
    """9: etc.db를 바꿔 끼운 뒤 설정 저장이 실패해도 성공으로."""
    c = _controller(tmp_path, monkeypatch, B())
    romio = tmp_path / 'ROMIO'
    (romio / 'DB').mkdir(parents=True)
    from tests.test_pc_jobs import fake_download
    monkeypatch.setattr(ctl, 'download_day', fake_download)

    def locked(*a):
        raise PermissionError(13, 'locked config')
    monkeypatch.setattr(ctl, 'save', locked)
    assert c._etc_get_work(B(), str(romio), '20261215') is True
    assert (romio / 'DB' / 'etc.db').read_bytes() == b'etc-2026-12-15' and '덮어썼습니다' in c.etc_note


def test_dl_cause_maps_disk_full_and_server():
    assert '공간이 부족' in ctl._dl_cause({'os_error': OSError(errno.ENOSPC, 'x')})
    assert 'server_wait 503' in ctl._dl_cause({'cause': 'server_wait 503'})


def test_config_unreadable_falls_back_and_keeps_numbered_copies(tmp_path):
    """12: 깨진 설정 → 빈 설정 + '_reset'(다시 로그인 안내), .broken을 덮지 않고 번호를 붙인다."""
    p = tmp_path / config.CONFIG_FILENAME
    p.write_text('{broken', encoding='utf-8')
    assert config.load(str(tmp_path)) == {'_reset': True}
    p.write_text('[]', encoding='utf-8')
    assert config.load(str(tmp_path)) == {'_reset': True}
    assert sorted(os.listdir(tmp_path)) == ['config.json.broken', 'config.json.broken1']
    config.save(str(tmp_path), {'_reset': True, 'name': 'a'})
    assert '_reset' not in p.read_text(encoding='utf-8')


def test_resume_crash_shows_retry_row(tmp_path, monkeypatch):
    """13: 이어올리기가 예기치 않게 끝나면 화면에 [다시 시도] 행 + 이유."""
    c = _controller(tmp_path, monkeypatch, B())
    monkeypatch.setattr(c, 'report', lambda *a: None)
    c.resume_crashed()
    s = c.state()
    assert s['tone'] == 'err' and s['primary'] == '다시 시도' and '예기치 않게' in s['detail']


def test_waiting_since_and_long_wait_line(tmp_path, monkeypatch):
    """1: offline 대기가 6시간을 넘으면 할 일 줄(자동 다시 시도는 계속)."""
    j = Job(day='20261216', files=[FileEntry('DB/etc.db', 'x', 1, 'm')], link_md5=None)
    monkeypatch.setattr('uploader.runner.save_job', lambda job, sd: None)
    _stop(j, str(tmp_path), 'offline')
    first = j.waiting_since
    assert first and j.state == 'offline'
    _stop(j, str(tmp_path), 'server_wait')
    assert j.waiting_since == first  # 처음 멈춘 때 그대로
    c = _controller(tmp_path, monkeypatch, B())
    monkeypatch.setattr(c, 'report', lambda *a: None)
    assert c._waiting_long(j) is False
    j.waiting_since = time.time() - c.WAIT_LONG - 1
    assert c._waiting_long(j) is True
    _stop(j, str(tmp_path), 'auth')
    assert j.waiting_since is None


def _zip(path, names):
    with zipfile.ZipFile(path, 'w') as z:
        for n in names:
            z.writestr(n, 'x')


def test_n1_extract_via_temp_folder(tmp_path):
    """10: 풀다 실패하면 대상 폴더가 안 생긴다(다음 번이 반쯤 푼 것을 믿지 않게), 앞서 반쯤 푼 것은 새것으로."""
    from ci import iwizard_oci as oci
    bad = tmp_path / 'bad.zip'
    _zip(bad, ['other/a.geojson'])
    with pytest.raises(RuntimeError):
        oci.extract_n1(bad, str(tmp_path), '20261216')
    base = tmp_path / 'N1_Road_control'
    assert not (base / 'N1_road_control_20261216').exists() and os.listdir(base) == []
    half = base / 'N1_road_control_20261216'
    half.mkdir()
    (half / 'stale.txt').write_text('x')
    good = tmp_path / 'good.zip'
    _zip(good, ['N1_road_control_20261216/a.geojson', 'N1_road_control_20261216_SHP/a.shp'])
    folder = oci.extract_n1(good, str(tmp_path), '20261216')
    assert folder == oci.n1_dir(str(tmp_path), '20261216') and (folder / 'a.geojson').is_file()
    assert not (half / 'stale.txt').exists() and sorted(os.listdir(base)) == ['N1_road_control_20261216']


def test_n1_started_marker_bumps_r(tmp_path, monkeypatch):
    """11: iWizard를 켠 뒤 끝 기록 없이 끊겼으면(표시가 남음) 다음 업로드는 _R1, 끝나면 표시를 지운다."""
    from ci import iwizard_oci as oci
    c = _controller(tmp_path, monkeypatch, B())
    c.cfg['n1_started'] = {'20261216': 3}
    assert c.n1_r_name('20261216') == '20261216_1_R1'
    folder = oci.n1_dir(str(tmp_path), '20261216')
    folder.mkdir(parents=True)
    (folder / 'a.geojson').write_text('{}')
    names = []

    class NB:
        def n1_par(self):
            return 'par'

        def n1_update(self, *a, **k):
            pass
    monkeypatch.setattr(oci, 'n1_upload', lambda exe, par, folder, name, log, on_log: names.append(name))
    c._n1_work(NB(), str(tmp_path), '20261216', 'iwizard.exe', True, 9)
    assert names == ['20261216_1_R1'] and not c.cfg.get('n1_started') and c.n1_busy is False


def test_n1_final_update_not_sent_warns(tmp_path, monkeypatch):
    from ci import iwizard_oci as oci
    c = _controller(tmp_path, monkeypatch, B())
    reports = []
    monkeypatch.setattr(c, 'report', lambda *a: reports.append(a))
    monkeypatch.setattr(ctl.time, 'sleep', lambda s: None)
    folder = oci.n1_dir(str(tmp_path), '20261216')
    folder.mkdir(parents=True)
    (folder / 'a.geojson').write_text('{}')

    class NB:
        def n1_par(self):
            return 'par'

        def n1_update(self, rid, status, **k):
            if status != 'running' or k.get('wizard'):
                if status != 'running':
                    raise ctl.BrokerError('offline')
    monkeypatch.setattr(oci, 'n1_upload', lambda *a, **k: None)
    c._n1_work(NB(), str(tmp_path), '20261216', 'iwizard.exe', True, 9)
    assert ctl.N1_NOT_SENT in c.n1_note and reports and reports[0][0] == 'N1 업로드 결과 보내기'


def test_upload_local_file_error_shows_file_and_action(tmp_path, monkeypatch):
    """3: 올리다 파일을 못 읽으면(지워짐·잠김) 실패 행에 파일 이름·할 일, 관리자에게도."""
    c = _controller(tmp_path, monkeypatch, B())
    reports = []
    monkeypatch.setattr(c, 'report', lambda *a: reports.append(a))

    def perform(*a, **k):
        raise ctl.UserError('a.gwl — 다른 프로그램(ROMIO 등)이 파일을 쓰고 있습니다 — 그 프로그램을 끄고 다시 해 주세요')
    monkeypatch.setattr(ctl, 'perform', perform)
    c._work('upload', '20261216', B(), lambda: None, lambda j: None, True, owner='조사자')
    s = c.state()
    assert s['tone'] == 'err' and 'a.gwl' in s['detail'] and '[다시 시도]' in s['detail'] and reports


def test_new_screen_copy_is_clean():
    from uploader import messages as m
    from uploader.errors import os_cause
    from tests.test_messages import _assert_clean
    for text in (m.RESUME_CRASHED, m.BUSY_DEFAULT, m.OTHER_SESSION, m.CONFIG_RESET, m.START_FAILED, ctl.OFFLINE_LONG,
                 os_cause(OSError(errno.ENOSPC, 'x')), os_cause(PermissionError(13, 'x')), os_cause(FileNotFoundError(2, 'x'))):
        _assert_clean(text)


def test_report_rate_limited_and_never_raises(tmp_path, monkeypatch):
    sent = []

    class RB(B):
        def error_report(self, place, message, detail='', pc=''):
            sent.append((place, pc))
            raise ctl.BrokerError('bad', 400)  # 옛 서버 — 올리지 않는다
    c = _controller(tmp_path, monkeypatch, RB())
    monkeypatch.setattr(ctl.threading, 'Thread', lambda target, daemon=None, **k: type('T', (), {'start': lambda self: target()})())
    c.report('ETC 받기', 'x')
    c.report('ETC 받기', 'x')
    c.report('통제정보 받기', 'y')
    assert [p for p, _ in sent] == ['ETC 받기', '통제정보 받기'] and sent[0][1]
