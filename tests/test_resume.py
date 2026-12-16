"""무화면 이어올리기 루프. FakeBroker로 오프라인 → 복구를 가짜 sleep으로 흉내낸다."""
import msvcrt
import os

from uploader import resume
from uploader.broker import Broker
from uploader.collect import Item
from uploader.resume import resume_loop
from uploader.runner import RETRY_SECONDS
from uploader.stage import stage
from uploader.store import load_job
from tests.fake_broker import FakeBroker


def _stage_one_file(tmp_path, day='20261031'):
    src = tmp_path / 'src' / 'DB'
    src.mkdir(parents=True)
    (src / 'etc.db').write_bytes(b'db-content')
    state_dir = str(tmp_path / 'state')
    stage(day, [Item(src=str(src / 'etc.db'), rel='DB/etc.db')], None, state_dir)
    return state_dir


def test_resume_loop_until_done(tmp_path):
    state_dir = _stage_one_file(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.fail_after_n_puts = 0  # 처음부터 오프라인(흉내)
        broker = Broker(fb.url, 't', dev=True)
        sleeps = []

        def fake_sleep(seconds):
            sleeps.append(seconds)
            fb.fail_after_n_puts = None  # 자는 동안 인터넷 복구

        result = resume_loop(broker, state_dir, sleep=fake_sleep)

    assert result == 'done'
    assert sleeps == [RETRY_SECONDS['offline']]
    assert load_job(state_dir) is None


def test_resume_loop_stops_on_auth(tmp_path):
    state_dir = _stage_one_file(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.reject_token = True
        result = resume_loop(Broker(fb.url, 't', dev=True), state_dir, sleep=lambda s: None)

    assert result == 'auth'


def test_resume_loop_no_job_returns_done(tmp_path):
    state_dir = str(tmp_path / 'state')
    os.makedirs(state_dir)
    result = resume_loop(Broker('https://example.invalid', 't'), state_dir, sleep=lambda s: None)
    assert result == 'done'


def test_resume_single_instance(tmp_path):
    state_dir = str(tmp_path / 'state')
    os.makedirs(state_dir)
    lock_path = os.path.join(state_dir, 'resume.lock')
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR)
    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)  # 다른 인스턴스가 이미 돌고 있는 상황 흉내
    try:
        result = resume_loop(Broker('https://example.invalid', 't'), state_dir, sleep=lambda s: None,
                             lock_timeout=0.2)
        assert result == 'locked'
    finally:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        os.close(fd)


def test_job_lock_is_exclusive_and_released(tmp_path):
    from uploader.resume import job_lock
    state_dir = str(tmp_path)
    with job_lock(state_dir) as first:
        assert first is True
        with job_lock(state_dir) as second:  # 화면과 --resume이 동시에 같은 job을 돌리지 않게
            assert second is False
    with job_lock(state_dir) as again:
        assert again is True


def test_resume_waits_for_lock_released_shortly(tmp_path):
    # 창을 닫으면서 띄운 --resume은 창 프로세스가 잠금을 놓을 때까지 잠깐 기다린다
    import threading
    state_dir = str(tmp_path / 'state')
    os.makedirs(state_dir)
    fd = os.open(os.path.join(state_dir, 'resume.lock'), os.O_CREAT | os.O_RDWR)
    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)

    def release():
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        os.close(fd)

    threading.Timer(0.3, release).start()
    result = resume_loop(Broker('https://example.invalid', 't'), state_dir, sleep=lambda s: None, lock_timeout=5)
    assert result == 'done'  # 잠금을 얻었고 job이 없으니 할 일 없이 끝


def test_resume_loop_unexpected_error_returns_failed(tmp_path, monkeypatch, caplog):
    # 창 없는 exe에서 예외가 새면 traceback 대화상자가 뜬다 — 종류 이름만 남기고 failed로 끝낸다
    state_dir = _stage_one_file(tmp_path)

    def broken_run_job(*args):
        raise OSError(r'D:\secret\path')

    monkeypatch.setattr(resume, 'run_settled', broken_run_job)
    result = resume_loop(Broker('https://example.invalid', 't'), state_dir, sleep=lambda s: None)
    assert result == 'crashed'  # 12-17 점검: 화면이 [다시 시도] 행을 보이게(__main__._resume → controller.resume_crashed)
    assert 'OSError' in caplog.text and 'secret' not in caplog.text


def test_resume_loop_reruns_missing_then_waits(tmp_path):
    # complete가 계속 빠졌다고 하면: 바로 3번 더 돌리고, 그래도 빠지면 60초 쉬고 다시
    state_dir = _stage_one_file(tmp_path)
    with FakeBroker(token='t') as fb:
        broker = Broker(fb.url, 't', dev=True)
        real_complete, calls = broker.complete, []

        def complete(*args):
            calls.append(1)
            return {'missing': ['DB/etc.db']} if len(calls) <= 5 else real_complete(*args)

        broker.complete = complete
        sleeps = []
        result = resume_loop(broker, state_dir, sleep=sleeps.append)

    assert result == 'done'
    assert len(calls) == 6 and sleeps == [60]
