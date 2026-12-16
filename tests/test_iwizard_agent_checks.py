"""12-17 점검 실행기 v20: 팝업 판정·재시작 단계별 보고·마지막 보고 다시 보내기·코드→한국어·디스크 확인."""
import json
from collections import namedtuple

import pytest

from ci import iwizard_agent as A
from uploader.errors import BrokerError

JOB = {'id': 7, 'claim_token': '0' * 36}


class Broker:
    def __init__(self, fails=()):
        self.fails, self.posts = list(fails), []

    def _post(self, data):
        self.posts.append(data)
        if data['action'] != 'error_report' and self.fails:
            raise self.fails.pop(0)
        return {}


@pytest.fixture(autouse=True)
def _fresh_reports():
    A._reported.clear()


def test_popup_kind():
    assert A.popup_kind(['알림', '업로드 실패']) == 'error'
    assert A.popup_kind(['작업 완료', '']) == 'done'
    assert A.popup_kind(['확인', '네트워크를 다시 연결하시겠습니까?']) == 'unknown'


def test_error_line_shows_offending_line():
    assert A.error_line('[INFO] a\n[ERROR] link.db 읽기 실패\n[INFO] b') == '[ERROR] link.db 읽기 실패'
    assert A.error_line('[INFO] 정상 작업 종료') is None


def test_human_maps_codes_and_keeps_rest():
    msg, code = A.human(RuntimeError('upload_result_uncertain'))
    assert code == 'upload_result_uncertain' and '다시 요청' in msg and 'upload_' not in msg
    msg, code = A.human(RuntimeError('upload_log_error: [ERROR] link.db 읽기 실패'))
    assert code == 'upload_log_error' and '[ERROR] link.db 읽기 실패' in msg
    msg, code = A.human(RuntimeError('download_mismatch(3번 다시 받아도 클라우드와 다름): a.db: 안 받아짐'))
    assert code == 'download_mismatch' and 'a.db: 안 받아짐' in msg
    msg, code = A.human(RuntimeError('etc_merge_timeout'))
    assert code == 'etc_merge_timeout' and 'etc_merge' not in msg
    msg, code = A.human(RuntimeError('upload_stuck_popup: 알림 / 다시 시도할까요?'))
    assert msg.startswith('iWizard 창에 [알림 / 다시 시도할까요?]이 떠서 멈췄습니다')
    msg, code = A.human(ValueError('추출된 SHP 파일이 없습니다.'))
    assert code == 'ValueError' and '추출된 SHP 파일이 없습니다.' in msg


def test_restart_payload_by_stage(tmp_path):
    (tmp_path / 'agent.log').write_text('line a\naccess_token=secret123\n', encoding='utf-8')
    p = A.restart_payload({'job': JOB, 'stage': 'downloading'}, tmp_path)
    assert p['stage'] == 'failed' and '다운로드 중 실행기가 멈췄습니다' in p['error']
    p = A.restart_payload({'job': JOB, 'stage': 'uploading'}, tmp_path)
    assert p['stage'] == 'needs_review' and 'iWizard 업로드 단계' in p['error']
    assert 'uploading' in p['detail'] and 'line a' in p['detail'] and 'secret123' not in p['detail']
    final = A.payload(JOB, 'done', log='x')
    assert A.restart_payload({'job': JOB, 'stage': 'done', 'final': final}, tmp_path) is final


def test_post_final_keeps_record_until_sent(tmp_path):
    record = tmp_path / 'current.json'
    final = A.payload(JOB, 'done')
    record.write_text(json.dumps({'job': JOB, 'final': final}), encoding='utf-8')
    broker = Broker([BrokerError('offline')] * 3)
    assert A.post_final(broker, record, final, waits=(0, 0, 0), sleep=lambda s: None) is False
    assert record.exists()  # 못 보냈으니 다음 바퀴에 또
    assert any(p['action'] == 'error_report' for p in broker.posts)
    # 다시 켜진 뒤: 저장된 완료 보고 그대로 보내고 지운다
    old = json.loads(record.read_text(encoding='utf-8'))
    assert A.post_final(broker, record, A.restart_payload(old, tmp_path), waits=(0,), sleep=lambda s: None) is True
    assert not record.exists() and broker.posts[-1]['stage'] == 'done'


