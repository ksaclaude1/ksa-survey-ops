"""Google 갱신 토큰 → 액세스 토큰, Drive API v3·Sheets values API (urllib만).

토큰·client secret·갱신 토큰·업로드 주소는 로그·예외 메시지에 절대 넣지 않는다 — 오류는 상태 코드와 짧은 이유 코드만
(supabase/functions/upload-session/drive.ts errorReason 과 같은 규칙).
"""
from __future__ import annotations

import hashlib
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

from .supa import NET_ERRORS, RETRY_CODES, with_retry

TOKEN_URL = 'https://oauth2.googleapis.com/token'
DRIVE = 'https://www.googleapis.com/drive/v3/files'
UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets'
FOLDER_MIME = 'application/vnd.google-apps.folder'
TIMEOUT = 120


class GoogleError(RuntimeError):
    def __init__(self, msg: str, code: int | None = None, reason: str = ''):
        super().__init__(msg)
        self.code = code  # HTTP 상태(있으면)·구글 이유 코드 — visible()이 404·403 appNotAuthorizedToFile을 값으로 본다
        self.reason = reason

    @property
    def transient(self) -> bool:  # 12-17 점검: with_retry가 다시 할지
        return self.code in RETRY_CODES or self.reason == 'network'


def _reason(body: bytes) -> str:
    try:
        err = json.loads(body).get('error')
        if isinstance(err, str):
            return err[:64]
        r = (err.get('errors') or [{}])[0].get('reason') or err.get('status')
        return r[:64] if isinstance(r, str) else '-'
    except Exception:
        return '-'


class Google:
    def __init__(self, client_id: str, client_secret: str, refresh_token: str, urlopen=urllib.request.urlopen):
        self._cred = {'client_id': client_id, 'client_secret': client_secret, 'refresh_token': refresh_token,
                      'grant_type': 'refresh_token'}
        self._open = urlopen
        self._tok: tuple[str, float] | None = None

    def _token(self) -> str:
        if self._tok and time.time() < self._tok[1] - 60:
            return self._tok[0]
        req = urllib.request.Request(TOKEN_URL, data=urllib.parse.urlencode(self._cred).encode(), method='POST')

        def get():
            try:
                with self._open(req, timeout=TIMEOUT) as r:
                    return json.load(r)
            except urllib.error.HTTPError as e:
                raise GoogleError(f'google 토큰 {e.code} {_reason(e.read())}', e.code) from None
            except NET_ERRORS:
                raise GoogleError('google 토큰 네트워크 오류', reason='network') from None
        data = with_retry(get, 'google 토큰')  # 12-17 점검: 토큰 받기는 다시 해도 같다
        if not isinstance(data.get('access_token'), str):
            raise GoogleError('google 토큰 응답에 access_token 없음')
        self._tok = (data['access_token'], time.time() + float(data.get('expires_in', 0)))
        return self._tok[0]

    def call(self, method: str, url: str, data=None, headers: dict | None = None, what: str = 'drive'):
        """응답 객체(with로 닫을 것). 오류는 GoogleError(상태·이유 코드만, URL·본문 없음)."""
        h = {'Authorization': f'Bearer {self._token()}', **(headers or {})}
        try:
            return self._open(urllib.request.Request(url, data=data, headers=h, method=method), timeout=TIMEOUT)
        except urllib.error.HTTPError as e:
            reason = _reason(e.read())
            raise GoogleError(f'{what} {method} {e.code} {reason}', e.code, reason) from None
        except NET_ERRORS:
            raise GoogleError(f'{what} {method} 네트워크 오류', reason='network') from None

    def json(self, method: str, url: str, body=None, what: str = 'drive') -> dict:
        data = json.dumps(body).encode() if body is not None else None
        hdr = {'Content-Type': 'application/json; charset=UTF-8'} if data is not None else {}

        def go():
            with self.call(method, url, data, hdr, what) as r:
                raw = r.read()
            return json.loads(raw) if raw else {}
        # 12-17 점검: 읽기(GET)만 잠깐 오류면 다시 — 만들기(POST)는 두 번 만들 수 있어 그대로
        return with_retry(go, f'{what} GET') if method == 'GET' else go()


