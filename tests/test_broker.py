import hashlib
import http.client
import io
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from uploader import errors
from uploader.broker import Broker
from uploader.errors import BrokerError
from uploader.transfer import put_file
from tests.fake_broker import FakeBroker


def test_whoami():
    with FakeBroker(token='t') as fb:
        assert Broker(fb.url, 't', dev=True).whoami() == '배준호'


def _upload_url(broker: Broker, md5: str) -> str:
    return broker.sessions('20261031', [{'rel': 'DB/etc.db', 'size': 5, 'md5': md5}])[0]['url']


def test_sessions_skip_and_url_in_request_order():
    with FakeBroker(token='t') as fb:
        fb.stored['DB/etc.db'] = {'size': 4, 'md5': 'a' * 32}
        results = Broker(fb.url, 't', dev=True).sessions('20261031', [
            {'rel': 'DB/etc.db', 'size': 4, 'md5': 'a' * 32},
            {'rel': 'Log/20261031_001.gwl', 'size': 4, 'md5': 'b' * 32}])
        assert results[0] == {'rel': 'DB/etc.db', 'skip': True}
        assert results[1]['rel'] == 'Log/20261031_001.gwl' and results[1]['url'].startswith(fb.url + '/upload/')
        assert len(fb.sessions_requests) == 1


def test_complete_reports_missing():
    with FakeBroker(token='t') as fb:
        resp = Broker(fb.url, 't', dev=True).complete(
            '20261031', [{'rel': 'DB/etc.db', 'size': 4, 'md5': 'a' * 32}], link_md5='b' * 32, skipped=False)
        assert resp == {'missing': ['DB/etc.db']}
        assert fb.complete_calls[-1]['day'] == '20261031' and 'edit' not in fb.complete_calls[-1]


def test_edit_flag_sent_only_for_edit():
    with FakeBroker(token='t') as fb:
        b = Broker(fb.url, 't', dev=True)
        b.sessions('20261031', [{'rel': 'DB/etc.db', 'size': 4, 'md5': 'a' * 32}], edit=True)
        b.sessions('20261031', [{'rel': 'DB/etc.db', 'size': 4, 'md5': 'a' * 32}])
        b.complete('20261031', [{'rel': 'DB/etc.db', 'size': 4, 'md5': 'a' * 32}], None, False, edit=True)
    assert [r.get('edit') for r in fb.sessions_requests] == [True, None]
    assert fb.complete_calls[-1]['edit'] is True


@pytest.mark.parametrize('status,kind', [
    (401, 'auth'), (507, 'quota'), (400, 'bad'), (413, 'bad'), (429, 'bad'), (409, 'bad'), (503, 'server_wait'),
    (301, 'bad'), (302, 'bad'), (307, 'bad'),
    (500, 'server_wait'), (404, 'server_wait'),  # 12-17 점검: 404 = 잠시 뒤(예전 offline)
    (403, 'bad'), (422, 'bad'), (418, 'bad'), (408, 'offline'),  # 12-17 점검: 다시 해도 같은 4xx는 bad
])
def test_status_mapping(monkeypatch, status, kind):
    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, status, 'x', {}, None)

    monkeypatch.setattr(errors._OPENER, 'open', fake_urlopen)

    with pytest.raises(BrokerError) as exc:
        Broker('http://127.0.0.1:1', 't', dev=True).whoami()
    assert exc.value.kind == kind
    assert exc.value.status == status


@pytest.mark.parametrize('body,reason', [
    (b'{"error":"upstream_busy"}', 'upstream_busy'),
    (b'{"code":"not_admin"}', 'not_admin'),
    (b'{"error":{"message":"x","reason":"dailyLimit"}}', 'dailyLimit'),
    (b'{"error":"see https://x/y?token=abc"}', None),  # 주소는 버린다
    (b'{"error":"C:\\\\Users\\\\a"}', None),  # 경로 글자(\)는 버린다
    (b'<html>busy</html>', None),
])
def test_error_reason_kept_short_and_whitelisted(monkeypatch, body, reason):
    """12-17 점검: 서버 오류 코드를 BrokerError.reason에(로그·텔레그램 글) — 503 upstream_busy는 잠시 뒤 다시(server_wait)."""
    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 503, 'x', {}, io.BytesIO(body))
    monkeypatch.setattr(errors._OPENER, 'open', fake_urlopen)
    with pytest.raises(BrokerError) as exc:
        Broker('http://127.0.0.1:1', 't', dev=True).whoami()
    assert exc.value.kind == 'server_wait' and exc.value.reason == reason
    assert (reason or '') in str(exc.value) and 'token' not in str(exc.value)


