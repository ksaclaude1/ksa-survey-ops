"""하루 계산 러너 (Plan 4 T6, spec §5·§8-1).

python -m ci.compute --day YYYY-MM-DD --reason R [--run-id N] [--replay-forward] [--workdir DIR]
env: SUPABASE_URL, SUPABASE_SERVICE_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, SHEET_ID

흐름: compute_run_start(없으면) → running → compute_targets → 도시마다 [KSA 도로망(md5 캐시) → link_md5가 도시 network_md5와
같은 조사자의 rst·GPSLog → compute_city → compute_record → Drive 결과/{날짜}/{도시}/(실패는 경고) → 시트] → ok/failed.
도시 하나가 실패해도 다음 도시는 계속(그 도시 기록 0건 — compute_record가 한 트랜잭션), 하나라도 실패면 run failed.
Drive 날짜 폴더는 YYYYMMDD(업로드 서버와 같음), RPC 날짜는 YYYY-MM-DD.
"""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import hashlib
import json
import time
import logging
import os
import re
import shutil
import sys
from collections.abc import Callable

from engine.attrs import load_link_attrs, load_link_len, load_link_oneway
from engine.autotxt import auto_txt, has_txt, txt_name
from engine.compute_city import BoundaryIn, compute_city
from engine.ksa_core.ksa_links import KsaNetwork
from engine.link_shp import NAMES as WEB_LINK_NAMES, build as build_link_shp
from engine.output import write_link_shp
from engine.rst import read_rst

from . import webhook
from .sheet import write_city
from .supa import SupaError, report

log = logging.getLogger('ci.compute')

# 12-17 점검: 이 러너가 맡은 run id를 적어 두는 파일(workdir 밑) — 워크플로가 실패·취소로 끝나면 --abort가 이걸 읽어 'running'을 실패로
RUNS_FILE = 'runs_started.txt'
ABORT_ERROR = '러너가 중간에 끊겼습니다(시간 초과·취소·네트워크) — 웹 [계산 다시]를 눌러 주세요'
PLACE = '매일 계산'
# ok여도 사람이 봐야 하는 경고(시트에 안 써짐·빠진 바운더리·조사자)
NOTICE_WORDS = ('시트 기록 실패', '건너뜀')

# ---- Drive 레이아웃 — supabase/functions/upload-session/paths.ts 와 같아야 한다(tests가 대조) ----
ROOT = 'KSA_조사관리'
KSA_NAMES = ('_link.dat', '_vertex.dat', '_linkBound.dat', 'LINK.dbf')  # actions/assets.ts KSA_NAMES
RST_KEEP_DAYS = 7  # actions/session.ts — 이보다 오래된 계산용 rst 날짜 폴더는 지워진다
# 43차 리뷰 C1·R1: 러너가 계산하는 날 = 오늘−7 ~ 오늘(rst 보관, 바운더리 완료도 오늘−7까지 받는다 — 늦은 완료 따라잡기). 그보다
# 앞선 날은 다른 사람 rst가 지워졌을 수 있어(지난 날로 다시 올린 사람 rst만 남음) 계산하면 그날 daily_done·센 링크를 그 사람 것만
# 남기고 지운다 — 이유와 상관없이 건너뛴다. 지난 날 업로드의 다시 계산은 Edge가 오늘−6 ~ 어제로 더 좁게 막는다(compute_past_start).
RIYADH = dt.timezone(dt.timedelta(hours=3))
# 14차: 조사DB·ETC 말고는 ROOT/시스템 밑으로(사람이 손으로, 아무 때나) — 실제 자리는 SystemFolders가 고른다(paths.ts와 같은 규칙)
SYSTEM_DIR = '시스템'
SYSTEM_MOVED = ('계산용', '결과', '조사구역_바운더리', '네트워크_링크', '설치')
# 34차: 처음부터 시스템 밑에 생기는 폴더(옛 자리 없음) — 같은 SystemFolders 규칙으로 찾고 만든다(사람이 만든 시스템으로 옮겨도 찾게).
SYSTEM_NEW = ('통제정보',)


def db_dir(dday: str, name: str) -> list[str]:
    return [ROOT, '조사DB', dday, f'{dday}_{name}(조사DB)']


def rst_root() -> list[str]:
    return [ROOT, '계산용', 'rst']


def network_ksa_dir(city: str) -> list[str]:
    return [ROOT, '네트워크_링크', city, 'KSA']


def boundary_dir(city: str) -> list[str]:
    return [ROOT, '조사구역_바운더리', city]


def main_boundary_dir(city: str) -> list[str]:
    return [*boundary_dir(city), '메인도로']


def result_dir(dday: str, city: str) -> list[str]:
    return [ROOT, '결과', dday, city]


class SystemFolders:
    """drive를 감싸 [ROOT, X, …](X = SYSTEM_MOVED)의 실제 자리를 고른다 — drive.ts top()·walk()와 같은 규칙: X가 든 시스템(여럿이면
    X가 든 쪽) → 옛 X → 이름으로 어디서든(drive.file이라 앱이 만든 X만 — 사람이 만든 시스템으로 옮긴 경우) → 쓰기면 시스템/X에 새로.
    읽기·쓰기 같은 규칙이라 옛 X에 데이터가 있는데 시스템 밑에 빈 X를 만들어 둘로 쪼개지 않는다. 고른 X는 **폴더 id**로 이 객체
    (= run 한 번) 동안만 기억하고 나머지 경로는 그 id에서 걷는다 — run 도중 옮겨도 id는 그대로(리뷰 F2). 쓰기는 시스템 폴더 자체도
    만들어 둔다. drive는 find_folders(name, parents)·find_folders_any(name)·visible(id)·create_folder(parent, name)·
    find_path·ensure_path가 있으면 된다."""

    def __init__(self, drive):
        self._drive = drive
        self._top: dict[str, str] = {}
        self._sys_ok = False  # 이 run에서 시스템 폴더가 있는 걸 확인(또는 만듦)했는지

    def __getattr__(self, k):
        return getattr(self._drive, k)

    def _first(self, name: str, parents: list[str] | None) -> str | None:
        got = self._drive.find_folders(name, parents)
        return got[0] if got else None

    def _x(self, x: str, make: bool) -> str | None:
        if x in self._top and (self._sys_ok or not make):
            return self._top[x]
        root = self._first(ROOT, ['root'])
        systems = self._drive.find_folders(SYSTEM_DIR, [root]) if root else []
        if make and root:
            if not systems:
                systems = [self._drive.create_folder(root, SYSTEM_DIR)]
            self._sys_ok = True
        if x in self._top:
            return self._top[x]
        fid = root and (self._first(x, systems) or self._first(x, [root]) or self._anywhere(x, root, systems))
        if not fid and make:
            fid = self._drive.ensure_path([ROOT, SYSTEM_DIR, x])
        if fid:
            self._top[x] = fid
        return fid or None

    def _anywhere(self, x: str, root: str, systems: list[str]) -> str | None:
        """이름으로 어디서든 찾은 X 중 최상위로 볼 수 있는 첫 것 — 부모가 ROOT·시스템이거나 앱에 안 보이는 폴더(사람이 만든 시스템).
        앱 자기 트리 안(예: 이름이 '설치'인 도시 폴더)은 버린다(drive.ts topCandidates와 같음, 리뷰 N1)."""
        known = {root, *systems}
        for fid, parent in self._drive.find_folders_any(x):
            # 부모가 없으면 = 앱이 부모를 못 본다(사람이 만든 폴더 밑) → 받는다(리뷰 N5)
            if not parent or parent in known or not self._drive.visible(parent):
                return fid
        return None

    def _walk(self, names: list[str], make: bool) -> str | None:
        parent = self._x(names[1], make)
        for n in names[2:]:
            if parent is None:
                return None
            parent = self._first(n, [parent]) or (self._drive.create_folder(parent, n) if make else None)
        return parent

    @staticmethod
    def _moved(names: list[str]) -> bool:
        return len(names) >= 2 and names[0] == ROOT and (names[1] in SYSTEM_MOVED or names[1] in SYSTEM_NEW)

    def find_path(self, names: list[str]) -> str | None:
        return self._walk(names, False) if self._moved(names) else self._drive.find_path(names)

    def ensure_path(self, names: list[str]) -> str:
        return self._walk(names, True) if self._moved(names) else self._drive.ensure_path(names)


