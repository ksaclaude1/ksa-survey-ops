"""165차 업로더 창의 화면 규칙(uploader.ui.view) + 예전 서버 POST 경로로 보던 controller 동작을 직접 부르기로."""
import threading
import time

import pytest

from uploader import config
from uploader.broker import Broker
from uploader.errors import BrokerError
from uploader.messages import AUTH_DETAIL, BUSY_DEFAULT, PAGE_TEXT as T
from uploader.ui import view as V
from uploader.webui import controller as ctl
from uploader.webui.controller import Busy, Controller, UserError
from uploader.webui.pick import PickBusy
from tests.fake_broker import FakeBroker

DAY = '20261101'


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    romio = tmp_path / 'romio'
    (romio / 'DB').mkdir(parents=True)
    (romio / 'DB' / 'etc.db').write_bytes(b'db')
    (romio / 'Link').mkdir()
    (romio / 'Link' / f'{DAY}_a.link').write_bytes(b'link')
    (tmp_path / 'explorer').mkdir()
    state = tmp_path / 'state'
    state.mkdir()
    config.save(str(state), {'name': '배준호', 'token': 't', 'romio': str(romio), 'explorer_dir': str(tmp_path / 'explorer')})
    with FakeBroker(token='t') as fb:
        c = Controller(str(state), lambda tok: Broker(fb.url, tok, dev=True), lambda: DAY)
        yield c, fb, tmp_path
        c.close()
        end = time.monotonic() + 5
        while c.busy and time.monotonic() < end:
            time.sleep(0.02)


def _wait_idle(c, sec=10):
    end = time.monotonic() + sec
    while c.busy and time.monotonic() < end:
        time.sleep(0.05)


# ---------- 순수 규칙 ----------
def test_wanted_order():
    assert V.wanted({'needs_setup': True, 'needs_paths': True}, None, '20261101') == 'login'
    assert V.wanted({'needs_paths': True}, None, '20261101') == 'download'  # 관리자 PC: 폴더보다 받기
    assert V.wanted({'needs_paths': True}, None, None) == 'paths'
    assert V.wanted({}, 'login', None) == 'login' and V.wanted({}, 'paths', None) == 'paths'
    assert V.wanted({}, None, None) == 'main'


def test_days():
    assert V.iso('20261127') == '2026-11-27' and V.iso('x') == '' and V.iso(None) == ''
    assert V.valid_day('20261127') == '20261127' and V.valid_day('20261131') is None and V.valid_day('2026-11-27') is None
    assert V.day_options('20261125', '20261127') == ['2026-11-27', '2026-11-26', '2026-11-25']
    assert V.day_options('', '20261127') == []


def test_error_text_mapping(caplog):
    assert V.error_text(PickBusy(), T) is None
    assert V.error_text(Busy(), T) == BUSY_DEFAULT and V.error_text(Busy('x'), T) == 'x'  # 12-17 점검: 문구 없는 Busy도 알림
    assert V.error_text(UserError('문구'), T) == '문구'
    assert V.error_text(ValueError(r'D:\secret'), T) == T['retry_later']  # 그 밖의 ValueError 글자는 안 보인다
    assert 'ValueError' in caplog.text  # 12-17 점검: 남긴다(타입만)
    login_e = BrokerError('bad', 429)
    login_e.login = True
    assert V.error_text(login_e, T) == T['login_locked']
    assert V.error_text(BrokerError('bad', 429), T) == T['retry_later']  # 로그인이 아닌 429는 '잠김'이 아니다
    login_e = BrokerError('auth', 401)
    login_e.login = True
    assert V.error_text(login_e, T) == T['login_bad_pin']
    assert V.error_text(BrokerError('auth', 401), T) == AUTH_DETAIL  # 12-17 점검: 그 밖의 401 = 토큰 만료 → 다시 로그인
    assert V.error_text(BrokerError('offline', None), T) == T['offline']
    assert V.error_text(BrokerError('bad', 409), T) == T['retry_later']
    assert V.error_text(RuntimeError(r'D:\secret'), T) == T['retry_later']
    assert 'RuntimeError' in caplog.text and 'secret' not in caplog.text


def test_primary_action():
    assert V.primary_action({'romio_missing': True, 'relogin': True}, T) == 'paths'
    assert V.primary_action({'relogin': True}, T) == 'login'
    assert V.primary_action({'primary': T['edit']}, T) == 'edit'
    assert V.primary_action({'primary': '올리기'}, T) == 'upload'