def test_drive_rate_limit_403_waits(monkeypatch):
    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 403, 'x', {}, io.BytesIO(b'{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}'))
    monkeypatch.setattr(errors._OPENER, 'open', fake_urlopen)
    with pytest.raises(BrokerError) as exc:
        Broker('http://127.0.0.1:1', 't', dev=True).whoami()
    assert exc.value.kind == 'server_wait'


def test_login_error_marked(monkeypatch):
    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 401, 'x', {}, None)
    monkeypatch.setattr(errors._OPENER, 'open', fake_urlopen)
    b = Broker('http://127.0.0.1:1', 't', dev=True)
    with pytest.raises(BrokerError) as exc:
        b.login('a', '1')
    assert exc.value.login is True
    with pytest.raises(BrokerError) as exc:
        b.whoami()
    assert not getattr(exc.value, 'login', False)


def test_put_file_local_error_names_file(tmp_path):
    """12-17 점검: 올릴 파일을 못 읽으면 이름·할 일(UserError) — 예전엔 이름 없는 '실패'."""
    with pytest.raises(errors.UserError) as exc:
        put_file('https://www.googleapis.com/upload/drive/v3/x', str(tmp_path / 'gone.gwl'), 'a' * 32)
    assert 'gone.gwl' in exc.value.args[0] and '없어졌' in exc.value.args[0] and str(tmp_path) not in exc.value.args[0]


def test_os_cause_disk_full():
    import errno
    assert '공간' in errors.os_cause(OSError(errno.ENOSPC, 'x'))
    assert 'ROMIO' in errors.os_cause(PermissionError(13, 'x'))


def test_connection_refused_is_offline():
    with FakeBroker(token='t') as fb:
        broker = Broker(fb.url, 't', dev=True)
        fb.down()
        with pytest.raises(BrokerError) as exc:
            broker.whoami()
        assert exc.value.kind == 'offline'


def test_put_file_success_records_stored_and_count(tmp_path):
    with FakeBroker(token='t') as fb:
        path = tmp_path / 'etc.db'
        path.write_bytes(b'hello')
        md5 = hashlib.md5(b'hello').hexdigest()
        url = _upload_url(Broker(fb.url, 't', dev=True), md5)

        put_file(url, str(path), md5, dev=True)

        assert fb.put_count['DB/etc.db'] == 1
        assert fb.stored['DB/etc.db'] == {'size': 5, 'md5': md5}


def test_put_md5_mismatch_is_server(tmp_path):
    with FakeBroker(token='t') as fb:
        path = tmp_path / 'etc.db'
        path.write_bytes(b'hello')
        url = _upload_url(Broker(fb.url, 't', dev=True), 'a' * 32)

        with pytest.raises(BrokerError) as exc:
            put_file(url, str(path), 'a' * 32, dev=True)  # fb가 돌려주는 실제 md5와 다름
        assert exc.value.kind == 'server'


def test_put_quota_403_with_storage_quota_exceeded(tmp_path, monkeypatch):
    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(
            req.full_url, 403, 'x', {}, io.BytesIO(b'{"error":"storageQuotaExceeded"}'))

    monkeypatch.setattr(errors._OPENER, 'open', fake_urlopen)
    path = tmp_path / 'etc.db'
    path.write_bytes(b'hello')

    with pytest.raises(BrokerError) as exc:
        put_file('http://127.0.0.1:1/upload/1', str(path), 'a' * 32, dev=True)
    assert exc.value.kind == 'quota'
    assert exc.value.status == 403


def test_token_not_in_exception_text(tmp_path):
    secret_token = 'super-secret-token-xyz'  # pragma: allowlist secret
    with FakeBroker(token=secret_token) as fb:
        broker = Broker(fb.url, secret_token, dev=True)

        upload_url = _upload_url(broker, 'a' * 32)
        path = tmp_path / 'etc.db'
        path.write_bytes(b'hello')
        with pytest.raises(BrokerError) as exc:
            put_file(upload_url, str(path), 'a' * 32, dev=True)  # 서버가 돌려주는 실제 md5와 불일치 → server
        err = exc.value
        assert secret_token not in str(err) and secret_token not in repr(err)
        assert upload_url not in str(err) and upload_url not in repr(err)

        fb.reject_token = True
        with pytest.raises(BrokerError) as exc2:
            broker.whoami()
        err2 = exc2.value
        assert secret_token not in str(err2) and secret_token not in repr(err2)
        assert fb.url not in str(err2) and fb.url not in repr(err2)