def riyadh_today() -> str:
    return dt.datetime.now(RIYADH).date().isoformat()


def _md5(path: str) -> str:
    h = hashlib.md5()
    with open(path, 'rb') as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def fetch_network(drive, city: str, md5: str, workdir: str) -> str:
    """도시 KSA 도로망 → workdir/cache/{md5}/. 네 파일의 Drive md5가 캐시 때와 같으면 다시 받지 않는다."""
    folder = drive.find_path(network_ksa_dir(city))
    if not folder:
        raise RuntimeError('Drive에 KSA 도로망 폴더 없음')
    by_lower = {n.lower(): f for n, f in drive.children(folder).items() if not f['folder']}
    missing = [n for n in KSA_NAMES if n.lower() not in by_lower]
    if missing:
        raise RuntimeError(f'Drive KSA 도로망에 {", ".join(missing)} 없음')
    files = {n: by_lower[n.lower()] for n in KSA_NAMES}
    if files['_link.dat']['md5'] and files['_link.dat']['md5'] != md5:
        raise RuntimeError('Drive _link.dat이 도시 network_md5와 다름 — KSA 도로망을 다시 올려 주세요')
    want = {n: f['md5'] for n, f in files.items()}
    cache = os.path.join(workdir, 'cache', md5)
    manifest = os.path.join(cache, 'manifest.json')
    try:
        with open(manifest, encoding='utf-8') as f:
            if json.load(f) == want:
                return cache
    except (OSError, ValueError):
        pass
    tmp = cache + '.tmp'
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    for n, f in files.items():
        drive.download(f, os.path.join(tmp, n))
    if _md5(os.path.join(tmp, '_link.dat')) != md5:
        raise RuntimeError('내려받은 _link.dat md5가 도시 network_md5와 다름')
    with open(os.path.join(tmp, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(want, f)
    shutil.rmtree(cache, ignore_errors=True)
    os.replace(tmp, cache)
    return cache


def sync_web_links(drive, city: str, net_dir: str, workdir: str) -> bool:
    """100차 기준(사용자 11-15 「KSA 기준 맞아 … 싹 고쳐」): 웹이 쓰는 링크 SHP(네트워크_링크/{도시}/LINK.shp·shx·dbf·prj — 지도·
    가져오기 매칭)는 KSA 도로망에서 만든 것만. 웹 LINK.dbf가 KSA LINK.dbf와 다르거나(md5) 넷 중 하나라도 없으면 KSA로 다시 만들어
    덮는다(같은 이름 교체). 바꿨으면 True. 예전엔 따로 올린 다른 판이라 같은 번호가 다른 링크를 가리켰다(메인 묶음이 엉뚱한 링크)."""
    ksa = drive.find_path(network_ksa_dir(city))
    web = drive.find_path(network_ksa_dir(city)[:-1])
    if not ksa or not web:
        return False
    kdbf = {n.lower(): f for n, f in drive.children(ksa).items() if not f['folder']}.get('link.dbf')
    have = {n.lower(): f for n, f in drive.children(web).items() if not f['folder']}
    if not kdbf or (all(n.lower() in have for n in WEB_LINK_NAMES) and have['link.dbf']['md5'] == kdbf['md5']):
        return False
    out = os.path.join(workdir, 'web_links', city)
    shutil.rmtree(out, ignore_errors=True)
    build_link_shp(net_dir, out)
    for n in WEB_LINK_NAMES:
        drive.upload(web, n, os.path.join(out, n))
    return True


# 88차: 올린 txt가 없는 폴리곤 바운더리의 링크 txt — 바운더리 폴더(골목·메인도로) 밑 txt_auto/(assets.ts GET_KINDS *_txt_auto와 같다).
# 사람이 올리는 txt 폴더(txt/)는 절대 안 건드린다(다시 계산 연장이 그 txt를 읽는다 — 51차). 바뀐 것만 올리려고 골목 txt_auto/에
# _keys.json {bid: 입력 열쇠}(도로망 md5·등급·폴리곤 — 같으면 링크를 다시 고르지 않는다).
AUTO_TXT_DIR = 'txt_auto'
AUTO_KEYS = '_keys.json'
AUTO_TXT_VER = 1  # 고르기·쓰기 규칙을 바꾸면 올린다(전부 다시 만듦)


def auto_txts(drive, c: dict, net: KsaNetwork, boundaries: list[BoundaryIn], workdir: str) -> int:
    """도시 c의 폴리곤 바운더리 중 올린 txt가 없는 것 → txt_auto/{txtName}. 올린(바뀐) 파일 수. 링크 0개면 새로 만들지 않고
    (KSA가 폴리곤으로 다시 고르는 폴리곤만 txt = 화면이 만드는 것과 같다), 예전 파일이 있으면 폴리곤만으로 덮는다(낡은 링크 목록이 남지 않게)."""
    main_k = sorted(set(c['main_road_k']))
    dirs = {'alley': boundary_dir(c['name']), 'main': main_boundary_dir(c['name'])}
    todo = [b for b in boundaries if b.link_idx is None and b.kind in dirs and any(r and len(r) > 2 for r in b.rings)]
    if not todo:
        return 0

    def listing(path: list[str]) -> tuple[str | None, dict]:
        fid = drive.find_path(path)
        return fid, ({n: f for n, f in drive.children(fid).items() if not f['folder']} if fid else {})

    user = {k: list(listing([*d, 'txt'])[1]) for k, d in dirs.items()}
    auto = {k: listing([*d, AUTO_TXT_DIR]) for k, d in dirs.items()}
    keys: dict = {}
    kf = auto['alley'][1].get(AUTO_KEYS)
    if kf:
        try:
            keys = json.loads(drive.get_text(kf))
        except ValueError:
            keys = {}
    if not isinstance(keys, dict):
        keys = {}
    new_keys = dict(keys)
    out = os.path.join(workdir, 'auto_txt', c['name'])
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)
    sent = 0
    for b in sorted(todo, key=lambda b: b.bid):
        if has_txt(b.bid, b.kind, user[b.kind]):
            continue
        name = txt_name(b.bid, b.kind)
        key = hashlib.md5(json.dumps([AUTO_TXT_VER, c['network_md5'], b.kind, main_k, b.rings]).encode()).hexdigest()
        have = auto[b.kind][1].get(name)
        if (keys.get(b.bid) == key and have) or keys.get(b.bid) == f'{key}:0':
            continue
        made = auto_txt(net, b.kind, b.rings, main_k)
        if made is None:
            continue
        text, n = made
        if n or have:
            data = text.encode('ascii')
            if not have or have['md5'] != hashlib.md5(data).hexdigest():
                path = os.path.join(out, name)
                with open(path, 'wb') as f:
                    f.write(data)
                parent = auto[b.kind][0] or drive.ensure_path([*dirs[b.kind], AUTO_TXT_DIR])
                auto[b.kind] = (parent, auto[b.kind][1])
                drive.upload(parent, name, path)
                sent += 1
            new_keys[b.bid] = key
        else:
            new_keys[b.bid] = f'{key}:0'
    if new_keys != keys:
        path = os.path.join(out, AUTO_KEYS)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(new_keys, f, sort_keys=True)
        drive.upload(auto['alley'][0] or drive.ensure_path([*dirs['alley'], AUTO_TXT_DIR]), AUTO_KEYS, path)
    return sent


class _Surveyors:
    """그날 rst를 올린 조사자 — link_md5는 먼저 다 읽고, rst·GPSLog는 처음 쓰는 도시에서 한 번만 받는다."""

    def __init__(self, drive, day: str, workdir: str, warnings: list[str]):
        self.drive, self.dday = drive, day.replace('-', '')
        self.base = os.path.join(workdir, 'days', self.dday)
        shutil.rmtree(self.base, ignore_errors=True)  # 지난 실행이 남긴 파일(지금 Drive엔 없는 것)이 섞이지 않게
        self.md5: dict[str, str] = {}
        self.no_link: list[str] = []  # 97차: link_md5.txt 없는 조사자 — run()이 배정 도시로 정한다
        self.rst_dirs: dict[str, str | None] = {}  # None = rst 폴더 없음(98차: 메인도로 조사자는 rst가 없다 — 조사DB·GPSLog만)
        self._got: dict[str, tuple[list, list[str]]] = {}
        self._rst_md5: dict[str, list[str]] = {}  # 조사자 → data()의 rst 순서대로 Drive md5
        self._fresh: dict[str, set[int]] = {}  # 조사자 → fresh_links 결과(run 한 번 동안)
        day_id = drive.find_path([*rst_root(), self.dday])
        for name, f in drive.children(day_id).items() if day_id else ():
            if f['folder']:
                self.rst_dirs[name] = f['id']
        # 98차(사용자 11-14 「메인도로 조사자들은 rst가 없어」): rst 없이 조사DB만 올린 사람도 — GPSLog로 메인도로 링크를 센다
        pre, suf = f'{self.dday}_', '(조사DB)'
        db_day = drive.find_path(db_dir(self.dday, '')[:-1])
        for fn, f in drive.children(db_day).items() if db_day else ():
            name = fn[len(pre):-len(suf)] if fn.startswith(pre) and fn.endswith(suf) else ''
            # GPSLog가 있을 때만 — [오늘 조사 없음]도 조사DB 폴더(_manifest.json)를 만든다(0 km 줄·경고가 생기지 않게)
            if f['folder'] and name and name not in self.rst_dirs and drive.children(f['id']).get('GPSLog', {}).get('folder'):
                self.rst_dirs[name] = None
        # 100차 진단(사용자 「클라우드에서 조사db랑 rst랑 확인」): 그날 Drive에서 읽는 것을 로그에 남긴다
        for fn, f in sorted(drive.children(db_day).items() if db_day else ()):
            if f['folder']:
                log.info('%s 조사DB 폴더: %s (GPSLog %s)', self.dday, fn,
                         '있음' if drive.children(f['id']).get('GPSLog', {}).get('folder') else '없음')
        for name, rid in sorted(self.rst_dirs.items()):
            rst = sorted(fn for fn, f in drive.children(rid).items() if not f['folder']) if rid else []
            log.info('%s %s 계산용 rst: %s', self.dday, name, ', '.join(rst) or '없음')
        for name in sorted(self.rst_dirs):
            db = drive.find_path(db_dir(self.dday, name))
            lm = drive.children(db).get('link_md5.txt') if db else None
            if not lm or lm['folder']:
                self.no_link.append(name)
                continue
            self.md5[name] = drive.get_text(lm).strip().lower()

    def data(self, name: str) -> tuple[list, list[str]]:
        if name not in self._got:
            d = os.path.join(self.base, name)
            os.makedirs(os.path.join(d, 'rst'), exist_ok=True)
            rsts = []
            rid = self.rst_dirs[name]
            for fn, f in sorted(self.drive.children(rid).items() if rid else ()):
                if not f['folder'] and fn.lower().endswith('.rst'):
                    p = os.path.join(d, 'rst', fn)
                    self.drive.download(f, p)
                    rsts.append(read_rst(p))
                    self._rst_md5.setdefault(name, []).append(f.get('md5') or '')
            gps = []
            gid = self.drive.find_path([*db_dir(self.dday, name), 'GPSLog'])
            for rel, f in sorted(self.drive.tree(gid).items() if gid else ()):
                if rel.lower().endswith('.txt'):
                    p = os.path.join(d, 'GPSLog', *rel.split('/'))
                    os.makedirs(os.path.dirname(p), exist_ok=True)
                    self.drive.download(f, p)
                    gps.append(p)
            self._got[name] = (rsts, gps)
        return self._got[name]

    def fresh_links(self, name: str) -> set[int]:
        """37차: 그날 "새로 연" rst의 링크 — 같은 사람의 앞 날 rst(계산용 rst에 남은 날들)와 내용(md5)이 같은 파일은 옛 rst를
        다시 보낸 것으로 보고 뺀다. 수정일은 업로더가 이미 거른다(collect: 수정일이 그날인 rst만 올림). md5를 모르면 새것."""
        rsts, _ = self.data(name)
        if name in self._fresh:  # 리뷰 M6: 도시마다 다시 훑지 않게
            return self._fresh[name]
        root = self.drive.find_path(rst_root())
        earlier: set[str] = set()
        for dname, f in (self.drive.children(root).items() if root else ()):
            if f['folder'] and dname < self.dday:
                sub = self.drive.children(f['id']).get(name)
                if sub and sub['folder']:
                    earlier |= {g['md5'] for g in self.drive.children(sub['id']).values() if not g['folder'] and g['md5']}
        out = self._fresh[name] = set()
        for r, m in zip(rsts, self._rst_md5.get(name, [])):
            if not m or m not in earlier:
                out.update(r.idx.astype(int).tolist())
        return out


def assign_no_link(svs: '_Surveyors', cities: list[dict], skip: set, warnings: list[str]) -> None:
    """97차(사용자 11-14 「1번」): exe가 PC에서 _link.dat을 못 찾으면 link_md5.txt가 없다(11-12 4명). 그 조사자가 바운더리
    담당(assignee)인 도시가 도로망 있는 곳 딱 하나면 그 도시 도로망으로 계산한다. 없거나 둘 이상이면 예전처럼 제외(어느 쪽인지 모름)."""
    for sv in svs.no_link:
        hit = [c for c in cities if c['id'] not in skip and c.get('network_md5')
               and any(b.get('assignee') == sv for b in c['boundaries'])]
        if len(hit) == 1:
            svs.md5[sv] = hit[0]['network_md5'].lower()
            # 164차(사용자 11-27 「경고는 그냥 띄우지 마」): 그대로 계산되니 안 띄운다(계산 제외 두 경우는 실적 0이라 남긴다)
        elif hit:
            warnings.append(f'{sv} link_md5.txt 없음 — 담당 도시가 여럿({", ".join(c["name"] for c in hit)})이라 계산 제외')
        else:
            warnings.append(f'{sv} link_md5.txt 없음 — 담당 바운더리가 없어 어느 도시 도로망인지 몰라 계산 제외')


def _alley_migrate(done: dict[int, str] | None, city_id: int, day: str) -> bool:
    """47차 I4·재리뷰 N1: 표시가 없거나(첫 실행) 그 도시 첫 날 이하(같은 날·앞 날 다시 계산)면 migrate. 못 읽었으면(None) migrate 없이."""
    if done is None:
        return False
    first = done.get(city_id)
    return first is None or day <= first


def off_day_from(h) -> Callable[[str], bool] | None:
    """178차: 휴무 설정 {weekly: [요일 0=일…6=토], dates: [{day}]} → 그 날('YYYY-MM-DD')이 휴무인가. 모양이 틀리면 None(안 당김)."""
    if not isinstance(h, dict) or not isinstance(h.get('weekly'), list) or not isinstance(h.get('dates'), list):
        return None
    weekly = {w for w in h['weekly'] if isinstance(w, int) and 0 <= w <= 6}
    dates = {x.get('day') for x in h['dates'] if isinstance(x, dict)}
    return lambda d: dt.date.fromisoformat(d).isoweekday() % 7 in weekly or d in dates


def _city(c: dict, day: str, targets: dict, svs: _Surveyors, run_id: int, drive, supa, sheets, workdir: str,
          sheet_ctx: dict | None = None, migrate: bool = False, migrate_v3: bool = False,
          off_day: Callable[[str], bool] | None = None) -> dict:
    """migrate = 이 도시의 47차 새 골목 규칙 첫 날까지(_alley_migrate) — 새로 얻은 rst 2 골목 링크는 'migrate'(그날 실적 아님),
    기록이 끝나면 compute_alley_rule_mark로 남긴다(리뷰 I4, 처음 날짜가 이김). migrate_v3 = 51차 LINK_K 규칙(v3) 첫 날까지 —
    LINK_K 4·5를 이제 세면서 새로 얻은 rst 2 링크는 'migrate', 기록 뒤 compute_alley_rule_v3_mark."""
    took, t = [], [time.monotonic()]  # 150차(사용자 「오늘 현황 계산하는 게 너무 느리다」): 단계별 걸린 초 — 어디가 느린지 로그로

    def mark(name):
        now = time.monotonic()
        took.append(f'{name} {now - t[0]:.1f}s')
        t[0] = now
    net_dir = fetch_network(drive, c['name'], c['network_md5'], workdir)
    net = KsaNetwork(net_dir)
    web_warn = []
    try:
        if sync_web_links(drive, c['name'], net_dir, workdir):
            supa.rpc('compute_web_links_synced', {'p_city': c['id']})  # 옛 웹 번호로 만든 메인 묶음 → 옛 링크 기준
            log.info('%s: 웹 링크 SHP를 KSA 도로망으로 맞춤', c['name'])
    except Exception as e:  # 계산은 KSA로 하니 계속 — 다음 계산이 다시
        web_warn.append(f'웹 링크 SHP를 KSA로 맞추지 못함(다음 계산 때 다시): {type(e).__name__}: {e}')
    n = len(net.links)
    dbf = os.path.join(net_dir, 'LINK.dbf')
    road_k, link_k = load_link_attrs(dbf, n)
    oneway = load_link_oneway(dbf, n)
    L = load_link_len(dbf, n)
    boundaries = [BoundaryIn(b['bid'], b['kind'], b['polygon'] or [], b['length_m'], b['status_auto'],
                             b['start_auto'], b['end_auto'], bool(b['manual_done']), b['manual_day'],
                             b.get('assignee'), float(b.get('done_m') or 0), float(b.get('done_rk4_m') or 0),
                             bool(b.get('frozen')), bool(b.get('field')), bool(b.get('field_done')),
                             bool(b.get('field_off')), b.get('link_idx'),
                             bool(b.get('link_stale')))  # 63차: 메인 링크 묶음(옛 DB면 키 없음 = None)
                  for b in c['boundaries']]
    mark('도로망')
    mine = sorted(sv for sv, m in svs.md5.items() if m == c['network_md5'].lower())
    rst_by, gps_by = {}, {}
    for sv in mine:
        rst_by[sv], gps_by[sv] = svs.data(sv)
    # 현장 조사자 바운더리가 있을 때만 앞 날 rst를 훑는다([현장 완료] 자동 체크에만 쓴다)
    fresh = {sv: svs.fresh_links(sv) for sv in mine} if any(b.field for b in boundaries) else None
    mark('rst·GPS 읽기')
    mine_counted = [k for k in targets['counted'] if k['city_id'] == c['id']]
    # 다시 세지 않기 = 다른 날 전부, 판정·완료 연장 = 앞 날 것만(리뷰 M1). ISO 날짜라 문자열 비교 = 날짜 비교.
    counted_before = {(k['kind'], k['link_idx']): k['bid'] for k in mine_counted}
    counted_prior = {(k['kind'], k['link_idx']): k['reason'] for k in mine_counted if k['first_day'] < day}
    last_work: dict[str, str] = {}  # 164차: 바운더리 → 앞 날 중 rst·GPS로 마지막으로 센 날(늦은 자동 완료의 완료일)
    for k in mine_counted:
        if k['first_day'] < day and k['reason'] in ('rst', 'gps') and k['first_day'] > last_work.get(k['bid'], ''):
            last_work[k['bid']] = k['first_day']
    frozen_today = {(k['kind'], k['link_idx']): k['name'] for k in targets.get('frozen_counted') or ()
                    if k['city_id'] == c['id']}
    force = _rebuild_bids(supa, c['id'], day)
    res = compute_city(net, road_k, link_k, boundaries, set(c['main_road_k']), c['main_calc'], rst_by, gps_by,
                       counted_before, day, oneway=oneway, link_len=L, counted_prior=counted_prior, last_work=last_work,
                       frozen_today=frozen_today, fresh_links=fresh, migrate=migrate, migrate_v3=migrate_v3, off_day=off_day,
                       force=force)
    mark('계산')
    # 37차: 'done' 몫만 받은 사람(그날 안 올림)도 줄 — km None(주행 기록 안 씀)
    daily = [{'name': sv, 'km': res.daily_km.get(sv), **res.daily_done[sv]} for sv in sorted(res.daily_done)]

    args = {'p_run': run_id, 'p_city': c['id'], 'p_day': day, 'p_rows': res.rows, 'p_daily': daily, 'p_counted': res.counted}
    rule_warn = []
    try:
        rec = supa.rpc('compute_record', {**args, 'p_rk4': res.rk4_total})
    except SupaError as e:
        # 49차 리뷰 M1: DB 20261108000600 전(GitHub이 db push보다 먼저) — PostgREST PGRST202(404 그 인자 함수 없음)면
        # RK4 총 연장만 빼고 한 번 더. 다른 오류는 그대로(도시 기록 실패).
        if ' 404 ' not in str(e) or 'Could not find the function' not in str(e):
            raise
        log.warning('%s: compute_record에 p_rk4 없음(DB 20261108000600 전) — RK4 총 연장 빼고 다시 기록', c['name'])
        rec = supa.rpc('compute_record', args)
        rule_warn.append('DB 20261108000600 전 — RK4 총 연장 기록 생략')
    if force:  # 12-19 기록이 끝났으니 다 쓴 목록만 지운다 — 못 지우면 다음 계산이 또 쓴다(같은 값이라 해 없음)
        try:
            supa.rpc('compute_rebuild_done', {'p_city': c['id'], 'p_day': day, 'p_bids': sorted(force)})
        except Exception as e:
            rule_warn.append(f'다시 쌓기 목록 지우기 실패(다음 계산 때 다시): {type(e).__name__}: {e}')
    if migrate:
        try:
            supa.rpc('compute_alley_rule_mark', {'p_city': c['id'], 'p_day': day})
        except Exception as e:  # 다음 실행이 다시 첫 실행으로 본다(이미 센 링크는 다시 안 센다)
            rule_warn.append(f'47차 골목 규칙 첫 실행 기록 실패(다음 계산 때 다시): {type(e).__name__}: {e}')
    if migrate_v3:
        try:
            supa.rpc('compute_alley_rule_v3_mark', {'p_city': c['id'], 'p_day': day})
        except Exception as e:  # 다음 실행이 다시 첫 실행으로 본다(이미 센 링크는 다시 안 센다)
            rule_warn.append(f'51차 LINK_K 규칙 첫 실행 기록 실패(다음 계산 때 다시): {type(e).__name__}: {e}')
    warnings = list(res.warnings) + list(rec.get('warnings') or []) + rule_warn + web_warn
    if res.field_checks:  # 37차: [현장 완료] 자동 체크(영상 조사 현황으로 넘기기만 — 연장과 무관, 다시 해도 같음)
        try:  # 리뷰 M5: 기록은 이미 됐다 — 실패는 경고(다음 계산이 다시)
            supa.rpc('compute_field_check', {'p_city': c['id'], 'p_day': day, 'p_bids': res.field_checks})
        except Exception as e:
            warnings.append(f'현장 완료 자동 체크 실패(다음 계산 때 다시): {type(e).__name__}: {e}')
    try:  # 101차: 그 날 기준 바운더리 상태를 찍어 둔다(조사자별 진행 현황의 날짜별 누적 진행률) — 실패는 경고(다음 계산이 다시)
        supa.rpc('compute_snapshot_day', {'p_city': c['id'], 'p_day': day, 'p_bids': sorted({r['bid'] for r in res.rows})})
    except Exception as e:
        warnings.append(f'날짜별 진행 기록 실패(다음 계산 때 다시): {type(e).__name__}: {e}')
    if rec.get('unknown_bids'):
        warnings.append(f'앱에 없는 바운더리 {len(rec["unknown_bids"])}개 건너뜀: {", ".join(rec["unknown_bids"][:10])}')
    if rec.get('unknown_names'):
        warnings.append(f'사용자 목록에 없는 조사자 건너뜀: {", ".join(rec["unknown_names"])}')
    mark('DB 기록')
    # 결과 파일은 DB 기록 뒤 — DB가 정답, Drive 산출물은 그 뒤를 따른다. 올리기 실패는 경고(다시 계산하면 덮어씀).
    try:
        out = os.path.join(workdir, 'out', svs.dday, c['name'])
        shutil.rmtree(out, ignore_errors=True)
        os.makedirs(out)
        for fname, links in (('완료링크', res.done_link_idx), ('진행중링크', res.progress_link_idx)):
            write_link_shp(os.path.join(out, fname), net,
                           [(i, bid, 2, float(L[i])) for bid in sorted(links) for i in sorted(links[bid])])
        with open(os.path.join(out, 'summary.json'), 'w', encoding='utf-8') as f:
            json.dump({'day': day, 'city': c['name'], 'surveyors': mine, 'rows': res.rows, 'daily': daily,
                       'counted': res.counted, 'warnings': res.warnings}, f, ensure_ascii=False, indent=1,
                      default=lambda o: o.item())
        parent = drive.ensure_path(result_dir(svs.dday, c['name']))
        for fn in sorted(os.listdir(out)):
            drive.upload(parent, fn, os.path.join(out, fn))
    except Exception as e:
        warnings.append(f'결과 파일 올리기 실패(DB 기록은 됨): {type(e).__name__}: {e}')
        log.warning('%s 결과 파일 올리기 실패: %s', c['name'], type(e).__name__)
    mark('결과 파일')
    try:  # 88차: 링크 txt — 보조 산출물, 실패는 경고(다음 계산이 다시)
        sent = auto_txts(drive, c, net, boundaries, workdir)
        if sent:
            log.info('%s: 링크 txt %s개 올림', c['name'], sent)
    except Exception as e:
        warnings.append(f'링크 txt 만들기 실패(다음 계산 때 다시): {type(e).__name__}: {e}')
        log.warning('%s 링크 txt 실패: %s', c['name'], type(e).__name__)
    mark('링크 txt')
    if sheets is not None:  # 시트는 보조 기록 — 실패해도 도시 계산은 성공, 경고만(spec §8)
        try:
            rows = [{'bid': b['bid'], 'assignee': b['assignee'], 'length_km': None if b['length_m'] is None else b['length_m'] / 1000,
                     # 102차: 현장 조사자 바운더리의 현장 완료 = 시트 '완료'(앱 상태는 진행중 — compute_city_boundaries sheet_status)
                     'status': b.get('sheet_status') or b['status'], 'start': b['start_date'], 'end': b['end_date']}
                    for b in supa.boundaries(c['id']) if b['kind'] == 'alley']  # 시트 표는 골목 바운더리만(메인 칸은 요약 블록)
            skip = set(rec.get('unknown_names') or [])  # DB가 거절한 이름은 시트에도 안 쓴다
            ctx = sheet_ctx or {}
            km = {(day, d['name']): d['km'] for d in daily if d['name'] not in skip and d['km'] is not None}
            # 106차(사용자 「시트로 밀어넣는 건 시트 값 사용」): [시트 가져오기]로 넣은 그날 km(계기판)가 계산 km보다 이긴다
            try:
                km.update({(day, n): v for n, v in (supa.rpc('compute_sheet_km', {'p_city': c['id'], 'p_day': day}) or {}).items()
                           if v is not None})
            except Exception as e:  # 20261124000200 migration 전 — 계산 km 그대로
                warnings.append(f'시트 km 못 읽음(DB 20261124000200 전?) — 계산 km로 씀: {type(e).__name__}')
            warnings += [f'시트: {w}' for w in write_city(sheets, sheets.sheet_id, c['name'], rows, km,
                                                          users=ctx.get('users') or (),
                                                          tab_title=(ctx.get('tabs') or {}).get(str(c['id'])))]
        except Exception as e:
            warnings.append(f'시트 기록 실패: {type(e).__name__}: {e}')
            log.warning('%s 시트 기록 실패: %s', c['name'], type(e).__name__)
    mark('시트')
    log.info('%s %s 단계 시간: %s', c['name'], day, ', '.join(took))
    return {'rows': rec.get('rows', 0), 'counted': rec.get('counted', 0), 'warnings': warnings}


def _rebuild_bids(supa, city_id: int, day: str) -> set[str]:
    """12-19 compute_rebuild: 그 도시·그날 다시 쌓을 바운더리(조사DB 삭제 묶음이 넣음). DB 20261219000300 전(함수 없음 404)이면 빈 목록,
    다른 오류는 그대로(도시 실패 — 목록을 빼고 계산하면 되돌린 바운더리가 진행예정·0으로 남는다)."""
    try:
        return set(supa.rpc('compute_rebuild_bids', {'p_city': city_id, 'p_day': day}) or [])
    except SupaError as e:
        if ' 404 ' in str(e) and 'Could not find the function' in str(e):
            return set()
        raise


def _note_run(workdir: str, run_id: int) -> None:
    try:
        os.makedirs(workdir, exist_ok=True)
        with open(os.path.join(workdir, RUNS_FILE), 'a', encoding='utf-8') as f:
            f.write(f'{run_id}\n')
    except OSError as e:  # 못 적어도 계산은 — 서버 정리(pg_cron)가 오래 'running'인 것을 닫는다
        log.warning('run id 기록 실패: %s', type(e).__name__)


def abort(supa, workdir: str, run_id: int | None = None) -> int:
    """12-17 점검: 워크플로 실패·취소 뒤 — 이 러너가 맡은 run(+ 받은 --run-id) 중 아직 queued·running인 것을 failed로. 닫은 수.
    이미 끝난 run은 서버가 'stale'로 거절한다(그대로 둠)."""
    ids = {run_id} if run_id else set()
    try:
        with open(os.path.join(workdir, RUNS_FILE), encoding='utf-8') as f:
            ids |= {int(x) for x in f.read().split() if x.isdigit()}
    except OSError:
        pass
    n = 0
    for rid in sorted(ids):
        try:
            supa.rpc('compute_run_finish', {'p_run': rid, 'p_status': 'failed', 'p_warnings': [], 'p_error': ABORT_ERROR})
            n += 1
        except SupaError as e:
            if not str(e).endswith(' stale'):
                log.error('run %s 실패 기록 못 함: %s', rid, e)
    if n:
        report(supa, PLACE, ABORT_ERROR, f'run {", ".join(map(str, sorted(ids)))} 중 {n}개를 실패로 닫음')
    return n


def run(day: str, reason: str, run_id: int | None, drive, supa, sheets, workdir: str, *,
        today: str | None = None, extra_warnings: list[str] | None = None,
        no_cutoff: bool = False, only_city: int | None = None) -> dict:
    """no_cutoff·only_city = 106차 전체 다시 계산(recompute)만 — rst 7일 창을 넘은 날도, 그 도시만."""
    # compute.finished의 '바뀐 바운더리' 기준 — 러너·DB 시계 차이를 2분 넉넉히(더 실어 보내는 건 무해).
    since = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=2)).isoformat()
    if run_id is not None:
        try:
            supa.rpc('compute_run_finish', {'p_run': run_id, 'p_status': 'running', 'p_warnings': [], 'p_error': None})
        except SupaError as e:
            if not str(e).endswith(' stale'):
                raise
            # 이미 끝난 run(예: Edge가 dispatch 시간 초과로 failed 처리했는데 GitHub는 받음) — 새 run으로 계속(리뷰 M2)
            log.warning('run %s 이미 끝남 — 새 run으로 계산', run_id)
            run_id = None
    if run_id is None:
        run_id = supa.rpc('compute_run_start', {'p_day': day, 'p_reason': reason, 'p_by': None})
        supa.rpc('compute_run_finish', {'p_run': run_id, 'p_status': 'running', 'p_warnings': [], 'p_error': None})
    _note_run(workdir, run_id)
    drive = SystemFolders(drive)  # 14차: 자리는 run마다 새로 고른다
    warnings: list[str] = list(extra_warnings or [])
    cities: dict[str, dict] = {}
    errors: list[str] = []
    cutoff = (dt.date.fromisoformat(today or riyadh_today()) - dt.timedelta(days=RST_KEEP_DAYS)).isoformat()
    if day < cutoff and not no_cutoff:  # 이유와 상관없이(자동·늦은 업로드·수동) — 아무것도 읽거나 쓰지 않는다
        error = f'계산용 rst 보관 기간({RST_KEEP_DAYS}일)이 지난 날이라 다시 계산하지 않음 — 그날 기록은 그대로'
        log.warning('%s %s', day, error)
        supa.rpc('compute_run_finish', {'p_run': run_id, 'p_status': 'skipped', 'p_warnings': warnings, 'p_error': error})
        return {'run_id': run_id, 'day': day, 'status': 'skipped', 'cities': {}, 'warnings': warnings, 'error': error}
    try:
        svs = _Surveyors(drive, day, workdir, warnings)
        targets = supa.rpc('compute_targets', {'p_day': day})
        # 6차 D: 시트로만 만든 도시(조사 끝남, 도로망 없음)는 계산하지 않는다 — 경고도 없이, 시트 탭도 안 쓴다.
        sheet_only = set(supa.rpc('sheet_only_city_ids', {}) or [])
        # 11차 B: 연결된 시트 탭(cities.sheet_tab, 없으면 도시 이름 탭) + 사용자 이름(빈 조사자 칸을 비울지) — 시트 쓸 때만
        sheet_ctx = None
        if sheets is not None:
            try:
                sheet_ctx = supa.rpc('sheet_write_context', {})
            except Exception as e:  # 001600 전 배포 등 — 시트는 보조 기록, 도시 이름 탭·이전 규칙으로(재리뷰 R2)
                warnings.append(f'시트 탭 연결 정보 못 읽음 — 도시 이름 탭으로: {type(e).__name__}: {e}')
                log.warning('sheet_write_context 실패: %s', type(e).__name__)
        # 47차 리뷰 I4: 새 골목 규칙 첫 실행을 마친 도시(20261108000400 migration). 못 읽으면(배포 전) 첫날 막기 없이 그대로 계산한다.
        try:
            alley_done = {int(k): str(v) for k, v in (supa.rpc('compute_alley_rule_done', {}) or {}).items()}
        except Exception as e:
            alley_done = None
            warnings.append(f'골목 규칙 첫 실행 기록을 못 읽음(DB 20261108000400 migration 전?) — 첫날 실적 막기 없이 계산: {type(e).__name__}')
        # 51차 보정 3: LINK_K 규칙(v3) 첫 실행을 마친 도시(20261109000100 migration). 못 읽으면(배포 전) 첫날 막기 없이.
        try:
            v3_done = {int(k): str(v) for k, v in (supa.rpc('compute_alley_rule_v3_done', {}) or {}).items()}
        except Exception as e:
            v3_done = None
            warnings.append(f'LINK_K 규칙 첫 실행 기록을 못 읽음(DB 20261109000100 migration 전?) — 첫날 실적 막기 없이 계산: {type(e).__name__}')
        # 178차: 휴무 설정(자동 완료일이 휴무일이면 앞 근무일로). 못 읽으면(마이그레이션 전) 당기지 않는다.
        try:
            off_day = off_day_from(supa.rpc('compute_holidays', {}))
        except Exception as e:
            off_day = None
            warnings.append(f'휴무 설정을 못 읽음 — 자동 완료일을 휴무일 앞으로 당기지 않음: {type(e).__name__}')
        assign_no_link(svs, targets['cities'], sheet_only, warnings)
        known = {c['network_md5'].lower() for c in targets['cities'] if c.get('network_md5')}
        for sv, m in sorted(svs.md5.items()):
            if m not in known:
                warnings.append(f'{sv} 도로망(link_md5)이 어느 도시와도 맞지 않음 — 계산 제외')
        for c in targets['cities']:
            if c['id'] in sheet_only or (only_city is not None and c['id'] != only_city):
                continue
            if not c.get('network_md5'):
                warnings.append(f'{c["name"]}: KSA 도로망 없음 — 계산 건너뜀')
                continue
            # 12-13: 도시마다 휴무(cities.holidays, 없으면 기본). 못 읽으면(마이그레이션 20261213000100 전) 기본 휴무 그대로.
            try:
                city_off = off_day_from(supa.rpc('compute_holidays', {'p_city_id': c['id']}))
            except Exception:
                city_off = off_day
            try:
                cities[c['name']] = _city(c, day, targets, svs, run_id, drive, supa, sheets, workdir, sheet_ctx,
                                          migrate=_alley_migrate(alley_done, c['id'], day),
                                          migrate_v3=_alley_migrate(v3_done, c['id'], day), off_day=city_off)
                log.info('%s: 바운더리 %s, 센 링크 %s', c['name'], cities[c['name']]['rows'], cities[c['name']]['counted'])
            except Exception as e:
                msg = f'{type(e).__name__}: {e}'
                cities[c['name']] = {'error': msg}
                errors.append(f'{c["name"]}: {msg}')
                log.error('%s 실패: %s', c['name'], msg)
    except Exception as e:
        errors.append(f'{type(e).__name__}: {e}')
        log.error('계산 실패: %s', errors[-1])
    warnings += [f'{name}: {w}' for name, r in cities.items() for w in r.get('warnings', [])]
    status = 'failed' if errors else 'ok'
    try:  # 12-17 점검: 잠깐 오류는 supa가 다시(RETRY_RPCS). 다시 한 것이 이미 들어가 있으면 'stale' = 끝난 것
        supa.rpc('compute_run_finish', {'p_run': run_id, 'p_status': status, 'p_warnings': warnings,
                                        'p_error': '; '.join(errors) or None})
    except SupaError as e:
        if not str(e).endswith(' stale'):
            report(supa, PLACE, f'{day} 계산 결과를 기록하지 못했습니다 — 웹 [계산 다시]를 눌러 주세요', str(e))
            raise
        log.warning('run %s 이미 끝남(다시 보낸 기록이 먼저 들어감 등)', run_id)
    if errors:
        report(supa, PLACE, f'{day} 계산 실패 — 웹 [계산 다시]를 눌러 주세요', '; '.join(errors))
    elif notice := [w for w in warnings if any(k in w for k in NOTICE_WORDS)]:
        # 12-17(사용자 「업로드 완료하고 이 메시지 보내지 말고 그 업로드 계산까지 끝나고」): 그날 텔레그램 올리기가 결과를 기다리면
        # 경고는 그 올리기 끝 알림에 붙어 간다(20261217000900) — 여기서 따로 보내지 않는다
        if _upload_waiting(supa, day):
            log.info('텔레그램 올리기가 기다리는 중 — 확인할 경고는 그 끝 알림에 붙여 보냄')
        else:
            report(supa, PLACE, f'{day} 계산은 됐지만 확인할 것이 있습니다 — 웹 계산 기록의 경고를 봐 주세요', '\n'.join(notice))
    # 웹훅은 줄에만 — main() 끝에서 시간 예산 안에 한 번에(리뷰 C1: 받는 곳이 죽어도 다음 run이 안 밀리게)
    webhook.queue_compute_finished(run_id, [n for n, r in cities.items() if 'error' not in r], since)
    return {'run_id': run_id, 'day': day, 'status': status, 'cities': cities, 'warnings': warnings,
            'error': '; '.join(errors) or None}


