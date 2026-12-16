"""회사 Gmail 1회 로그인 → 구글 갱신 토큰을 Supabase secrets에 바로 넣는다 (S10).

python scripts/google_login.py --client-json <내려받은 client_secret_*.json> --project-ref <Supabase ref> [--clipboard]

- PKCE(S256) + state 검사, 루프백 127.0.0.1 한 번만 받고 종료.
- 갱신 토큰·client secret은 화면에 출력하지 않는다. 임시 env 파일로 `supabase secrets set`에 넘기고 바로 지운다.
- --clipboard(Windows): 그 뒤 GitHub Secrets에 넣을 세 값을 하나씩 클립보드(clip.exe)에 넣고 Enter를 기다린다.
  마지막에 클립보드를 비운다. 값은 화면에 안 나온다(Win+V 클립보드 기록은 사용자가 끄거나 지운다).
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer

AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
TOKEN_URL = 'https://oauth2.googleapis.com/token'
SCOPES = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/spreadsheets'


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b'=').decode()
    return verifier, challenge


def auth_url(client_id: str, redirect_uri: str, challenge: str, state: str) -> str:
    return AUTH_URL + '?' + urllib.parse.urlencode({
        'client_id': client_id, 'redirect_uri': redirect_uri, 'response_type': 'code',
        'scope': SCOPES, 'access_type': 'offline', 'prompt': 'consent',
        'code_challenge': challenge, 'code_challenge_method': 'S256', 'state': state,
    })


def parse_callback(path: str, state: str) -> str:
    """콜백 경로에서 code를 꺼낸다. state가 다르거나 code가 없으면 ValueError."""
    q = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
    if q.get('state', [''])[0] != state:
        raise ValueError('state 불일치')
    if 'error' in q or not q.get('code'):
        raise ValueError(q.get('error', ['code 없음'])[0])
    return q['code'][0]


def _callback_server(state: str) -> tuple[HTTPServer, str, dict[str, str]]:
    result: dict[str, str] = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # 콜백 URL(코드 포함)을 콘솔에 남기지 않는다
            pass

        def do_GET(self):
            try:
                result['code'] = parse_callback(self.path, state)
                body = '로그인 완료. 이 창은 닫아도 됩니다.'
            except ValueError as e:
                result['error'] = str(e)
                body = '로그인 실패. 터미널을 확인해 주세요.'
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.end_headers()
            self.wfile.write(body.encode())

    server = HTTPServer(('127.0.0.1', 0), Handler)
    redirect_uri = f'http://127.0.0.1:{server.server_port}'
    return server, redirect_uri, result


def _set_secrets(project_ref: str, values: dict[str, str]) -> None:
    npx = shutil.which('npx') or shutil.which('npx.cmd')
    if not npx:
        raise SystemExit('npx를 찾지 못했습니다.')
    fd, path = tempfile.mkstemp(suffix='.env')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.writelines(f'{k}={v}\n' for k, v in values.items())
        # --yes: 에이전트/비대화형 실행에서 CLI가 확인을 못 물어 거부하므로 명시 승인 (사용자가 이 스크립트를 실행한 것이 승인)
        r = subprocess.run([npx, '--yes', 'supabase', 'secrets', 'set', '--env-file', path,
                            f'--remote={project_ref}', '--yes'], capture_output=True, text=True,
                           encoding='utf-8', errors='replace')
        if r.returncode != 0:
            # CLI 오류 본문엔 비밀값이 없다(값은 파일로만 넘김). 원인 파악용으로 마지막 줄만 보인다.
            last = (r.stderr or r.stdout).strip().splitlines()[-1:] or ['']
            raise SystemExit(f'secrets 등록 실패 (exit {r.returncode}): {last[0][:300]}')
    finally:
        os.remove(path)


def copy_one_by_one(values: dict[str, str]) -> None:
    """값마다 클립보드에 넣고 Enter를 기다린다 → 끝나면 비움. 이름만 출력하고 값은 절대 출력하지 않는다."""
    clip = shutil.which('clip') or shutil.which('clip.exe')
    if not clip:
        raise SystemExit('clip.exe를 찾지 못했습니다 (Windows에서 실행해 주세요).')
    # 세 값은 모두 ASCII(OAuth id·secret·token). clip.exe는 ASCII를 그대로 넣는다 — UTF-16(BOM)으로 주면 BOM 글자
    # (U+FEFF)까지 클립보드에 들어가 붙여넣은 Secret이 깨진다(실측).
    if not all(v.isascii() for v in values.values()):
        raise SystemExit('ASCII가 아닌 값이 있어 클립보드로 넘기지 않습니다.')
    try:
        for k, v in values.items():
            subprocess.run([clip], input=v.encode('ascii'), check=True)
            input(f'{k} 값을 클립보드에 넣었습니다 — GitHub Secret {k} 칸에 붙여넣고 저장한 뒤 Enter: ')
    finally:
        subprocess.run([clip], input=b'', check=False)  # 비우기(중간에 멈춰도)
    print('클립보드를 비웠습니다. Win+V 클립보드 기록을 켜 두었다면 거기서도 지워 주세요.')


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--client-json', required=True)
    ap.add_argument('--project-ref', required=True)
    ap.add_argument('--clipboard', action='store_true',
                    help='Supabase 등록 뒤 GitHub Secrets용 세 값을 하나씩 클립보드에 넣는다(값은 화면에 안 나옴)')
    a = ap.parse_args(argv)
    with open(a.client_json, encoding='utf-8') as f:
        client = json.load(f)['installed']

    verifier, challenge = pkce_pair()
    state = secrets.token_urlsafe(16)
    server, redirect_uri, result = _callback_server(state)
    url = auth_url(client['client_id'], redirect_uri, challenge, state)
    print('브라우저에서 회사 Gmail로 로그인해 주세요. 안 열리면 아래 주소를 직접 여세요:\n' + url)
    webbrowser.open(url)
    while 'code' not in result and 'error' not in result:
        server.handle_request()
    server.server_close()
    if 'error' in result:
        print('로그인 실패:', result['error'])
        return 1

    data = urllib.parse.urlencode({
        'client_id': client['client_id'], 'client_secret': client['client_secret'],
        'code': result['code'], 'code_verifier': verifier, 'redirect_uri': redirect_uri,
        'grant_type': 'authorization_code',
    }).encode()
    with urllib.request.urlopen(urllib.request.Request(TOKEN_URL, data=data), timeout=30) as r:
        tok = json.load(r)
    granted = set(tok.get('scope', '').split())
    if not tok.get('refresh_token') or not set(SCOPES.split()) <= granted:
        print('갱신 토큰 또는 권한을 받지 못했습니다. 동의 화면에서 권한을 모두 허용했는지 확인해 주세요.')
        return 1
    values = {
        'GOOGLE_CLIENT_ID': client['client_id'],
        'GOOGLE_CLIENT_SECRET': client['client_secret'],
        'GOOGLE_REFRESH_TOKEN': tok['refresh_token'],
    }
    _set_secrets(a.project_ref, values)
    print('완료: 구글 연결 정보를 Supabase secrets에 등록했습니다 (값은 출력하지 않음).')
    if a.clipboard:
        copy_one_by_one(values)  # Supabase와 GitHub가 같은 갱신 토큰을 갖는다
    return 0


if __name__ == '__main__':
    sys.exit(main())
