"""로컬 서버(165차: ping·창 띄우기만): 실제 HTTP(127.0.0.1 임시 포트)로 Host·CORS·/api/show·/ 페이지를 확인한다.
화면 동작(예전 POST 경로)은 tests/test_ui_view.py가 controller를 직접 불러 본다."""
import http.client
import json
import threading

import pytest

from uploader import VERSION
from uploader.webui import server as srv


@pytest.fixture
def app():
    rec = {'pokes': 0, 'shown': []}

    def poke():
        rec['pokes'] += 1
        if rec['pokes'] == 2:
            raise RuntimeError('boom')  # 던져도 ping 답은 그대로
    server = srv.make_server(port=0, on_ping=poke, on_show=rec['shown'].append)
    thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
    thread.start()
    yield server, rec
    server.shutdown()
    server.server_close()


def _call(server, method, path, host=None, headers=None):
    port = server.server_address[1]
    h = {'Host': host or f'127.0.0.1:{port}', **(headers or {})}
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
    try:
        conn.request(method, path, headers=h)
        resp = conn.getresponse()
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, resp.read()
    finally:
        conn.close()


def test_ping_and_json_headers(app):
    server, rec = app
    status, headers, text = _call(server, 'GET', '/api/ping')
    assert status == 200 and json.loads(text) == {'app': 'ksa-uploader', 'version': VERSION, 'window': True}
    assert headers['content-type'] == 'application/json; charset=utf-8' and headers['cache-control'] == 'no-store'
    assert _call(server, 'GET', '/api/ping')[0] == 200 and rec['pokes'] == 2  # 43차: ping마다 업데이트 확인(던져도 답함)


def test_binds_loopback_only(app):
    assert app[0].server_address[0] == '127.0.0.1'


@pytest.mark.parametrize('host', ['evil.com', '127.0.0.1', '127.0.0.1:1', 'localhost.evil.com:{port}'])
def test_bad_host_403(app, host):
    server, rec = app
    host = host.format(port=server.server_address[1])
    for path in ('/api/ping', '/api/show', '/'):
        assert _call(server, 'GET', path, host=host)[0] == 403
    assert rec['shown'] == [] and rec['pokes'] == 0


def test_localhost_host_allowed(app):
    server, _ = app
    assert _call(server, 'GET', '/api/ping', host=f'localhost:{server.server_address[1]}')[0] == 200


def test_show_passes_download_day(app):
    """165차: /api/show = 창 띄우기, ?download=YYYYMMDD = 관리자 [내려받기] 날짜(창이 확인)."""
    server, rec = app
    assert _call(server, 'GET', '/api/show')[0] == 200
    assert _call(server, 'GET', '/api/show?download=20261127')[0] == 200
    assert rec['shown'] == [None, '20261127']


def test_root_page_shows_window_and_closes(app):
    """예전 홈페이지(팝업으로 EXE_URL을 엶)도 그대로: 창을 띄우고, #download=를 넘기고 스스로 닫히는 페이지."""
    server, rec = app
    status, headers, text = _call(server, 'GET', '/')
    assert status == 200 and headers['content-type'] == 'text/html; charset=utf-8'
    assert b'/api/show' in text and b'window.close()' in text and b'#download=' in text
    assert rec['shown'] == [None]


def test_post_and_unknown_404(app):
    server, rec = app
    for method, path in (('POST', '/api/upload'), ('POST', '/api/show'), ('GET', '/api/state'), ('GET', '/app.js')):
        assert _call(server, method, path)[0] == 404, path
    assert rec['shown'] == []


def test_ping_cors_only_for_homepage(app):
    """9차: 홈페이지 Origin에만 ping CORS — 다른 사이트는 헤더 없음(브라우저가 응답을 못 읽는다)."""
    server, _ = app
    _, headers, _ = _call(server, 'GET', '/api/ping', headers={'Origin': 'https://ksa-survey.pages.dev'})
    assert headers['access-control-allow-origin'] == 'https://ksa-survey.pages.dev'
    _, headers, _ = _call(server, 'GET', '/api/ping', headers={'Origin': 'https://evil.example'})
    assert 'access-control-allow-origin' not in headers
    _, headers, _ = _call(server, 'GET', '/api/show', headers={'Origin': 'https://ksa-survey.pages.dev'})
    assert 'access-control-allow-origin' not in headers  # ping만


def test_ping_preflight_private_network(app):
    server, _ = app
    pna = {'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true'}
    status, headers, _ = _call(server, 'OPTIONS', '/api/ping', headers={'Origin': 'https://ksa-survey.pages.dev', **pna})
    assert status == 204 and headers['access-control-allow-private-network'] == 'true'
    status, headers, _ = _call(server, 'OPTIONS', '/api/ping', headers={'Origin': 'https://evil.example', **pna})
    assert status == 403 and 'access-control-allow-origin' not in headers
    assert _call(server, 'OPTIONS', '/api/show', headers={'Origin': 'https://ksa-survey.pages.dev'})[0] == 403


def test_bind_is_exclusive():
    first = srv.make_server(port=0)
    try:
        with pytest.raises(OSError):
            srv.make_server(port=first.server_address[1])
    finally:
        first.server_close()
