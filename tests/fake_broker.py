"""테스트와 165차 창 캡처(scratchpad shots.py)가 쓰는 가짜 중개 함수. http.server 스레드 하나로 중개 함수(POST)와
업로드 대상(PUT)을 둘 다 흉내낸다. 요청마다 스레드가 따로 돌아(동시 PUT) 공유 상태는 _lock 안에서만 바꾼다.
"""
from __future__ import annotations

import hashlib
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import time
from threading import Lock, Thread

from uploader.errors import BrokerError


class FakeBroker:
    def __init__(self, token: str, name: str = '배준호'):
        self.token = token
        self.name = name
        self.stored: dict[str, dict] = {}          # rel -> {size, md5} (실제로 PUT된 내용 기준)
        self.put_count: dict[str, int] = {}         # rel -> 성공한 PUT 횟수
        self.complete_calls: list[dict] = []        # complete에 들어온 본문들
        self.sessions_requests: list[dict] = []     # sessions에 들어온 본문들
        self.issued_bytes = 0                       # 주소를 발급한 파일 크기 합(서버의 하루 발급 예산)
        self.sessions_status: int | None = None     # 있으면 sessions가 이 상태로 전체 거부(507 quota, 429 상한 등)
        self.reject_token = False                   # True면 모든 POST가 401
        self.fail_after_n_puts: int | None = None   # 처음 N개 PUT만 받고, 그 뒤 PUT은 응답 없이 끊음
        self.put_status: dict[str, int] = {}        # rel -> 그 파일 PUT을 이 상태로 거부
        self.put_delay = 0.0                        # PUT마다 기다리는 초(동시 업로드 측정용)
        self.max_in_flight = 0                      # 동시에 처리 중이던 PUT 수의 최댓값
        self.missing_once: list[str] | None = None  # 있으면 첫 complete에서 이걸 missing으로 쓰고 비움
        self.pins: dict[str, str] = {name: '1234'}  # names/login(토큰 없이 됨): 맞으면 token을 내준다
        self.login_tokens: dict[str, str] = {}      # 110차: 이름 -> login이 내줄 토큰(없으면 token). 이 토큰들도 받는다
        self.seen_tokens: list[tuple] = []          # 110차: 토큰이 필요한 POST의 (action, 토큰) 순서대로
        # download_list(관리자 PC 내려받기): PC 경로 -> 내용. fetch()가 가짜 Drive로 이 내용을 내준다(HTTP 없음)
        self.downloads: dict[str, bytes] = {}
        self.download_admin = True                  # False면 download_list가 403(조사자 토큰)
        self.download_skipped_names: list[str] = []
        self.download_placeholders = 0
        self.download_lists = 0                     # download_list 호출 횟수
        self.fetch_delay = 0.0                      # fetch 파일마다 기다리는 초(받는 중 화면 캡처용)
        self.download_broken: set[str] = set()      # 이 경로들은 fetch가 반쯤 주고 끊김(실패 화면용)
        # 37차 [바운더리 완료]: uploader_boundaries가 줄 목록 · boundaries_finish 본문들(아무것도 안 고르면 안 와야 한다)
        self.bd_list: dict = {'today': '2026-11-01', 'cities': [{'id': 1, 'name': '리야드'}], 'city_id': 1, 'boundaries': []}
        self.finish_calls: list[dict] = []
        self.bd_calls: list[dict] = []  # uploader_boundaries 본문들(113차 요청 수)
        # 48차 day_state: day(yyyymmdd) -> '완료'|'없음'. 없음인 날은 sessions(edit 아님)가 409 marked_none(중개 함수와 같게)
        self.day_states: dict[str, str] = {}
        self.day_state_calls = 0
        self.unskip_calls: list[str] = []
        self.unskip_status: int | None = None       # 있으면 day_unskip이 이 상태로 실패(500 등)
        # 113차 my_day_result: day(yyyymmdd) -> 돌려줄 결과(없으면 빈 모양). 부를 때마다 result_calls에 day를 남긴다
        self.day_results: dict[str, dict] = {}
        self.result_calls: list[str] = []
        self.result_status: int | None = None       # 있으면 my_day_result가 이 상태로 실패
        self._uploads: dict[str, dict] = {}         # upload id -> {rel, size, md5}
        self._next_id = 0
        self._put_attempts = 0
        self._in_flight = 0
        self._lock = Lock()
        self._port = 0
        self._server: ThreadingHTTPServer | None = None
        self._thread: Thread | None = None

    @property
    def url(self) -> str:
        return f'http://127.0.0.1:{self._port}'

    def __enter__(self) -> 'FakeBroker':
        self.up()
        return self

    def __exit__(self, *exc) -> None:
        self.down()

    def up(self) -> None:
        fb = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # 테스트 출력을 조용히
                pass

            def do_POST(self):
                fb._handle_post(self)

            def do_PUT(self):
                fb._handle_put(self)

        self._server = ThreadingHTTPServer(('127.0.0.1', self._port), Handler)
        self._port = self._server.server_address[1]
        self._thread = Thread(target=self._server.serve_forever, args=(0.05,), daemon=True)
        self._thread.start()

    def down(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=2)

    def _respond(self, handler: BaseHTTPRequestHandler, status: int, body: dict) -> None:
        data = json.dumps(body).encode('utf-8')
        handler.send_response(status)
        handler.send_header('Content-Type', 'application/json')
        handler.send_header('Content-Length', str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)

    def _handle_post(self, handler: BaseHTTPRequestHandler) -> None:
        length = int(handler.headers.get('Content-Length', 0))
        payload = json.loads(handler.rfile.read(length) or b'{}')

        if payload.get('action') == 'names':
            self._respond(handler, 200, {'names': sorted(self.pins)})
            return
        if payload.get('action') == 'login':
            ok = self.pins.get(payload.get('name')) == payload.get('pin')
            tok = self.login_tokens.get(payload.get('name'), self.token)
            self._respond(handler, *((200, {'token': tok}) if ok else (401, {'error': 'unauthorized'})))
            return

        auth = handler.headers.get('Authorization', '')
        with self._lock:
            self.seen_tokens.append((payload.get('action'), auth.removeprefix('Bearer ')))
        if self.reject_token or auth not in {f'Bearer {t}' for t in (self.token, *self.login_tokens.values())}:
            self._respond(handler, 401, {'error': 'unauthorized'})
            return

        action = payload.get('action')
        if action == 'whoami':
            self._respond(handler, 200, {'name': self.name})
        elif action == 'sessions':
            self._handle_sessions(handler, payload)
        elif action == 'complete':
            self._handle_complete(handler, payload)
        elif action == 'download_list':
            self._handle_download_list(handler)
        elif action == 'uploader_boundaries':
            self.bd_calls.append(payload)
            if 'bids' in payload:  # 113차: 고른 bid만(모든 도시), 도시 이름 붙여 — 중개 함수처럼 대소문자 그대로
                cities = {c['id']: c['name'] for c in self.bd_list['cities']}
                rows = [{'city_id': b.get('city_id', self.bd_list['city_id']), **b} for b in self.bd_list['boundaries']
                        if b['bid'] in payload['bids']]
                self._respond(handler, 200, {'today': self.bd_list['today'], 'boundaries': [
                    {**b, 'city': cities.get(b['city_id'], '')} for b in rows]})
                return
            self._respond(handler, 200, {**self.bd_list, 'asked_city': payload.get('city_id')})
        elif action == 'day_state':
            self.day_state_calls += 1
            self._respond(handler, 200, {'state': self.day_states.get(payload.get('day'))})
        elif action == 'day_unskip':
            if self.unskip_status is not None:
                self.unskip_calls.append(payload.get('day'))
                self._respond(handler, self.unskip_status, {'error': 'x'})
                return
            removed = int(self.day_states.get(payload.get('day')) == '없음')
            if removed:
                del self.day_states[payload['day']]
            self.unskip_calls.append(payload.get('day'))
            self._respond(handler, 200, {'removed': removed})
        elif action == 'my_day_result':
            self.result_calls.append(payload.get('day'))
            if self.result_status is not None:
                self._respond(handler, self.result_status, {'error': 'x'})
                return
            self._respond(handler, 200, self.day_results.get(payload.get('day'), {
                'run': None, 'covers_upload': False, 'submitted_at': None, 'km': None, 'done': None, 'boundaries': [], 'warnings': []}))
        elif action == 'boundaries_finish':
            self.finish_calls.append(payload)
            self._respond(handler, 200, {'done': payload['bids'], 'failed': [], 'video': [], 'video_failed': []})
        elif action == 'shp_list':  # 178차: downloads 중 '{day}_SHP/'로 시작하는 것만
            self.shp_lists = getattr(self, 'shp_lists', 0) + 1
            files = [{'id': p, 'path': p, 'size': len(d), 'md5': hashlib.md5(d).hexdigest()}
                     for p, d in sorted(self.downloads.items()) if p.startswith(f"{payload.get('day')}_SHP/")]
            self._respond(handler, 200, {'files': files, 'placeholders': 0, 'skipped_names': [],
                                         'incomplete': getattr(self, 'shp_incomplete', False),
                                         'access_token': 'drive-shp', 'expires_in': 3600})
        elif action == 'uploader_take':  # 178차
            self.finish_calls.append(payload)
            self._respond(handler, 200, {'bid': payload['bid'], 'assignee': 'me'})
        else:
            self._respond(handler, 400, {'error': 'bad_request'})

    def _handle_sessions(self, handler: BaseHTTPRequestHandler, payload: dict) -> None:
        with self._lock:
            self.sessions_requests.append(payload)
            status = self.sessions_status if payload['files'] else 400
            if status is None and self.day_states.get(payload.get('day')) == '없음':  # edit여도(중개 함수와 같게)
                status = 409
            if status is None:
                results = [self._session(f) for f in payload['files']]
        if status is not None:
            self._respond(handler, status, {'error': 'rejected'})
            return
        self._respond(handler, 200, {'results': results})

    def _session(self, f: dict) -> dict:
        existing = self.stored.get(f['rel'])
        if existing is not None and existing['md5'] == f['md5']:
            return {'rel': f['rel'], 'skip': True}
        self._next_id += 1
        self.issued_bytes += f['size']
        upload_id = str(self._next_id)
        self._uploads[upload_id] = {'rel': f['rel'], 'size': f['size'], 'md5': f['md5']}
        return {'rel': f['rel'], 'url': f'{self.url}/upload/{upload_id}'}

    def _handle_complete(self, handler: BaseHTTPRequestHandler, payload: dict) -> None:
        self.complete_calls.append(payload)
        if self.missing_once is not None:
            missing, self.missing_once = self.missing_once, None
        else:
            missing = [f['rel'] for f in payload['files'] if f['rel'] not in self.stored]
        body = {'missing': missing}
        if payload.get('edit'):  # 중개 함수처럼: 새 목록에 없는데 올라가 있는 파일(지우지 않음)
            body['drive_only'] = sorted(set(self.stored) - {f['rel'] for f in payload['files']})
        self._respond(handler, 200, body)

    def _handle_download_list(self, handler: BaseHTTPRequestHandler) -> None:
        if not self.download_admin:
            self._respond(handler, 403, {'error': 'forbidden'})
            return
        with self._lock:
            self.download_lists += 1
            n = self.download_lists
        files = [{'id': path, 'path': path, 'size': len(data), 'md5': hashlib.md5(data).hexdigest()}
                 for path, data in sorted(self.downloads.items())]
        self._respond(handler, 200, {'files': files, 'placeholders': self.download_placeholders,
                                     'skipped_names': self.download_skipped_names,
                                     'access_token': f'drive-{n}', 'expires_in': 3600})

    def fetch(self, file_id: str, token: str):
        """uploader.download.drive_fetch 대신 쓰는 가짜 Drive(id = 경로)."""
        time.sleep(self.fetch_delay)
        if file_id in self.download_broken:
            yield self.downloads[file_id][:1]
            raise BrokerError('offline')
        yield self.downloads[file_id]

    def _handle_put(self, handler: BaseHTTPRequestHandler) -> None:
        with self._lock:
            self._in_flight += 1
            self.max_in_flight = max(self.max_in_flight, self._in_flight)
        try:
            time.sleep(self.put_delay)
            self._put(handler)
        finally:
            with self._lock:
                self._in_flight -= 1

    def _put(self, handler: BaseHTTPRequestHandler) -> None:
        upload_id = handler.path.rsplit('/', 1)[-1]
        with self._lock:
            upload = self._uploads.get(upload_id)
            self._put_attempts += 1
            dropped = self.fail_after_n_puts is not None and self._put_attempts > self.fail_after_n_puts
        if upload is None:
            self._respond(handler, 404, {'error': 'not_found'})
            return
        if dropped:
            handler.close_connection = True  # 응답 없이 연결만 끊음 (오프라인 흉내)
            return

        length = int(handler.headers.get('Content-Length', 0))
        data = handler.rfile.read(length)
        rel = upload['rel']
        if rel in self.put_status:
            self._respond(handler, self.put_status[rel], {'error': 'rejected'})
            return
        md5 = hashlib.md5(data).hexdigest()
        with self._lock:
            self.stored[rel] = {'size': len(data), 'md5': md5}
            self.put_count[rel] = self.put_count.get(rel, 0) + 1
        self._respond(handler, 200, {'id': upload_id, 'md5Checksum': md5, 'size': len(data)})