def _upload_waiting(supa, day: str) -> bool:
    """그날 계산 결과를 기다리는 텔레그램 올리기가 있는지(RPC compute_upload_waiting). 모르면(옛 DB·오류) False = 예전처럼 알림."""
    try:
        return bool(supa.rpc('compute_upload_waiting', {'p_day': day}))
    except Exception:  # noqa: BLE001
        return False


def replay_forward(day: str, reason: str, drive, supa, sheets, workdir: str, *, today: str | None = None) -> list[dict]:
    """day 다음 날부터 오늘(리야드)까지 끝난 실행(ok·failed)이 있던 날을 차례로 다시(spec §8-1) — 앞 날짜의 센 링크가
    바뀌었으니. failed인 날도 성공한 도시는 기록됐으므로 넣는다. 다시 한 날이 실패해도 다음 날로 계속 간다(도시별로 실패한
    도시는 아무것도 안 써서 앞뒤가 맞는 옛 값을 쓴다) — 실패한 날이 있으면 그날부터 --replay-forward로 다시 돌린다."""
    today = today or riyadh_today()
    return [run(d, reason, None, drive, supa, sheets, workdir, today=today) for d in supa.ok_days(day, today)]


def catch_up_late(drive, supa, sheets, workdir: str, *, today: str | None = None) -> tuple[list[dict], list[str]]:
    """6차 C: 앞 날 D에 사람이 완료 처리했는데 D의 계산 기록이 아직 그 완료를 못 담았으면(manual_rk4_day — 도시 기록 실패도
    다음에 다시) D부터(오래된 날 먼저) 'late_manual'로 다시 계산한다 — 그 바운더리의 RK4·메인 'done' 링크를 D 몫으로 센다
    (compute_record same_manual). 그 뒤 D와 오늘 사이에 끝난 실행이 있던 날도 차례로 다시(D의 센 링크가 바뀌었으니, replay_forward와
    같은 이유). main 한 번에 한 번만(리뷰 I1 — 계속 실패하는 도시가 대기 run마다 되풀이되지 않게).
    rst 보관 기간이 지난 D는 바운더리별로 한 번 경고하고 처리됨으로 표시(리뷰 M4). 반환 (다시 계산한 결과, 다음 실행에 붙일 경고)."""
    today = today or riyadh_today()
    t = dt.date.fromisoformat(today)
    cutoff = (t - dt.timedelta(days=RST_KEEP_DAYS)).isoformat()  # run()이 계산하는 창과 같게(43차 C1·R1)
    # 6차 통합(C1): 시트로만 만든 도시는 계산하지 않아(run이 건너뜀) manual_rk4_day가 영영 안 찍힌다 — 따라잡기에서도 뺀다.
    so = set(supa.rpc('sheet_only_city_ids', {}) or [])
    late = [x for x in supa.late_manual((t - dt.timedelta(days=2 * RST_KEEP_DAYS)).isoformat(), today) if x['city_id'] not in so]
    warnings = []
    for x in late:
        if x['day'] < cutoff:
            warnings.append(f'{x["bid"]} 완료 처리가 늦어 RK4를 셀 수 없습니다(rst 보관 {RST_KEEP_DAYS}일 지남)')
            supa.rpc('compute_late_manual_skip', {'p_city': x['city_id'], 'p_bid': x['bid'], 'p_day': x['day']})
    days = sorted({x['day'] for x in late if x['day'] >= cutoff})
    if not days:
        return [], warnings
    prev = (t - dt.timedelta(days=1)).isoformat()
    redo = sorted(set(days) | set(supa.ok_days(days[0], prev)))
    log.info('늦은 완료 처리 — %s 다시 계산', ', '.join(redo))
    out = [run(d, 'late_manual', None, drive, supa, sheets, workdir, today=today,
               extra_warnings=warnings if k == 0 else None) for k, d in enumerate(redo)]
    return out, []


