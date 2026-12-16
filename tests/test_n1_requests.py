"""12-16 N1 업로드 요청(사용자 「N1로그도 실시간으로 보여주고 로그를 남겨놔야 돼」 · 「자동아니야 내가 요청했을 때만」):
업로더가 대기 요청을 가져가 기존 N1 업로드를 돌리고, 단계·iWizard 로그를 서버와 파일에 남긴다. 가짜 broker, tmp 폴더만."""
import pytest

from ci import iwizard_oci as oci
from uploader import config
from uploader.errors import BrokerError
from uploader.webui import controller as ctl
from uploader.webui.controller import Controller

DAY = '20261216'


class Stub:
    def __init__(self):
        self.calls = []
        self.job = None
        self.manual_fail = False
        self.cancelled = False

    def n1_claim(self, worker):
        self.calls.append(('claim', worker))
        job, self.job = self.job, None
        return job

    def n1_manual(self, worker, day):
        self.calls.append(('manual', day))
        if self.manual_fail:
            raise BrokerError('offline', status=None)
        return 11

    def n1_update(self, id, status, name=None, error=None, partial=None, log=None, wizard=None):
        if wizard:  # 12-16 iWizard 켜기 직전 알림 — 그새 취소됐으면 409
            self.calls.append(('wizard', id))
            if self.cancelled:
                raise BrokerError('http', status=409)
            return
        self.calls.append(('update', id, status, name, error, partial, log))

    def n1_par(self):
        return 'https://objectstorage.x/p/SECRETPAR/n/b/o/'

    def updates(self):
        return [c for c in self.calls if c[0] == 'update']


@pytest.fixture
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    started = []
    monkeypatch.setattr(ctl.threading, 'Thread', lambda target, args, daemon: started.append((target, args)) or
                        type('T', (), {'start': lambda self: None})())
    state = tmp_path / 'state'
    state.mkdir()
    root = tmp_path / 'dl'
    root.mkdir()

    def _make(**cfg):
        config.save(str(state), {'name': '배준호', 'token': 't', 'download_root': str(root), **cfg})
        stub = Stub()
        c = Controller(str(state), lambda tok: stub, lambda: DAY)
        return c, stub, started, root, str(state)
    return _make


def run_started(started):
    for target, args in [x for x in started if x[0].__name__ == '_n1_work']:
        target(*args)
    started.clear()


def geojson(root, day):
    folder = oci.n1_dir(str(root), day)
    folder.mkdir(parents=True)
    (folder / 'a.geojson').write_text('{}')


def fake_upload(monkeypatch, fail=None):
    def fake(exe, par, folder, name, log, on_log=None):
        log('iWizard 켜는 중')
        on_log and on_log(f'로그1 PAR {par}')
        if fail:
            raise fail
    monkeypatch.setattr(oci, 'n1_upload', fake)


def test_poll_off_does_nothing(make):
    c, stub, started, root, sd = make()
    stub.job = {'id': 7, 'day': '2026-12-15', 'use_r': True}
    assert c.n1_poll() is False
    assert not stub.calls


def test_poll_runs_claimed_day(make, monkeypatch):
    c, stub, started, root, sd = make(n1_worker=True)
    geojson(root, '20261215')
    fake_upload(monkeypatch)
    stub.job = {'id': 7, 'day': '2026-12-15', 'use_r': False}
    assert c.n1_poll() is True
    run_started(started)
    last = stub.updates()[-1]
    assert last[1:4] == (7, 'done', '20261215_1')
    assert '로그1' in last[6] and '[업로더]' in last[6]
    assert not any(c[0] == 'manual' for c in stub.calls)  # 요청이면 손 기록을 따로 안 만든다
    assert c.n1_poll() is False  # 대기 요청 없음


def test_1216_cancelled_before_wizard_does_not_open_iwizard(make, monkeypatch):
    """12-16 사용자 「아직 iwizard 켜기 전이면 취소」: 켜기 직전 알림이 409(취소됨)면 iWizard를 안 켜고, 서버엔 다시 안 적는다."""
    c, stub, started, root, sd = make(n1_worker=True)
    geojson(root, '20261215')
    opened = []
    monkeypatch.setattr(oci, 'n1_upload', lambda *a, **k: opened.append(1))
    stub.cancelled = True
    stub.job = {'id': 9, 'day': '2026-12-15', 'use_r': True}
    c.n1_poll()
    run_started(started)
    assert opened == []
    assert ('wizard', 9) in stub.calls
    assert not [u for u in stub.updates() if u[2] in ('done', 'failed')]  # 이미 '취소' — 실패로 덮지 않음
    assert '취소됨' in c.n1_note
    assert 'n1_fail' not in config.load(sd) or config.load(sd)['n1_fail'] == {}


