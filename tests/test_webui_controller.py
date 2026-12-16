"""웹 화면 컨트롤러: tk MainWindow가 하던 판단(잠금·남은 job·지난날·다시 시도)을 그대로 지키는지."""
import logging
import os
import threading
import time

import pytest

from uploader import config
from uploader.broker import Broker
from uploader.errors import BrokerError
from uploader.job import FileEntry, Job
from uploader.messages import ALREADY_UPLOADING, JUST_TRIED, RETRYING, RST_NOT_FOUND, ROMIO_NOT_FOUND, STILL_WAITING
from uploader.resume import job_lock
from uploader.store import load_job, save_job
from uploader.webui import controller as ctl
from uploader.webui.controller import Busy, Controller, UserError
from tests.fake_broker import FakeBroker

DAY = '20261101'


@pytest.fixture
def env(tmp_path, monkeypatch):
    """tmp 폴더만: ROMIO·rst·탐색기 폴더 모두 tmp, 실데이터 기본 경로는 tmp의 없는 폴더로 바꾼다."""
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    romio = tmp_path / 'romio'
    (romio / 'DB').mkdir(parents=True)
    (romio / 'DB' / 'etc.db').write_bytes(b'db')
    (romio / 'Link').mkdir()  # 37차: 링크가 있어야 올린다
    (romio / 'Link' / f'{DAY}_a.link').write_bytes(b'link')
    (romio / 'Log').mkdir()
    (romio / 'Log' / f'{DAY}_a.gwl').write_bytes(b'log')
    (tmp_path / 'explorer').mkdir()
    state = tmp_path / 'state'
    state.mkdir()
    made = []

    def make(token='t', fb=None, **cfg):
        base = {'name': '배준호', 'romio': str(romio), 'explorer_dir': str(tmp_path / 'explorer')}
        if token:
            base['token'] = token
        config.save(str(state), {**base, **cfg})
        url = fb.url if fb else 'http://127.0.0.1:9'  # 9 = 닫힌 포트(오프라인)
        c = Controller(str(state), lambda tok: Broker(url, tok, dev=True), lambda: DAY)
        made.append(c)
        return c
    yield make, str(state), tmp_path
    for c in made:
        c.close()
        _wait_idle(c)


def _wait_idle(c, seconds=5.0):
    end = time.monotonic() + seconds
    while c.busy and time.monotonic() < end:
        time.sleep(0.02)
    assert not c.busy


def _staged_job(state, day, state_name, done=False):
    path = os.path.join(state, 'staging', day, 'DB', 'etc.db')
    save_job(Job(day=day, files=[FileEntry(rel='DB/etc.db', path=path, size=1, md5='a' * 32, done=done)],
                 link_md5=None, state=state_name), state)


def test_state_reflects_job_progress(env):
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        fb.put_delay = 0.3
        c = make(fb=fb)
        first = c.state()
        assert first['title'] == '아직 안 올렸습니다' and first['needs_setup'] is False
        assert [f['count'] for f in first['files'][:3]] == ['1개', '없음', '1개']  # 조사DB·GPS 기록·주행 로그
        c.upload()
        seen = []
        while c.busy:
            s = c.state()
            seen.append((s['phase'], tuple(s['progress']) if s['progress'] else None))
            time.sleep(0.05)
        assert ('uploading', (0, 3)) in seen or ('uploading', (1, 3)) in seen  # DB·Log·Link
        done = c.state()
    assert done['title'] == '오늘 업로드를 마쳤습니다' and done['tone'] == 'ok'
    assert done['primary'] == '조사DB 수정' and done['date'] == '11월 1일 일요일'
    assert len(fb.sessions_requests) == 1


def test_login_then_state_not_setup(env):
    make, state, _ = env
    with FakeBroker(token='tok-1', name='김조사') as fb:
        c = make(token=None, fb=fb)
        assert c.state()['needs_setup'] is True
        assert c.names() == ['김조사']
        with pytest.raises(BrokerError) as e:
            c.login('김조사', '0000')
        assert e.value.kind == 'auth' and c.state()['needs_setup'] is True
        c.login('김조사', '1234')
        s = c.state()
    assert s['needs_setup'] is False and s['name'] == '김조사'
    assert config.load(state)['token'] == 'tok-1'


def test_login_resumes_auth_job(env):
    make, state, _ = env
    _staged_job(state, DAY, 'auth')
    with FakeBroker(token='new') as fb:
        c = make(fb=fb)
        s = c.state()
        assert s['primary'] == '다시 로그인' and s['relogin'] is True
        started = []
        c._start = lambda action, day, silent=False: started.append(action)  # 실제 업로드 대신 무엇을 시작하는지만
        c.login('배준호', '1234')
    assert load_job(state).state == 'pending' and started == ['retry']


def test_lock_held_elsewhere_shows_progress_and_refuses(env):
    make, state, _ = env
    staged = os.path.join(state, 'staging', '20261031')
    files = [FileEntry(rel='DB/etc.db', path=os.path.join(staged, 'DB', 'etc.db'), size=1, md5='a' * 32, done=True),
             FileEntry(rel='Log/a.gwl', path=os.path.join(staged, 'Log', 'a.gwl'), size=1, md5='b' * 32)]
    save_job(Job(day='20261031', files=files, link_md5=None), state)
    c = make()
    with job_lock(state) as mine:  # --resume이 쥔 상황
        assert mine
        s = c.state()
        assert s['title'] == '올리는 중입니다' and s['progress'] == [1, 2]
        assert s['primary_enabled'] and not s['secondary_enabled']  # 18차: primary는 회색 아님
        with pytest.raises(Busy, match=ALREADY_UPLOADING):  # --resume이 올리는 중: 알림만, 두 번째 업로드 없음
            c.upload()
        for call in (c.skip, c.retry):
            with pytest.raises(Busy):
                call()
        assert not c.busy
    assert c.state()['title'] == '아직 안 올렸습니다'  # 지난날 pending: 처음 화면(누르면 그것부터 끝낸다)


