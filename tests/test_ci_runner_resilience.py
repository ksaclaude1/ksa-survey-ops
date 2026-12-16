"""12-17 점검: 러너가 잠깐 오류에 다시 하고, 멈춘 상태를 남기지 않고, 관리자 알림(report)이 절대 던지지 않는다."""
import io
import json
import socket
import urllib.error

import pytest

import ci.supa as supa_mod
from ci import compute, digging, webhook
from ci.google import Google, GoogleError
from ci.supa import Supa, SupaError, report


class _R(io.BytesIO):
    headers: dict = {}


def _http(code):
    return urllib.error.HTTPError('u', code, 'x', {}, io.BytesIO(b'{}'))


def _opener(*steps):
    """steps를 차례로: 예외면 던지고, bytes면 응답."""
    calls = []

    def op(req, timeout):
        calls.append(req.full_url)
        s = steps[min(len(calls), len(steps)) - 1]
        if isinstance(s, BaseException):
            raise s
        return _R(s)
    return op, calls


def test_supa_retries_read_rpc_on_503_and_read_timeout(monkeypatch):
    slept = []
    monkeypatch.setattr(supa_mod, '_sleep', slept.append)
    op, calls = _opener(_http(503), socket.timeout('read'), b'[1]')
    assert Supa('https://x', 'k', urlopen=op).rpc('compute_targets', {}) == [1]
    assert len(calls) == 3 and slept == [5, 20]


def test_supa_gives_up_after_four_tries_with_supa_error():
    op, calls = _opener(TimeoutError())
    with pytest.raises(SupaError, match='네트워크 오류'):  # 예전엔 날 TimeoutError가 그대로 나갔다
        Supa('https://x', 'k', urlopen=op).rpc('compute_run_finish', {})
    assert len(calls) == 4


def test_supa_does_not_retry_mutating_rpc_or_4xx():
    op, calls = _opener(_http(503))
    with pytest.raises(SupaError):
        Supa('https://x', 'k', urlopen=op).rpc('compute_record', {})
    assert len(calls) == 1
    op, calls = _opener(_http(400))
    with pytest.raises(SupaError):
        Supa('https://x', 'k', urlopen=op).rpc('compute_targets', {})
    assert len(calls) == 1


def test_google_get_retries_but_post_does_not():
    tok = json.dumps({'access_token': 't', 'expires_in': 3600}).encode()
    seen = []

    def op(req, timeout):
        if req.full_url.startswith('https://oauth2'):
            return _R(tok)
        seen.append(req.get_method())
        if len(seen) == 1 or req.get_method() == 'POST':
            raise _http(502)
        return _R(b'{"ok": 1}')
    g = Google('c', 's', 'r', urlopen=op)
    assert g.json('GET', 'https://www.googleapis.com/x') == {'ok': 1}
    with pytest.raises(GoogleError, match='502'):
        g.json('POST', 'https://www.googleapis.com/x', {})
    assert seen == ['GET', 'GET', 'POST']


def test_report_never_raises_and_sends_who(monkeypatch):
    monkeypatch.setenv('GITHUB_WORKFLOW', '매일 계산')
    monkeypatch.setenv('GITHUB_RUN_ID', '42')
    got = []

    class S:
        def rpc(self, name, params):
            got.append((name, params))
            raise RuntimeError('db down')
    report(S(), '매일 계산', '다시 눌러 주세요', 'x' * 5000)  # 던지지 않는다
    name, p = got[0]
    assert name == 'app_error_report' and p['p_source'] == '러너' and p['p_who'] == '매일 계산 #42'
    assert len(p['p_detail']) == 2000
    report(object(), 'p', 'm')  # rpc조차 없어도


class RunSupa:
    def __init__(self, runs):
        self.runs, self.calls = runs, []

    def rpc(self, name, params):
        self.calls.append((name, params))
        if name == 'compute_run_finish':
            r = self.runs[params['p_run']]
            if r not in ('queued', 'running'):
                raise SupaError('supabase compute_run_finish 400 stale')
            self.runs[params['p_run']] = params['p_status']


def test_compute_abort_closes_only_unfinished_runs_and_reports(tmp_path):
    (tmp_path / compute.RUNS_FILE).write_text('3\n4\n')
    s = RunSupa({3: 'ok', 4: 'running', 9: 'queued'})
    assert compute.abort(s, str(tmp_path), 9) == 2
    assert s.runs == {3: 'ok', 4: 'failed', 9: 'failed'}
    rep = [p for n, p in s.calls if n == 'app_error_report']
    assert len(rep) == 1 and '[계산 다시]' in rep[0]['p_message']
    s2 = RunSupa({3: 'ok'})
    (tmp_path / compute.RUNS_FILE).write_text('3\n')
    assert compute.abort(s2, str(tmp_path)) == 0 and not [n for n, _ in s2.calls if n == 'app_error_report']


