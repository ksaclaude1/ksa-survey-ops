"""관리자 PC 내려받기: download_list가 준 그날 조사DB·ETC 목록을 받는 루트 밑에 PC 구조 그대로 받는다.
이미 있는 파일은 절대 덮어쓰지 않는다 — 같으면 건너뛰고, 다르면(관리자가 손댄 ETC 병합본 등) conflicts로 알린다.
받는 중엔 `.part`에 쓰며 md5를 함께 세고(다시 읽지 않음), 맞을 때만 이름을 바꾼다. Drive 토큰·파일 내용은 로그에 남기지 않는다."""
from __future__ import annotations

import hashlib
import http.client
import os
import re
import urllib.error
import urllib.request
from typing import Callable, Iterator

from uploader.errors import _OPENER, BrokerError, status_to_kind

DEFAULT_ROOT = r'D:\01_KSA_조사데이터'  # 기본값 글자일 뿐: 읽을 때 만들지 않는다(받을 때 makedirs)
DRIVE_MEDIA = 'https://www.googleapis.com/drive/v3/files/{}?alt=media'
_DRIVE_ID = re.compile(r'[A-Za-z0-9_-]+')
_CHUNK = 1024 * 1024


def drive_fetch(file_id: str, token: str, timeout: float = 60) -> Iterator[bytes]:
    """Drive 파일 내용을 1MB씩. 401 → BrokerError('auth'), 끊김 → 'offline'. 리다이렉트는 따라가지 않는다(토큰 보호)."""
    if not _DRIVE_ID.fullmatch(file_id):
        raise BrokerError('bad')
    req = urllib.request.Request(DRIVE_MEDIA.format(file_id), headers={'Authorization': f'Bearer {token}'})
    try:
        resp = _OPENER.open(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        e.close()
        raise BrokerError(status_to_kind(e.code), e.code) from None
    except (urllib.error.URLError, OSError, http.client.HTTPException):
        raise BrokerError('offline') from None
    with resp:
        while True:
            try:
                chunk = resp.read(_CHUNK)
            except (OSError, http.client.HTTPException):
                raise BrokerError('offline') from None
            if not chunk:
                return
            yield chunk


def _target(root: str, path: str) -> str | None:
    """root 밑의 최종 경로. 빈 칸·`.`·`..`·드라이브·역슬래시가 있거나, 풀어 본 경로가 root 밖이면 None."""
    parts = path.split('/')
    if any(p in ('', '.', '..') or '\\' in p or ':' in p for p in parts):
        return None
    real_root = os.path.realpath(root)
    target = os.path.realpath(os.path.join(real_root, *parts))
    try:
        inside = os.path.normcase(os.path.commonpath([real_root, target])) == os.path.normcase(real_root)
    except ValueError:  # 다른 드라이브
        return None
    return target if inside and target != real_root else None


def _same_md5(path: str, md5: str) -> bool:
    h = hashlib.md5()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(_CHUNK), b''):
            h.update(chunk)
    return h.hexdigest() == md5


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def download_day(listing: dict, root: str, fetch: Callable[[str, str], Iterator[bytes]],
                 relist: Callable[[], dict], progress: Callable[[int, int], None]) -> dict:
    """파일마다 root/path로. 401이면 relist()로 새 토큰을 한 번만 받아 이어 간다. 한 파일의 오류는 그 파일만 failed."""
    files = listing['files']
    token = listing['access_token']
    relisted = False
    out = {'got': 0, 'bytes': 0, 'skipped': 0, 'conflicts': [], 'failed': []}
    progress(0, len(files))
    for i, f in enumerate(files, 1):
        path = f.get('path') if isinstance(f, dict) else None
        try:
            target = _target(root, path) if isinstance(path, str) else None
            if target is None:
                out['failed'].append(path if isinstance(path, str) else '?')
            elif os.path.lexists(target):
                if os.path.isfile(target) and _same_md5(target, f['md5']):
                    out['skipped'] += 1
                else:
                    out['conflicts'].append(path)
            else:
                while True:
                    try:
                        size = _fetch_to(target, f, token, fetch)
                        break
                    except BrokerError as e:
                        if e.kind != 'auth' or relisted:
                            raise
                        relisted = True
                        token = relist()['access_token']
                if size is None:
                    out['failed'].append(path)
                elif size < 0:
                    out['conflicts'].append(path)
                else:
                    out['got'] += 1
                    out['bytes'] += size
        # 그 파일만 실패, 다음 파일 계속. KeyError·ValueError·TypeError = 목록 항목 모양이 이상함(md5·id 없음 등)
        except (BrokerError, OSError, http.client.HTTPException, KeyError, ValueError, TypeError) as e:
            out['failed'].append(path if isinstance(path, str) else '?')
            if 'cause' not in out:  # 12-17 점검: 첫 실패 이유(경로·토큰 없이) — 부르는 쪽이 사람에게 할 일을 알린다
                out['cause'] = (f'{e.kind} {e.status or ""}'.strip() if isinstance(e, BrokerError)
                                else f'{type(e).__name__} errno={e.errno}' if isinstance(e, OSError) else type(e).__name__)
                out['os_error'] = e if isinstance(e, OSError) else None
        progress(i, len(files))
    return out


def _fetch_to(target: str, f: dict, token: str, fetch: Callable[[str, str], Iterator[bytes]]) -> int | None:
    """target.part에 받고 md5가 맞으면 target으로. 반환: 크기, md5 틀림 None, 그 사이 누가 만든 파일이 있으면 -1.
    예외가 나면 .part를 지우고 다시 던진다(.part가 남아 있어도 다음 시도가 덮어쓴다)."""
    part = target + '.part'
    os.makedirs(os.path.dirname(target), exist_ok=True)
    h = hashlib.md5()
    size = 0
    try:
        with open(part, 'wb') as out:
            for chunk in fetch(f['id'], token):
                out.write(chunk)
                h.update(chunk)
                size += len(chunk)
        if h.hexdigest() != f['md5']:
            _remove(part)
            return None
        if os.path.lexists(target):  # 받는 동안 관리자가 만든 파일: 덮어쓰지 않는다
            _remove(part)
            return -1
        os.replace(part, target)
        return size
    except BaseException:
        _remove(part)
        raise
