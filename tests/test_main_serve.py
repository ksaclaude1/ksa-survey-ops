"""exe 실행 방식: 한 PC에 서버는 하나만. 이미 떠 있으면 그 창만 띄우고(165차 /api/show), --resume은 창을 숨긴 채 서버+이어올리기,
포트를 남이 쓰면 메시지 상자 후 종료. 포트는 임시 포트로 바꿔 실제 47615·실제 상태 폴더는 건드리지 않는다."""
import os
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

import uploader
import uploader.__main__ as m
from uploader.broker import Broker
from uploader.messages import PORT_TAKEN
from uploader.webui import server as srv
from uploader.webui.controller import Controller


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


@pytest.fixture
def run(tmp_path, monkeypatch):
    """main()의 바깥 세계를 기록기로 바꾼다: 브라우저·메시지 상자·이어올리기·serve_forever."""
    rec = {'browser': [], 'box': [], 'resume': [], 'servers': [], 'shown': []}
    resumed = threading.Event()
    monkeypatch.setattr(m, 'state_dir', lambda: str(tmp_path))
    monkeypatch.setattr(m, 'PORT', _free_port())
    monkeypatch.setattr(m, '_ask_show', lambda port: rec['browser'].append(port))  # 떠 있는 exe에 창 띄우기

    class Win:  # 165차 창 — 진짜 tkinter는 안 띄운다
        visible = False

        def show(self, day=None):
            rec['shown'].append(day)
            self.visible = True
    monkeypatch.setattr(m, '_make_window', lambda controller, poke: Win())
    monkeypatch.setattr(m, '_message_box', lambda text: rec['box'].append(text))
    monkeypatch.setattr(m, '_window_appears', lambda: True)  # 12-17 점검: 같은 세션(창이 뜸)
    monkeypatch.setattr(m, 'resume_loop', lambda broker, sd, **k: (rec['resume'].append(broker.token), resumed.set()))
    monkeypatch.setattr(m, '_serve', lambda server: rec['servers'].append(server))
    monkeypatch.setattr(uploader, 'BROKER_URL', 'https://x.supabase.co/functions/v1/upload-session')
    yield rec, resumed, tmp_path
    for server in rec['servers']:
        server.server_close()


def test_second_instance_opens_browser_only(run, tmp_path):
    rec, _, _ = run
    state = tmp_path / 'other-state'
    state.mkdir()
    c = Controller(str(state), lambda tok: Broker('http://127.0.0.1:9', tok, dev=True), lambda: '20261101')
    first = srv.make_server(port=m.PORT)  # 먼저 떠 있는 우리 서버
    threading.Thread(target=first.serve_forever, args=(0.05,), daemon=True).start()
    try:
        assert m.main([]) == 0
    finally:
        first.shutdown()
        first.server_close()
    assert rec['browser'] == [m.PORT] and rec['shown'] == []
    assert rec['servers'] == [] and rec['resume'] == [] and rec['box'] == []


def test_1217_other_windows_session_says_so(run, tmp_path, monkeypatch):
    """12-17 점검: 포트는 우리 것인데 이 세션에 창이 안 뜸(다른 Windows 사용자) — 말없이 끝내지 않는다."""
    rec, _, _ = run
    monkeypatch.setattr(m, '_window_appears', lambda: False)
    first = srv.make_server(port=m.PORT)
    threading.Thread(target=first.serve_forever, args=(0.05,), daemon=True).start()
    try:
        assert m.main([]) == 0
    finally:
        first.shutdown()
        first.server_close()
    assert rec['box'] == [m.OTHER_SESSION]


def test_1217_broken_config_says_reset(run, tmp_path, monkeypatch):
    rec, resumed, _ = run
    (tmp_path / 'config.json').write_text('{broken', encoding='utf-8')
    shown = threading.Event()
    monkeypatch.setattr(m, '_message_box', lambda text: (rec['box'].append(text), shown.set()))
    assert m.main([]) == 0
    assert shown.wait(5) and rec['box'] == [m.CONFIG_RESET]


def test_second_resume_exits_without_browser(run, tmp_path):
    rec, _, _ = run
    state = tmp_path / 'other-state'
    state.mkdir()
    c = Controller(str(state), lambda tok: Broker('http://127.0.0.1:9', tok, dev=True), lambda: '20261101')
    first = srv.make_server(port=m.PORT)
    threading.Thread(target=first.serve_forever, args=(0.05,), daemon=True).start()
    try:
        assert m.main(['--resume']) == 0
    finally:
        first.shutdown()
        first.server_close()
    assert rec == {'browser': [], 'box': [], 'resume': [], 'servers': [], 'shown': []}