def test_account_options():
    assert V.account_options({'accounts': ['김', '배'], 'name': '배'}, T) == [('김', '김'), ('배', '배'), (V.ADD, T['account_add'])]
    assert V.account_options({'accounts': ['김'], 'name': '이'}, T)[0] == ('이', '이')


def test_download_view_and_bd():
    S = {'download': {'phase': 'done', 'day': '20261101'}}
    assert V.download_view(S, '20261101', None)['mine'] is False  # 이 창에서 [받기]를 안 눌렀으면 확인부터
    assert V.download_view(S, '20261101', '20261101')['mine'] is True
    assert V.download_view({'download': {'phase': 'running', 'day': 'x'}}, '20261101', None)['mine'] is True
    assert '11월 1일' in V.download_confirm(T, '20261101', 'C:\\r')
    assert V.bd_needs_ask([{'field': False, 'field_done': True, 'video_done': False}])
    assert not V.bd_needs_ask([{'field': True, 'field_done': True, 'video_done': False}])


def test_b178_bd_plan():
    """[수동 완료 처리] 한 줄 저장 → 부를 것들."""
    today = '2026-12-02'
    auto = {'status': '완료', 'start_date': '2026-11-28', 'end_date': '2026-12-01'}
    assert V.bd_plan(auto, '완료', '2026-11-28', '2026-12-01', today) == []
    assert V.bd_plan(auto, '완료', '2026-11-28', '12/01', today) is None
    assert V.bd_plan(auto, '끝', '', '', today) is None
    # 자동 완료를 진행중으로 + 완료일 지우기: 지우기 먼저, 상태 나중(이김)
    assert V.bd_plan(auto, '진행중', '2026-11-28', '', today) == [('dates', 'end', None, True), ('status', '진행중')]
    # 완료일만 고침
    assert V.bd_plan(auto, '완료', '2026-11-28', '2026-12-02', today) == [('dates', 'end', '2026-12-02', False)]
    run = {'status': '진행중', 'start_date': '2026-11-28', 'end_date': None}
    assert V.bd_plan(run, '완료', '2026-11-28', '', today) == [('finish', today)]  # 완료일 비면 오늘
    assert V.bd_plan(run, '완료', '2026-11-28', '2026-11-30', today) == [('finish', '2026-11-30')]  # 빈 완료일은 finish가 채움
    assert V.bd_plan(run, '완료', '2026-11-28', '2026-11-01', today) == [('finish', today), ('dates', 'end', '2026-11-01', False)]
    assert V.bd_plan(run, '진행예정', '', '', today) == [('dates', 'start', None, False), ('status', '진행예정')]


# ---------- controller 동작(예전 POST 경로) ----------
def test_concurrent_upload_second_is_busy(app):
    c, fb, _ = app
    fb.put_delay = 0.5
    barrier = threading.Barrier(2)
    got = []

    def go():
        barrier.wait()
        try:
            c.upload()
            got.append('ok')
        except Busy as e:
            got.append(V.error_text(e, T))
    ts = [threading.Thread(target=go) for _ in range(2)]
    for t in ts:
        t.start()
    for t in ts:
        t.join(10)
    assert sorted(got) == sorted(['ok', '이미 올리는 중입니다. 끝나면 자동으로 마칩니다.'])
    _wait_idle(c)
    assert len(fb.sessions_requests) == 1


def test_state_reflects_job_progress(app):
    c, fb, _ = app
    fb.put_delay = 0.3
    c.upload()
    phases, s = set(), {}
    end = time.monotonic() + 20
    while time.monotonic() < end:
        s = c.state()
        phases.add(s['phase'])
        if s['tone'] == 'ok':
            break
        time.sleep(0.05)
    assert 'uploading' in phases and s['title'] == '오늘 업로드를 마쳤습니다'
    assert fb.complete_calls and fb.finish_calls == []  # 37차 A4: 바운더리를 안 골랐으면 아무것도 안 씀


def test_login_flow(app):
    c, _, tmp_path = app
    config.save(c.sd, {'romio': str(tmp_path / 'romio')})
    c.cfg = config.load(c.sd)
    assert c.state()['needs_setup'] is True
    assert c.names() == ['배준호']
    with pytest.raises(BrokerError) as e:
        c.login('배준호', '0000')
    assert V.error_text(e.value, T) == T['login_bad_pin']
    s = c.login('배준호', '1234') or c.state()
    assert s['needs_setup'] is False and s['name'] == '배준호'