def test_unexpected_worker_error_shows_failed_row(env, monkeypatch, caplog):
    make, _, _ = env

    def broken_stage(*args, **kwargs):
        raise OSError(r'D:\secret\path')

    monkeypatch.setattr(ctl, 'stage', broken_stage)
    c = make()
    with caplog.at_level(logging.ERROR):
        c.upload()
        _wait_idle(c)
    s = c.state()
    assert s['title'] == '업로드에 실패했습니다' and s['primary'] == '다시 시도' and s['primary_enabled']
    assert 'secret' not in caplog.text and 'OSError' in caplog.text


def test_second_call_while_running_is_busy(env, monkeypatch):
    make, _, _ = env
    release = threading.Event()
    monkeypatch.setattr(ctl, 'perform', lambda *a, **k: release.wait(5))
    c = make()
    c.upload()
    s = c.state()
    assert s['phase'] == 'staging' and s['primary_enabled']
    with pytest.raises(Busy, match=ALREADY_UPLOADING):
        c.upload()
    with pytest.raises(Busy):
        c.skip()
    release.set()


def test_past_day_failed_job_offers_today(env):
    make, state, _ = env
    _staged_job(state, '20261031', 'failed')
    s = make().state()
    assert s['title'] == '아직 안 올렸습니다' and s['primary_enabled'] and s['secondary_enabled']
    assert '지난 업로드(10월 31일) 실패분은' in s['extra']


def test_past_day_waiting_job_shows_its_date(env):
    make, state, _ = env
    _staged_job(state, '20261031', 'offline')
    c = make()
    assert c.state()['date'] == '10월 31일 업로드'


def test_missing_romio_rejects_upload_with_message(env, tmp_path):
    make, _, _ = env
    c = make(romio=str(tmp_path / 'gone'))
    s = c.state()
    assert s['extra'] == ROMIO_NOT_FOUND and s['primary_enabled'] and s['romio_missing']  # 화면은 누르면 폴더 칸을 연다
    with pytest.raises(ValueError, match="ROMIO 폴더를 찾지 못했습니다"):
        c.upload()
    assert not c.busy


def test_set_paths_validates_and_saves(env, tmp_path):
    make, state, _ = env
    c = make()
    with pytest.raises(ValueError, match=ROMIO_NOT_FOUND):
        c.set_paths(str(tmp_path / 'nope'), '')
    with pytest.raises(ValueError, match=RST_NOT_FOUND):
        c.set_paths(str(tmp_path / 'romio'), str(tmp_path / 'nope'))
    (tmp_path / 'rst').mkdir()
    c.set_paths(str(tmp_path / 'romio'), str(tmp_path / 'rst'))
    saved = config.load(state)
    assert saved['romio'] == str(tmp_path / 'romio') and saved['rst_dir'] == str(tmp_path / 'rst')
    assert c.state()['rst_dir'] == str(tmp_path / 'rst')


def test_rst_default_only_when_folder_exists(env, monkeypatch, tmp_path):
    make, _, _ = env
    c = make()
    assert c.state()['rst_dir'] == ''
    assert not (tmp_path / 'no-rst').exists()  # 읽기만, 만들지 않는다
    (tmp_path / 'default-rst').mkdir()
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'default-rst'))
    assert c.state()['rst_dir'] == str(tmp_path / 'default-rst')


def test_offline_run_arms_auto_retry(env):
    make, state, _ = env
    c = make()  # 닫힌 포트: 오프라인
    c.upload()
    _wait_idle(c)
    assert load_job(state).state == 'offline'
    assert c._timer is not None and c._timer.interval == 60
    assert c.state()['title'] == '업로드 대기 중 (인터넷 연결 안 됨)'
    assert c.unfinished()


def test_stale_timer_callback_keeps_newer_timer(env):
    make, _, _ = env
    c = make()
    newer = threading.Timer(999, lambda: None)  # 시작 안 함: 자리만 차지
    c._timer = newer
    c._auto_retry()  # 이미 취소됐는데 _mu를 기다리다 늦게 들어온 옛 타이머 콜백
    assert c._timer is newer


def test_close_wins_over_worker_finishing_later(env, monkeypatch):
    make, state, _ = env
    release = threading.Event()

    def slow_offline(action, day, broker, sd, *a, **k):
        release.wait(5)
        _staged_job(sd, DAY, 'offline')

    monkeypatch.setattr(ctl, 'perform', slow_offline)
    c = make()
    c.upload()
    c.close()
    release.set()
    _wait_idle(c)
    assert c._timer is None  # 닫은 뒤 끝난 작업이 타이머를 다시 걸지 않는다
    c.state()
    assert c._timer is None


