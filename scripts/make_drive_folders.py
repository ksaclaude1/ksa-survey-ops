"""Drive에 KSA_조사관리 기본 폴더와 도시별 폴더를 만든다(이미 있으면 그대로).

앱(같은 OAuth 클라이언트)이 만든 폴더라야 drive.file 권한으로 앱이 읽고 쓸 수 있으므로, Drive 웹이 아니라 이 스크립트로
만든다. 갱신 토큰은 받지 않고(access_type=online) 이번 실행의 접근 토큰만 메모리에서 쓴다.
사용: python scripts/make_drive_folders.py --client-json <client_secret...json> [--cities 리야드,제다]
"""
from __future__ import annotations

import argparse
import json
import secrets
import sys
import urllib.parse
import urllib.request
import webbrowser

from google_login import AUTH_URL, TOKEN_URL, _callback_server, pkce_pair

ROOT = 'KSA_조사관리'
SYSTEM_DIR = '시스템'  # 14차 — supabase/functions/upload-session/paths.ts와 같다
SYSTEM_MOVED = ('계산용', '결과', '조사구역_바운더리', '네트워크_링크', '설치')
FOLDER_MIME = 'application/vnd.google-apps.folder'
DRIVE = 'https://www.googleapis.com/drive/v3/files'


def folder_paths(cities: list[str]) -> list[list[str]]:
    # 14차: 시스템(나머지 폴더를 사람이 끌어다 넣는 곳)은 앱이 만들어야 앱에 보인다(drive.file) — docs/drive-folders.md
    base = [['조사DB'], ['ETC'], ['시스템'], ['계산용', 'rst'], ['결과']]
    per_city = [p for c in cities for p in (['조사구역_바운더리', c], ['조사구역_바운더리', c, 'txt'], ['네트워크_링크', c])]
    return [[ROOT, *p] for p in base + per_city]


def place(path: list[str], has) -> list[str] | None:
    """14차: 옮겨 가는 폴더 X는 이미 있는 자리 밑에만 — 시스템/X가 있으면 거기, 없고 옛 X가 있으면 옛 자리, 둘 다 없으면 None(건너뜀).
    X가 사람이 만든 시스템 같은 곳에 있으면 이 스크립트엔 안 보이므로, 빈 X를 새로 만들어 둘로 쪼개지 않게 만들지 않는다
    (리뷰 N3 — 필요한 X는 앱이 쓸 때 만든다). 옮긴 뒤 다시 돌려도 옛 자리에 빈 폴더를 만들지 않는다."""
    if len(path) < 2 or path[0] != ROOT or path[1] not in SYSTEM_MOVED:
        return path
    if has([ROOT, SYSTEM_DIR, path[1]]):
        return [ROOT, SYSTEM_DIR, *path[1:]]
    return path if has([ROOT, path[1]]) else None


def _api(token: str, url: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None,
                                 method='POST' if body else 'GET',
                                 headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def find_folder(token: str, parent: str, name: str) -> str | None:
    q = (f"name = '{name.replace(chr(92), chr(92) * 2).replace(chr(39), chr(92) + chr(39))}' and "
         f"'{parent}' in parents and mimeType = '{FOLDER_MIME}' and trashed = false")
    found = _api(token, DRIVE + '?' + urllib.parse.urlencode({'q': q, 'fields': 'files(id)', 'orderBy': 'createdTime'}))
    return found['files'][0]['id'] if found['files'] else None


def ensure_folder(token: str, parent: str, name: str) -> tuple[str, bool]:
    q = (f"name = '{name.replace(chr(92), chr(92) * 2).replace(chr(39), chr(92) + chr(39))}' and "
         f"'{parent}' in parents and mimeType = '{FOLDER_MIME}' and trashed = false")
    found = _api(token, DRIVE + '?' + urllib.parse.urlencode({'q': q, 'fields': 'files(id)', 'orderBy': 'createdTime'}))
    if found['files']:
        return found['files'][0]['id'], False
    made = _api(token, DRIVE + '?fields=id', {'name': name, 'mimeType': FOLDER_MIME, 'parents': [parent]})
    return made['id'], True


def login(client: dict) -> str:
    verifier, challenge = pkce_pair()
    state = secrets.token_urlsafe(16)
    server, redirect_uri, result = _callback_server(state)
    url = AUTH_URL + '?' + urllib.parse.urlencode({
        'client_id': client['client_id'], 'redirect_uri': redirect_uri, 'response_type': 'code',
        'scope': 'https://www.googleapis.com/auth/drive.file', 'access_type': 'online',
        'code_challenge': challenge, 'code_challenge_method': 'S256', 'state': state})
    print('브라우저에서 회사 Gmail로 로그인해 주세요. 안 열리면 아래 주소를 직접 여세요:\n' + url, flush=True)
    webbrowser.open(url)
    while 'code' not in result and 'error' not in result:
        server.handle_request()
    server.server_close()
    if 'error' in result:
        raise SystemExit('로그인 실패: ' + result['error'])
    data = urllib.parse.urlencode({
        'client_id': client['client_id'], 'client_secret': client['client_secret'], 'code': result['code'],
        'code_verifier': verifier, 'redirect_uri': redirect_uri, 'grant_type': 'authorization_code'}).encode()
    with urllib.request.urlopen(urllib.request.Request(TOKEN_URL, data=data), timeout=30) as r:
        return json.load(r)['access_token']


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--client-json', required=True)
    ap.add_argument('--cities', default='리야드,제다')
    a = ap.parse_args(argv)
    with open(a.client_json, encoding='utf-8') as f:
        client = json.load(f)['installed']
    cities = [c.strip() for c in a.cities.split(',') if c.strip()]
    token = login(client)

    def has(path: list[str]) -> bool:
        parent: str | None = 'root'
        for n in path:
            parent = find_folder(token, parent, n)
            if parent is None:
                return False
        return True

    ids: dict[tuple[str, ...], str] = {}
    skipped: set[str] = set()
    for logical in folder_paths(cities):
        path = place(logical, has)
        if path is None:
            if logical[1] not in skipped:
                skipped.add(logical[1])
                print(f'건너뜀 {logical[1]} — 시스템에도 옛 자리에도 없음(홈페이지 [설정] → Drive 폴더에서 확인)', flush=True)
            continue
        parent = 'root'
        for i in range(len(path)):
            key = tuple(path[:i + 1])
            if key not in ids:
                ids[key], made = ensure_folder(token, parent, path[i])
                print(('만듦  ' if made else '있음  ') + '/'.join(key), flush=True)
            parent = ids[key]
    print('완료')
    return 0


if __name__ == '__main__':
    assert folder_paths(['제다'])[-2:] == [[ROOT, '조사구역_바운더리', '제다', 'txt'], [ROOT, '네트워크_링크', '제다']]
    _old = {(ROOT, '결과')}
    assert place([ROOT, '결과', 'x'], lambda p: tuple(p) in _old) == [ROOT, '결과', 'x']  # 아직 안 옮김
    assert place([ROOT, '계산용', 'rst'], lambda p: tuple(p) in _old) is None  # 어디에도 없으면 건너뜀
    assert place([ROOT, '결과'], lambda p: True) == [ROOT, SYSTEM_DIR, '결과']  # 둘 다면 시스템
    assert place([ROOT, '조사DB'], lambda p: False) == [ROOT, '조사DB']
    sys.exit(main())
