"""하루 업로드 job 실행기. 남은 파일을 UPLOAD_WORKERS개씩 묶어 주소를 받고(sessions) 동시에 PUT,
끝날 때마다 done + save_job으로 즉시 저장해 중단(오프라인·Drive 용량 부족·PC 재부팅) 후에도 끝난 파일은 다시 올리지 않고 이어간다.
다 올리면 complete로 Drive 실물과 manifest를 대조해 완전성을 확인한다."""
from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Callable, Literal

from uploader.broker import Broker
from uploader.errors import BrokerError, Kind
from uploader.history import record_done
from uploader.job import FileEntry, Job
from uploader.store import clear_job, load_job, save_job, set_aside_failed
from uploader.transfer import put_file

# 111차 update(옛 판, 426): job은 그대로 두고 가끔 다시 — 보통은 그 전에 새 판으로 바뀌어 새 exe가 이어 올린다.
RETRY_SECONDS = {'offline': 60, 'server_wait': 60, 'quota': 600, 'update': 300}
UPLOAD_WORKERS = 3
# 여러 PUT이 서로 다르게 실패하면 이 중 앞쪽(더 무거운) kind로 멈춘다: 사람이 손봐야 하는 것부터
_SEVERITY: tuple[Kind, ...] = ('auth', 'update', 'bad', 'quota', 'server_wait', 'offline', 'server')
_PENDING_RERUNS = 3  # complete가 빠진 파일을 알려 오면 그 자리에서 다시 돌리는 횟수


Action = Literal['upload', 'skip', 'retry']
Plan = Literal['run_existing', 'stage_new', 'skip_new']


def _unfinished(job: Job | None) -> bool:
    return job is not None and job.state != 'done'


def stale_failure(job: Job | None, day: str) -> bool:
    """지난날(더 이른 날) 실패한 job. 다시 돌려도 또 실패할 가능성이 커서, 오늘 것을 막지 않도록 따로 옮긴다(perform)."""
    return job is not None and job.state == 'failed' and job.day < day  # yyyymmdd는 글자 순서 = 날짜 순서


def plan_action(existing: Job | None, action: Action, day: str) -> Plan:
    """job.json은 하나뿐이라 새로 모으거나 '없음'을 알리면 남아 있던 job을 덮어쓴다. 그래서 끝나지 않은 job이
    있으면 날짜·버튼에 상관없이 그것부터 끝낸다(지난날 실패만 예외). '다시 시도'는 언제나 있던 job을 다시 돌린다."""
    if action == 'retry' or (_unfinished(existing) and not stale_failure(existing, day)):
        return 'run_existing'
    return 'skip_new' if action == 'skip' else 'stage_new'


def perform(action: Action, day: str, broker: Broker, state_dir: str, stage_today: Callable[[], Job],
            on_run: Callable[[Job], None] = lambda job: None, can_stage: bool = True, owner: str | None = None,
            owner_broker: Callable[[Job], Broker | None] | None = None) -> None:
    """버튼 하나의 전체 흐름. 남아 있던 다른 날 job을 끝냈고 버튼이 오늘 것(올리기/없음)이었다면 이어서 오늘 것을
    한다. 남은 job이 끝나지 않았거나(대기·실패) 다시 시도였다면 거기서 멈춘다(화면은 그 job 상태를 보여 준다).
    can_stage=False(ROMIO 폴더를 못 찾음)면 오늘 것을 모으지 않고 멈춘다. owner = 새로 만드는 '없음' job의 조사자(110차).
    110차: owner_broker(job) = 남아 있던 job을 그 주인 토큰으로 돌릴 Broker. None이면(그 사람 토큰이 이 PC에 없음) 다른 사람
    토큰으로 돌리지 않고 auth로 멈춘다(그 사람이 다시 로그인)."""
    existing = load_job(state_dir)
    plan = plan_action(existing, action, day)
    if plan != 'run_existing' and stale_failure(existing, day):
        set_aside_failed(existing, state_dir)
    if plan == 'run_existing':
        if existing is None:
            return  # 다시 시도하려던 job을 그 사이 --resume이 끝냄
        if existing.state == 'failed':
            existing.state = 'pending'
            save_job(existing, state_dir)
        on_run(existing)
        job_broker = owner_broker(existing) if owner_broker is not None else broker
        if job_broker is None:
            _stop(existing, state_dir, 'auth')
            return
        if run_settled(existing, job_broker, state_dir).state != 'done' or action == 'retry' or existing.day == day:
            return
        plan = plan_action(None, action, day)
    if plan == 'skip_new':
        skip_day(day, broker, state_dir, owner)
        return
    if not can_stage:
        return
    job = stage_today()
    on_run(job)
    run_settled(job, broker, state_dir)


def run_settled(job: Job, broker: Broker, state_dir: str) -> Job:
    """run_job + complete가 빠진 파일을 알려 와 pending으로 돌아오면 그 자리에서 _PENDING_RERUNS번까지 다시."""
    run_job(job, broker, state_dir)
    for _ in range(_PENDING_RERUNS):
        if job.state != 'pending':
            break
        run_job(job, broker, state_dir)
    return job