def test_upload_on_auth_job_refuses_with_relogin_copy(env):
    make, state, _ = env
    _staged_job(state, DAY, 'auth')
    c = make()
    c.state()
    with pytest.raises(UserError, match='다시 로그인해 주세요'):
        c.upload()
    assert not c.busy and load_job(state).state == 'auth'


def test_paths_step_until_folder_saved(env, tmp_path):
    make, _, _ = env
    c = make()
    assert c.state()['needs_paths'] is False
    c.cfg.pop('romio')
    assert c.state()['needs_paths'] is True
    c.set_paths(str(tmp_path / 'romio'), '')
    assert c.state()['needs_paths'] is False


def test_set_paths_registers_startup_only_in_exe(env, tmp_path, monkeypatch):
    import sys
    make, _, _ = env
    calls = []
    monkeypatch.setattr(ctl, 'register_startup', calls.append)
    c = make()
    c.set_paths(str(tmp_path / 'romio'), '')
    assert calls == []  # 개발 중엔 venv python을 시작 프로그램에 올리지 않는다
    monkeypatch.setattr(sys, 'frozen', True, raising=False)
    c.set_paths(str(tmp_path / 'romio'), '')
    assert calls == [sys.executable]


def test_set_paths_startup_failure_still_saves(env, tmp_path, monkeypatch, caplog):
    import sys
    make, state, _ = env

    errors = [PermissionError(r'C:\secret'), ValueError(r'C:\secret"quote')]  # ValueError = 경로에 인용부호

    def denied(path):
        raise errors.pop(0)

    monkeypatch.setattr(ctl, 'register_startup', denied)
    c = make()
    monkeypatch.setattr(sys, 'frozen', True, raising=False)  # 만든 뒤에(규칙 파일은 개발 경로에서 읽게)
    for kind in ('PermissionError', 'ValueError'):
        c.cfg.pop('romio')
        with caplog.at_level(logging.ERROR):
            c.set_paths(str(tmp_path / 'romio'), '')
        assert config.load(state)['romio'] == str(tmp_path / 'romio')
        assert kind in caplog.text and 'secret' not in caplog.text


def test_state_carries_page_text(env):
    make, _, _ = env
    s = make().state()
    assert s['text']['skip_ok'] == '알리기' and s['progress_text'] is None


# ---------- [조사DB 수정] (5차 D) ----------
def _run(c, call):
    call()
    _wait_idle(c, 10)
    return c.state()


def test_edit_done_reupload_done(env, tmp_path):
    """완료 → 수정(다시 올리기) → 완료: 바뀐 파일만 올리고 edit를 보내며, Drive에만 남은 파일은 지우지 않고 센다."""
    make, state, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        done = _run(c, c.upload)
        assert done['primary'] == '조사DB 수정' and done['secondary'] is None
        assert done['edit_none_shown'] and not done['edit_none_enabled']
        assert done['edit_none_reason'] == '이미 올린 파일이 있어 조사DB 없음으로 바꿀 수 없습니다.'
        assert 'edit' not in fb.sessions_requests[0] and 'edit' not in fb.complete_calls[-1]

        (tmp_path / 'romio' / 'DB' / 'etc.db').write_bytes(b'db-changed')
        os.remove(tmp_path / 'romio' / 'Log' / f'{DAY}_a.gwl')
        again = _run(c, c.upload)

    assert fb.sessions_requests[-1]['edit'] is True and fb.complete_calls[-1]['edit'] is True
    assert fb.put_count == {'DB/etc.db': 2, f'Log/{DAY}_a.gwl': 1, f'Link/{DAY}_a.link': 1}  # 같은 파일은 다시 안 올림
    assert again['title'] == '오늘 업로드를 마쳤습니다' and again['primary'] == '조사DB 수정'
    assert again['detail'] == '파일 2개, 0.0 MB를 올렸습니다.'  # 기록은 최신 것으로(DB·링크)
    assert again['extra'] == 'Drive에만 있는 파일 1개(지우지 않음)'
    assert load_job(state) is None


def test_edit_none_then_reupload_becomes_upload_day(env):
    """없음 → 수정(다시 올리기) → 업로드 완료. 없음 행에선 '없음으로 바꾸기'를 숨긴다."""
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        none = _run(c, c.skip)
        assert none['title'] == '오늘은 조사DB 없음으로 알렸습니다' and none['primary'] == '조사DB 수정'
        assert none['secondary'] is None and not none['edit_none_shown']
        up = _run(c, c.upload)
    assert up['title'] == '오늘 업로드를 마쳤습니다'
    assert [c_['skipped'] for c_ in fb.complete_calls] == [True, False] and fb.complete_calls[-1]['edit'] is True


def test_edit_none_switch_refused_when_files_uploaded(env):
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        _run(c, c.upload)
        calls = len(fb.complete_calls)
        with pytest.raises(UserError) as e:
            c.skip()
    assert e.value.args[0] == '이미 올린 파일이 있어 조사DB 없음으로 바꿀 수 없습니다.'
    assert len(fb.complete_calls) == calls and not c.busy


def test_interrupted_edit_resumes_with_edit_flag(env):
    """수정 업로드가 끊기면 job.json에 edit가 남아, 다시 시도(또는 --resume)도 edit로 이어 올린다."""
    make, state, tmp_path = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        _run(c, c.upload)
        (tmp_path / 'romio' / 'DB' / 'etc.db').write_bytes(b'db-changed')
        fb.sessions_status = 503
        _run(c, c.upload)
        job = load_job(state)
        assert job is not None and job.edit is True and job.state != 'done'
        fb.sessions_status = None
        done = _run(c, c.retry)
    assert done['title'] == '오늘 업로드를 마쳤습니다'
    assert fb.sessions_requests[-1]['edit'] is True and fb.complete_calls[-1]['edit'] is True