def test_resume_flag_no_browser(run, monkeypatch):
    rec, resumed, tmp_path = run
    monkeypatch.setattr(m, 'load', lambda sd: {'token': 'tok'})
    assert m.main(['--resume']) == 0
    assert resumed.wait(5) and rec['resume'] == ['tok']
    assert rec['browser'] == [] and rec['box'] == [] and rec['shown'] == []  # 창은 숨긴 채
    [server] = rec['servers']
    assert server.server_address == ('127.0.0.1', m.PORT)


def test_no_args_starts_server_and_opens_browser(run, monkeypatch):
    rec, resumed, _ = run
    monkeypatch.setattr(m, 'load', lambda sd: {'token': 'tok'})
    assert m.main([]) == 0
    assert resumed.wait(5)
    assert rec['shown'] == [None] and rec['browser'] == [] and len(rec['servers']) == 1


def test_resume_without_token_serves_but_does_not_resume(run):
    rec, resumed, _ = run
    assert m.main(['--resume']) == 0  # 첫 로그인 전: 화면은 열 수 있어야 한다(홈페이지 버튼)
    assert len(rec['servers']) == 1
    assert not resumed.wait(0.3) and rec['resume'] == []


def test_port_taken_by_other_shows_message(run, caplog):
    rec, _, _ = run

    class Other(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(404)
            self.send_header('Content-Length', '0')
            self.end_headers()

        def log_message(self, *a):
            pass

    other = ThreadingHTTPServer(('127.0.0.1', m.PORT), Other)
    threading.Thread(target=other.serve_forever, args=(0.05,), daemon=True).start()
    try:
        assert m.main([]) == 1
    finally:
        other.shutdown()
        other.server_close()
    assert rec['box'] == [PORT_TAKEN] and rec['browser'] == [] and rec['servers'] == []
    assert PORT_TAKEN == '업로더 화면용 포트 47615를 다른 프로그램이 쓰고 있습니다.'


def test_port_taken_by_silent_listener_shows_message(run):
    rec, _, _ = run
    with socket.socket() as s:  # 받기만 하고 답하지 않는 프로그램
        s.bind(('127.0.0.1', m.PORT))
        s.listen()
        start = time.monotonic()
        assert m.main(['--resume']) == 1
        assert time.monotonic() - start < 10
    assert rec['box'] == [PORT_TAKEN] and rec['servers'] == []


def test_bind_is_exclusive(run, tmp_path):
    # Windows SO_REUSEADDR는 이미 쓰는 포트에도 bind를 허락한다 — 서버 둘이 같은 포트에 뜨면 안 된다
    state = tmp_path / 's'
    state.mkdir()
    c = Controller(str(state), lambda tok: Broker('http://127.0.0.1:9', tok, dev=True), lambda: '20261101')
    first = srv.make_server(port=m.PORT)
    try:
        with pytest.raises(OSError):
            srv.make_server(port=m.PORT)
    finally:
        first.server_close()


def test_resume_bad_broker_url_exits_quietly(run, monkeypatch, caplog):
    rec, _, _ = run
    monkeypatch.setattr(m, 'load', lambda sd: {'token': 't'})
    for broker_url, const in ((None, ''), ('https://evil.example', 'https://x.supabase.co/f')):
        monkeypatch.setattr(uploader, 'BROKER_URL', const)
        argv = ['--resume'] + (['--broker-url', broker_url] if broker_url else [])
        assert m.main(argv) == 0
    assert 'ValueError' in caplog.text and 'evil' not in caplog.text
    assert rec['box'] == [] and rec['servers'] == []


def test_desktop_bad_broker_url_shows_config_message(run, monkeypatch):
    rec, _, _ = run
    monkeypatch.setattr(uploader, 'BROKER_URL', '')
    assert m.main([]) == 1
    assert rec['box'] == ['설정이 비어 있습니다. 관리자에게 연락해 주세요.'] and rec['servers'] == []


def test_free_port_serves_without_pinging(run, monkeypatch, tmp_path):
    # 빈 포트에 ping하면 Windows는 거절을 ~2초 늦게 알린다. 시간 제한에 걸리면 재부팅마다 PORT_TAKEN으로 멈출 수 있었다
    rec, _, _ = run
    pinged = []
    opened = []
    monkeypatch.setattr(m, 'ping', lambda port: pinged.append(port) or 'other')
    monkeypatch.setattr(m, 'setup_logging', opened.append)
    assert m.main(['--resume']) == 0
    assert pinged == [] and len(rec['servers']) == 1 and rec['box'] == []
    assert opened == [str(tmp_path)]  # 서버가 된 쪽만 로그를 연다


def test_second_instance_does_not_open_log(run, tmp_path, monkeypatch):
    rec, _, _ = run
    opened = []
    monkeypatch.setattr(m, 'setup_logging', opened.append)
    state = tmp_path / 'other-state'
    state.mkdir()
    c = Controller(str(state), lambda tok: Broker('http://127.0.0.1:9', tok, dev=True), lambda: '20261101')
    first = srv.make_server(port=m.PORT)
    threading.Thread(target=first.serve_forever, args=(0.05,), daemon=True).start()
    try:
        assert m.main(['--resume']) == 0
    finally:
        first.shutdown()
        first.server_close()
    assert opened == []


class _FakeUpdater:
    """43차: main()이 넘긴 restart를 첫 serve 동안 부른다(새 버전으로 바꿨다고 치고)."""
    made = []

    def __init__(self, exe, version, controller, factory, restart):
        self.exe, self.version, self.restart, self.disabled = exe, version, restart, False
        self.next_exe = None
        self.failed_launch = []
        self.pokes = 0
        _FakeUpdater.made.append(self)

    def poke(self):
        self.pokes += 1

    def launch_failed(self, version):
        self.disabled = True
        self.failed_launch.append(version)


def _restart_setup(run, monkeypatch, relaunch):
    rec, _, _ = run
    _FakeUpdater.made.clear()
    monkeypatch.setattr(m, 'Updater', _FakeUpdater)
    monkeypatch.setattr(m.sys, 'frozen', True, raising=False)
    monkeypatch.setattr(m.sys, '_MEIPASS', os.path.join(os.path.dirname(uploader.__file__), '..', 'supabase', 'functions', '_shared'), raising=False)
    # 55차: 포트를 잡은 뒤 startup(이름·시작 프로그램) + 옛 exe 지우기 스레드 — 진짜 레지스트리·폴더는 안 건드린다
    monkeypatch.setattr(m, 'startup', lambda exe, version: (rec.setdefault('startup', []).append((exe, version)), exe + '.v')[1])
    monkeypatch.setattr(m, 'cleanup_until_done', lambda exe, running, version: rec.setdefault('cleanup', []).append((exe, running, version)))
    monkeypatch.setattr(m, 'relaunch', relaunch)
    monkeypatch.setattr(m, 'ping', lambda port: 'ours')  # 55차 리뷰 I2: 띄운 새 exe가 답함(기본)

    def serve(server):
        rec['servers'].append(server)
        if len(rec['servers']) == 1:
            _FakeUpdater.made[0].next_exe = r'C:\KSA\KSA_Uploader_v99.exe'
            _FakeUpdater.made[0].restart()
    monkeypatch.setattr(m, '_serve', serve)
    return rec


def test_update_restart_relaunches_same_args(run, monkeypatch):
    launched = []
    rec = _restart_setup(run, monkeypatch, lambda exe, args: launched.append((exe, args)))
    assert m.main(['--resume']) == 0
    assert launched == [(r'C:\KSA\KSA_Uploader_v99.exe', ['--resume', '--after-update'])]  # 55차: 받은 새 exe를 띄운다(창 숨김 → --show 없음)
    exe = m.sys.executable
    assert len(rec['servers']) == 1 and rec['startup'] == [(exe, uploader.VERSION)]
    for _ in range(200):  # 지우기는 데몬 스레드
        if 'cleanup' in rec:
            break
        time.sleep(0.01)
    assert rec['cleanup'] == [(exe + '.v', exe, uploader.VERSION)]  # startup이 돌려준 경로 기준으로 지운다
    u = _FakeUpdater.made[0]
    assert u.exe == exe + '.v' and u.version == uploader.VERSION and u.pokes == 1  # 시작할 때 한 번


def test_update_relaunch_failure_keeps_serving(run, monkeypatch):
    def fail(exe, args):
        raise OSError('nope')
    rec = _restart_setup(run, monkeypatch, fail)
    assert m.main(['--resume']) == 0
    assert len(rec['servers']) == 2  # 포트를 다시 잡고 이 프로세스로 계속
    assert _FakeUpdater.made[0].disabled is True


def _flaky_bind(monkeypatch, fails):
    """리뷰 I1: make_server가 fails번 OSError(TIME_WAIT) 뒤 성공."""
    calls = []
    real = srv.make_server

    def fake(port, **kw):
        calls.append(port)
        if len(calls) <= fails:
            raise OSError('in use')
        return real(port=port, **kw)
    monkeypatch.setattr(m, 'make_server', fake)
    monkeypatch.setattr(m, '_sleep', lambda s: None)
    return calls


def test_after_update_retries_bind_without_box(run, monkeypatch):
    rec, _, _ = run
    calls = _flaky_bind(monkeypatch, 3)
    assert m.main(['--resume', '--after-update']) == 0
    assert len(calls) == 4 and len(rec['servers']) == 1 and rec['box'] == []


def test_after_update_gives_up_after_wait(run, monkeypatch):
    rec, _, _ = run
    calls = _flaky_bind(monkeypatch, 10_000)
    t = [0.0]
    monkeypatch.setattr(m, '_clock', lambda: t[0])
    monkeypatch.setattr(m, '_sleep', lambda s: t.__setitem__(0, t[0] + s))
    monkeypatch.setattr(m, 'ping', lambda port: 'free')
    assert m.main(['--resume', '--after-update']) == 1
    assert len(calls) == m.AFTER_UPDATE_WAIT // m.BIND_RETRY + 1 and rec['box'] == [PORT_TAKEN]  # 기다린 뒤에만


def test_normal_start_does_not_retry_bind(run, monkeypatch):
    rec, _, _ = run
    calls = _flaky_bind(monkeypatch, 1)
    monkeypatch.setattr(m, 'ping', lambda port: 'free')
    assert m.main(['--resume']) == 1 and len(calls) == 1


def _fake_time(monkeypatch):
    now = [0.0]
    monkeypatch.setattr(m, '_clock', lambda: now[0])
    monkeypatch.setattr(m, '_sleep', lambda sec: now.__setitem__(0, now[0] + sec))
    return now


def test_update_new_exe_never_answers_keeps_serving(run, monkeypatch):
    """55차 리뷰 I2: 띄운 새 exe가 CONFIRM_WAIT초 안에 /api/ping에 답하지 않으면(뜨다 죽음) 끝나지 않고 포트를 다시 잡아 계속 —
    창에 '새 판을 켜지 못했습니다'(launch_failed), 이 프로세스에선 다시 안 띄움."""
    launched = []
    rec = _restart_setup(run, monkeypatch, lambda exe, args: launched.append(exe))
    pings = []
    monkeypatch.setattr(m, 'ping', lambda port: (pings.append(1), 'free')[1])
    now = _fake_time(monkeypatch)
    assert m.main(['--resume']) == 0
    assert launched == [r'C:\KSA\KSA_Uploader_v99.exe']
    assert len(rec['servers']) == 2  # 다시 포트를 잡고 계속
    assert now[0] >= m.CONFIRM_WAIT and len(pings) >= m.CONFIRM_WAIT // m.CONFIRM_POLL
    u = _FakeUpdater.made[0]
    assert u.failed_launch == [99] and u.disabled is True


def test_update_new_exe_answers_late_then_exits(run, monkeypatch):
    """새 exe가 몇 초 뒤에 답하면 이 프로세스는 끝난다(서버 하나)."""
    rec = _restart_setup(run, monkeypatch, lambda exe, args: None)
    answers = iter(['free', 'free', 'free', 'ours'])
    monkeypatch.setattr(m, 'ping', lambda port: next(answers))
    _fake_time(monkeypatch)
    assert m.main(['--resume']) == 0
    assert len(rec['servers']) == 1 and _FakeUpdater.made[0].failed_launch == []


def test_startup_crash_still_serves(run, monkeypatch):
    """55차 리뷰 M5: startup이 무엇을 던져도 서버는 뜬다(지금 경로로)."""
    rec, _, _ = run
    _FakeUpdater.made.clear()
    monkeypatch.setattr(m, 'Updater', _FakeUpdater)
    monkeypatch.setattr(m.sys, 'frozen', True, raising=False)
    monkeypatch.setattr(m.sys, '_MEIPASS', os.path.join(os.path.dirname(uploader.__file__), '..', 'supabase', 'functions', '_shared'), raising=False)
    monkeypatch.setattr(m, 'startup', lambda exe, version: (_ for _ in ()).throw(TypeError('odd registry value')))
    monkeypatch.setattr(m, 'cleanup_until_done', lambda exe, running, version: rec.setdefault('cleanup', []).append(exe))
    assert m.main(['--resume']) == 0
    assert len(rec['servers']) == 1 and _FakeUpdater.made[0].exe == m.sys.executable


# 110차: --resume은 job 주인의 토큰으로만. 주인 토큰이 없으면 다른 사람 토큰으로 안 올린다
def test_b110_resume_uses_job_owner_token(run, monkeypatch):
    from uploader.job import Job
    from uploader.store import save_job
    rec, resumed, tmp = run
    save_job(Job(day='20261101', files=[], link_md5=None, owner='김조사'), str(tmp))
    cfg = {'name': '배준호', 'token': 'tok-a', 'accounts': {'배준호': 'tok-a', '김조사': 'tok-b'}}
    monkeypatch.setattr(m, 'load', lambda sd: cfg)
    assert m.main(['--resume']) == 0
    assert resumed.wait(5) and rec['resume'] == ['tok-b']


def test_b110_resume_skips_when_owner_token_missing(run, monkeypatch):
    from uploader.job import Job
    from uploader.store import save_job
    rec, resumed, tmp = run
    save_job(Job(day='20261101', files=[], link_md5=None, owner='이영희'), str(tmp))
    monkeypatch.setattr(m, 'load', lambda sd: {'name': '배준호', 'token': 'tok-a', 'accounts': {'배준호': 'tok-a'}})
    assert m.main(['--resume']) == 0
    assert not resumed.wait(0.3) and rec['resume'] == []


def test_b165_update_relaunch_keeps_window_shown(run, monkeypatch):
    """165차: 창이 보이고 있었으면 새 exe 인자에 --show(새 창이 바로 뜬다). 옛 --show는 한 번만."""
    launched = []
    rec = _restart_setup(run, monkeypatch, lambda exe, args: launched.append(args))
    assert m.main(['--show']) == 0
    assert rec['shown'] == [None] and launched == [['--after-update', '--show']]


def test_b165_resume_with_show_opens_window(run):
    rec, _, _ = run
    assert m.main(['--resume', '--after-update', '--show']) == 0
    assert rec['shown'] == [None]


def test_b165_ask_show_falls_back_to_browser_for_old_exe(monkeypatch):
    """리뷰 #4: 떠 있는 게 옛 판(브라우저 화면, /api/show 없음 → 404)이면 예전처럼 브라우저로 그 화면을."""
    opened = []
    monkeypatch.setattr(m.webbrowser, 'open', opened.append)

    class Old(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(404)
            self.send_header('Content-Length', '0')
            self.end_headers()

        def log_message(self, *a):
            pass

    old = ThreadingHTTPServer(('127.0.0.1', 0), Old)
    port = old.server_address[1]
    threading.Thread(target=old.serve_forever, args=(0.05,), daemon=True).start()
    try:
        m._ask_show(port)
    finally:
        old.shutdown()
        old.server_close()
    assert opened == [f'http://127.0.0.1:{port}/']
    new = srv.make_server(port=0, on_show=lambda day: None)  # 새 판(200)이면 브라우저 안 엶
    threading.Thread(target=new.serve_forever, args=(0.05,), daemon=True).start()
    try:
        m._ask_show(new.server_address[1])
    finally:
        new.shutdown()
        new.server_close()
    assert len(opened) == 1


def test_b165_window_failure_shows_message(run, monkeypatch):
    """리뷰 #5: 창을 못 만들면(바탕화면 실행) 안내 상자 — 서버·이어올리기는 그대로. --resume이면 상자 없음."""
    rec, _, _ = run
    monkeypatch.setattr(m, '_make_window', lambda controller, poke: None)
    assert m.main([]) == 0
    assert rec['box'] == [m.WINDOW_FAILED] and len(rec['servers']) == 1
    rec['servers'].pop().server_close()  # 포트를 놓고 다시
    assert m.main(['--resume']) == 0 and rec['box'] == [m.WINDOW_FAILED]