def test_bad_romio_message(app):
    c, _, tmp_path = app
    with pytest.raises(UserError) as e:
        c.set_paths(str(tmp_path / 'nope'), '')
    assert V.error_text(e.value, T) == "ROMIO 폴더를 찾지 못했습니다. 아래 '폴더 바꾸기'로 지정해 주세요."


def test_pick_day(app):
    c, _, _ = app
    assert (c.set_day('20261028') or c.state())['day'] == '20261028'
    with pytest.raises(UserError) as e:
        c.set_day('20991231')
    assert e.value.args[0] == '조사 날짜는 오늘부터 14일 전까지 고를 수 있습니다.'
    s = c.set_day(None) or c.state()
    assert s['day'] == s['today']


def test_boundaries_and_finish(app):
    c, fb, _ = app
    fb.bd_list['boundaries'] = [{'bid': 'B1', 'kind': 'alley', 'assignee': '배준호', 'status': '진행중', 'field': False,
                                 'field_done': False, 'video_done': False}]
    c.rst_bids = ['B1']
    got = c.boundaries()
    assert got['boundaries']['boundaries'][0]['bid'] == 'B1' and got['boundaries']['boundaries'][0]['city'] == '리야드'
    assert c.finish(1, ['B1'], '2026-11-01', True)['finish']['done'] == ['B1']
    for bad in ((1, [], '2026-11-01', False), ('1', ['B1'], '2026-11-01', False), (1, ['B1'], '20261101', False),
                (1, [3], '2026-11-01', False), (1, ['B1'], '2026-11-01', 'yes')):
        with pytest.raises(ValueError):
            c.finish(*bad)
    assert len(fb.finish_calls) == 1


def test_take_boundary(app):
    """178차: 목록 요청에 others, [내 이름으로]는 이번 rst에서 알아본 bid만 보낸다."""
    c, fb, _ = app
    c.rst_bids = ['B1']
    c.boundaries()
    assert fb.bd_calls[-1]['others'] is True
    assert c.take(1, 'B1')['take']['assignee'] == 'me'
    assert fb.finish_calls == [{'action': 'uploader_take', 'city_id': 1, 'bid': 'B1'}]
    for bad in ((1, 'B2'), ('1', 'B1'), (True, 'B1'), (0, 'B1')):
        with pytest.raises(ValueError):
            c.take(*bad)
    assert len(fb.finish_calls) == 1


def test_bd_who():
    T = {'bd_other': '담당: {who}', 'bd_nobody': '담당 없음'}
    assert V.bd_who(T, {'assignee': '김봉근'}) == '담당: 김봉근' and V.bd_who(T, {'assignee': None}) == '담당 없음'
    assert V.fill('{bid}를 {me}로 {x}', bid='A1', me='나') == 'A1를 나로 {x}'


def test_account_switch(app):
    c, _, _ = app
    assert (c.select_account('배준호') or c.state())['name'] == '배준호'
    with pytest.raises(UserError) as e:
        c.select_account('이영희')
    assert e.value.args[0] == '이 PC에 로그인한 적이 없는 조사자입니다. 이름과 PIN으로 추가해 주세요.'
    c.cfg['accounts']['김조사'] = 'tok-b'
    c.busy = True
    try:
        with pytest.raises(UserError) as e:
            c.select_account('김조사')
    finally:
        c.busy = False
    assert e.value.args[0] == '올리던 작업이 끝난 뒤 바꿀 수 있습니다.'
    assert (c.select_account('김조사') or c.state())['name'] == '김조사'


def test_result_asks_now(app):
    c, fb, _ = app
    fb.day_results[DAY] = {'run': None, 'covers_upload': False, 'submitted_at': None, 'km': {'km': 40, 'source': '자동'},
                           'done': None, 'boundaries': [], 'warnings': []}
    s = c.show_result() or c.state()
    assert s['result']['title'] == '오늘 계산 결과'
    end = time.monotonic() + 5
    while c.state()['result']['km'] != '40.0 km' and time.monotonic() < end:
        time.sleep(0.02)
    assert fb.result_calls == [DAY] and c.state()['result']['km'] == '40.0 km'