def test_edit_over_daily_limit_shows_edit_limit_row(env):
    """수정이 상한(429)에 걸리면 이유가 보이는 실패 행. 먼저 올린 완료 기록·서버 쪽은 그대로. 일반 업로드의 429는 예전 문구."""
    make, state, tmp_path = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        fb.sessions_status = 429
        plain = _run(c, c.upload)
        assert plain['title'] == '업로드에 실패했습니다'
        fb.sessions_status = None
        _run(c, c.retry)
        (tmp_path / 'romio' / 'DB' / 'etc.db').write_bytes(b'db-changed')
        fb.sessions_status = 429
        s = _run(c, c.upload)
        assert s['title'] == '오늘 수정 한도를 넘었습니다' and s['detail'] == '관리자에게 연락해 주세요.'
        assert load_job(state).edit_limit is True
        fb.sessions_status = None
        done = _run(c, c.retry)
    assert done['title'] == '오늘 업로드를 마쳤습니다'


def test_waiting_job_retry_now_then_still_waiting_notice(env):
    """18차: 대기(offline) 행의 [지금 다시 시도] = 그 job을 바로 다시 돌린다. 또 대기로 끝나면 알림 줄."""
    make, state, _ = env
    _staged_job(state, DAY, 'offline')
    c = make()  # 닫힌 포트: 다시 해도 offline
    s = c.state()
    assert s['primary'] == '지금 다시 시도' and s['primary_enabled'] and s['extra'] is None
    c.upload()
    _wait_idle(c)
    s = c.state()
    assert load_job(state).state == 'offline' and s['extra'] == STILL_WAITING
    assert len(load_job(state).files) == 1  # 새로 모으지 않고 같은 job


def test_offline_cooldown_is_30s(env):
    """인터넷·서버 대기는 사람 쿨다운 30초: 29초 뒤엔 알림만, 31초 뒤엔 다시 시도(자동 60초보다 빨리)."""
    make, state, _ = env
    _staged_job(state, DAY, 'offline')
    with FakeBroker(token='t') as fb:
        fb.sessions_status = 503  # server_wait(5xx): offline과 같은 30초
        c = make(fb=fb)
        c.upload()
        _wait_idle(c)
        assert load_job(state).state in ('offline', 'server_wait') and len(fb.sessions_requests) == 1
        c._last_try -= 29
        with pytest.raises(Busy, match=JUST_TRIED):
            c.upload()
        assert len(fb.sessions_requests) == 1
        c._last_try -= 2  # 31초
        c.upload()
        _wait_idle(c)
        assert len(fb.sessions_requests) == 2


def test_retry_now_cooldown_does_not_burn_sessions(env):
    """I1: 방금 다시 시도했으면(60초 안) 또 눌러도 주소를 다시 받지 않는다(하루 발급 예산 보호). 버튼은 켜진 채 알림만."""
    make, state, _ = env
    _staged_job(state, DAY, 'quota')
    with FakeBroker(token='t') as fb:
        fb.sessions_status = 507
        c = make(fb=fb)
        c.upload()
        _wait_idle(c)
        assert load_job(state).state == 'quota' and len(fb.sessions_requests) == 1
        for _ in range(3):
            with pytest.raises(Busy, match=JUST_TRIED):
                c.upload()
        assert not c.busy and len(fb.sessions_requests) == 1 and c.state()['primary_enabled']
        c._last_try -= 61  # quota는 자동 다시 시도 간격(600초)과 같다: 61초 뒤에도 아직
        with pytest.raises(Busy, match=JUST_TRIED):
            c.upload()
        assert len(fb.sessions_requests) == 1
        c._last_try -= 540  # 600초가 지나면 다시 누를 수 있다
        c.upload()
        _wait_idle(c)
        assert len(fb.sessions_requests) == 2


def test_silent_auto_retry_click_says_retrying(env, monkeypatch):
    """M2: 대기 행이 보이는 채 조용한 자동 다시 시도가 도는 중: '이미 올리는 중' 대신 다시 시도 중 문구."""
    make, state, _ = env
    _staged_job(state, DAY, 'offline')
    release = threading.Event()
    monkeypatch.setattr(ctl, 'perform', lambda *a, **k: release.wait(5))
    c = make()
    c.state()
    with c._mu:
        c._start('retry', DAY, silent=True)
    with pytest.raises(Busy, match=RETRYING):
        c.upload()
    release.set()


def test_read_error_click_gives_notice(env, monkeypatch):
    """M3: job.json을 읽다 OSError(--resume이 바꾸는 찰나)여도 클릭에 알림 문구가 있다."""
    make, _, _ = env
    c = make()

    def boom(day):
        raise OSError
    monkeypatch.setattr(c, '_read', boom)
    with pytest.raises(Busy, match=ALREADY_UPLOADING):
        c.upload()