def first_city_day(drive, supa, city_id: int, workdir: str, today: str) -> str | None:
    """106차: Drive 계산용/rst·조사DB 날짜 폴더 중 그 도시 도로망(link_md5, 없으면 담당 도시)으로 계산될 조사자가 있는 가장 이른 날."""
    drive = SystemFolders(drive)
    days = set()
    for path in (rst_root(), [ROOT, '조사DB']):
        pid = drive.find_path(path)
        for n, f in (drive.children(pid).items() if pid else ()):
            if f['folder'] and re.fullmatch(r'\d{8}', n):
                days.add(f'{n[:4]}-{n[4:6]}-{n[6:]}')
    targets = supa.rpc('compute_targets', {'p_day': today})
    city = next((c for c in targets['cities'] if c['id'] == city_id), None)
    md5 = ((city or {}).get('network_md5') or '').lower()
    if not md5:
        raise ValueError(f'도시 {city_id}: 없거나 KSA 도로망(network_md5) 없음')
    sheet_only = set(supa.rpc('sheet_only_city_ids', {}) or [])
    for d in sorted(x for x in days if x <= today):
        svs = _Surveyors(drive, d, workdir, [])
        assign_no_link(svs, targets['cities'], sheet_only, [])
        if md5 in svs.md5.values():
            return d
    return None