def test_1216_n1_cancel_conflict_says_why(make):
    c, stub, *_ = make()
    stub.n1_cancel = lambda id: (_ for _ in ()).throw(BrokerError('http', status=409))
    with pytest.raises(ctl.UserError, match='취소할 수 없습니다'):
        c.n1_cancel(3)


def test_failure_records_error_and_partial(make, monkeypatch):
    c, stub, started, root, sd = make(n1_worker=True)
    geojson(root, '20261215')
    fake_upload(monkeypatch, oci.UploadFailed('중간에 끊김', partial=True))
    stub.job = {'id': 8, 'day': '2026-12-15', 'use_r': True}
    c.n1_poll()
    run_started(started)
    last = stub.updates()[-1]
    assert last[1:3] == (8, 'failed') and last[5] is True and '끊김' in last[4]
    assert config.load(sd)['n1_fail'] == {'20261215': 1}


def test_failure_error_is_redacted(make, monkeypatch):
    """리뷰: 실패 글(iWizard 로그 끝줄)에 주소가 있어도 서버엔 가려서."""
    c, stub, started, root, sd = make(n1_worker=True)
    geojson(root, '20261215')
    fake_upload(monkeypatch, oci.UploadFailed('iWizard 업로드 실패: PUT https://objectstorage.x/p/SECRETPAR/o/a 403', partial=False))
    stub.job = {'id': 5, 'day': '2026-12-15', 'use_r': True}
    c.n1_poll()
    run_started(started)
    last = stub.updates()[-1]
    assert last[2] == 'failed' and 'SECRETPAR' not in last[4] and '[URL]' in last[4]


def test_claimed_but_busy_is_marked_failed(make, monkeypatch):
    c, stub, started, root, sd = make(n1_worker=True)
    c.n1_busy = True
    stub.job = {'id': 9, 'day': '2026-12-15', 'use_r': True}
    assert c.n1_poll() is False  # 바쁘면 가져가지도 않는다
    c.n1_busy = False
    monkeypatch.setattr(c, 'n1_upload', lambda **kw: (_ for _ in ()).throw(ctl.Busy('x')))
    c.n1_poll()
    assert stub.updates()[-1][1:3] == (9, 'failed')


def test_manual_records_row_and_survives_offline(make, monkeypatch):
    c, stub, started, root, sd = make()
    geojson(root, DAY)
    fake_upload(monkeypatch)
    c.n1_upload()
    run_started(started)
    assert ('manual', '2026-12-16') in stub.calls
    assert stub.updates()[-1][1:3] == (11, 'done')
    stub.calls.clear()
    stub.manual_fail = True  # 기록을 못 만들어도 업로드는 한다
    c.n1_upload()
    run_started(started)
    assert not stub.updates() and '마쳤습니다' in c.state()['n1_note']


def test_log_file_written_and_redacted(make, monkeypatch):
    c, stub, started, root, sd = make(n1_worker=True)
    geojson(root, '20261215')
    fake_upload(monkeypatch)
    stub.job = {'id': 7, 'day': '2026-12-15', 'use_r': True}
    c.n1_poll()
    run_started(started)
    f = root / 'N1_Road_control' / 'logs' / '20261215_7.txt'
    text = f.read_text(encoding='utf-8')
    assert '로그1' in text and 'SECRETPAR' not in text
    assert all('SECRETPAR' not in (u[6] or '') for u in stub.updates())


def test_1216_iwizard_request_conflict_says_why(make):
    c, stub, *_ = make()

    def busy(day, names, videos):
        raise BrokerError('http', status=409)
    stub.iwizard_request = busy
    with pytest.raises(ctl.UserError, match='이미 대기·진행 중'):
        c.iwizard_request('2026-12-16', ['가'], [])
    stub.iwizard_request = lambda *a: (_ for _ in ()).throw(BrokerError('offline'))
    with pytest.raises(BrokerError):
        c.iwizard_request('2026-12-16', ['가'], [])