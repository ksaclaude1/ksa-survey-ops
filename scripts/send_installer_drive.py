"""Send an installer ZIP to the signed-in transfer account's My Drive."""
import argparse
import hashlib
import json
from pathlib import Path
import secrets
import urllib.parse
import urllib.request
import webbrowser

from ci.google import Drive, Google
from scripts.google_login import AUTH_URL, TOKEN_URL, _callback_server, pkce_pair


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('zip', type=Path)
    parser.add_argument('--client-json', required=True, type=Path)
    args = parser.parse_args()
    if not args.zip.is_file() or args.zip.suffix.lower() != '.zip':
        parser.error('전송할 ZIP을 확인하세요.')
    client = json.loads(args.client_json.read_text(encoding='utf-8-sig'))['installed']
    state = secrets.token_urlsafe(24)
    verifier, challenge = pkce_pair()
    server, redirect, result = _callback_server(state)
    with server:
        url = AUTH_URL + '?' + urllib.parse.urlencode(dict(client_id=client['client_id'],
            redirect_uri=redirect, response_type='code', scope='https://www.googleapis.com/auth/drive.file',
            access_type='offline', prompt='select_account consent', code_challenge=challenge,
            code_challenge_method='S256', state=state))
        print('브라우저에서 전송용 계정을 선택하세요.', flush=True)
        if not webbrowser.open(url):
            print(url, flush=True)
        server.timeout = 300
        server.handle_request()
    if 'code' not in result:
        raise SystemExit('Google 로그인을 완료하지 못했습니다.')
    data = urllib.parse.urlencode(dict(client_id=client['client_id'], client_secret=client['client_secret'],
        code=result['code'], code_verifier=verifier, redirect_uri=redirect, grant_type='authorization_code')).encode()
    with urllib.request.urlopen(TOKEN_URL, data=data, timeout=30) as response:
        token = json.load(response)
    drive = Drive(Google(client['client_id'], client['client_secret'], token['refresh_token']))
    folder = drive.ensure_path(['KSA_전송'])
    name = args.zip.name
    with args.zip.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'md5').hexdigest()
    existing = drive.children(folder).get(name)
    if existing and existing['md5'] != digest:
        raise SystemExit('같은 이름의 다른 파일이 있습니다. ZIP 이름을 바꿔 주세요.')
    if not existing:
        drive.upload(folder, name, str(args.zip))
    uploaded = drive.children(folder)[name]
    if uploaded['md5'] != digest:
        raise SystemExit('Drive 파일 체크섬이 일치하지 않습니다.')
    print('업로드 완료: https://drive.google.com/open?id=' + uploaded['id'])


if __name__ == '__main__':
    main()