def test_retry_now_wakes_sleeping_resume(env):
    """--resume(같은 프로세스)이 대기 job을 두고 쉬는 중: [지금 다시 시도]는 새 업로드를 띄우지 않고 그쪽을 깨운다."""
    make, state, _ = env
    _staged_job(state, DAY, 'offline')
    c = make()
    woke = threading.Event()
    with job_lock(state) as mine:
        assert mine
        t = threading.Thread(target=lambda: (c.resume_sleep(30), woke.set()))
        t.start()
        end = time.monotonic() + 5
        while not c._resume_sleeping and time.monotonic() < end:
            time.sleep(0.01)
        assert c.state()['primary_enabled']
        c._last_try = None  # resume_sleep이 남긴 시각(방금 시도)을 지워 쿨다운 밖으로
        with pytest.raises(Busy, match=RETRYING):  # M1: 깨운 뒤 화면에 알림
            c.upload()
        assert woke.wait(5) and not c.busy
        t.join(5)
        with pytest.raises(Busy, match=JUST_TRIED):  # 방금 깨웠으니 또 누르면 쿨다운(M5)
            c.upload()


def test_link_required_blocks_whole_upload(env, tmp_path):
    """37차: 링크 파일이 없으면 아무것도 올리지 않는다(사람에게 알림), 링크만 있어도·링크 + 일부만 있어도 올린다."""
    from uploader.messages import LINK_REQUIRED
    make, _, _ = env
    link = tmp_path / 'romio' / 'Link' / f'{DAY}_a.link'
    link.unlink()
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        with pytest.raises(UserError) as e:
            c.upload()
        assert e.value.args[0] == LINK_REQUIRED
        assert fb.sessions_requests == [] and fb.put_count == {}  # 하나도 안 올림
        assert c.state()['extra'].startswith(LINK_REQUIRED)  # 화면 안내 줄
        link.write_bytes(b'link')
        os.remove(tmp_path / 'romio' / 'Log' / f'{DAY}_a.gwl')  # 링크 + 일부(DB)만
        done = _run(c, c.upload)
    assert done['title'] == '오늘 업로드를 마쳤습니다'
    assert fb.put_count == {'DB/etc.db': 1, f'Link/{DAY}_a.link': 1}



@pytest.mark.parametrize('with_link', [False, True])
def test_link_rule_after_finishing_earlier_day_job(env, tmp_path, with_link):
    """37차 리뷰 I2: 남은 앞 날 job(run_existing)을 먼저 끝낸 뒤에도 오늘 링크 검사 — 없으면 앞 날 것만 끝내고 오늘 것은 하나도 안 올림."""
    from uploader.messages import LINK_REQUIRED
    make, state, _ = env
    prev = os.path.join(state, 'staging', '20261031', 'DB')
    os.makedirs(prev)
    with open(os.path.join(prev, 'etc.db'), 'wb') as f:
        f.write(b'old')
    import hashlib
    save_job(Job(day='20261031', files=[FileEntry(rel='DB/etc.db', path=os.path.join(prev, 'etc.db'), size=3,
                                                  md5=hashlib.md5(b'old').hexdigest())], link_md5=None), state)
    if not with_link:
        (tmp_path / 'romio' / 'Link' / f'{DAY}_a.link').unlink()
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        s = _run(c, c.upload)
    days = [r['day'] for r in fb.sessions_requests]
    assert days[0] == '20261031' and [x['day'] for x in fb.complete_calls][0] == '20261031'  # 앞 날 job은 끝남
    if with_link:
        assert days == ['20261031', DAY] and fb.put_count.get(f'Link/{DAY}_a.link') == 1
    else:
        assert days == ['20261031'] and all(x['day'] == '20261031' for x in fb.complete_calls)  # 오늘 것은 없음
        assert s['extra'] == LINK_REQUIRED and not c.crashed


# ---------- 43차: 조사 날짜 골라 올리기 ----------
PAST = '20261030'


def _past_files(tmp_path, day=PAST):
    (tmp_path / 'romio' / 'Link' / f'{day}_a.link').write_bytes(b'old-link')
    (tmp_path / 'romio' / 'Log' / f'{day}_a.gwl').write_bytes(b'old-log')


def test_pick_day_rediscovers_and_uploads_that_day_with_edit(env):
    """날짜를 고르면 그 날 파일로 다시 모으고, 그 날로 edit:true(이미 끝낸 지난날도 교체), 끝나면 그날 다시 계산 안내.
    오늘 기록은 그대로 남는다(날짜마다 기록)."""
    make, state, tmp_path = env
    _past_files(tmp_path)
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        today = _run(c, c.upload)
        assert today['title'] == '오늘 업로드를 마쳤습니다'
        c.set_day(PAST)
        s = c.state()
        assert s['day'] == PAST and s['today'] == DAY and s['day_min'] == '20261018'
        assert s['date'] == '10월 30일 금요일' and s['title'] == '아직 안 올렸습니다'
        assert s['primary'] == '조사DB 올리기' and s['secondary'] == '조사DB 없음'  # 지난 날엔 '오늘' 빼고
        assert [f['count'] for f in s['files']][:3] == ['1개', '없음', '1개']  # 그 날 파일(DB는 날짜와 무관)
        done = _run(c, c.upload)
    assert fb.sessions_requests[-1]['day'] == PAST and fb.sessions_requests[-1]['edit'] is True
    assert fb.complete_calls[-1]['day'] == PAST and fb.complete_calls[-1]['edit'] is True
    assert sorted(f['rel'] for f in fb.sessions_requests[-1]['files'])[1:] == [f'Link/{PAST}_a.link', f'Log/{PAST}_a.gwl']
    assert done['tone'] == 'ok' and done['extra'] == '2026-10-30 자료로 올렸습니다 — 그날 다시 계산합니다'
    c.set_day(None)
    back = c.state()
    assert back['day'] == DAY and back['title'] == '오늘 업로드를 마쳤습니다'