def recompute(city_id: int, first: str | None, drive, supa, workdir: str, *, today: str | None = None,
              sheets=None) -> list[dict]:
    """106차 전체 다시 계산(사용자 11-24 「날짜별로 처음부터 다 계산」): 첫날(없으면 Drive에서 자동) → 계산 결과 백업·비움
    (admin_recompute_reset, 사람 값은 남김 — 그래서 [시트 가져오기]를 **먼저**) → 첫날부터 **어제**까지 하루씩 오름차순, 그 도시만,
    rst 7일 창 없이. sheets를 주면 날마다 기존(연결된) 시트에 그날 km·상태를 쓴다(사용자 11-24 「기존 시트에 반영」 — 시트 쓰기는
    그날 하루치 km라 안 쓰면 과거 날 km가 빈다; 상태 칸은 중간값으로 보였다가 마지막 날·오늘 보통 계산이 최종값으로). 오늘은 넣지 않는다(리뷰 106 M2: 오늘 'ok'가 생기면 17:00 cron이 다른 도시까지
    건너뜀) — 끝나면 오늘을 보통 계산으로 한 번. 다시 돌려도 처음부터(비우고 다시)라 같은 결과(되살릴 땐 첫 backup_at)."""
    today = today or riyadh_today()
    first = first or first_city_day(drive, supa, city_id, workdir, today)
    if first is None:
        raise ValueError(f'도시 {city_id}: Drive에 그 도시로 계산될 날이 없음')
    last = (dt.date.fromisoformat(today) - dt.timedelta(days=1)).isoformat()
    log.info('전체 다시 계산: 도시 %s, %s ~ %s', city_id, first, last)
    log.info('비움: %s', json.dumps(supa.rpc('admin_recompute_reset', {'p_city': city_id, 'p_first': first}), ensure_ascii=False))
    out, d = [], dt.date.fromisoformat(first)
    while d.isoformat() <= last:
        out.append(run(d.isoformat(), 'manual', None, drive, supa, sheets, workdir, today=today, no_cutoff=True, only_city=city_id))
        d += dt.timedelta(days=1)
    # 리뷰 106 M3: 옛 날 도로망이 지금과 달라(link_md5 불일치) 빠진 조사자는 그날 실적이 조용히 0 — 끝에 모아 보인다
    for r in out:
        for w in r.get('warnings', []):
            if '어느 도시와도 맞지 않음' in w or 'link_md5.txt 없음' in w:
                log.warning('확인 필요 %s: %s', r['day'], w)
    return out