def _esc(s: str) -> str:
    return s.replace('\\', '\\\\').replace("'", "\\'")


class Drive:
    """파일 = {'id', 'name', 'md5', 'folder'}. 같은 이름이 여럿이면 가장 먼저 만들어진 것(drive.ts와 같음)."""

    def __init__(self, g: Google):
        self.g = g

    def children(self, folder_id: str) -> dict[str, dict]:
        out: dict[str, dict] = {}
        page = None
        while True:
            q = {'q': f"'{_esc(folder_id)}' in parents and trashed=false", 'orderBy': 'createdTime', 'pageSize': '1000',
                 'fields': 'nextPageToken,files(id,name,mimeType,md5Checksum)'}
            if page:
                q['pageToken'] = page
            d = self.g.json('GET', DRIVE + '?' + urllib.parse.urlencode(q))
            for f in d.get('files', []):
                out.setdefault(f['name'], {'id': f['id'], 'name': f['name'], 'md5': f.get('md5Checksum', ''),
                                           'folder': f.get('mimeType') == FOLDER_MIME})
            page = d.get('nextPageToken')
            if not page:
                return out

    def tree(self, folder_id: str) -> dict[str, dict]:
        """폴더 밑 모든 파일 rel 경로('a/b.txt') → 파일."""
        out: dict[str, dict] = {}
        for name, f in self.children(folder_id).items():
            if f['folder']:
                out.update({f'{name}/{k}': v for k, v in self.tree(f['id']).items()})
            else:
                out[name] = f
        return out

    def _folder(self, parent: str, name: str) -> str | None:
        f = self.children(parent).get(name)
        return f['id'] if f and f['folder'] else None

    def find_folders(self, name: str, parents: list[str] | None = None) -> list[str]:
        """그 이름의 폴더 id들(가장 먼저 만들어진 것부터, 최대 10) — parents가 있으면 그중 하나 밑만, 없으면 어디든(drive.file이라
        앱이 만든 것만). drive.ts findFolders와 같은 검색어(tests가 대조)."""
        if parents is not None and not parents:
            return []
        in_parents = (' and (' + ' or '.join(f"'{_esc(p)}' in parents" for p in parents) + ')') if parents else ''
        q = f"name='{_esc(name)}'{in_parents} and mimeType='{FOLDER_MIME}' and trashed=false"
        d = self.g.json('GET', DRIVE + '?' + urllib.parse.urlencode(
            {'q': q, 'fields': 'files(id)', 'orderBy': 'createdTime', 'pageSize': '10'}))
        return [f['id'] for f in d.get('files', [])]

    def find_folders_any(self, name: str) -> list[tuple[str, str | None]]:
        """이름으로 어디서든(앱에 보이는 것) — (id, 첫 부모) 가장 먼저 만들어진 것부터, 최대 10. drive.ts topCandidates의 검색."""
        q = f"name='{_esc(name)}' and mimeType='{FOLDER_MIME}' and trashed=false"
        d = self.g.json('GET', DRIVE + '?' + urllib.parse.urlencode(
            {'q': q, 'fields': 'files(id,parents,createdTime)', 'orderBy': 'createdTime', 'pageSize': '10'}))
        return [(f['id'], (f.get('parents') or [None])[0]) for f in d.get('files', [])]

    def visible(self, fid: str) -> bool:
        """앱에 보이는가 — 404, 403 appNotAuthorizedToFile(drive.file이라 앱이 모르는 것: 사람이 만든 폴더 등)는 오류가 아니라
        False. 그 밖의 403·401·429·5xx·네트워크는 그대로 오류(drive.ts visible과 같음)."""
        try:
            self.g.json('GET', f'{DRIVE}/{urllib.parse.quote(fid)}?fields=id')
            return True
        except GoogleError as e:
            if e.code == 404 or (e.code == 403 and e.reason == 'appNotAuthorizedToFile'):
                return False
            raise

    def create_folder(self, parent: str, name: str) -> str:
        return self.g.json('POST', DRIVE + '?fields=id', {'name': name, 'mimeType': FOLDER_MIME, 'parents': [parent]})['id']

    def find_path(self, names: list[str]) -> str | None:
        parent = 'root'
        for n in names:
            parent = self._folder(parent, n)
            if parent is None:
                return None
        return parent

    def ensure_path(self, names: list[str]) -> str:
        parent = 'root'
        for n in names:
            parent = self._folder(parent, n) or self.g.json(
                'POST', DRIVE + '?fields=id', {'name': n, 'mimeType': FOLDER_MIME, 'parents': [parent]})['id']
        return parent

    def download(self, f: dict, dest: str) -> None:
        """내려받고 Drive md5와 대조(잘린 파일을 계산에 넣지 않게)."""
        tmp = dest + '.part'

        def get():  # 12-17 점검: 받다가 끊겨도 처음부터 다시(tmp를 새로 씀)
            h = hashlib.md5()
            with self.g.call('GET', f'{DRIVE}/{urllib.parse.quote(f["id"])}?alt=media') as r, open(tmp, 'wb') as out:
                while chunk := r.read(1 << 20):
                    h.update(chunk)
                    out.write(chunk)
            return h
        h = with_retry(get, 'drive 내려받기')
        if f.get('md5') and h.hexdigest() != f['md5']:
            os.remove(tmp)
            raise GoogleError(f'내려받은 파일 md5가 Drive와 다름: {f["name"]}')
        os.replace(tmp, dest)

    def get_text(self, f: dict) -> str:
        def get():
            with self.g.call('GET', f'{DRIVE}/{urllib.parse.quote(f["id"])}?alt=media') as r:
                return r.read().decode('utf-8', 'replace')
        return with_retry(get, 'drive 읽기')

    def upload(self, parent: str, name: str, path: str) -> str | None:
        """같은 이름 파일이 있으면 내용 교체, 없으면 새로. 재개형 세션 한 번에 전부(크기 제한 없음). 파일 id(34차 — 통제정보 기록용,
        응답에 없으면 교체한 파일의 id 또는 None)."""
        old = self.children(parent).get(name)
        size = os.path.getsize(path)
        hdr = {'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': str(size)}
        if old and not old['folder']:
            start = self.g.call('PATCH', f'{UPLOAD}/{urllib.parse.quote(old["id"])}?uploadType=resumable', b'{}', hdr)
        else:
            meta = json.dumps({'name': name, 'parents': [parent]}).encode()
            start = self.g.call('POST', f'{UPLOAD}?uploadType=resumable', meta, hdr)
        with start as r:
            loc = r.headers.get('Location')
        if not loc:
            raise GoogleError('drive 업로드 세션 주소 없음')
        with open(path, 'rb') as body, self.g.call('PUT', loc, body, {'Content-Length': str(size)}) as r:
            raw = r.read()
        try:
            fid = json.loads(raw).get('id') if raw else None
        except ValueError:
            fid = None
        return fid if isinstance(fid, str) else (old['id'] if old and not old['folder'] else None)


class Sheets:
    def __init__(self, g: Google, sheet_id: str | None = None):
        self.g = g
        self.sheet_id = sheet_id

    def meta(self, sheet_id: str) -> dict:
        return self.g.json('GET', f'{SHEETS}/{urllib.parse.quote(sheet_id)}?fields=sheets.properties', what='sheets')

    def get(self, sheet_id: str, rng: str) -> list[list]:
        url = f'{SHEETS}/{urllib.parse.quote(sheet_id)}/values/{urllib.parse.quote(rng)}'
        return self.g.json('GET', url, what='sheets').get('values', [])

    def batch_update(self, sheet_id: str, data: list[dict]) -> dict:
        return self.g.json('POST', f'{SHEETS}/{urllib.parse.quote(sheet_id)}/values:batchUpdate',
                           {'valueInputOption': 'USER_ENTERED', 'data': data}, what='sheets')
