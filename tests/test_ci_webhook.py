"""10차 웹훅(러너 쪽): 서명이 Edge(TS)와 같은지, 재시도, compute.finished 본문·결과 기록. 실제 네트워크는 안 쓴다."""
from __future__ import annotations

import hashlib
import hmac
import json
import urllib.error

from ci import webhook
from ci.compute import run
from tests.fakes_ci import FakeSupa

# supabase/functions/upload-session/test/api.test.ts와 같은 vector
VECTOR = 'sha256=520ad68bc955505834cb4cb9f2a6850f914bb224088b04df43415e310669766e'


def test_signature_matches_ts_vector():
    body = json.dumps({'event': 'ping', 'name': '가나다'}, ensure_ascii=False, separators=(',', ':')).encode()
    assert webhook.signature('whsec_test_vector_secret', 1700000000, body) == VECTOR


class _Resp:
    def __init__(self, status):
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class Receiver:
    """urlopen 흉내: 응답 순서대로(정수 = 상태, 'net' = 네트워크 실패)."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.reqs = []

    def __call__(self, req, timeout):
        self.reqs.append(req)
        a = self.answers.pop(0) if self.answers else 200
        if a == 'net':
            raise urllib.error.URLError('down')
        if a >= 400:
            raise urllib.error.HTTPError(req.full_url, a, 'x', {}, None)
        return _Resp(a)


HOOK = {'id': 7, 'url': 'https://hooks.test/x', 'secret': 'whsec_abc'}


def test_retries_then_success_with_fresh_signed_timestamp():
    rec = Receiver('net', 503, 204)
    slept, clock = [], iter([1000, 1011, 1042])
    fails = []
    out = webhook.deliver(HOOK, 'ping', 'd1', b'{}', urlopen=rec, sleep=slept.append, now=lambda: next(clock),
                          on_fail=lambda *a: fails.append(a))
    assert out == (204, None)
    assert slept == [10, 30]
    assert fails == [(None, 'network'), (503, 'HTTP 503')]  # 실패할 때마다 기록(끊겨도 화면에 남게)
    ts = [r.get_header('X-ksa-timestamp') for r in rec.reqs]
    assert ts == ['1000', '1011', '1042']
    for r in rec.reqs:
        t = r.get_header('X-ksa-timestamp')
        want = 'sha256=' + hmac.new(b'whsec_abc', f'{t}.'.encode() + r.data, hashlib.sha256).hexdigest()
        assert r.get_header('X-ksa-signature') == want


def test_gives_up_after_three_and_does_not_retry_4xx():
    slept = []
    assert webhook.deliver(HOOK, 'ping', 'd', b'{}', urlopen=Receiver(500, 500, 500, 200), sleep=slept.append) == (500, 'HTTP 500')
    assert slept == [10, 30]
    rec = Receiver(401)
    assert webhook.deliver(HOOK, 'ping', 'd', b'{}', urlopen=rec, sleep=slept.append) == (401, 'HTTP 401')
    assert len(rec.reqs) == 1


def test_any_exception_is_a_network_failure():
    def boom(req, timeout):
        raise ValueError('bad url')
    assert webhook.deliver(HOOK, 'ping', 'd', b'{}', urlopen=boom, sleep=lambda s: None) == (None, 'network')


class HookSupa:
    def __init__(self, hooks):
        self.hooks, self.calls = hooks, []

    def rpc(self, name, params):
        self.calls.append((name, params))
        if name == 'api_webhooks_for':
            return self.hooks if params['p_event'] == 'compute.finished' else []
        if name == 'api_compute_finished':
            return {'run': {'id': params['p_run'], 'status': 'ok'}, 'cities': [{'city': c} for c in params['p_cities']]}
        return None


def test_flush_sends_queued_payloads_and_records_result():
    webhook._pending.clear()
    supa, rec = HookSupa([HOOK]), Receiver(200, 200)
    webhook.queue_compute_finished(5, ['테스트시'], '2026-11-05T00:00:00+00:00')
    webhook.queue_compute_finished(6, [], '2026-11-05T00:00:00+00:00')
    webhook.flush(supa, urlopen=rec, sleep=lambda s: None)
    bodies = [json.loads(r.data) for r in rec.reqs]
    assert [b['run']['id'] for b in bodies] == [5, 6]
    assert bodies[0]['event'] == 'compute.finished' and bodies[0]['cities'] == [{'city': '테스트시'}]
    assert rec.reqs[0].get_header('X-ksa-delivery') == bodies[0]['delivery_id']
    assert ('api_webhook_result', {'p_id': 7, 'p_event': 'compute.finished', 'p_status': 200, 'p_error': None}) in supa.calls
    assert webhook._pending == []


def test_flush_stays_within_budget_when_receivers_hang():
    """두 웹훅 모두 매번 시간 초과 — 가짜 시계로 예산 120초를 넘지 않고, 둘 다 결과가 기록된다(리뷰 C1)."""
    webhook._pending.clear()
    import threading
    lock = threading.Lock()
    t = [0.0]

    def clock():
        with lock:
            return t[0]

    def sleep(s):
        with lock:
            t[0] += s / 2  # 두 스레드가 같은 시계를 민다 — 절반씩이면 둘이 합쳐 실제 대기와 같다

    def hang(req, timeout):
        assert timeout <= webhook.TIMEOUT
        with lock:
            t[0] += timeout / 2
        raise TimeoutError

    hooks = [dict(HOOK, id=7), dict(HOOK, id=8)]
    supa = HookSupa(hooks)
    for r in range(5):
        webhook.queue_compute_finished(r, [], 'x')
    webhook.flush(supa, budget=120, clock=clock, urlopen=hang, sleep=sleep)
    assert clock() <= 120
    results = [p for n, p in supa.calls if n == 'api_webhook_result']
    assert {p['p_id'] for p in results} == {7, 8}
    assert all(p['p_status'] is None and p['p_error'] in ('timeout', 'budget') for p in results)


def test_no_queue_or_no_hooks_or_broken_db_never_raises():
    webhook._pending.clear()
    supa = HookSupa([])
    webhook.flush(supa)
    assert supa.calls == []
    webhook.queue_compute_finished(1, [], 'x')
    webhook.flush(supa)
    assert [c[0] for c in supa.calls] == ['api_webhooks_for']

    class Broken:
        def rpc(self, *a):
            raise RuntimeError('db down')
    webhook.queue_compute_finished(1, [], 'x')
    webhook.flush(Broken())  # 던지지 않는다


def test_run_only_queues_compute_finished(tmp_path):
    webhook._pending.clear()
    supa = FakeSupa([])

    class NoDrive:
        def find_path(self, names):
            return None
    res = run('2026-11-05', 'manual', None, NoDrive(), supa, None, str(tmp_path), today='2026-11-05')
    assert webhook._pending and webhook._pending[0][0] == res['run_id'] and webhook._pending[0][1] == []
    webhook._pending.clear()


def test_failed_attempts_recorded_once_each():
    """103차 Codex: 실패 시도는 on_fail이 시도마다 한 번 — 끝난 뒤 같은 실패를 또 기록하지 않는다(로그 줄 수 = 실제 시도 수)."""
    webhook._pending.clear()
    supa, rec = HookSupa([HOOK]), Receiver(500, 500, 500)
    webhook.queue_compute_finished(5, [], 'x')
    webhook.flush(supa, urlopen=rec, sleep=lambda s: None)
    results = [p for n, p in supa.calls if n == 'api_webhook_result']
    assert len(rec.reqs) == 3 and len(results) == 3