def test_post_final_409_is_lost_claim(tmp_path):
    record = tmp_path / 'current.json'
    record.write_text('{}', encoding='utf-8')
    broker = Broker([BrokerError('bad', 409)])
    assert A.post_final(broker, record, A.payload(JOB, 'done'), waits=(0, 0), sleep=lambda s: None) is True
    assert not record.exists()
    reports = [p for p in broker.posts if p['action'] == 'error_report']
    assert len(reports) == 1 and '인계' in reports[0]['message'] and reports[0]['detail'] == 'HTTP 409'


def test_report_rate_limited_and_never_raises():
    class Boom:
        calls = 0
        def _post(self, _):
            Boom.calls += 1
            raise OSError('net')
    A.report(Boom(), 'p', 'm')
    A.report(Boom(), 'p', 'm')
    assert Boom.calls == 1
    A.report(None, 'p', 'other')


def test_disk_short():
    U = namedtuple('U', 'free')
    usage = lambda d: U(1 * 1024 ** 3 if d.startswith('C') else 50 * 1024 ** 3)  # noqa: E731
    assert A.disk_short(['C:/a', 'C:/b', 'D:/x'], usage=usage) == [('C:\\', 1024 ** 3)]
    assert A.disk_short(['D:/x'], usage=usage) == []


def test_prune_work_only_old_job_folders(tmp_path):
    import os
    for name in ('12', 'shp-20261201-1', 'keep', '13'):
        (tmp_path / name).mkdir()
    old = 1_000_000_000
    for name in ('12', 'shp-20261201-1', 'keep'):
        os.utime(tmp_path / name, (old, old))
    A.prune_work(tmp_path, days=14, now=old + 15 * 86400)
    assert sorted(p.name for p in tmp_path.iterdir()) == ['13', 'keep']


class Log:
    def __init__(self, values):
        self.values = values

    def get_value(self):
        return self.values[0] if len(self.values) == 1 else self.values.pop(0)


class Win:
    def __init__(self, log_values, dialogs=()):
        self.log = Log(list(log_values))
        self.dialogs = list(dialogs)
        self.app = type('App', (), {'is_process_running': lambda s: True, 'windows': lambda s: []})()

    def child_window(self, **_):
        return self.log


def _clock(monkeypatch):
    t = [0.0]
    monkeypatch.setattr(A.time, 'monotonic', lambda: t[0])
    monkeypatch.setattr(A.time, 'sleep', lambda n: t.__setitem__(0, t[0] + n))


def test_wait_upload_error_line_in_message(monkeypatch):
    _clock(monkeypatch)
    monkeypatch.setattr(A, 'popups', lambda w: [])
    win = Win(['', '[INFO] 시작\n[ERROR] GPSLog 없음'])
    with pytest.raises(RuntimeError, match=r'upload_log_error: \[ERROR\] GPSLog 없음'):
        A.wait_upload(win, '', lambda: None)


def test_wait_upload_unknown_popup_with_idle_log_fails(monkeypatch):
    _clock(monkeypatch)
    dialog = type('D', (), {'handle': 5})()
    monkeypatch.setattr(A, 'popups', lambda w: [dialog])
    monkeypatch.setattr(A, 'dialog_texts', lambda d: ['알림', '서버에 다시 연결할까요?'])
    win = Win(['[INFO] 업로드 중'])
    with pytest.raises(RuntimeError, match='upload_popup_unknown: 알림 / 서버에 다시 연결할까요'):
        A.wait_upload(win, '', lambda: None)
    assert A.time.monotonic() >= 120


def test_wait_upload_done_popup_without_button_stuck_15min(monkeypatch):
    _clock(monkeypatch)
    dialog = type('D', (), {'handle': 5})()
    monkeypatch.setattr(A, 'popups', lambda w: [dialog])
    monkeypatch.setattr(A, 'dialog_texts', lambda d: ['작업 완료'])
    monkeypatch.setattr(A, 'ok_buttons', lambda d: [])
    win = Win(['[INFO] 업로드 중'])
    with pytest.raises(RuntimeError, match='upload_stuck_popup'):
        A.wait_upload(win, '', lambda: None)
    assert A.time.monotonic() >= 900
