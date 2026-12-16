"""무화면 이어올리기. 시작 프로그램(--resume)과 사람이 켠 화면 양쪽에서 같은 job을 동시에
건드리지 않도록 resume.lock(job_lock)으로 한 번에 하나만 돈다."""
from __future__ import annotations

import logging
import msvcrt
import os
import time
from contextlib import contextmanager
from typing import Callable, Iterator

import uploader
from uploader.broker import Broker
from uploader.errors import is_dev_broker
from uploader.logsetup import LOGGER_NAME
from uploader.runner import RETRY_SECONDS, run_settled
from uploader.store import load_job

LOCK_FILENAME = 'resume.lock'
_LOCK_POLL = 0.5


def check_broker_url(url: str, dev: bool) -> None:
    """S9: HTTPS만 허용. dev(=--broker-url로 명시한 개발용)면 로컬 루프백 http(s)만 허용한다."""
    if dev:
        ok = is_dev_broker(url)
    else:
        ok = url.startswith('https://')
    if not ok:
        raise ValueError(url)


def resolve_broker_url(arg: str | None, frozen: bool) -> tuple[str, bool]:
    """(url, dev). 운영 exe(frozen)는 --broker-url을 무시하고 빌드 상수만 쓴다 — 받아 주면 인자 하나로
    DPAPI 토큰을 아무 https 서버로 보내게 할 수 있다. 맞지 않으면 ValueError(url): url이 비었으면 빌드 상수 없음."""
    dev = bool(arg) and not frozen
    url = arg if dev else uploader.BROKER_URL
    check_broker_url(url, dev)
    return url, dev


@contextmanager
def job_lock(state_dir: str, timeout: float = 0.0) -> Iterator[bool]:
    """job을 돌릴 권리. 다른 인스턴스(화면 또는 --resume)가 쥐고 있으면 timeout초까지 _LOCK_POLL 간격으로
    다시 시도하고, 그래도 못 얻으면 False."""
    fd = os.open(os.path.join(state_dir, LOCK_FILENAME), os.O_CREAT | os.O_RDWR)
    deadline = time.monotonic() + timeout
    try:
        while True:
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    yield False
                    return
                time.sleep(_LOCK_POLL)
        try:
            yield True
        finally:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    finally:
        os.close(fd)


def resume_loop(broker: Broker, state_dir: str, sleep: Callable[[float], None] = time.sleep,
                lock_timeout: float = 10.0) -> str:
    """끝날 때까지(또는 auth/failed로 멈출 때까지) job을 돌린다. 끝 상태를 돌려준다. 빠진 파일이 바로 다시
    돌려도 남으면(pending) 오프라인처럼 쉬었다 다시 한다.
    다른 인스턴스가 돌고 있으면 lock_timeout초 기다린 뒤 'locked' — 창을 닫으며 띄운 --resume이 창 프로세스가
    끝나며 잠금을 놓을 때까지 기다리게 하려는 것이다."""
    with job_lock(state_dir, lock_timeout) as mine:
        if not mine:
            return 'locked'
        while True:
            try:
                job = load_job(state_dir)
                if job is None:
                    return 'done'
                job = run_settled(job, broker, state_dir)
            except Exception as e:  # 창 없는 exe에선 새어 나간 예외가 traceback 대화상자로 뜬다
                # 메시지엔 경로가 있을 수 있음 — 타입·errno만. 12-17 점검: 'crashed' = 화면이 [다시 시도] 행을 보인다(__main__._resume)
                logging.getLogger(LOGGER_NAME).error('이어올리기 실패: %s errno=%s', type(e).__name__, getattr(e, 'errno', ''))
                return 'crashed'
            if job.state == 'pending':
                sleep(RETRY_SECONDS['offline'])
            elif job.state in RETRY_SECONDS:
                sleep(RETRY_SECONDS[job.state])
            else:
                return job.state
