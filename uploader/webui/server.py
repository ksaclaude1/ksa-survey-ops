"""exe 로컬 웹 서버(127.0.0.1만). 165차부터 화면은 tkinter 창(uploader/ui) — 서버는 세 가지만 한다:
  GET /api/ping  — 우리 exe가 떠 있나(홈페이지 [조사DB 올리기]·두 번째 실행·업데이트 확인). 홈페이지 Origin에만 CORS·사설망 접근.
  GET /api/show  — 떠 있는 창을 보이고 앞으로(?download=YYYYMMDD = 관리자 [내려받기] 날짜). 창을 띄우는 것뿐이라 CSRF 없음.
  GET /          — 예전 업로더(v37 이하)처럼 홈페이지가 이 주소를 팝업·새 탭으로 열 때: 창을 띄우고 스스로 닫히는 작은 페이지.
DNS 리바인딩을 막으려고 Host를 확인한다. 요청 줄은 로그에 남기지 않는다(S7)."""
from __future__ import annotations

import json
import logging
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from uploader import VERSION
from uploader.logsetup import LOGGER_NAME

# 9차: 홈페이지가 [조사DB 올리기] 전에 /api/ping으로 exe가 떠 있는지 본다 — 이 Origin에만 CORS·사설망 접근(PNA) 허용.
# 홈페이지 주소가 바뀌면 여기와 web/js/config.js를 같이.
HOMEPAGE_ORIGINS = ('https://ksa-survey.pages.dev',)
# 홈페이지 [내려받기]는 EXE_URL#download=YYYYMMDD를 연다 — #은 서버에 안 오니 페이지가 읽어 /api/show로 넘긴다
_PAGE = ('<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>KSA Uploader</title></head>'
         '<body style="font-family:sans-serif;padding:24px"><p>업로더 창을 띄웠습니다. 이 탭은 닫아도 됩니다.</p><script>'
         "var m=/^#download=(\\d{8})$/.exec(location.hash);"
         "fetch('/api/show'+(m?'?download='+m[1]:'')).finally(function(){window.close();});"
         '</script></body></html>').encode('utf-8')


class _ExclusiveServer(ThreadingHTTPServer):
    """Windows의 SO_REUSEADDR(HTTPServer 기본)는 이미 쓰는 포트에도 bind를 허락해 서버 둘이 같은 포트에 뜬다.
    끄고 SO_EXCLUSIVEADDRUSE로 잡아 두 번째 exe는 bind에서 OSError를 받게 한다."""
    allow_reuse_address = False

    def server_bind(self):
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def _call(fn, *args) -> None:
    if fn is None:
        return
    try:
        fn(*args)
    except Exception as e:  # 확인·창 띄우기가 답을 막지 않게. 타입만(S7)
        logging.getLogger(LOGGER_NAME).error('서버 요청 처리 실패: %s', type(e).__name__)


def make_server(port: int = 47615, allowed_origins: tuple[str, ...] = HOMEPAGE_ORIGINS,
                on_ping=None, on_show=None) -> ThreadingHTTPServer:
    """on_ping() = 43차 홈페이지 ping 때 새 버전 확인(Updater.poke — 바로 돌아온다). on_show(day|None) = 창 띄우기(Window.show)."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # 창 없는 exe엔 stderr가 없다. 요청 줄도 남기지 않는다
            pass

        def _cors(self) -> None:
            origin = self.headers.get('Origin')
            if self.path == '/api/ping' and origin in allowed_origins:
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Vary', 'Origin')

        def _send(self, status: int, data: bytes, content_type: str) -> None:
            self.send_response(status)
            self._cors()
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)

        def _json(self, status: int, body: dict) -> None:
            self._send(status, json.dumps(body, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8')

        def _host_ok(self) -> bool:
            port_ = self.server.server_address[1]
            return self.headers.get('Host') in (f'127.0.0.1:{port_}', f'localhost:{port_}')

        def do_GET(self):
            if not self._host_ok():
                return self._json(403, {'error': 'forbidden'})
            url = urlsplit(self.path)
            if self.path == '/api/ping':
                _call(on_ping)
                # 53차 version: 홈페이지가 새 업로더 안내에. 165차 window: 창 방식(화면 주소를 열 필요 없음)
                return self._json(200, {'app': 'ksa-uploader', 'version': VERSION, 'window': True})
            if url.path == '/api/show':
                day = (parse_qs(url.query).get('download') or [None])[0]
                _call(on_show, day)
                return self._json(200, {'ok': True})
            if self.path == '/':
                _call(on_show, None)
                return self._send(200, _PAGE, 'text/html; charset=utf-8')
            return self._json(404, {'error': 'not_found'})

        def do_OPTIONS(self):  # 홈페이지(https)→127.0.0.1 ping의 preflight(Chrome 사설망 접근)
            ok = (self._host_ok() and self.path == '/api/ping'
                  and self.headers.get('Origin') in allowed_origins)
            self.send_response(204 if ok else 403)
            if ok:
                self._cors()
                self.send_header('Access-Control-Allow-Methods', 'GET')
                self.send_header('Access-Control-Allow-Private-Network', 'true')
                self.send_header('Access-Control-Max-Age', '600')
            self.send_header('Content-Length', '0')
            self.end_headers()

        def do_POST(self):  # 165차: 화면 요청은 창이 직접 — 받지 않는다
            self.close_connection = True
            self._json(404, {'error': 'not_found'})

    server = _ExclusiveServer(('127.0.0.1', port), Handler)
    server.daemon_threads = True
    return server