def test_pick_day_range(env):
    make, _, _ = env
    c = make()
    for bad in ('20261102', '20261017', '2026-10-30', '20261032', 1):
        with pytest.raises(UserError):
            c.set_day(bad)
    c.set_day('20261018')  # 14일 전
    assert c.state()['day'] == '20261018'
    c.set_day(DAY)  # 오늘 = 고른 것 없음
    assert c.pick is None


def test_pick_old_day_says_no_recompute(env):
    make, _, tmp_path = env
    _past_files(tmp_path, '20261020')
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        c.set_day('20261020')
        done = _run(c, c.upload)
    assert done['extra'] == '2026-10-20 자료로 올렸습니다. 7일이 지난 날이라 다시 계산하지는 않습니다.'


def test_pick_day_link_required_same_rule(env):
    """37차 R12 그대로: 그 날 링크가 없으면 아무것도 안 올린다."""
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        c.set_day(PAST)  # PAST엔 링크 파일이 없다
        with pytest.raises(UserError):
            c.upload()
    assert fb.sessions_requests == []


# ---------- 43차: 새 버전으로 바꾸기 ----------
def test_update_waits_for_idle_and_blocks_new_uploads(env):
    from uploader.messages import UPDATE_FAILED, UPDATING
    make, state, _ = env
    with FakeBroker(token='t') as fb:
        fb.put_delay = 0.3
        c = make(fb=fb)
        c.upload()
        assert c.begin_update() is False  # 올리는 중엔 안 바꾼다
        _wait_idle(c, 10)
        with job_lock(state) as free:
            assert free
        assert c.begin_update() is True
        with job_lock(state) as free:
            assert not free  # 잠금을 쥐어 --resume도 못 올린다
        with pytest.raises(Busy) as e:
            c.upload()
        assert e.value.args[0] == UPDATING and c.state()['update_note'] == UPDATING
        c.end_update(True)
        assert c.state()['update_note'] == UPDATE_FAILED
        with job_lock(state) as free:
            assert free


def test_update_offer_shown_unless_swapping(env):
    """53차: 새 업로더가 있으면 창에 안내 + [내려받기](홈페이지). 바꾸는 중엔 숨기고, 못 바꾸면 다시 보인다."""
    from uploader.update import DOWNLOAD_PAGE
    make, _, _ = env
    c = make()
    assert c.state()['update_offer'] is None
    c.set_update_available(22)
    assert c.state()['update_offer'] == {'text': '새 업로더(v22)가 있습니다 — 내려받아 설치해 주세요', 'url': DOWNLOAD_PAGE}
    assert c.begin_update() is True
    assert c.state()['update_offer'] is None
    c.end_update(True)
    assert c.state()['update_offer']['url'] == DOWNLOAD_PAGE


def test_update_refused_while_resume_holds_lock(env):
    make, state, _ = env
    c = make()
    with job_lock(state):
        assert c.begin_update() is False


def _wait_day_state(c, day=DAY, seconds=5.0):
    end = time.monotonic() + seconds
    while (c.cfg["name"], day) not in c._day_state and time.monotonic() < end:
        time.sleep(0.02)
    assert (c.cfg["name"], day) in c._day_state


def test_b48_server_marked_none_shows_edit_and_reupload_is_edit(env):
    """48차: 이 PC 기록이 없어도 서버가 그날 '없음'이면(홈페이지 [오늘 조사 없음]) 창은 [조사DB 올리기] 대신 [조사DB 수정] —
    다시 올리기는 edit로 가서 서버가 받는다."""
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        fb.day_states[DAY] = '없음'
        c = make(fb=fb)
        c.state()  # 첫 조회는 아직 모름 — 뒤에서 묻는다
        _wait_day_state(c)
        s = c.state()
        assert s['title'] == '오늘은 조사DB 없음으로 알렸습니다' and s['primary'] == '조사DB 수정'
        assert s['edit_none_shown'] is False  # 이미 없음
        c.upload()  # [조사DB 수정] → 다시 올리기: 먼저 day_unskip
        _wait_idle(c)
        done = c.state()
    assert fb.unskip_calls == [DAY] and DAY not in fb.day_states
    assert fb.sessions_requests and fb.sessions_requests[0].get('edit') is True
    assert done['title'] == '오늘 업로드를 마쳤습니다'


def test_b48_upload_checks_server_before_cache_knows(env):
    """캐시가 아직 모를 때 [조사DB 올리기]를 누르면 바로 서버에 묻고, 없음이면 아무것도 안 올리고 MARKED_NONE."""
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        fb.day_states[DAY] = '없음'
        c = make(fb=fb)
        with pytest.raises(UserError) as e:
            c.upload()
        assert e.value.args[0] == ctl.MARKED_NONE
        assert fb.sessions_requests == [] and not c.busy
        assert c.state()['primary'] == '조사DB 수정'


def test_b48_day_state_unknown_or_old_broker_does_not_block(env):
    """옛 중개 함수(400)·오프라인이면 모름 = 막지 않는다. 완료/모름이면 평소처럼 올린다."""
    make, _, _ = env
    c = make()  # 닫힌 포트(오프라인)
    c.state()
    _wait_day_state(c)
    assert c._day_state[("배준호", DAY)][1] is None
    with FakeBroker(token='t') as fb:
        c2 = make(fb=fb)
        c2.upload()
        _wait_idle(c2)
        assert c2.state()['title'] == '오늘 업로드를 마쳤습니다' and fb.day_state_calls >= 1


