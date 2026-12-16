"""182차 Drive 용량 정리(사용자 「안 쓰는 데이터들 정리 — 내 컴퓨터에 내려받고 지워버려」).

  list    : 앱이 만든 파일 전부(drive.file로 보이는 것)를 경로·크기·md5와 함께 <out>/drive_files.json에, 폴더별 합계와 용량을 화면에. 읽기만.
  archive : <out>/select.json(파일 id 목록)을 <out>/archive/<Drive 경로>로 받고 md5가 맞는 것만 기록(<out>/archived.json).
            --delete면 md5가 맞은 것만 Drive에서 영구 삭제(휴지통도 용량을 먹어서 휴지통으로 보내지 않는다).
로그인은 make_drive_folders.py와 같다(브라우저에서 허용, 토큰은 메모리에만, 1시간 지나 401이면 다시 로그인).
  login-save : (182차 자동 정리용) 한 번 브라우저에서 허용 → 갱신 토큰을 이 PC·이 Windows 사용자만 풀 수 있게(DPAPI) TOKEN_FILE에.
  auto    : 저장한 토큰으로 무인 — list → keep-days보다 오래된 것 고르기(pick) → archive --delete. 작업 스케줄러가 10일마다 03:00.
사용: python scripts/drive_cleanup.py --client-json <client_secret…json> --out <폴더> list|archive|login-save|auto [--delete]
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from google_login import AUTH_URL, TOKEN_URL, _callback_server, pkce_pair  # noqa: E402
from make_drive_folders import login  # noqa: E402

FILES = 'https://www.googleapis.com/drive/v3/files'
FOLDER = 'application/vnd.google-apps.folder'
TOKEN_FILE = os.path.join(os.environ.get('LOCALAPPDATA', '.'), 'KSA_drive_cleanup', 'refresh_token.dpapi')


def _token_post(data: dict) -> dict:
    with urllib.request.urlopen(urllib.request.Request(TOKEN_URL, data=urllib.parse.urlencode(data).encode()), timeout=30) as r:
        return json.load(r)


def login_save(client: dict) -> None:
    """한 번만: offline 동의 → 갱신 토큰을 DPAPI로 암호화해 TOKEN_FILE에(화면·로그에 안 찍음)."""
    from uploader.config import _encrypt
    verifier, challenge = pkce_pair()
    state = secrets.token_urlsafe(16)
    server, redirect_uri, result = _callback_server(state)
    url = AUTH_URL + '?' + urllib.parse.urlencode({
        'client_id': client['client_id'], 'redirect_uri': redirect_uri, 'response_type': 'code',
        'scope': 'https://www.googleapis.com/auth/drive.file', 'access_type': 'offline', 'prompt': 'consent',
        'code_challenge': challenge, 'code_challenge_method': 'S256', 'state': state})
    print('브라우저에서 회사 Gmail로 로그인 → 허용해 주세요. 안 열리면 아래 주소:\n' + url, flush=True)
    webbrowser.open(url)
    while 'code' not in result and 'error' not in result:
        server.handle_request()
    server.server_close()
    if 'error' in result:
        raise SystemExit('로그인 실패: ' + result['error'])
    tok = _token_post({'client_id': client['client_id'], 'client_secret': client['client_secret'], 'code': result['code'],
                       'code_verifier': verifier, 'redirect_uri': redirect_uri, 'grant_type': 'authorization_code'})
    if not tok.get('refresh_token'):
        raise SystemExit('갱신 토큰을 못 받음 — 다시 시도')
    os.makedirs(os.path.dirname(TOKEN_FILE), exist_ok=True)
    with open(TOKEN_FILE, 'w', encoding='ascii') as f:
        f.write(_encrypt(tok['refresh_token']))
    print('저장함:', TOKEN_FILE)


def pick(files: list[dict], cut: str) -> list[str]:
    """정리 대상 id — cut('YYYYMMDD')보다 앞선 날의: 조사DB .db/.link/.gwl(계산이 쓰는 GPSLog·link_md5 txt는 남김),
    ETC/{날짜}_ETC(개인 etc.db), ETC_병합/{날짜}_ETC(누적 병합본 — 앞 며칠 것은 남김), 그리고 앱 파일 중 이미 휴지통인 것."""
    out = []
    for x in files:
        p = x['path'].split('/')
        day = lambda s: bool(re.fullmatch(r'\d{8}(_ETC)?', s)) and s[:8] < cut
        if (x['trashed']
                or (p[1:2] == ['조사DB'] and len(p) > 3 and day(p[2]) and '_' not in p[2]
                    and p[-1].rsplit('.', 1)[-1].lower() in ('db', 'link', 'gwl'))
                or (p[1:3] == ['ETC', 'ETC_병합'] and len(p) > 4 and p[3].endswith('_ETC') and day(p[3]))
                or (p[1:2] == ['ETC'] and len(p) > 3 and p[2].endswith('_ETC') and day(p[2]))):
            out.append(x['id'])
    return out


class Drive:
    def __init__(self, client: dict, saved: bool = False):
        self.client = client
        self.saved = saved
        self.token = self._fresh() if saved else login(client)

    def _fresh(self) -> str:
        from uploader.config import _decrypt
        with open(TOKEN_FILE, encoding='ascii') as f:
            rt = _decrypt(f.read().strip())
        if not rt:
            raise SystemExit('저장한 토큰을 못 풂 — login-save 다시')
        return _token_post({'client_id': self.client['client_id'], 'client_secret': self.client['client_secret'],
                            'refresh_token': rt, 'grant_type': 'refresh_token'})['access_token']

    def req(self, url: str, method: str = 'GET', stream_to: str | None = None):
        for attempt in (1, 2):
            r = urllib.request.Request(url, method=method, headers={'Authorization': f'Bearer {self.token}'})
            try:
                with urllib.request.urlopen(r, timeout=120) as resp:
                    if stream_to is None:
                        body = resp.read()
                        return json.loads(body) if body else None
                    md5 = hashlib.md5()
                    with open(stream_to, 'wb') as f:
                        while chunk := resp.read(1 << 20):
                            md5.update(chunk)
                            f.write(chunk)
                    return md5.hexdigest()
            except urllib.error.HTTPError as e:
                if e.code == 401 and attempt == 1:
                    print('토큰이 만료됨 — 다시 로그인', flush=True)
                    self.token = self._fresh() if self.saved else login(self.client)
                    continue
                raise


def list_all(d: Drive) -> list[dict]:
    out, page = [], None
    fields = 'nextPageToken,files(id,name,mimeType,parents,size,md5Checksum,createdTime,trashed)'
    while True:
        q = {'pageSize': 1000, 'fields': fields, **({'pageToken': page} if page else {})}
        got = d.req(FILES + '?' + urllib.parse.urlencode(q))
        out += got['files']
        page = got.get('nextPageToken')
        if not page:
            return out


def with_paths(items: list[dict]) -> list[dict]:
    by_id = {x['id']: x for x in items}

    def path(x, depth=0):
        p = (x.get('parents') or [None])[0]
        if p in by_id and depth < 30:
            return path(by_id[p], depth + 1) + [x['name']]
        return [x['name']]
    return [{'id': x['id'], 'path': '/'.join(path(x)), 'size': int(x.get('size') or 0), 'md5': x.get('md5Checksum'),
             'created': x.get('createdTime'), 'trashed': x.get('trashed', False)}
            for x in items if x['mimeType'] != FOLDER]


def cmd_list(d: Drive, out: str) -> None:
    files = with_paths(list_all(d))
    with open(os.path.join(out, 'drive_files.json'), 'w', encoding='utf-8') as f:
        json.dump(files, f, ensure_ascii=False, indent=0)
    q = d.req('https://www.googleapis.com/drive/v3/about?fields=storageQuota')['storageQuota']
    gb = lambda n: f'{int(n) / 1e9:,.2f}GB'
    print(f"Drive 전체: {gb(q.get('usage', 0))} / {gb(q.get('limit', 0))} (Drive 파일 {gb(q.get('usageInDrive', 0))}, 휴지통 {gb(q.get('usageInDriveTrash', 0))})")
    print(f'앱이 만든 파일 {len(files)}개, {gb(sum(x["size"] for x in files))}')
    groups: dict[str, list[int]] = {}
    for x in files:
        k = ('[휴지통] ' if x['trashed'] else '') + '/'.join(x['path'].split('/')[:3])
        g = groups.setdefault(k, [0, 0])
        g[0] += x['size']
        g[1] += 1
    for k, (s, n) in sorted(groups.items(), key=lambda kv: -kv[1][0])[:40]:
        print(f'{gb(s):>10} {n:>6}개  {k}')


def cmd_archive(d: Drive, out: str, delete: bool) -> None:
    with open(os.path.join(out, 'drive_files.json'), encoding='utf-8') as f:
        meta = {x['id']: x for x in json.load(f)}
    with open(os.path.join(out, 'select.json'), encoding='utf-8') as f:
        ids = json.load(f)
    done_path = os.path.join(out, 'archived.json')
    done = json.load(open(done_path, encoding='utf-8')) if os.path.isfile(done_path) else {}
    for i, fid in enumerate(ids, 1):
        x = meta[fid]
        local = os.path.join(out, 'archive', *x['path'].split('/'))
        if done.get(fid, '').endswith('(Drive에서 지움)'):
            continue
        if fid not in done:
            os.makedirs(os.path.dirname(local), exist_ok=True)
            got = d.req(f'{FILES}/{fid}?alt=media', stream_to=local + '.part')
            if x['md5'] and got != x['md5']:
                print(f'md5 다름 — 건너뜀: {x["path"]}', flush=True)
                continue
            os.replace(local + '.part', local)
            done[fid] = local
            with open(done_path, 'w', encoding='utf-8') as f:
                json.dump(done, f, ensure_ascii=False)
        if delete:
            d.req(f'{FILES}/{fid}', method='DELETE')
            done[fid] = local + ' (Drive에서 지움)'
            with open(done_path, 'w', encoding='utf-8') as f:
                json.dump(done, f, ensure_ascii=False)
        print(f'[{i}/{len(ids)}] {x["path"]}', flush=True)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--client-json', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('cmd', choices=['list', 'archive', 'login-save', 'auto'])
    ap.add_argument('--delete', action='store_true')
    ap.add_argument('--keep-days', type=int, default=7)  # 오늘-7일부터 남김(12-05 정리 = 11-28~12-05 남김과 같음)
    a = ap.parse_args(argv)
    os.makedirs(a.out, exist_ok=True)
    with open(a.client_json, encoding='utf-8') as f:
        client = json.load(f)['installed']
    if a.cmd == 'login-save':
        login_save(client)
        return 0
    d = Drive(client, saved=a.cmd == 'auto')
    if a.cmd == 'auto':
        print(f'=== 자동 정리 {datetime.datetime.now():%Y-%m-%d %H:%M}', flush=True)
        cmd_list(d, a.out)
        with open(os.path.join(a.out, 'drive_files.json'), encoding='utf-8') as f:
            files = json.load(f)
        cut = (datetime.date.today() - datetime.timedelta(days=a.keep_days)).strftime('%Y%m%d')
        ids = pick(files, cut)
        size = sum(x['size'] for x in files if x['id'] in set(ids))
        print(f'{cut} 앞 정리 대상 {len(ids)}개 {size / 1e9:.2f}GB', flush=True)
        with open(os.path.join(a.out, 'select.json'), 'w', encoding='utf-8') as f:
            json.dump(ids, f)
        cmd_archive(d, a.out, delete=True)
        return 0
    cmd_list(d, a.out) if a.cmd == 'list' else cmd_archive(d, a.out, a.delete)
    return 0


if __name__ == '__main__':
    sys.exit(main())
