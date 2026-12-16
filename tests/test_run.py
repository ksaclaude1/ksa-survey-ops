import os
import time
import urllib.error

import pytest

from uploader import errors
from uploader.broker import Broker
from uploader.collect import Item
from uploader.history import last_done
from uploader.job import Job
from uploader.runner import RETRY_SECONDS, UPLOAD_WORKERS, perform, plan_action, run_job, skip_day, stale_failure
from uploader.stage import stage
from uploader.store import failed_aside_days, load_job, save_job, set_aside_failed
from tests.fake_broker import FakeBroker


def _stage_two_files(tmp_path, day='20261031'):
    src_dir = tmp_path / 'src'
    (src_dir / 'DB').mkdir(parents=True)
    (src_dir / 'DB' / 'etc.db').write_bytes(b'db-content')
    (src_dir / 'Log').mkdir()
    (src_dir / 'Log' / f'{day}_001.gwl').write_bytes(b'log-content')
    items = [
        Item(src=str(src_dir / 'DB' / 'etc.db'), rel='DB/etc.db'),
        Item(src=str(src_dir / 'Log' / f'{day}_001.gwl'), rel=f'Log/{day}_001.gwl'),
    ]
    state_dir = str(tmp_path / 'state')
    job = stage(day, items, None, state_dir)
    return job, state_dir


def _stage_files(tmp_path, n, day='20261031'):
    src = tmp_path / 'src' / 'Img'
    src.mkdir(parents=True)
    items = []
    for i in range(n):
        (src / f'{i}.jpg').write_bytes(b'img-%d' % i)
        items.append(Item(src=str(src / f'{i}.jpg'), rel=f'Img/{i}.jpg'))
    state_dir = str(tmp_path / 'state')
    return stage(day, items, None, state_dir), state_dir


def test_upload_all_then_done(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'done'
    assert fb.put_count['DB/etc.db'] == 1
    assert fb.put_count['Log/20261031_001.gwl'] == 1
    assert load_job(state_dir) is None  # 끝나면 job.json 정리

    record = last_done(state_dir, result.day)  # R-a: job.json이 지워져도 '오늘 끝남'은 남는다
    assert record == {'day': result.day, 'files': 2, 'bytes': len(b'db-content') + len(b'log-content'),
                       'skipped': False, 'drive_only': 0}


def test_resume_after_restart_skips_uploaded(tmp_path):
    job, state_dir = _stage_files(tmp_path, 9)
    with FakeBroker(token='t') as fb:
        fb.fail_after_n_puts = 4  # 4개만 받고 그 뒤로는 연결이 끊김(오프라인 흉내)
        broker = Broker(fb.url, 't', dev=True)

        result = run_job(job, broker, state_dir)
        assert result.state == 'offline'
        saved = load_job(state_dir)  # 동시에 저장해도 job.json이 깨지지 않고 끝난 것만 done
        assert {f.rel for f in saved.files if f.done} == set(fb.put_count) and len(fb.put_count) == 4

        fb.fail_after_n_puts = None  # 인터넷 복구
        final = run_job(saved, broker, state_dir)

        assert final.state == 'done'
        assert fb.put_count == {f'Img/{i}.jpg': 1 for i in range(9)}  # 끝난 파일은 다시 안 올림


def test_parallel_puts_cut_time_and_cap_at_three(tmp_path):
    job, state_dir = _stage_files(tmp_path, 9)
    with FakeBroker(token='t') as fb:
        fb.put_delay = 0.2  # 하나씩이면 9 x 0.2 = 1.8초
        start = time.monotonic()
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)
        elapsed = time.monotonic() - start

    assert result.state == 'done'
    assert elapsed < 0.9
    assert fb.max_in_flight == UPLOAD_WORKERS == 3
    assert len(fb.sessions_requests) == 3  # ceil(9 / 3): 주소는 3개씩


def test_retries_charge_at_most_one_chunk_of_budget(tmp_path):
    job, state_dir = _stage_files(tmp_path, 9)
    with FakeBroker(token='t') as fb:
        fb.fail_after_n_puts = 0  # PUT이 매번 끊김
        broker = Broker(fb.url, 't', dev=True)
        for _ in range(20):
            assert run_job(job, broker, state_dir).state == 'offline'

    assert all(len(r['files']) <= UPLOAD_WORKERS for r in fb.sessions_requests)
    assert fb.issued_bytes <= 20 * UPLOAD_WORKERS * max(f.size for f in job.files)  # 한꺼번에 받으면 20 x 9개


