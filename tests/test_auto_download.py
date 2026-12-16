"""128차 관리자 PC 자동 받기·[오늘 마감]: 가짜 broker(상태만), download는 기록만. tmp 폴더만."""
import pytest

from uploader import config
from uploader.errors import BrokerError
from uploader.messages import CLOSE_DAY_WAIT, DOWNLOAD_ADMIN_ONLY
from uploader.webui import controller as ctl
from uploader.webui.controller import Busy, Controller, UserError

DAY = '20261125'


class Stub:
    def __init__(self):
        self.st = {'status': None, 'all_in': False}
        self.requested = []
        self.fail = None

    def etc_merge_status(self, day):
        assert day == '2026-11-25'
        if self.fail:
            raise self.fail
        return dict(self.st)

    def etc_merge_request(self, day):
        if self.fail:
            raise self.fail
        self.requested.append(day)
        return {'ok': True}


@pytest.fixture
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    state = tmp_path / 'state'
    state.mkdir()
    made = []

    def _make(**cfg):
        config.save(str(state), {'name': '배준호', 'token': 't', **cfg})
        stub = Stub()
        c = Controller(str(state), lambda tok: stub, lambda: DAY)
        got = []
        c.download = lambda day, root=None: got.append(day)
        made.append(c)
        return c, stub, got
    yield _make
    for c in made:
        c.close()


def test_no_download_root_never_asks(make):
    c, stub, got = make()
    stub.fail = AssertionError('묻지 않아야 함')
    assert c.auto_tick() is False and got == []
    assert c.state()['close_day_shown'] is False


def test_all_in_and_done_downloads_once_per_merge(make, tmp_path):
    c, stub, got = make(download_root=str(tmp_path))
    stub.st = {'status': '진행', 'all_in': True, 'seq': 1}
    assert c.auto_tick() is False  # 병합이 아직 돌면 기다린다
    stub.st = {'status': '완료', 'all_in': False, 'seq': 1}
    assert c.auto_tick() is False  # 아직 다 안 올라옴
    stub.st = {'status': '완료', 'all_in': True, 'seq': 1}
    assert c.auto_tick() is True and got == [DAY]
    assert c.auto_tick() is False and got == [DAY]  # 같은 병합은 두 번 안 받는다
    stub.st['seq'] = 2  # 누가 다시 올려 다시 병합됨
    assert c.auto_tick() is True and got == [DAY, DAY]


def test_close_day_requests_merge_then_downloads_when_done(make, tmp_path):
    c, stub, got = make(download_root=str(tmp_path))
    c.close_day()
    assert stub.requested == ['2026-11-25'] and c.state()['auto_note'] == CLOSE_DAY_WAIT
    stub.st = {'status': '대기', 'all_in': False, 'seq': 3}
    assert c.auto_tick() is False
    stub.st = {'status': '완료', 'all_in': False, 'seq': 3}
    assert c.auto_tick() is True and got == [DAY]


def test_close_day_not_admin(make, tmp_path):
    c, stub, _ = make(download_root=str(tmp_path))
    stub.fail = BrokerError('bad', status=403)
    with pytest.raises(UserError, match=DOWNLOAD_ADMIN_ONLY):
        c.close_day()
    assert c.closed_day is None


def test_busy_or_offline_waits_for_next_tick(make, tmp_path):
    c, stub, got = make(download_root=str(tmp_path))
    stub.st = {'status': '완료', 'all_in': True, 'seq': 1}

    def busy(day, root=None):
        raise Busy
    c.download = busy
    assert c.auto_tick() is False and c.auto_got is None  # 다음 차례에 다시
    stub.fail = BrokerError('offline')
    assert c.auto_tick() is False