def _stop(job: Job, state_dir: str, kind: str) -> Job:
    job.state = 'failed' if kind in ('bad', 'server') else kind
    # 12-17 점검: 대기가 언제부터인지 — 자동 다시 시도는 계속하되 오래되면 화면이 할 일을 알린다(controller._waiting_long)
    job.waiting_since = (job.waiting_since or time.time()) if kind in ('offline', 'server_wait') else None
    save_job(job, state_dir)
    return job


def _meta(entries: list[FileEntry]) -> list[dict]:
    return [{'rel': f.rel, 'size': f.size, 'md5': f.md5} for f in entries]


def _put_all(job: Job, pairs: list[tuple[FileEntry, str]], broker: Broker, state_dir: str) -> list[tuple[FileEntry, Kind]]:
    """동시에 PUT하고 실패한 (파일, kind)를 돌려준다. 끝난 파일은 바로 done + 저장 — 저장은 잠금으로 하나씩
    (동시에 쓰면 job.json이 깨진다). 하나가 실패해도 나머지는 끝까지 둔다(끝나면 done으로 남아 다음에 다시
    올리지 않는다)."""
    lock = threading.Lock()
    failed: list[tuple[FileEntry, Kind]] = []

    def put(pair: tuple[FileEntry, str]) -> None:
        entry, url = pair
        try:
            put_file(url, entry.path, entry.md5, broker.dev)
            with lock:
                entry.done = True
                save_job(job, state_dir)
        except BrokerError as e:
            with lock:
                failed.append((entry, e.kind))

    with ThreadPoolExecutor(UPLOAD_WORKERS) as pool:
        list(pool.map(put, pairs))  # 꺼내야 작업 안의 예외가 여기서 다시 올라온다
    return failed


def _upload_chunk(job: Job, todo: list[FileEntry], broker: Broker, state_dir: str) -> Kind | None:
    """todo를 다 올리면 None, 아니면 멈출 kind. server는 파일마다 이 안에서 한 번 더(새 주소부터)."""
    retried: set[str] = set()
    while todo:
        try:
            results = broker.sessions(job.day, _meta(todo), job.edit is True)
        except BrokerError as e:
            job.edit_limit = job.edit is True and e.status == 429  # _stop이 failed와 함께 저장한다
            return e.kind
        urls = {r['rel']: r.get('url') for r in results}
        skipped = [f for f in todo if urls[f.rel] is None]
        for f in skipped:
            f.done = True
        if skipped:
            save_job(job, state_dir)
        failed = _put_all(job, [(f, urls[f.rel]) for f in todo if urls[f.rel] is not None], broker, state_dir)
        todo = [f for f, kind in failed if kind == 'server' and f.rel not in retried]
        if len(todo) < len(failed):
            return min((kind for _, kind in failed), key=_SEVERITY.index)
        retried.update(f.rel for f in todo)
    return None


def _upload(job: Job, broker: Broker, state_dir: str) -> Kind | None:
    """주소는 UPLOAD_WORKERS개씩만 받는다: 서버는 발급한 주소의 용량을 하루 예산에 잡으므로, 한꺼번에 받으면
    끊길 때마다 못 쓴 주소까지 예산이 깎여 정상 조사자도 상한(429)에 걸린다."""
    todo = [f for f in job.files if not f.done]
    for i in range(0, len(todo), UPLOAD_WORKERS):
        kind = _upload_chunk(job, todo[i:i + UPLOAD_WORKERS], broker, state_dir)
        if kind is not None:
            return kind
    return None


def run_job(job: Job, broker: Broker, state_dir: str) -> Job:
    job.edit_limit = False  # 지난번 멈춘 이유는 이번에 다시 정한다
    before = sum(f.done for f in job.files)
    kind = _upload(job, broker, state_dir)
    if sum(f.done for f in job.files) > before:
        job.waiting_since = None  # 이번에 올라간 게 있다 — 연결은 된다
    if kind is not None:
        return _stop(job, state_dir, kind)

    files = _meta(job.files)
    try:
        resp = broker.complete(job.day, files, job.link_md5, job.skipped, job.edit is True)
        missing = resp['missing']
    except BrokerError as e:
        return _stop(job, state_dir, e.kind)

    if missing:
        missing_set = set(missing)
        for entry in job.files:
            if entry.rel in missing_set:
                entry.done = False
        job.state = 'pending'
        save_job(job, state_dir)
        return job

    job.state = 'done'
    drive_only = resp.get('drive_only')
    record_done(state_dir, job, len(drive_only) if isinstance(drive_only, list) else 0)
    clear_job(state_dir, job.day)
    return job


def skip_day(day: str, broker: Broker, state_dir: str, owner: str | None = None) -> Job:
    if _unfinished(load_job(state_dir)):
        raise ValueError('끝나지 않은 job이 있습니다')  # 덮어쓰면 그 job의 업로드가 사라진다 (perform 참고)
    job = Job(day=day, files=[], link_md5=None, skipped=True, owner=owner)
    save_job(job, state_dir)
    try:
        broker.complete(day, [], None, True)
    except BrokerError as e:
        return _stop(job, state_dir, e.kind)
    job.state = 'done'
    record_done(state_dir, job)
    clear_job(state_dir, day)
    return job