def test_all_skipped_by_server_puts_nothing(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.stored = {f.rel: {'size': f.size, 'md5': f.md5} for f in job.files}  # 이미 Drive에 같은 내용
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'done'
    assert fb.put_count == {} and len(fb.complete_calls) == 1


def test_nothing_left_goes_straight_to_complete(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.stored = {f.rel: {'size': f.size, 'md5': f.md5} for f in job.files}
        for f in job.files:
            f.done = True
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'done'
    assert fb.sessions_requests == [] and len(fb.complete_calls) == 1


def test_sessions_limit_fails_without_puts(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.sessions_status = 429  # 하루 상한: 전체 거부
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'failed'
    assert fb.put_count == {} and fb.complete_calls == []


def test_most_severe_put_error_wins(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.put_delay = 0.2  # 두 PUT이 다 시작된 뒤에 실패하도록
        fb.put_status = {'DB/etc.db': 503, 'Log/20261031_001.gwl': 401}  # server_wait, auth
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'auth'
    assert load_job(state_dir).state == 'auth'


def test_offline_at_press_keeps_job(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        broker = Broker(fb.url, 't', dev=True)
        fb.down()
        result = run_job(job, broker, state_dir)

    assert result.state == 'offline'
    kept = load_job(state_dir)
    assert kept is not None and kept.state == 'offline'
    assert all(not f.done for f in kept.files)


def test_quota_error_waits(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.sessions_status = 507
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'quota'
    assert RETRY_SECONDS['quota'] == 600
    assert RETRY_SECONDS['offline'] == 60


def test_missing_on_complete_reuploads_only_missing(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.missing_once = ['DB/etc.db']
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'pending'
    by_rel = {f.rel: f for f in result.files}
    assert by_rel['DB/etc.db'].done is False
    assert by_rel['Log/20261031_001.gwl'].done is True
    reloaded = load_job(state_dir)
    assert reloaded is not None and reloaded.state == 'pending'


def test_auth_error_stops(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.reject_token = True
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'auth'
    assert fb.put_count == {}  # 시도조차 안 함(sessions부터 401)


def test_bad_request_fails_not_retries(tmp_path, monkeypatch):
    job, state_dir = _stage_two_files(tmp_path)
    calls = {'n': 0}

    def fake_urlopen(req, timeout=None):
        calls['n'] += 1
        raise urllib.error.HTTPError(req.full_url, 400, 'bad', {}, None)

    monkeypatch.setattr(errors._OPENER, 'open', fake_urlopen)

    result = run_job(job, Broker('http://127.0.0.1:1', 't', dev=True), state_dir)

    assert result.state == 'failed'
    assert calls['n'] == 1  # 재시도 없음(server만 1회 재시도)


def test_server_error_retries_once_then_fails(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    job.files[0].md5 = 'f' * 32  # 스테이징 후 손상된 것처럼: 실제 내용과 영원히 안 맞는 md5

    with FakeBroker(token='t') as fb:
        result = run_job(job, Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'failed'
    assert fb.put_count['DB/etc.db'] == 2  # 1차 실패 후 재시도, 2차도 실패 → 그만둠
    assert [len(r['files']) for r in fb.sessions_requests] == [2, 1]  # 다시 할 때는 그 파일 주소만 새로


def test_plan_action_finishes_unfinished_job_first(tmp_path):
    job, _ = _stage_two_files(tmp_path)  # 20261031 pending
    for action in ('upload', 'skip', 'retry'):
        assert plan_action(job, action, '20261101') == 'run_existing'  # 날짜와 상관없이 남은 job부터
    job.state = 'failed'
    assert plan_action(job, 'upload', '20261031') == 'run_existing'
    assert plan_action(job, 'upload', '20261101') == 'stage_new'  # 지난날 실패는 오늘 것을 막지 않는다
    assert plan_action(job, 'retry', '20261101') == 'run_existing'


def test_plan_action_without_unfinished_job():
    assert plan_action(None, 'upload', '20261101') == 'stage_new'
    assert plan_action(None, 'skip', '20261101') == 'skip_new'
    assert plan_action(None, 'retry', '20261101') == 'run_existing'  # 다시 시도는 절대 새로 모으지 않는다
    done_job = Job(day='20261101', files=[], link_md5=None, state='done')
    assert plan_action(done_job, 'upload', '20261101') == 'stage_new'


def _today_stager(tmp_path, state_dir, day='20261101'):
    src = tmp_path / 'today' / 'DB'
    src.mkdir(parents=True)
    (src / 'etc.db').write_bytes(b'today-db')
    return lambda: stage(day, [Item(src=str(src / 'etc.db'), rel='DB/etc.db')], None, state_dir)


def test_perform_upload_runs_yesterday_then_today(tmp_path):
    _, state_dir = _stage_two_files(tmp_path)  # 어제(20261031) pending
    runs = []
    with FakeBroker(token='t') as fb:
        perform('upload', '20261101', Broker(fb.url, 't', dev=True), state_dir, _today_stager(tmp_path, state_dir),
                on_run=lambda job: runs.append(job.day))
    assert runs == ['20261031', '20261101']
    assert [c['day'] for c in fb.complete_calls] == ['20261031', '20261101']
    assert load_job(state_dir) is None


def test_perform_skip_runs_yesterday_first(tmp_path):
    _, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        perform('skip', '20261101', Broker(fb.url, 't', dev=True), state_dir, lambda: pytest.fail('오늘을 모으면 안 됨'))
    assert [(c['day'], c['skipped']) for c in fb.complete_calls] == [('20261031', False), ('20261101', True)]


def test_perform_retry_reruns_failed_and_does_not_stage_today(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    job.state = 'failed'
    save_job(job, state_dir)
    with FakeBroker(token='t') as fb:
        perform('retry', '20261101', Broker(fb.url, 't', dev=True), state_dir, lambda: pytest.fail('오늘을 모으면 안 됨'))
    assert [c['day'] for c in fb.complete_calls] == ['20261031']
    assert load_job(state_dir) is None and last_done(state_dir, '20261031')['files'] == 2


def test_perform_stops_when_yesterday_still_offline(tmp_path):
    _, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        fb.fail_after_n_puts = 0
        perform('upload', '20261101', Broker(fb.url, 't', dev=True), state_dir, lambda: pytest.fail('오늘을 모으면 안 됨'))
    job = load_job(state_dir)
    assert job.day == '20261031' and job.state == 'offline'


def test_perform_without_romio_finishes_yesterday_then_stops(tmp_path):
    """ROMIO 폴더를 못 찾으면(can_stage=False) 남은 job만 끝내고 오늘 것은 모으지 않는다(오류 아님)."""
    _, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='t') as fb:
        perform('upload', '20261101', Broker(fb.url, 't', dev=True), state_dir, lambda: pytest.fail('오늘을 모으면 안 됨'),
                can_stage=False)
    assert [c['day'] for c in fb.complete_calls] == ['20261031']
    assert load_job(state_dir) is None


def test_skip_day_refuses_to_overwrite_unfinished_job(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with pytest.raises(ValueError):
        skip_day('20261101', Broker('https://example.invalid', 't'), state_dir)
    assert load_job(state_dir) == job


def test_skip_day_sends_skipped(tmp_path):
    state_dir = str(tmp_path / 'state')
    os.makedirs(state_dir)  # 실제론 config/logging 설정 때 이미 만들어져 있음
    with FakeBroker(token='t') as fb:
        result = skip_day('20261031', Broker(fb.url, 't', dev=True), state_dir)

    assert result.state == 'done'
    call = fb.complete_calls[-1]
    assert call['day'] == '20261031' and call['files'] == [] and call['skipped'] is True
    assert load_job(state_dir) is None
    assert last_done(state_dir, '20261031') == {'day': '20261031', 'files': 0, 'bytes': 0, 'skipped': True, 'drive_only': 0}


def test_perform_upload_sets_aside_yesterdays_failed_job(tmp_path, caplog):
    job, state_dir = _stage_two_files(tmp_path)
    job.state = 'failed'
    save_job(job, state_dir)
    with FakeBroker(token='t') as fb:
        perform('upload', '20261101', Broker(fb.url, 't', dev=True), state_dir, _today_stager(tmp_path, state_dir))
    assert [c['day'] for c in fb.complete_calls] == ['20261101']  # 어제 것은 다시 돌리지 않음
    assert last_done(state_dir, '20261101')['files'] == 1
    assert failed_aside_days(state_dir) == ['20261031']
    assert os.path.isfile(os.path.join(state_dir, 'job.20261031.failed.json'))
    assert os.path.isdir(os.path.join(state_dir, 'staging', '20261031'))  # 사본은 남겨 둔다
    assert '20261031' in caplog.text and 'staging' not in caplog.text


def test_perform_skip_sets_aside_yesterdays_failed_job(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    job.state = 'failed'
    save_job(job, state_dir)
    with FakeBroker(token='t') as fb:
        perform('skip', '20261101', Broker(fb.url, 't', dev=True), state_dir, lambda: pytest.fail('모으면 안 됨'))
    assert [(c['day'], c['skipped']) for c in fb.complete_calls] == [('20261101', True)]
    assert failed_aside_days(state_dir) == ['20261031']


def test_perform_retry_same_day_failed_reruns(tmp_path):
    job, state_dir = _stage_two_files(tmp_path, day='20261101')
    job.state = 'failed'
    save_job(job, state_dir)
    with FakeBroker(token='t') as fb:
        perform('retry', '20261101', Broker(fb.url, 't', dev=True), state_dir, lambda: pytest.fail('모으면 안 됨'))
    assert [c['day'] for c in fb.complete_calls] == ['20261101']
    assert failed_aside_days(state_dir) == []
    assert last_done(state_dir, '20261101')['files'] == 2


def test_perform_reruns_when_complete_reports_missing(tmp_path):
    job, state_dir = _stage_two_files(tmp_path, day='20261101')
    with FakeBroker(token='t') as fb:
        fb.missing_once = ['DB/etc.db']
        perform('upload', '20261101', Broker(fb.url, 't', dev=True), state_dir, lambda: pytest.fail('모으면 안 됨'))
    assert len(fb.complete_calls) == 2  # 빠졌다는 답을 받고 그 자리에서 한 번 더
    assert load_job(state_dir) is None


def test_server_5xx_waits(tmp_path, monkeypatch):
    job, state_dir = _stage_two_files(tmp_path)

    def fake_open(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 503, 'x', {}, None)

    monkeypatch.setattr(errors._OPENER, 'open', fake_open)
    result = run_job(job, Broker('http://127.0.0.1:1', 't', dev=True), state_dir)
    assert result.state == 'server_wait'
    assert RETRY_SECONDS['server_wait'] == 60


def test_set_aside_never_overwrites_earlier_copy(tmp_path, caplog):
    job, state_dir = _stage_two_files(tmp_path)
    job.state = 'failed'
    save_job(job, state_dir)
    kept = os.path.join(state_dir, 'job.20261031.failed.json')
    with open(kept, 'w', encoding='utf-8') as f:
        f.write('earlier')
    set_aside_failed(job, state_dir)
    with open(kept, encoding='utf-8') as f:
        assert f.read() == 'earlier'
    assert load_job(state_dir) == job  # 옮기지 않고 그대로 둔다
    assert '20261031' in caplog.text


def test_stale_failure_only_for_older_days():
    job = Job(day='20261101', files=[], link_md5=None, state='failed')
    assert stale_failure(job, '20261102')
    assert not stale_failure(job, '20261101')
    assert not stale_failure(job, '20261031')  # --day로 지난날을 열어도 오늘 실패분을 옮기지 않는다


# 110차: 남은 job은 그 주인 토큰으로만 — 주인 토큰이 없으면 다른 토큰으로 안 올리고 auth
def test_perform_existing_job_without_owner_token_stops_auth(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    job.owner = '배준호'
    save_job(job, state_dir)
    with FakeBroker(token='t') as fb:
        perform('upload', '20261031', Broker(fb.url, 't', dev=True), state_dir, lambda: pytest.fail('모으면 안 됨'),
                owner_broker=lambda j: None)
    assert load_job(state_dir).state == 'auth' and fb.seen_tokens == []


def test_perform_existing_job_uses_owner_broker(tmp_path):
    job, state_dir = _stage_two_files(tmp_path)
    with FakeBroker(token='mine') as fb:
        fb.login_tokens = {'배준호': 'owner-tok'}
        perform('upload', '20261031', Broker(fb.url, 'mine', dev=True), state_dir, lambda: pytest.fail('모으면 안 됨'),
                owner_broker=lambda j: Broker(fb.url, 'owner-tok', dev=True))
    assert load_job(state_dir) is None and {t for _, t in fb.seen_tokens} == {'owner-tok'}