def _flush(supa) -> int:
    """12-17 점검: 웹훅을 보내고, 못 보낸 것이 있으면 관리자 알림 한 번(run은 이미 끝나 run 경고엔 못 붙인다)."""
    n = webhook.flush(supa)
    if n:
        report(supa, PLACE, f'계산 끝 알림(웹훅) {n}건을 못 보냈습니다 — 받는 쪽은 조회 API(updated_since)로 맞춰 주세요',
               '[설정] 웹훅 기록 확인')
    return n


def _day(s: str) -> str:
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', s):
        raise argparse.ArgumentTypeError('YYYY-MM-DD')
    dt.date.fromisoformat(s)
    return s


def main(argv: list[str] | None = None) -> int:
    from .google import Drive, Google, Sheets
    from .supa import Supa
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
    ap = argparse.ArgumentParser(prog='python -m ci.compute')
    ap.add_argument('--day', type=_day)
    ap.add_argument('--reason', choices=['all_done', 'deadline', 'manual', 'late', 'late_manual'])
    ap.add_argument('--recompute-city', type=int, help='106차 전체 다시 계산할 도시 id(--day·--reason 대신)')
    ap.add_argument('--recompute-from', type=_day, help='전체 다시 계산 첫날(비우면 Drive에서 그 도시 첫 날 자동)')
    ap.add_argument('--run-id', type=int)
    ap.add_argument('--replay-forward', action='store_true')
    ap.add_argument('--if-not-done', action='store_true',
                    help="그 날 이미 'ok' 실행이 있으면 아무것도 안 하고 끝(cron deadline용, compute_targets 전에 확인)")
    ap.add_argument('--workdir', default='.cache/ksa')
    ap.add_argument('--abort', action='store_true',
                    help="12-17 점검: 워크플로 실패·취소 뒤 — 이 러너가 맡은 run(+ --run-id) 중 끝나지 않은 것을 실패로")
    a = ap.parse_args(argv)
    if not a.abort and a.recompute_city is None and (a.day is None or a.reason is None):
        ap.error('--day와 --reason이 필요합니다(또는 --recompute-city)')
    need = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY']
    if not a.abort:
        need += ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']
    miss = [k for k in need if not os.environ.get(k)]
    if miss:
        print('환경 변수 없음: ' + ', '.join(miss), file=sys.stderr)  # 이름만, 값은 출력하지 않는다
        return 2
    env = os.environ
    supa = Supa(env['SUPABASE_URL'], env['SUPABASE_SERVICE_KEY'])
    if a.abort:
        print(json.dumps({'aborted': abort(supa, a.workdir, a.run_id)}))
        return 0
    with contextlib.suppress(OSError):  # 지난 실행이 남긴 run id(같은 PC에서 다시 돌릴 때) — --abort가 이번 것만 보게
        os.remove(os.path.join(a.workdir, RUNS_FILE))
    if a.recompute_city is not None:
        g = Google(env['GOOGLE_CLIENT_ID'], env['GOOGLE_CLIENT_SECRET'], env['GOOGLE_REFRESH_TOKEN'])
        results = recompute(a.recompute_city, a.recompute_from, Drive(g), supa, a.workdir,
                            sheets=Sheets(g, env['SHEET_ID']) if env.get('SHEET_ID') else None)
        _flush(supa)
        for r in results:
            print(json.dumps({k: r[k] for k in ('run_id', 'day', 'status', 'warnings', 'error')}, ensure_ascii=False))
        return 1 if any(r['status'] == 'failed' for r in results) else 0
    skip = a.if_not_done and supa.day_ok(a.day)
    if skip:
        print(json.dumps({'day': a.day, 'status': 'skipped', 'reason': 'already_ok'}, ensure_ascii=False))
        if not supa.queued_runs():
            return 0
    g = Google(env['GOOGLE_CLIENT_ID'], env['GOOGLE_CLIENT_SECRET'], env['GOOGLE_REFRESH_TOKEN'])
    drive = Drive(g)
    sheets = Sheets(g, env['SHEET_ID']) if env.get('SHEET_ID') else None

    # 늦은 완료 따라잡기는 main 한 번에 한 번, 맨 앞(리뷰 I1). 경고는 첫 실행에 붙인다.
    try:
        results, notes = catch_up_late(drive, supa, sheets, a.workdir)
    except Exception as e:  # 따라잡기가 실패해도 요청한 계산은 한다 — 늦은 날은 표시가 안 남았으니 다음 계산이 다시
        log.error('늦은 완료 따라잡기 실패: %s', type(e).__name__)
        results, notes = [], [f'늦은 완료 따라잡기 실패(다음 계산 때 다시): {type(e).__name__}: {e}']

    def one(day: str, reason: str, run_id: int | None) -> list[dict]:
        nonlocal notes
        out = [run(day, reason, run_id, drive, supa, sheets, a.workdir, extra_warnings=notes)]
        notes = []
        if a.replay_forward:
            out += replay_forward(day, reason, drive, supa, sheets, a.workdir)
        return out

    if not skip:
        results += one(a.day, a.reason, a.run_id)
    # Actions concurrency는 대기 실행을 1개만 두고 앞 대기 실행을 취소한다 — 그 run은 'queued'로 남으므로 여기서
    # id 순으로 다 집는다(리뷰 I1). 한 번 본 id는 다시 안 집는다(끝나지 않는 고리 방지).
    seen: set[int] = set()
    while q := [r for r in supa.queued_runs() if r['id'] not in seen]:
        for r in q:
            seen.add(r['id'])
            log.info('대기 run %s (%s %s) 계산', r['id'], r['day'], r['reason'])
            results += one(r['day'], r['reason'], r['id'])
    _flush(supa)  # 계산이 다 끝난 뒤 — 최대 webhook.BUDGET_S초, 던지지 않는다
    for w in notes:  # 붙일 실행이 없었다(--if-not-done 건너뜀, 대기 run 없음)
        log.warning('%s', w)
    for r in results:
        print(json.dumps({k: r[k] for k in ('run_id', 'day', 'status', 'warnings', 'error')}, ensure_ascii=False))
    return 0 if all(r['status'] in ('ok', 'skipped') for r in results) else 1


if __name__ == '__main__':
    sys.exit(main())
