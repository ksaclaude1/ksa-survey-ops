"""113차 "오늘 계산 결과": 업로드 뒤 30초마다 my_day_result를 묻고, covers_upload·15분에 멈추고, 올리는 중엔 안 묻는다."""
import datetime
from types import SimpleNamespace

from uploader.messages import RESULT_FAILED, RESULT_QUEUED, RESULT_RUNNING, RESULT_TIMEOUT, result_view
from uploader.webui import controller as ctl
from tests.fake_broker import FakeBroker
from tests.test_webui_controller import DAY, _wait_idle, env  # noqa: F401 — env는 pytest fixture

ISO = f'{DAY[:4]}-{DAY[4:6]}-{DAY[6:]}'
PENDING = {'run': {'id': 1, 'status': 'running', 'requested_at': f'{ISO}T10:00:05+00:00', 'finished_at': None},
           'covers_upload': False, 'submitted_at': f'{ISO}T10:00:00+00:00', 'km': None, 'done': None, 'boundaries': [], 'warnings': []}
DONE = {**PENDING, 'run': {**PENDING['run'], 'status': 'ok', 'finished_at': f'{ISO}T10:04:00+00:00'}, 'covers_upload': True,
        'km': {'km': 112.5, 'source': '시트'}, 'done': {'done_m': 2800, 'main_m': 500, 'rk4_m': 300, 'alley_m': 2000, 'done_boundaries': 1},
        'boundaries': [{'bid': 'ZD_012', 'kind': 'alley', 'links': 3, 'reasons': ['rst'], 'status': '진행중', 'prev_status': '진행예정'},
                       {'bid': 'ZD_013', 'kind': 'alley', 'links': 1, 'reasons': ['done'], 'status': '완료', 'prev_status': '완료'}],
        'warnings': ['배준호 link_md5.txt 없음']}


class Sched:
    """controller._after 대신: 타이머를 걸지 않고 (초, 함수)를 모아 둔다 — 테스트가 fire()로 한 차례씩 돌린다."""

    def __init__(self):
        self.calls = []

    def __call__(self, delay, fn):
        self.calls.append((delay, fn))
        return SimpleNamespace(cancel=lambda: None)

    def fire(self):
        _, fn = self.calls.pop(0)
        fn()


def _uploaded(env, fb):
    make, _, _ = env
    c = make(fb=fb)
    c._after = sched = Sched()
    c.upload()
    _wait_idle(c)
    assert c.state()['title'] == '오늘 업로드를 마쳤습니다'
    return c, sched


def test_polls_after_upload_until_covers_upload(env):
    with FakeBroker(token='t') as fb:
        fb.day_results[DAY] = PENDING
        c, sched = _uploaded(env, fb)
        assert [d for d, _ in sched.calls] == [ctl.RESULT_POLL_SECONDS]  # 올린 뒤 30초부터(바로 묻지 않음)
        assert fb.result_calls == []
        assert c.state()['result']['status'] == '계산 결과를 기다리는 중…'
        sched.fire()
        assert fb.result_calls == [DAY] and [d for d, _ in sched.calls] == [ctl.RESULT_POLL_SECONDS]
        assert c.state()['result']['status'] == RESULT_RUNNING
        fb.day_results[DAY] = DONE
        sched.fire()
        assert fb.result_calls == [DAY, DAY] and sched.calls == []  # covers_upload → 그만 묻는다
        r = c.state()['result']
        assert r['status'].startswith('계산 끝 ') and r['km'] == '112.5 km' and r['sheet'] and r['again']
        assert r['boundaries'][0] == {'bid': 'ZD_012', 'change': '진행예정 → 진행중', 'links': '+3링크'}


def test_stops_after_15_minutes(env):
    with FakeBroker(token='t') as fb:
        fb.day_results[DAY] = PENDING
        c, sched = _uploaded(env, fb)
        while sched.calls:
            sched.fire()
            c._result_until -= ctl.RESULT_POLL_SECONDS  # 시계 대신 남은 시간을 줄인다
        assert len(fb.result_calls) == ctl.RESULT_POLL_LIMIT // ctl.RESULT_POLL_SECONDS == 30  # 업로드 하나에 많아야 30번
        r = c.state()['result']
        assert r['status'] == RESULT_TIMEOUT and r['again'] and not r['polling']


def test_no_request_while_upload_running(env):
    with FakeBroker(token='t') as fb:
        fb.day_results[DAY] = PENDING
        c, sched = _uploaded(env, fb)
        c.busy = True
        sched.fire()
        assert fb.result_calls == [] and len(sched.calls) == 1  # 다음 차례로 미룸
        c.busy = False
        sched.fire()
        assert fb.result_calls == [DAY]


def test_button_asks_now_once_and_error_stops(env):
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        c._after = sched = Sched()
        assert c.state()['result'] is None and c.state()['result_enabled']
        c.show_result()
        c.show_result()  # 묻는 중이면 또 시작하지 않는다
        assert [d for d, _ in sched.calls] == [0]
        fb.result_status = 500
        sched.fire()
        assert sched.calls == [] and c.state()['result']['status'] == RESULT_FAILED
        fb.result_status = None
        fb.day_results[DAY] = DONE
        c.show_result()  # 멈춘 뒤엔 다시 누를 수 있다
        sched.fire()
        assert c.state()['result']['done_boundaries'] == '1개'


def test_result_hidden_for_other_account_or_day(env):
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        c._after = Sched()
        c.show_result()
        assert c.state()['result'] is not None
        c.cfg['name'] = '다른사람'
        assert c.state()['result'] is None


def test_result_view_copy():
    hm = datetime.datetime.fromisoformat(f'{ISO}T10:04:00+00:00').astimezone().strftime('%H:%M')
    v = result_view(DONE, False, False, False)
    assert v['status'] == f'계산 끝 {hm}' and v['tone'] == 'ok'
    assert v['done'] == '골목 2.0 km · 메인 0.5 km · RK4 0.3 km' and v['done_boundaries'] == '1개'
    assert v['boundaries'][1]['change'] == '완료'  # 그대로면 화살표 없음
    assert v['warnings'] == ['배준호 link_md5.txt 없음']
    queued = {**PENDING, 'run': {**PENDING['run'], 'status': 'queued'}}
    assert result_view(queued, True, False, False)['status'] == RESULT_QUEUED
    assert result_view(PENDING, False, True, False)['status'] == RESULT_TIMEOUT
    empty = result_view(None, True, False, False)
    assert empty['km'] == '없음' and empty['boundaries'] == [] and not empty['again']
    failed = {**DONE, 'run': {**DONE['run'], 'status': 'failed'}}
    assert result_view(failed, False, False, False)['tone'] == 'err'
