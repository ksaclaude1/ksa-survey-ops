"""152차 [영상조사DB] 탭(사용자 11-26 「업로더에 영상조사DB 업로더 탭 … 클라우드에 영상조사DB 폴더 … 거기에 올려줘」).

154차(사용자 「둘 다 똑같은데 저장되는 폴더만 다른 거야」·「기존 조사 DB 업로드할 때 바라보는 폴더랑 같은 구조의 폴더」): 조사DB 탭과
같다 — DB·Link·GPSLog·Log가 든 폴더 하나를 [조사 날짜]·[등록할 조사자]로, 파일은 고른 것(12-13 collect_sel, rst 없음)·같은
stage → run_settled. 다른 점은 중개 함수 액션(video_sessions·video_complete, 자리 = 클라우드 영상조사DB/)과 job 상태 폴더
(state_dir/video/{날짜}_{이름} — 조사DB job과 섞이지 않는다)뿐. 같은 내용은 서버가 skip — 다시 눌러도 바뀐 것만 올라간다.
"""
from __future__ import annotations

import glob
import os
import re
import time

from uploader.broker import Broker
from uploader.collect import Item
from uploader.job import Job
from uploader.runner import run_settled
from uploader.stage import stage

ROMIO_DIRS = ('DB', 'Link', 'GPSLog', 'Log')


def is_romio(path: str) -> bool:
    """조사DB 업로드가 보는 폴더와 같은 구조 — DB·Link·GPSLog·Log 중 하나라도 있다."""
    return bool(path) and any(os.path.isdir(os.path.join(path, d)) for d in ROMIO_DIRS)


# 12-13(사용자 「Link, Log는 폴더 안 파일, GPSLog는 날짜별 폴더를 체크박스로 … 루트 폴더 날짜는 선택한 날짜로, 디폴트는 최신 날짜」):
# 그날 것만이 아니라 고른 것 전부를 [조사 날짜] 폴더로. DB/etc.db는 늘 같이.
_PICK = (('Link', '.link'), ('GPSLog', None), ('Log', '.gwl'))  # (폴더, 파일 확장자 — None = 날짜별 하위 폴더)


def _date8(name: str) -> str:
    m = re.match(r'\d{8}', name)
    return m.group(0) if m else ''


def _gps_files(d: str) -> list[str]:
    return sorted(glob.glob(os.path.join(glob.escape(d), 'GPS*.txt')))


def candidates(path: str) -> list[dict]:
    """고를 수 있는 것: Link·Log 안 파일, GPSLog 안 하위 폴더 → [{key(rel), day(이름 앞 8자리 — 없으면 ''), path, dir}]."""
    out = []
    for kind, ext in _PICK:
        try:
            # 최신 먼저 — 이름 앞 8자리가 날짜(날짜 없는 이름은 뒤로)
            entries = sorted(os.scandir(os.path.join(path, kind)), key=lambda e: (_date8(e.name), e.name), reverse=True)
        except OSError:
            continue
        for e in entries:
            if (e.is_dir() if ext is None else e.is_file() and e.name.lower().endswith(ext)):
                out.append({'key': f'{kind}/{e.name}', 'day': _date8(e.name), 'path': e.path, 'dir': ext is None})
    return out


def default_keys(cands: list[dict]) -> set[str]:
    """처음 고른 것 = 가장 최근 날짜(이름 앞 8자리)의 것들."""
    days = [c['day'] for c in cands if c['day']]
    return {c['key'] for c in cands if c['day'] == max(days)} if days else set()


def _ok(it: Item, rules: dict) -> bool:
    """중개 함수 영상 규칙과 같게: 크기 1 ~ max_file_bytes, rel_patterns의 {day} = 아무 8자리 날짜."""
    try:
        if not 0 < os.path.getsize(it.src) <= rules['max_file_bytes']:
            return False
    except OSError:
        return False
    pats = rules['kinds'][it.rel.split('/', 1)[0]]['rel_patterns']
    return any(re.search(p.replace('{day}', r'\d{8}'), it.rel, re.IGNORECASE | re.ASCII) for p in pats)


def collect_sel(path: str, keys: set[str], rules: dict) -> tuple[list[Item], list[Item]]:
    """(올릴 것, 건너뛸 것) — DB/etc.db + 고른 Link·Log 파일 + 고른 GPSLog 폴더 안 GPS*.txt."""
    etc = os.path.join(path, 'DB', 'etc.db')
    items = [Item(etc, 'DB/etc.db')] if os.path.isfile(etc) else []
    for c in candidates(path):
        if c['key'] in keys:
            items += ([Item(f, f"{c['key']}/{os.path.basename(f)}") for f in _gps_files(c['path'])] if c['dir']
                      else [Item(c['path'], c['key'])])
    kept, dropped = [], []
    for it in items:
        (kept if _ok(it, rules) else dropped).append(it)
    return kept, dropped


def cand_rows(cands: list[dict], keys: set[str]) -> list[dict]:
    """화면 한 줄씩 — 폴더(GPSLog)는 안 GPS 파일 합계 크기·가장 늦은 수정 시각."""
    out = []
    for c in cands:
        paths = _gps_files(c['path']) if c['dir'] else [c['path']]
        sts = []
        for p in paths:
            try:
                sts.append(os.stat(p))
            except OSError:
                pass
        out.append({'key': c['key'], 'on': c['key'] in keys, 'dir': c['dir'],
                    'size': _size(sum(s.st_size for s in sts)) if sts else '',
                    'mtime': time.strftime('%m-%d %H:%M', time.localtime(max(s.st_mtime for s in sts))) if sts else ''})
    return out


def _size(n: int) -> str:
    return f'{n / 1048576:.1f} MB' if n >= 1048576 else f'{max(1, round(n / 1024))} KB'


class VideoBroker:
    """run_job이 부르는 sessions·complete만 영상 액션으로 바꾼다."""

    def __init__(self, broker: Broker, label: str, city_id: int | None = None):
        self._b, self.label, self.city_id = broker, label, city_id

    def __getattr__(self, name):
        return getattr(self._b, name)

    def sessions(self, day: str, files: list[dict], edit: bool = False) -> list[dict]:
        return self._b._post({'action': 'video_sessions', 'day': day, 'label': self.label, 'files': files})['results']

    def complete(self, day: str, files: list[dict], link_md5: str | None, skipped: bool, edit: bool = False) -> dict:
        body = {'action': 'video_complete', 'day': day, 'label': self.label, 'files': files}
        if self.city_id:  # 12-17 고른 도시(옛 서버는 모르는 칸을 무시)
            body['city_id'] = self.city_id
        return self._b._post(body)


def upload_db(broker: Broker, state_dir: str, day: str, label: str, path: str, rules: dict,
              keys: set[str] | None = None, city_id: int | None = None) -> tuple[Job | None, int]:
    """한 폴더를 올린다 → (job — 올릴 게 없으면 None, 건너뛴 파일 수). job.state 'done'이면 끝, 아니면 멈춘 이유(failed·pending).
    keys = 고른 것(collect_sel) — None이면 최신 날짜 기본 선택."""
    items, dropped = collect_sel(path, default_keys(candidates(path)) if keys is None else keys, rules)
    if not items:
        return None, len(dropped)
    sd = os.path.join(state_dir, 'video', f'{day}_{label}')
    os.makedirs(sd, exist_ok=True)
    job = stage(day, items, None, sd)
    return run_settled(job, VideoBroker(broker, label, city_id), sd), len(dropped)