def _skipped_here(fb, c):
    """이 PC에서 그날 '없음'을 냄(서버도 없음)."""
    fb.day_states[DAY] = '없음'
    c.skip()
    _wait_idle(c)
    assert c.state()['primary'] == '조사DB 수정'


def test_b48_unskip_waits_for_all_checks(env, monkeypatch):
    """리뷰 I2: 막는 검사(링크 없음·ROMIO 없음·Busy)에 걸리면 '없음'을 지우지 않는다 — 서버는 그대로."""
    make, _, tmp = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        _skipped_here(fb, c)
        for f in (tmp / 'romio' / 'Link').iterdir():
            f.unlink()  # 링크 없음
        with pytest.raises(UserError):
            c.upload()
        _wait_idle(c)
        c.updating = True  # Busy(UPDATING)
        with pytest.raises(Busy):
            c.upload()
        c.updating = False
        assert fb.unskip_calls == [] and fb.day_states[DAY] == '없음' and fb.sessions_requests == []


def test_b48_unskip_failure_changes_nothing(env):
    """day_unskip이 실패하면 아무것도 안 올리고 모은 job도 지운다 — 화면엔 이유, 다시 누를 수 있다."""
    make, state, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        _skipped_here(fb, c)
        fb.unskip_status = 500
        c.upload()
        _wait_idle(c)
        s = c.state()
        assert fb.unskip_calls == [DAY] and fb.sessions_requests == [] and fb.day_states[DAY] == '없음'
        assert load_job(state) is None
        assert s['extra'] == ctl.UNSKIP_FAILED and s['primary'] == '조사DB 수정'


def test_b48_unskip_then_upload_fails_shows_unsubmitted(env):
    """지운 뒤(서버 미제출) 업로드가 실패하면 실패 행이 그걸 알린다. 지우기는 첫 sessions 바로 앞."""
    make, state, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        _skipped_here(fb, c)
        fb.sessions_status = 400  # 다시 해도 같은 실패(bad) → failed
        c.upload()
        _wait_idle(c)
        s = c.state()
        assert fb.unskip_calls == [DAY] and DAY not in fb.day_states and len(fb.sessions_requests) == 1
        from uploader.messages import UNSKIPPED_FAILED
        assert s['tone'] == 'err' and s['title'] == UNSKIPPED_FAILED
        assert load_job(state).unskipped is True


# ---------- 110차 [등록할 조사자] ----------
from uploader.history import last_done  # noqa: E402
from uploader.messages import ACCOUNT_LOCKED, ACCOUNT_UNKNOWN  # noqa: E402


def _tokens(fb, *actions):
    return {t for a, t in fb.seen_tokens if a in actions}


def test_b110_select_saved_account_then_upload_registers_under_it(env):
    make, state, _ = env
    with FakeBroker(token='t') as fb:
        fb.login_tokens = {'김조사': 'tok-b'}
        c = make(fb=fb, accounts={'김조사': 'tok-b'})
        s = c.state()
        assert s['accounts'] == ['배준호', '김조사'] and s['account_lock'] is None  # 고른 사람이 맨 앞
        c.select_account('김조사')
        assert c.state()['name'] == '김조사'
        saved = config.load(state)
        assert saved['name'] == '김조사' and saved['token'] == 'tok-b'  # 다음에 켜도 마지막에 고른 사람
        assert saved['accounts'] == {'배준호': 't', '김조사': 'tok-b'}
        c.upload()
        _wait_idle(c)
        done = c.state()
        assert _tokens(fb, 'sessions', 'complete') == {'tok-b'}
        assert done['tone'] == 'ok'
        assert last_done(state, DAY, '김조사') is not None and last_done(state, DAY, '배준호', '배준호') is None
        c.select_account('배준호')  # 다른 사람에게 '끝남'을 안 보인다
        assert c.state()['title'] == '아직 안 올렸습니다'


def test_b110_select_unknown_account_asks_login(env):
    make, _, _ = env
    c = make()
    with pytest.raises(UserError, match=ACCOUNT_UNKNOWN):
        c.select_account('이영희')
    with pytest.raises(ValueError):
        c.select_account(5)
    assert c.cfg['name'] == '배준호'


@pytest.mark.parametrize('job_state', ['pending', 'offline', 'auth', 'failed'])
def test_b110_switch_refused_while_unfinished_job(env, job_state):
    make, state, _ = env
    _staged_job(state, DAY, job_state)
    with FakeBroker(token='t') as fb:
        fb.pins['김조사'] = '1234'
        c = make(fb=fb, accounts={'김조사': 'tok-b'})
        assert c.state()['account_lock'] == ACCOUNT_LOCKED
        with pytest.raises(UserError, match=ACCOUNT_LOCKED):
            c.select_account('김조사')
        with pytest.raises(UserError, match=ACCOUNT_LOCKED):  # 추가(로그인)도 막는다
            c.login('김조사', '1234')
    assert config.load(state)['name'] == '배준호' and load_job(state).state == job_state