def test_compute_main_abort_needs_only_supabase(monkeypatch, tmp_path):
    monkeypatch.setenv('SUPABASE_URL', 'https://x')
    monkeypatch.setenv('SUPABASE_SERVICE_KEY', 'k')
    for k in ('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'):
        monkeypatch.delenv(k, raising=False)
    seen = []
    monkeypatch.setattr(compute, 'abort', lambda s, w, r: seen.append((w, r)) or 1)
    assert compute.main(['--abort', '--run-id', '7', '--workdir', str(tmp_path)]) == 0
    assert seen == [(str(tmp_path), 7)]


def test_compute_run_records_run_id_and_reports_failure(tmp_path):
    from tests.fakes_ci import FakeDrive, FakeSupa

    class Rec(FakeSupa):
        def app_error_report(self, **p):
            self.reports = [*getattr(self, 'reports', []), p]

    s = Rec([])

    class BadDrive:
        def __getattr__(self, k):
            raise RuntimeError('drive down')
    res = compute.run('2026-11-05', 'manual', None, BadDrive(), s, None, str(tmp_path), today='2026-11-05')
    webhook._pending.clear()
    assert res['status'] == 'failed'
    assert (tmp_path / compute.RUNS_FILE).read_text().split() == [str(res['run_id'])]
    assert len(s.reports) == 1 and '[계산 다시]' in s.reports[0]['p_message'] and 'drive down' in s.reports[0]['p_detail']


def test_compute_ok_with_sheet_warning_reports_once(tmp_path, monkeypatch):
    from tests.fakes_ci import FakeDrive, FakeSupa

    class Rec(FakeSupa):
        def app_error_report(self, **p):
            self.reports = [*getattr(self, 'reports', []), p]

    s = Rec([])
    res = compute.run('2026-11-05', 'manual', None, FakeDrive(), s, None, str(tmp_path), today='2026-11-05',
                      extra_warnings=['A시: 시트 기록 실패: X', 'B: 앱에 없는 바운더리 1개 건너뜀: Z', '보통 경고'])
    webhook._pending.clear()
    assert res['status'] == 'ok'
    assert len(s.reports) == 1 and '보통 경고' not in s.reports[0]['p_detail'] and '건너뜀' in s.reports[0]['p_detail']


def test_compute_final_finish_stale_after_retry_is_not_an_error(tmp_path):
    """다시 보낸 finish가 이미 들어가 있으면 서버가 stale — 끝난 것으로 본다(멈춘 run이 아님)."""
    from tests.fakes_ci import FakeDrive, FakeSupa
    s = FakeSupa([])
    real = s.compute_run_finish

    def finish(p_run, p_status, p_warnings, p_error):
        real(p_run, p_status, p_warnings, p_error)
        if p_status == 'ok':
            raise SupaError('supabase compute_run_finish 400 stale')
    s.compute_run_finish = finish
    res = compute.run('2026-11-05', 'manual', None, FakeDrive(), s, None, str(tmp_path), today='2026-11-05')
    webhook._pending.clear()
    assert res['status'] == 'ok' and s.runs[res['run_id']]['status'] == 'ok'


def test_digging_abort_closes_yesterday_and_today(monkeypatch):
    monkeypatch.setenv('SUPABASE_URL', 'https://x')
    monkeypatch.setenv('SUPABASE_SERVICE_KEY', 'k')
    monkeypatch.setattr(digging, 'riyadh_today', lambda: '2026-12-17')
    calls = []

    class S:
        def rpc(self, name, params):
            calls.append((name, params))
            return 1 if name == 'control_info_abort' and params['p_day'] == '2026-12-16' else 0
    monkeypatch.setattr(digging, 'make_supa', lambda u, k: S())
    assert digging.main(['--abort']) == 0
    assert [p['p_day'] for n, p in calls if n == 'control_info_abort'] == ['2026-12-16', '2026-12-17']
    assert [n for n, _ in calls].count('app_error_report') == 1


def test_webhook_flush_returns_dropped_count():
    webhook._pending.clear()

    class S:
        def rpc(self, name, params):
            if name == 'api_webhooks_for':
                return [{'id': 1, 'url': 'https://h', 'secret': 's'}]
            if name == 'api_compute_finished':
                return {'run': {'id': params['p_run']}}

    def down(req, timeout):
        raise urllib.error.URLError('down')
    webhook.queue_compute_finished(5, [], 'x')
    webhook.queue_compute_finished(6, [], 'x')
    assert webhook.flush(S(), urlopen=down, sleep=lambda s: None) == 2
    assert webhook.flush(S()) == 0  # 빈 줄
