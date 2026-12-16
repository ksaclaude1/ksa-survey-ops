"""111차: 서버가 옛 업로더를 막는다(426 update_required). 업로더는 X-Uploader-Version을 보내고, 426은 offline이 아니라 'update' —
job은 그대로(새 판이 이어 올린다), 창은 '새 업로더로 바꿔야 합니다', 새 판 확인은 15분 기다리지 않고 바로."""
import urllib.error

from tests.fake_broker import FakeBroker
from tests.test_run import _stage_two_files
from tests.test_update import FakeController, _updater
import uploader
from uploader import broker as broker_mod
from uploader import errors, update
from uploader.broker import Broker
from uploader.errors import BrokerError, status_to_kind
from uploader.messages import UPDATE_REQUIRED_DETAIL, UPDATE_REQUIRED_TITLE, status_view
from uploader.runner import RETRY_SECONDS, run_job
from uploader.store import load_job


def test_426_is_update_not_offline():
    assert status_to_kind(426) == 'update'


def _capture(monkeypatch, status=None):
    seen = []

    def fake_open(req, timeout=None):
        seen.append(dict(req.header_items()))
        raise urllib.error.HTTPError(req.full_url, status or 500, 'x', {}, None)

    monkeypatch.setattr(errors._OPENER, 'open', fake_open)
    return seen


def test_broker_sends_version_and_pokes_on_426(monkeypatch):
    seen = _capture(monkeypatch, 426)
    pokes = []
    monkeypatch.setattr(broker_mod, 'on_update_required', lambda: pokes.append(1))
    try:
        Broker('http://127.0.0.1:1', 't', dev=True).sessions('20261031', [])
    except BrokerError as e:
        assert (e.kind, e.status) == ('update', 426)
    else:
        raise AssertionError('426인데 지나감')
    assert seen[0]['X-uploader-version'] == str(uploader.VERSION)
    assert pokes == [1]


def test_other_errors_do_not_poke(monkeypatch):
    _capture(monkeypatch, 503)
    pokes = []
    monkeypatch.setattr(broker_mod, 'on_update_required', lambda: pokes.append(1))
    try:
        Broker('http://127.0.0.1:1', 't', dev=True).whoami()
    except BrokerError:
        pass
    assert pokes == []


def test_installer_get_sends_version(monkeypatch):
    seen = _capture(monkeypatch)
    try:
        next(update.fetch_installer(Broker('http://127.0.0.1:1', 't', dev=True)))
    except BrokerError:
        pass
    assert seen[0]['X-uploader-version'] == str(uploader.VERSION)


def test_426_keeps_job_waiting(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.sessions_status = 426
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)
    assert result.state == 'update'
    kept = load_job(state_dir)
    assert kept is not None and kept.state == 'update' and not any(f.done for f in kept.files)
    assert 'update' in RETRY_SECONDS  # 대기 job: 자동 다시 시도·--resume이 그대로 들고 있다


def test_update_row_message():
    from uploader.job import Job
    v = status_view(Job(day='20261101', files=[], link_md5=None, state='update'), None)
    assert (v.title, v.detail) == (UPDATE_REQUIRED_TITLE, UPDATE_REQUIRED_DETAIL)
    assert UPDATE_REQUIRED_TITLE == '새 업로더로 바꿔야 합니다'
    assert v.tone == 'wait' and v.primary_enabled


def test_poke_force_skips_throttle(tmp_path, monkeypatch):
    u, *_ = _updater(tmp_path, FakeController(), None)
    started = []
    monkeypatch.setattr(update.threading, 'Thread', lambda target, daemon: type('T', (), {'start': lambda self: started.append(1)})())
    u.clock = lambda: 1000.0
    u.poke()
    u._running = False
    u.poke()
    assert started == [1]  # 15분 안: 그냥 poke는 건너뜀
    u.poke(force=True)
    assert started == [1, 1]  # 426: 바로
    u.poke(force=True)
    assert started == [1, 1]  # 보는 중이면 또 띄우지 않는다
