"""12-17 Drive → Supabase 저장소 이전 1단계: 뒤에서 복사만(사용자 「아무 피해 없이 준비해주고, 뒤에서 옮겨줘」 → 「1단계 시작해줘」).

지금 기능은 하나도 안 바꾼다 — 모두 그대로 Drive를 쓰고, 이 러너가 1시간마다(storage-mirror.yml) Drive KSA_조사관리 밑 전부를
비공개 버킷 ksa-mirror에 같은 내용으로 옮겨 둔다.
  - 바뀐 것만: storage_mirror(경로 → md5·키)와 Drive md5를 비교해 새 것·바뀐 것만 받고 올린다.
  - 확인: Drive에서 받을 때 md5 대조(google.Drive.download), 올린 뒤 저장소가 말하는 크기 = Drive 크기.
  - Drive에서 지워진 것(10일 정리)은 저장소에서도 지운다 — 단, Drive 목록을 끝까지 다 읽었을 때만.
  - 한 차례 상한(기본 6GB·45분) — 처음 13GB는 몇 차례에 나눠 옮긴다. 최근 날짜부터.
  - 실패한 파일은 다음 차례에 다시. 사람이 손봐야 할 것(파일 크기 상한 등)은 문제 기록 + 관리자 텔레그램(supa.report).
키 = 경로 해시(+확장자) — 저장소 키에는 한글 경로를 쓸 수 없다. 나중에 '받기'를 옮길 때 storage_mirror에서 경로로 키를 찾는다.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

from .supa import NET_ERRORS, RETRY_CODES, report, with_retry

log = logging.getLogger('storage_mirror')

ROOT = 'KSA_조사관리'
BUCKET = 'ksa-mirror'
FOLDER_MIME = 'application/vnd.google-apps.folder'
DRIVE = 'https://www.googleapis.com/drive/v3/files'
MAX_BYTES = 6 * 1024 ** 3
MAX_SECONDS = 45 * 60
MAX_FAILS = 20
TIMEOUT = 300


class StoreError(RuntimeError):
    def __init__(self, msg: str, code: int | None = None):
        super().__init__(msg)
        self.code = code
        self.transient = code is None or code in RETRY_CODES


def key_for(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    return 'f/' + hashlib.sha256(path.encode('utf-8')).hexdigest()[:40] + (ext if re.fullmatch(r'\.[a-z0-9]{1,9}', ext) else '')


def drive_listing(g, root: str = ROOT) -> dict[str, dict]:
    """Drive root 밑 모든 파일 {경로: {id, md5, size}} — 같은 이름은 먼저 만든 것(drive.ts와 같음). 구글 문서(내용 없음)는 뺀다.
    중간에 하나라도 못 읽으면 예외(지우기 판단을 하면 안 되니 목록 전체를 버린다)."""
    def children(fid: str):
        out, page = [], None
        while True:
            q = {'q': f"'{fid}' in parents and trashed=false", 'orderBy': 'createdTime', 'pageSize': '1000',
                 'fields': 'nextPageToken,files(id,name,mimeType,md5Checksum,size)'}
            if page:
                q['pageToken'] = page
            d = g.json('GET', DRIVE + '?' + urllib.parse.urlencode(q))
            out += d.get('files', [])
            page = d.get('nextPageToken')
            if not page:
                return out

    top = [f for f in children('root') if f['name'] == root and f.get('mimeType') == FOLDER_MIME]
    if not top:
        raise RuntimeError(f'Drive에 {root} 폴더가 없습니다')
    files: dict[str, dict] = {}

    def walk(fid: str, prefix: str):
        seen = set()
        for f in children(fid):
            if f['name'] in seen:
                continue
            seen.add(f['name'])
            p = f'{prefix}/{f["name"]}'
            if f.get('mimeType') == FOLDER_MIME:
                walk(f['id'], p)
            elif f.get('md5Checksum'):  # 구글 문서·시트는 md5·내용이 없다
                files[p] = {'id': f['id'], 'md5': f['md5Checksum'], 'size': int(f.get('size') or 0), 'name': f['name']}
    walk(top[0]['id'], root)
    return files


def plan(drive: dict[str, dict], state: dict[str, dict]) -> tuple[list[str], list[str]]:
    """(옮길 경로 — 최근 날짜부터, 지울 경로)"""
    todo = [p for p, f in drive.items() if p not in state or state[p].get('md5') != f['md5']]
    todo.sort(reverse=True)  # 경로에 날짜(YYYYMMDD)가 들어 있다 — 큰 것(최근)부터
    gone = sorted(p for p in state if p not in drive)
    return todo, gone


class Store:
    """Supabase Storage(서비스 키) — 올리기(덮어쓰기)·크기 확인·지우기."""

    def __init__(self, url: str, key: str, bucket: str = BUCKET, urlopen=urllib.request.urlopen):
        self.base = url.rstrip('/') + '/storage/v1/object'
        self.hdr = {'apikey': key, 'Authorization': f'Bearer {key}'}
        self.bucket = bucket
        self._open = urlopen

    def _call(self, req: urllib.request.Request):
        try:
            with self._open(req, timeout=TIMEOUT) as r:
                raw = r.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as e:
            try:
                msg = str(json.loads(e.read()).get('message', '-'))[:200]
            except Exception:
                msg = '-'
            raise StoreError(f'storage {e.code} {msg}', e.code) from None
        except NET_ERRORS:
            raise StoreError('storage 네트워크 오류') from None

    def upload(self, key: str, path: str) -> None:
        def go():
            size = os.path.getsize(path)
            with open(path, 'rb') as body:
                req = urllib.request.Request(f'{self.base}/{self.bucket}/{key}', data=body, method='POST',
                                             headers={**self.hdr, 'x-upsert': 'true', 'Content-Type': 'application/octet-stream',
                                                      'Content-Length': str(size)})
                self._call(req)
        with_retry(go, f'저장소 올리기 {key}')

    def size(self, key: str) -> int | None:
        req = urllib.request.Request(f'{self.base}/info/{self.bucket}/{key}', headers=self.hdr)
        info = with_retry(lambda: self._call(req), f'저장소 확인 {key}') or {}
        s = info.get('size', (info.get('metadata') or {}).get('size'))
        return int(s) if s is not None else None

    def delete(self, keys: list[str]) -> None:
        for i in range(0, len(keys), 500):
            body = json.dumps({'prefixes': keys[i:i + 500]}).encode()
            req = urllib.request.Request(f'{self.base}/{self.bucket}', data=body, method='DELETE',
                                         headers={**self.hdr, 'Content-Type': 'application/json'})
            with_retry(lambda req=req: self._call(req), '저장소 지우기')


def run(list_files, download, store, supa, workdir: str, max_bytes: int = MAX_BYTES, max_seconds: float = MAX_SECONDS,
        clock=time.monotonic) -> dict:
    """한 차례. list_files() → {경로: 파일}, download(파일, 저장할 곳) = md5까지 확인하고 받기. 결과 요약을 돌려준다."""
    start = clock()
    drive = list_files()  # 실패하면 그대로 던진다 — 아무것도 지우지 않는다
    state = {r['path']: r for r in (supa.rpc('storage_mirror_state', {}) or [])}
    todo, gone = plan(drive, state)
    copied, nbytes, fails, rows = 0, 0, [], []

    def flush():
        if rows:
            with_retry(lambda: supa.rpc('storage_mirror_put', {'p_rows': rows}), 'storage_mirror_put')
            rows.clear()

    for path in todo:
        f = drive[path]
        if copied and (nbytes + f['size'] > max_bytes or clock() - start > max_seconds):
            break
        key = key_for(path)
        tmp = os.path.join(workdir, 'part')
        try:
            download(f, tmp)
            store.upload(key, tmp)
            got = store.size(key)
            if got is not None and got != f['size']:
                raise StoreError(f'올린 크기 {got} ≠ Drive {f["size"]}')
            rows.append({'path': path, 'drive_id': f['id'], 'md5': f['md5'], 'size': f['size'], 'key': key})
            copied += 1
            nbytes += f['size']
            if len(rows) >= 20:
                flush()
        except Exception as e:  # noqa: BLE001 — 파일 하나가 실패해도 다음 파일은 옮긴다(다음 차례에 다시)
            code = getattr(e, 'code', None)
            fails.append((path, 'too_large' if code == 413 else f'{type(e).__name__}: {str(e)[:150]}'))
            log.warning('복사 실패 %s: %s', path, fails[-1][1])
            if len(fails) >= MAX_FAILS:
                break
        finally:
            try:
                os.remove(tmp)
            except OSError:
                pass
    flush()

    removed = 0
    if gone:
        store.delete([state[p]['key'] for p in gone])
        removed = with_retry(lambda: supa.rpc('storage_mirror_drop', {'p_paths': gone}), 'storage_mirror_drop') or 0

    left = len(todo) - copied - len(fails)
    out = {'drive_files': len(drive), 'copied': copied, 'bytes': nbytes, 'failed': len(fails), 'removed': removed, 'left': max(left, 0)}
    log.info('저장소 복사: %s', out)
    if fails:
        big = [p for p, why in fails if why == 'too_large']
        msg = (f'Drive → 저장소 복사 중 {len(fails)}개를 옮기지 못했습니다 — 다음 차례(1시간 뒤)에 다시 합니다.'
               + (f' 그중 {len(big)}개는 파일 크기 상한에 걸렸습니다 — Supabase 대시보드 Storage 설정에서 전체 파일 크기 상한을 5GB로 올려 주세요.' if big else ''))
        report(supa, '저장소 복사(이전 1단계)', msg, '; '.join(f'{p}: {why}' for p, why in fails[:3]))
    return out


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    from .google import Drive, Google
    from .supa import Supa
    env = os.environ
    supa = Supa(env['SUPABASE_URL'], env['SUPABASE_SERVICE_KEY'])
    g = Google(env['GOOGLE_CLIENT_ID'], env['GOOGLE_CLIENT_SECRET'], env['GOOGLE_REFRESH_TOKEN'])
    store = Store(env['SUPABASE_URL'], env['SUPABASE_SERVICE_KEY'])
    max_gb = float(env.get('MIRROR_MAX_GB') or MAX_BYTES / 1024 ** 3)
    try:
        with tempfile.TemporaryDirectory() as wd:
            out = run(lambda: drive_listing(g), Drive(g).download, store, supa, wd, int(max_gb * 1024 ** 3))
        print(json.dumps(out, ensure_ascii=False))
        return 0
    except Exception as e:  # noqa: BLE001 — 목록·DB를 못 읽으면 이번 차례는 건너뛴다(지금 기능에는 영향 없음)
        log.error('저장소 복사 실패: %s', e)
        report(supa, '저장소 복사(이전 1단계)', '이번 차례 복사를 하지 못했습니다(Drive 목록·DB 연결) — 다음 차례에 다시 합니다. 계속되면 GitHub Actions 「저장소 복사」 기록을 확인해 주세요.',
               f'{type(e).__name__}: {str(e)[:200]}')
        return 1


if __name__ == '__main__':
    sys.exit(main())