class _Recorder(BaseHTTPRequestHandler):
    """받은 요청의 Authorization을 server.seen에 남긴다. server.location이 있으면 그리로 307 리다이렉트."""
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.server.seen.append(self.headers.get('Authorization'))
        self.send_response(307 if self.server.location else 200)
        if self.server.location:
            self.send_header('Location', self.server.location)
        self.send_header('Content-Length', '2')
        self.end_headers()
        self.wfile.write(b'{}')


def _serve(location=None):
    server = ThreadingHTTPServer(('127.0.0.1', 0), _Recorder)
    server.seen, server.location = [], location
    Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    return server


def test_redirect_not_followed_and_auth_not_forwarded():
    target = _serve()
    redirector = _serve(f'http://127.0.0.1:{target.server_address[1]}/steal')
    try:
        with pytest.raises(BrokerError) as exc:
            Broker(f'http://127.0.0.1:{redirector.server_address[1]}', 'secret').whoami()
        assert (exc.value.kind, exc.value.status) == ('bad', 307)
        assert redirector.seen == ['Bearer secret']
        assert target.seen == []  # 리다이렉트 대상에는 요청 자체가 가지 않는다(Authorization도)
    finally:
        for s in (target, redirector):
            s.shutdown()
            s.server_close()


@pytest.mark.parametrize('url, dev', [
    ('https://evil.example/upload/drive/v3/files', False),
    ('https://www.googleapis.com.evil.example/upload/drive/v3/files', False),
    ('http://www.googleapis.com/upload/drive/v3/files', False),
    ('http://127.0.0.1:1/upload/1', False),            # 루프백은 dev일 때만
    ('http://127.0.0.1:80@evil.example/upload/1', True),  # 호스트는 evil.example
    ('file:///C:/Windows/win.ini', True),
])
def test_put_file_rejects_unexpected_upload_url(tmp_path, monkeypatch, url, dev):
    monkeypatch.setattr(errors._OPENER, 'open', lambda *a, **k: pytest.fail('요청하면 안 됨'))
    path = tmp_path / 'etc.db'
    path.write_bytes(b'hello')
    with pytest.raises(BrokerError) as exc:
        put_file(url, str(path), 'a' * 32, dev=dev)
    assert exc.value.kind == 'bad'


def test_put_file_accepts_drive_upload_url(tmp_path, monkeypatch):
    seen = []

    def fake_open(req, timeout=None):
        seen.append(req.full_url)
        return io.BytesIO(b'{"md5Checksum": "%s"}' % hashlib.md5(b'hello').hexdigest().encode())

    monkeypatch.setattr(errors._OPENER, 'open', fake_open)
    path = tmp_path / 'etc.db'
    path.write_bytes(b'hello')
    url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=x'
    put_file(url, str(path), hashlib.md5(b'hello').hexdigest())
    assert seen == [url]


def test_put_file_dev_accepts_https_loopback(tmp_path, monkeypatch):
    # dev 판정은 check_broker_url과 같은 is_dev_broker — https 루프백도 양쪽에서 통한다
    monkeypatch.setattr(errors._OPENER, 'open', lambda req, timeout=None: io.BytesIO(
        b'{"md5Checksum": "%s"}' % hashlib.md5(b'hello').hexdigest().encode()))
    path = tmp_path / 'etc.db'
    path.write_bytes(b'hello')
    put_file('https://localhost:8443/upload/1', str(path), hashlib.md5(b'hello').hexdigest(), dev=True)


def _raises(exc):
    def open_(req, timeout=None):
        raise exc
    return open_


@pytest.mark.parametrize('fake_open', [
    _raises(http.client.IncompleteRead(b'')),
    _raises(http.client.BadStatusLine('x')),
    lambda req, timeout=None: io.BytesIO(b'<html>not json</html>'),  # 2xx인데 JSON이 아님(중간 프록시 등)
])
def test_broken_response_is_offline(monkeypatch, fake_open):
    monkeypatch.setattr(errors._OPENER, 'open', fake_open)
    with pytest.raises(BrokerError) as exc:
        Broker('http://127.0.0.1:1', 't', dev=True).whoami()
    assert exc.value.kind == 'offline'
    assert exc.value.__cause__ is None and exc.value.__suppress_context__