def test_b110_switch_refused_while_uploading(env):
    make, _, _ = env
    c = make(accounts={'김조사': 'tok-b'})
    c.busy = True
    try:
        with pytest.raises(UserError, match=ACCOUNT_LOCKED):
            c.select_account('김조사')
    finally:
        c.busy = False


def test_b110_stale_failure_allows_switch_and_keeps_legacy_owner(env):
    make, state, _ = env
    _staged_job(state, '20261031', 'failed')  # 지난날 실패(옛 job, 주인 없음)는 막지 않는다
    c = make(accounts={'김조사': 'tok-b'})
    c.select_account('김조사')
    assert load_job(state).owner == '배준호'  # 옛 job은 바꾸기 전 사람 것으로 적어 둔다


def _owned_pending(state, owner):
    _staged_job(state, DAY, 'pending')
    job = load_job(state)
    job.owner = owner
    save_job(job, state)
    os.makedirs(os.path.dirname(job.files[0].path), exist_ok=True)
    with open(job.files[0].path, 'wb') as f:
        f.write(b'x')


def test_b110_existing_job_runs_only_with_owner_token(env):
    make, state, _ = env
    _owned_pending(state, '김조사')
    with FakeBroker(token='t') as fb:
        fb.login_tokens = {'김조사': 'tok-b'}
        c = make(fb=fb, accounts={'김조사': 'tok-b'})
        c.retry()
        _wait_idle(c)
    assert _tokens(fb, 'sessions', 'complete') == {'tok-b'}  # 고른 사람('t')이 아니라 주인 토큰


def test_b110_existing_job_owner_without_token_goes_auth(env):
    make, state, _ = env
    _owned_pending(state, '이영희')  # 이 PC에 토큰 없음
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        c.retry()
        _wait_idle(c)
        s = c.state()
    assert load_job(state).state == 'auth' and not _tokens(fb, 'sessions', 'complete')
    assert s['relogin'] is True and s['relogin_name'] == '이영희'
    assert config.load(state)['accounts'] == {'배준호': 't'}  # 다른 계정은 그대로


def test_b110_auth_relogin_by_owner_keeps_other_accounts_and_resumes(env):
    make, state, _ = env
    _staged_job(state, DAY, 'auth')
    with FakeBroker(token='new') as fb:
        c = make(fb=fb, accounts={'김조사': 'tok-b'})
        started = []
        c._start = lambda action, day, silent=False: started.append(action)
        c.login('배준호', '1234')  # 주인 다시 로그인 = 바꾸기 아님
    saved = config.load(state)
    assert saved['accounts'] == {'배준호': 'new', '김조사': 'tok-b'} and started == ['retry']


def test_b110_login_adds_account_and_selects(env):
    make, state, _ = env
    with FakeBroker(token='t') as fb:
        fb.pins['김조사'] = '5678'
        fb.login_tokens = {'김조사': 'tok-b'}
        c = make(fb=fb)
        c.login('김조사', '5678')
        s = c.state()
    assert s['name'] == '김조사' and s['accounts'] == ['김조사', '배준호']
    assert config.load(state)['accounts'] == {'배준호': 't', '김조사': 'tok-b'}


def test_b110_day_state_cache_is_per_name(env):
    make, _, _ = env
    c = make(accounts={'김조사': 'tok-b'})
    c._day_state[('배준호', DAY)] = (time.monotonic(), '없음')
    with c._mu:
        assert c._server_none(DAY) is True
    c.select_account('김조사')
    c._day_state[('김조사', DAY)] = (time.monotonic(), None)
    with c._mu:
        assert c._server_none(DAY) is False


def _video_dir(tmp_path):
    vd = tmp_path / 'vid'
    vd.mkdir()
    (vd / ctl.video.LAUNCHER).write_text('x')
    return str(vd)


def test_launch_video_saves_dir_and_starts(env, tmp_path, monkeypatch):
    make, state, _ = env
    calls = []
    monkeypatch.setattr(ctl.video, 'launch', lambda *a: calls.append(a) or None)
    vd = _video_dir(tmp_path)
    c = make()
    assert c.launch_video(vd) is None
    assert calls == [(vd, str(tmp_path / 'romio'), DAY, '배준호')]
    assert config.load(state)['video_dir'] == vd and c.state()['video_dir'] == vd


def test_launch_video_rejects_bad_dir(env, tmp_path, monkeypatch):
    make, state, _ = env
    monkeypatch.setattr(ctl.video, 'launch', lambda *a: pytest.fail('불리면 안 됨'))
    c = make()
    (tmp_path / 'empty').mkdir()
    for bad in ('', 'rel\\dir', str(tmp_path / 'empty')):
        with pytest.raises(UserError):
            c.launch_video(bad)
    assert 'video_dir' not in config.load(state)


def test_launch_video_error_message_passes_through(env, tmp_path, monkeypatch):
    make, _, _ = env

    def broken(*a):
        raise ctl.video.VideoError('깨짐')
    monkeypatch.setattr(ctl.video, 'launch', broken)
    with pytest.raises(UserError, match='깨짐'):
        make().launch_video(_video_dir(tmp_path))


def test_launch_video_while_busy_ok(env, tmp_path, monkeypatch):
    make, _, _ = env
    monkeypatch.setattr(ctl.video, 'launch', lambda *a: 'note')
    c = make()
    c.busy = True  # 올리는 중이라고 해도 막지 않는다
    try:
        assert c.launch_video(_video_dir(tmp_path)) == 'note'
    finally:
        c.busy = False
