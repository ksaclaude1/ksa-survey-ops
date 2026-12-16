"""하루 ETC 병합 러너 (30차, docs/etc-merge.md).

python -m ci.etc_merge [--day YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD] [--if-not-done] [--workdir DIR]
env: SUPABASE_URL, SUPABASE_SERVICE_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, ETC_DB_PASSWORD
     (범위 이어 보내기용, 선택) GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_REF_NAME

흐름(날짜마다): etc_merge_start(→ seq, '병합 중') → Drive ETC/{날짜}_ETC/{날짜}_*_etc.db 목록(없으면 '없음') → 기준 = ETC/ETC_병합/ 중
그 날보다 앞선 가장 최근 {d}_ETC/etc.db(누적) / 없으면 ETC_병합/기준/*.db(관리자가 처음 한 번 넣는 것) / 그것도 없으면 그날 첫 파일 →
전부 내려받아 etc_merge/(ETC_Toolkit v1.13.2 원본 그대로)로 병합 → 리포트·병합본을 ETC/ETC_병합/{날짜}_ETC/(etc.db·병합_리포트.txt)로
올림(그날 것만 교체) → etc_merge_finish('완료'). 실패면 '실패'(오류 글, 올린 것 없음). 성공하면 그 뒤 날짜의 병합본(있는 것만)도 차례로 다시 —
늦게 올린 ETC가 누적 사슬에서 빠지지 않게. 마지막에 아직 '대기'인 날(Actions concurrency가 취소한 요청)을 다 돈다.
32차 범위(--from/--to, 이전 ETC 들여오기): 범위 안 ETC 날짜 폴더 + 그 뒤의 기존 병합본 날짜를 오름차순으로 한 번씩(7일 상한 없음). 시간
예산(RANGE_BUDGET_S)을 넘기면 남은 날을 '대기'로 돌리고 남은 범위를 workflow_dispatch로 다시 보낸 뒤 깨끗이 끝낸다. 대기 목록도 같은 길.
ETC DB 비밀번호는 환경 변수로만 받아 PowerShell 인자로 넘기고, 로그·오류 글·DB에는 절대 넣지 않는다(redact).
"""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import importlib.util
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from . import road_control
from .supa import report as notify

log = logging.getLogger('ci.etc_merge')
PLACE = 'ETC 병합'

# Drive 레이아웃 — supabase/functions/upload-session/paths.ts etcDir·etcMergedDir·etcMergedDayDir와 같아야 한다(tests가 대조).
# 31차: 하루 = ETC_병합/{YYYYMMDD}_ETC/ 폴더 하나, 병합본 이름은 늘 etc.db.
ROOT = 'KSA_조사관리'
MERGED = 'ETC_병합'
BASE_DIR = '기준'
DAY_DIR_RE = re.compile(r'^(\d{8})_ETC$')
MERGED_NAME = 'etc.db'
REPORT_NAME = '병합_리포트.txt'
RIYADH = dt.timezone(dt.timedelta(hours=3))
SCRIPTS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'etc_merge')
STEP_TIMEOUT_S = 40 * 60  # 워크플로 timeout(60분) 안에서 단계 하나가 멈추면 끊는다
DOWNLOAD_WORKERS = 6  # 118차: Drive 내려받기 동시 개수(파일마다 따로 요청 — 공유 상태는 토큰 하나뿐)
# 32차 merge_range: 새 날짜를 시작하는 마감(파이썬 시작부터). 워크플로 60분 − 설치(≤10분) − 마지막 하루(약 3분, 넉넉히) 안에서.
RANGE_BUDGET_S = 35 * 60
BUDGET_ENV = 'ETC_RANGE_BUDGET_S'  # 리뷰 m2: 손으로 이어 보내기를 시험할 때 덮어쓴다(0~3600초, 0 = 하루씩)
WORKFLOW_FILE = 'etc-merge.yml'
ABORT_ERROR = 'runner_failed — Actions 로그 확인'
NO_PASSWORD = 'ETC_DB_PASSWORD 없음'
BAD_PASSWORD = 'ETC_DB_PASSWORD 형식 오류 — -로 시작하거나 큰따옴표(")를 담으면 안 됩니다'


def password_problem(pw: str | None) -> str | None:
    """powershell -File 인자로 넘길 수 없는 비밀번호(리뷰 m10) — '-'로 시작하면 매개변수 이름으로, '"'는 인자 경계로 읽혀 바인딩 오류가
    나고 그 문구에 비밀번호 일부가 찍힐 수 있다(가리기에도 안 걸림). 값은 어디에도 출력하지 않는다."""
    if not pw:
        return NO_PASSWORD
    if pw.startswith('-') or '"' in pw:
        return BAD_PASSWORD
    return None


class EtcMergeError(RuntimeError):
    pass


def redact(text: str, secret: str) -> str:
    return text.replace(secret, '***') if secret else text


@contextlib.contextmanager
def _stage(name: str):
    """118차: 단계별 걸린 시간을 INFO로(실패해도 거기까지 걸린 시간) — 다음 실행에서 시간이 어디로 가는지 보이게."""
    t = time.perf_counter()  # monotonic은 시간 예산(deadline) 전용 — 테스트가 바꿔 끼운다
    try:
        yield
    finally:
        log.info('[시간] %s %.1f초', name, time.perf_counter() - t)


def merged_dir() -> list[str]:
    return [ROOT, 'ETC', MERGED]


def merged_day_dir(dday: str) -> list[str]:
    return [*merged_dir(), f'{dday}_ETC']


def riyadh_today() -> str:
    return dt.datetime.now(RIYADH).date().isoformat()


def day_files(drive, dday: str) -> list[dict]:
    """그날 조사자 ETC(이름순 — 같은 시각 동점이면 뒤 파일이 이긴다, 툴과 같음). 내용 없는 자리표시는 뺀다."""
    folder = drive.find_path([ROOT, 'ETC', f'{dday}_ETC'])
    if not folder:
        return []
    return [f for name, f in sorted(drive.children(folder).items())
            if not f['folder'] and f.get('md5') and name.startswith(f'{dday}_') and name.lower().endswith('_etc.db')]


def merged_days(drive) -> dict[str, str]:
    """ETC_병합/ 의 날짜 폴더 {YYYYMMDD: 폴더 id} — 안에 etc.db가 있는지는 merged_file로(폴더마다 목록 한 번이라 필요한 날만)."""
    folder = drive.find_path(merged_dir())
    if not folder:
        return {}
    return {m.group(1): f['id'] for name, f in drive.children(folder).items()
            if f['folder'] and (m := DAY_DIR_RE.match(name))}


def merged_file(drive, folder_id: str) -> dict | None:
    f = drive.children(folder_id).get(MERGED_NAME)
    return f if f and not f['folder'] and f.get('md5') else None


def pick_base(drive, supa, dday: str, files: list[dict]) -> tuple[dict, list[dict]]:
    """(기준 파일, 병합할 파일들). 앞선 병합본 > 기준/ > 그날 첫 파일. 앞선 날 중 지금 '없음'인 날의 병합본은 건너뛴다 — 파일이 지워져 '없음'이
    된 날의 옛 병합본은 옛 사슬이라(그 날의 올바른 결과 = 그 전날 병합본). '실패'·'대기'인 날은 그대로 쓴다(재리뷰 n1)."""
    merged = merged_days(drive)
    for d in sorted((d for d in merged if d < dday), reverse=True):
        f = merged_file(drive, merged[d])
        if f and supa.rpc('etc_merge_day_status', {'p_day': _iso(d)}) != '없음':
            return f, files
    base_folder = drive.find_path([*merged_dir(), BASE_DIR])
    if base_folder:
        dbs = [f for name, f in sorted(drive.children(base_folder).items())
               if not f['folder'] and f.get('md5') and name.lower().endswith('.db')]
        if dbs:
            return dbs[0], files
    return files[0], files[1:]


def merge_day(day: str, drive, supa, runner, workdir: str, password: str) -> dict:
    """하루 병합. {'day', 'status'(완료|실패|없음|밀림), 'files', 'error'}. '밀림' = 도는 사이 새 요청이 와서 기록 안 함(대기로 다시 돈다)."""
    dday = day.replace('-', '')
    seq = supa.rpc('etc_merge_start', {'p_day': day})
    tmp = None

    def finish(status: str, files: int | None = None, size: int | None = None, name: str | None = None,
               error: str | None = None) -> dict:
        ok = supa.rpc('etc_merge_finish', {'p_day': day, 'p_seq': seq, 'p_status': status, 'p_files': files,
                                           'p_size': size, 'p_file_name': name, 'p_error': error})
        return {'day': day, 'status': status if ok else '밀림', 'files': files, 'error': error}

    try:
        files = day_files(drive, dday)
        if not files:
            log.info('%s: 그날 ETC 없음', day)
            return finish('없음', files=0)
        base, imports = pick_base(drive, supa, dday, files)
        log.info('%s: 기준 %s + %d개', day, base['name'], len(imports))
        os.makedirs(workdir, exist_ok=True)
        tmp = tempfile.mkdtemp(prefix='etc_', dir=workdir)
        src, out = os.path.join(tmp, 'in'), os.path.join(tmp, 'out')
        os.makedirs(os.path.join(src, 'base'))
        os.makedirs(out)
        base_path = os.path.join(src, 'base', base['name'])  # 기준이 그날 첫 파일이어도 이름이 겹치지 않게 따로
        import_paths = [os.path.join(src, f['name']) for f in imports]
        jobs = [(base, base_path), *zip(imports, import_paths)]
        # 118차: 동시에 내려받기(예전엔 한 개씩). 하나라도 실패하면 map이 그 예외를 그대로 던진다(전과 같이 그날 '실패').
        with _stage(f'{day} 내려받기 {len(jobs)}개'), ThreadPoolExecutor(min(len(jobs), DOWNLOAD_WORKERS)) as ex:
            list(ex.map(lambda j: drive.download(*j), jobs))
        out_db, report = os.path.join(out, MERGED_NAME), os.path.join(out, REPORT_NAME)
        runner(base_path, import_paths, out_db, report, password, lambda s: log.info('%s', redact(s, password)))
        if not os.path.isfile(out_db) or os.path.getsize(out_db) == 0:
            raise EtcMergeError('병합 결과 파일이 없습니다')
        with _stage(f'{day} 올리기'):
            folder = drive.ensure_path(merged_day_dir(dday))  # 앱(러너)이 만든 폴더 — drive.file로 Edge가 본다
            if os.path.isfile(report):  # 리포트 먼저 — 병합본 교체가 마지막(그 전에 실패하면 이전 병합본 그대로)
                drive.upload(folder, REPORT_NAME, report)
            drive.upload(folder, MERGED_NAME, out_db)
        with _stage(f'{day} 공사정보'):
            publish_road_control(drive, dday, out_db, password, tmp)
        return finish('완료', files=len(files), size=os.path.getsize(out_db), name=MERGED_NAME)
    except Exception as e:  # 실패 = 기록하고 다음 날짜로(러너 전체는 계속)
        msg = redact(f'{type(e).__name__}: {e}', password)[:500]
        log.error('%s: 병합 실패 — %s', day, msg)
        notify(supa, PLACE, f'{day} ETC 병합 실패 — 업로더에서 ETC 다시 병합 요청(또는 웹 [다시 병합])을 눌러 주세요', msg)
        return finish('실패', error=msg)
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)


def _iso(d: str) -> str:
    return f'{d[:4]}-{d[4:6]}-{d[6:]}'


# ---- 90차 공사정보(네이버 납품 GeoJSON) — 병합본의 FW_ETCINFO → ETC/공사정보/N1_road_control_v{날짜}_all.geojson(96차: 그날 새 건만) ----

def road_control_dir() -> list[str]:
    return [ROOT, 'ETC', road_control.ROAD_DIR]


def read_etcinfo(db: str, password: str, tmp: str) -> list[dict]:
    """병합본의 FW_ETCINFO 행(툴킷 export_db.ps1 덤프 — Access ODBC, Windows 러너). 테스트가 바꿔 끼운다."""
    out = os.path.join(tmp, 'road_dump')
    _run(_ps('export_db.ps1', ['-DbPath', db, '-Password', password, '-OutDir', out]), '공사정보 추출', password,
         lambda s: None)
    with open(os.path.join(out, 'FW_ETCINFO.json'), encoding='utf-8-sig') as f:
        text = f.read()
    rows = json.loads(text) if text.strip() else []
    return [rows] if isinstance(rows, dict) else (rows or [])


def publish_road_control(drive, dday: str, db: str, password: str, tmp: str) -> None:
    """91·92차 누적본을 그날 병합본으로 고치고(road_control.append — 새 건 붙이기, D·같은 번호·같은 좌표면 빼기) 96차부터는
    그날 새로 들어간 건만 납품 파일 N1_road_control_v{그날}_all.geojson + 같은 이름 .zip(json + SHP, 화면 [공사정보 내려받기])으로.
    누적본(road_control_master.geojson)과 번호 장부는 안에서만 쓴다. 96차: D(삭제) 행은 공사정보에 반영하지 않는다(사장님 11-12).
    실패해도 병합은 '완료' 그대로(경고 로그만)."""
    import zipfile
    try:
        folder = drive.ensure_path(road_control_dir())
        kids = drive.children(folder)
        src = road_control.master_source([n for n, f in kids.items() if not f['folder']])
        ids_f = kids.get(road_control.IDS_NAME)
        feats = json.loads(drive.get_text(kids[src]))['features'] if src else []
        ledger = json.loads(drive.get_text(ids_f)) if ids_f and not ids_f['folder'] else {}
        if any('|' in k for k in ledger):  # 90차 장부(RUNTIME_ID|OBJECTID) → OBJECTID
            ledger = {k.split('|')[-1]: v for k, v in ledger.items()}
        added, warns = road_control.append(feats, ledger, read_etcinfo(db, password, tmp), day=dday)
        for w in warns[:50]:
            (log.warning if '확인 필요' in w else log.info)('%s 공사정보: %s', dday, w)
        out = os.path.join(tmp, 'road')
        os.makedirs(out, exist_ok=True)

        def save_ledger():
            idp = os.path.join(out, road_control.IDS_NAME)
            with open(idp, 'w', encoding='utf-8') as f:
                json.dump(ledger, f, ensure_ascii=False)
            drive.upload(folder, road_control.IDS_NAME, idp)

        # 장부·누적본 먼저 — 나간 번호는 장부에 꼭 있게. 새 건은 pub False로 적혀 있어, 아래 올리기가 실패하면 다음 실행이 그날을 다시 올린다.
        save_ledger()
        mp = os.path.join(out, road_control.MASTER_NAME)
        with open(mp, 'w', encoding='utf-8') as f:
            json.dump({'type': 'FeatureCollection', 'features': feats}, f, ensure_ascii=False)
        drive.upload(folder, road_control.MASTER_NAME, mp)
        days = sorted({dday, *road_control.pending_days(ledger)})
        counts = {}
        for d in days:
            name = road_control.file_name(d)
            old_f = kids.get(name) or kids.get(road_control.old_file_name(d))
            old = json.loads(drive.get_text(old_f))['features'] if old_f and not old_f['folder'] else []
            feats_d = road_control.day_file(old, feats, ledger, d)
            sub = os.path.join(out, d)
            os.makedirs(sub, exist_ok=True)
            paths = road_control.write_bundle(feats_d, ledger, sub, name)
            zpath = os.path.join(sub, name[:-len('.geojson')] + road_control.ZIP_SUFFIX)
            # 143차(사용자 「공사정보 내려 받을 때는 shp은 폴더 만들어서 따로 넣어줘」): SHP 다섯 파일은 {이름}_SHP/ 폴더에.
            # 160차(사용자 11-27 「geojson 파일도 폴더 만들어서」): geojson은 {이름}/ 폴더에(예전 로컬 N1_Road_control\{이름}\{이름}.geojson 모양)
            stem = name[:-len('.geojson')]
            with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED) as z:
                for p in paths:
                    base = os.path.basename(p)
                    z.write(p, f'{stem}/{base}' if base.endswith('.geojson') else f'{stem}_SHP/{base}')
            drive.upload(folder, name, paths[0])
            drive.upload(folder, os.path.basename(zpath), zpath)
            counts[d] = len(feats_d)
        road_control.mark_published(ledger, days)
        save_ledger()
        log.info('%s 공사정보 그날 납품 %d건(이번에 새로 %d건), 누적 %d건%s', dday, counts[dday], len(added),
                 len(feats), ''.join(f' · {d} 다시 올림 {n}건' for d, n in counts.items() if d != dday))
    except Exception as e:
        log.warning('%s 공사정보 실패 — %s', dday, redact(f'{type(e).__name__}: {e}', password)[:300])


def mark_failed(day: str, supa, error: str) -> dict:
    seq = supa.rpc('etc_merge_start', {'p_day': day})
    supa.rpc('etc_merge_finish', {'p_day': day, 'p_seq': seq, 'p_status': '실패', 'p_files': None, 'p_size': None,
                                  'p_file_name': None, 'p_error': error})
    return {'day': day, 'status': '실패', 'files': None, 'error': error}


def merge_forward(day: str, drive, supa, runner, workdir: str, password: str,
                  deadline: float | None = None) -> tuple[list[dict], list[str]]:
    """(결과, 남은 날). 그날 병합 + 성공하면 그 뒤 날짜의 병합본(있는 것만, 오늘까지)을 차례로 다시(누적 사슬, merge_range와 같은 길 —
    뒤 날짜가 '없음'이어도 계속). 32차 리뷰 I1: 7일 상한 없음 — 앞 날 [다시 병합] 한 번으로 사슬 전체를 다시(시간 상자 + 이어 보내기).
    그날이 완료가 아니면 뒤 날짜는 건드리지 않는다."""
    first = merge_day(day, drive, supa, runner, workdir, password)
    if first['status'] != '완료':
        return [first], []
    r, left = merge_range([day], drive, supa, runner, workdir, password, deadline, skip=day)
    return [first, *r], left


# ---- 32차 범위 병합(이전 ETC 들여오기·대기 목록) ----

def range_days(drive, frm: str, to: str) -> list[str]:
    """ETC/ 밑 {YYYYMMDD}_ETC 폴더 중 [frm, to] 안의 날('YYYY-MM-DD', 오름차순). 앱이 만든 폴더만 보인다(drive.file)."""
    folder = drive.find_path([ROOT, 'ETC'])
    if not folder:
        return []
    lo, hi = frm.replace('-', ''), to.replace('-', '')
    return sorted(_iso(m.group(1)) for name, f in drive.children(folder).items()
                  if f['folder'] and (m := DAY_DIR_RE.match(name)) and lo <= m.group(1) <= hi)


def range_budget() -> int:
    v = os.environ.get(BUDGET_ENV, '')
    return int(v) if v.isdigit() and int(v) <= 3600 else RANGE_BUDGET_S


def merge_range(days: list[str], drive, supa, runner, workdir: str, password: str,
                deadline: float | None = None, skip: str | None = None) -> tuple[list[dict], list[str]]:
    """(결과, 남은 날). days + 가장 이른 날 뒤의 기존 병합본 날짜(오늘까지)를 오름차순으로 한 번씩 — 누적 사슬이라 앞 날이 바뀌면 뒤가
    다 다시(상한 없음). 하루 '실패'면 그 뒤는 낡은 기준 위라 돌지 않고 '실패'(앞 날짜 실패)로 남긴다. deadline(monotonic)을
    넘기면 새 날을 시작하지 않고 남은 날을 돌려준다(첫 날은 늘 — 한 번에 적어도 하루는 나아가게)."""
    if not days:
        return [], []
    first, today = min(days).replace('-', ''), riyadh_today().replace('-', '')
    merged = merged_days(drive)
    later = {d for d in merged if first < d <= today and merged_file(drive, merged[d])}
    targets = sorted(({d.replace('-', '') for d in days} | later) - {(skip or '').replace('-', '')})
    out: list[dict] = []
    for i, d in enumerate(targets):
        if (i or skip) and deadline is not None and time.monotonic() >= deadline:  # skip = 그날은 이미 돌았다(merge_forward)
            return out, [_iso(x) for x in targets[i:]]
        r = merge_day(_iso(d), drive, supa, runner, workdir, password)
        out.append(r)
        if r['status'] == '실패':
            for x in targets[i + 1:]:
                out.append(mark_failed(_iso(x), supa, f'앞 날짜({_iso(d)}) 병합이 실패해 이 날은 다시 만들지 않았습니다 — '
                                                     f'{_iso(d)}를 고친 뒤 그 날짜로 [다시 병합]하세요'))
            break
    return out, []


def dispatch_continue(frm: str, to: str) -> bool:
    """남은 범위를 workflow_dispatch로 다시(GITHUB_TOKEN = 워크플로 토큰, actions: write — 이 토큰이 만든 workflow_dispatch는 새 실행을
    만든다). 실패해도 던지지 않는다 — 남은 날은 이미 '대기'라 다음 실행(cron 사전 검사·다른 dispatch)이 대기 목록으로 집는다."""
    env = os.environ
    token, repo = env.get('GITHUB_TOKEN'), env.get('GITHUB_REPOSITORY', '')
    if not token or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repo):
        log.warning('이어 보내기 설정 없음 — 남은 날은 대기로 둡니다')
        return False
    inputs = {'from': frm, 'to': to}
    if os.environ.get(BUDGET_ENV, '') and range_budget() != RANGE_BUDGET_S:  # 리뷰 m2: 손 시험 예산을 이어 실행에도
        inputs['budget_s'] = str(range_budget())
    body = json.dumps({'ref': env.get('GITHUB_REF_NAME') or 'main', 'inputs': inputs}).encode()
    req = urllib.request.Request(
        f'https://api.github.com/repos/{repo}/actions/workflows/{WORKFLOW_FILE}/dispatches', data=body, method='POST',
        headers={'Authorization': f'Bearer {token}', 'Accept': 'application/vnd.github+json',
                 'Content-Type': 'application/json', 'User-Agent': 'ksa-survey-ops'})
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            ok = res.status == 204
    except Exception as e:  # 토큰·URL은 찍지 않는다
        log.warning('이어 보내기 실패 (%s) — 남은 날은 대기로 둡니다', type(e).__name__)
        return False
    log.info('남은 범위 %s ~ %s 이어 보냄', frm, to)
    return ok


def requeue(left: list[str], supa, cont) -> list[dict]:
    """시간 예산을 넘겨 못 돈 날 → '대기'(새 seq, 화면에 병합 대기) + 남은 범위 이어 보내기."""
    for d in left:
        supa.rpc('etc_merge_queue', {'p_day': d, 'p_force': True})
    cont(left[0], left[-1])
    return [{'day': d, 'status': '대기', 'files': None, 'error': None} for d in left]


# ---- 진짜 병합(Windows) — ETC_Toolkit GUI의 [병합 실행]과 같은 단계: 복사·DNG_TYP 넓히기 → 추출(동시) → merge_core(이 프로세스) → 반영·비우기·압축 ----

def _ps(script: str, args: list[str]) -> list[str]:
    return ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', os.path.join(SCRIPTS, script), *args]


def _decode(b: bytes) -> str:
    """merge_tool._decode_output과 같음: UTF-8, 안 되면 CP949(powershell.exe 자체 오류는 콘솔 코드페이지)."""
    for enc in ('utf-8', 'cp949'):
        try:
            return b.decode(enc)
        except UnicodeDecodeError:
            pass
    return b.decode('utf-8', 'replace')


def _run(cmd: list[str], what: str, password: str, echo) -> str:
    """118차: 줄이 나오는 대로 echo(예전엔 끝날 때 한꺼번에 — Actions 로그 시각이 다 같았다). stderr는 stdout에 섞는다."""
    # 리뷰 m1: 이어 보내기용 GITHUB_TOKEN(actions: write)은 툴킷 PowerShell에 안 넘긴다
    env = {k: v for k, v in os.environ.items() if k != 'GITHUB_TOKEN'}
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    timed_out = threading.Event()

    def kill():
        timed_out.set()
        p.kill()
    timer = threading.Timer(STEP_TIMEOUT_S, kill)
    timer.start()
    lines = []
    try:
        for raw in p.stdout:
            line = redact(_decode(raw), password).rstrip('\r\n')
            lines.append(line)
            echo(line)
        rc = p.wait()
    finally:
        timer.cancel()
        p.stdout.close()
    if timed_out.is_set():
        raise EtcMergeError(f'{what} 시간 초과')
    text = '\n'.join(lines)
    if rc != 0:
        tail = ' | '.join(line.strip() for line in lines if line.strip())[-300:]
        raise EtcMergeError(f'{what} 실패 (exit {rc}): {tail}')
    return text


def _merge_core():
    spec = importlib.util.spec_from_file_location('etc_merge_core', os.path.join(SCRIPTS, 'merge_core.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _export(db: str, out_dir: str, source: str, password: str, echo) -> str:
    """export_db.ps1 하나(자기 powershell.exe 프로세스 — ACE/ODBC를 프로세스끼리 나눠 쓰지 않는다) + SOURCE.txt(UTF-8, BOM 없음)."""
    echo(f'-- Exporting {db}')
    _run(_ps('export_db.ps1', ['-DbPath', db, '-Password', password, '-OutDir', out_dir]), f'추출({source})', password, echo)
    with open(os.path.join(out_dir, 'SOURCE.txt'), 'w', encoding='utf-8', newline='') as f:
        f.write(source)
    return out_dir


def export_all(jobs: list[tuple[str, str, str]], password: str, echo) -> list[str]:
    """118차: (DB, 덤프 폴더, 원래 이름)들을 동시에 추출. 결과 순서 = jobs 순서(src_0_base, src_1_import …). 하나라도 실패하면
    다 끝난 뒤 앞쪽 실패를 그대로 던진다(전처럼 그날 '실패'). 스레드는 PowerShell 프로세스를 기다리기만 한다 — 일은 프로세스마다."""
    with ThreadPoolExecutor(max(1, min(len(jobs), os.cpu_count() or 1))) as ex:
        futs = [ex.submit(_export, *j, password, echo) for j in jobs]
    return [f.result() for f in futs]


def run_toolkit(base: str, imports: list[str], out_db: str, report: str, password: str, echo) -> None:
    """ETC_Toolkit GUI [병합 실행]과 같은 단계·스위치(압축 켬, DNG_TYP 채우기 끔, 호환 모드 끔, 좌표 반경 0, 삭제 우선 끔).
    118차: run_merge_pipeline.ps1 -ExportOnly(0~3단계)·finish_merge.ps1(5~7단계)이 하던 일을 여기서 같은 하위 스크립트로 직접 —
    3단계 추출을 DB마다 동시에 돌리고 단계별 시간을 찍으려고. 툴킷 스크립트 자체는 그대로(바이트 동일 사본).
    결과 파일은 늘 새 임시 폴더라 -NoBackup과 같다(백업할 것 없음)."""
    shutil.copyfile(base, out_db)  # 0. 기준 → 결과
    _run(_ps('alter_dng_typ.ps1', ['-DbPath', out_db, '-Password', password]), 'DNG_TYP 넓히기', password, echo)  # 1
    workdir = tempfile.mkdtemp(prefix='etc_merge_')
    try:
        jobs = [(out_db, os.path.join(workdir, 'src_0_base'), os.path.basename(base))]  # 2. 넓힌 결과 DB를 기준으로
        jobs += [(p, os.path.join(workdir, f'src_{i}_import'), os.path.basename(p)) for i, p in enumerate(imports, 1)]  # 3
        with _stage(f'추출 {len(jobs)}개'):
            srcs = export_all(jobs, password, echo)
        sql = os.path.join(workdir, 'merge.sql')
        with _stage('병합 SQL 만들기'):
            _merge_core().run(srcs, sql, report, dup_radius=0, fill_dngtyp=False, loose_match=False, echo=echo)
        with _stage('병합 SQL 실행'):
            _run(_ps('execute_sql_script.ps1', ['-DbPath', out_db, '-Password', password, '-SqlPath', sql]), '반영', password, echo)
        _run(_ps('clear_dng_typ.ps1', ['-DbPath', out_db, '-Password', password]), 'DNG_TYP 비우기', password, echo)
        with _stage('압축'):
            _run(_ps('compact_db.ps1', ['-DbPath', out_db, '-Password', password]), '압축', password, echo)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)  # JSON 덤프(예전 finish_merge가 지우던 것)


def _day(s: str) -> str:
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', s):
        raise argparse.ArgumentTypeError('YYYY-MM-DD')
    dt.date.fromisoformat(s)
    return s


def _yesterday(day: str) -> str:
    return (dt.date.fromisoformat(day) - dt.timedelta(days=1)).isoformat()


def cron_days(day: str, supa) -> list[str]:
    """cron이 볼 날(리뷰 m3): 어제(아직 한 번도 안 돌았거나 대기면 — dispatch·cron을 둘 다 놓친 날) + 오늘(완료·없음이 아니면)."""
    out = []
    y = _yesterday(day)
    if supa.rpc('etc_merge_day_status', {'p_day': y}) in (None, '대기'):
        out.append(y)
    if supa.rpc('etc_merge_day_status', {'p_day': day}) not in ('완료', '없음'):
        out.append(day)
    return out


def check(day: str, drive, supa, workdir: str) -> bool:
    """ubuntu 사전 검사(리뷰 m1): Windows 러너가 필요한가. 파일이 없는 날은 여기서 바로 '없음'으로 적는다(병합기 안 부름)."""
    need = bool(supa.rpc('etc_merge_pending', {}))
    for d in cron_days(day, supa):
        if day_files(drive, d.replace('-', '')):
            need = True
        else:
            merge_day(d, drive, supa, None, workdir, '')
    return need


def run_all(day: str, if_not_done: bool, drive, supa, runner, workdir: str, password: str,
            span: tuple[str, str] | None = None, deadline: float | None = None, cont=None) -> list[dict]:
    cont = cont or dispatch_continue
    results: list[dict] = []
    if span:  # 32차 범위(들여오기)
        r, left = merge_range(range_days(drive, *span), drive, supa, runner, workdir, password, deadline)
        results += r
        if left:
            return results + requeue(left, supa, cont)
    else:
        days = cron_days(day, supa) if if_not_done else [day]
        if not days:
            log.info('%s: 이미 끝남 — 건너뜀', day)
        for d in days:
            if any(r['day'] == d and r['status'] == '완료' for r in results):  # 어제 재생이 이미 다시 만듦(재리뷰 n3)
                continue
            r, left = merge_forward(d, drive, supa, runner, workdir, password, deadline)
            results += r
            if left:
                return results + requeue(left, supa, cont)
    # 대기 목록(취소된 요청·시간을 넘겨 남은 범위)은 범위 한 번으로 — 날마다 merge_forward면 뒤 날짜를 여러 번 다시 만든다(32차).
    seen: set[str] = set()
    while q := [d for d in (supa.rpc('etc_merge_pending', {}) or []) if d not in seen]:
        seen.update(q)
        log.info('대기 %s 병합', ', '.join(q))
        r, left = merge_range(q, drive, supa, runner, workdir, password, deadline)
        results += r
        if left:
            return results + requeue(left, supa, cont)
    return results


def make_supa(url: str, key: str):  # 테스트가 바꿔 끼운다
    from .supa import Supa
    return Supa(url, key)


def make_drive(cid: str, secret: str, refresh: str):
    from .google import Drive, Google
    return Drive(Google(cid, secret, refresh))


def main(argv: list[str] | None = None) -> int:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
    ap = argparse.ArgumentParser(prog='python -m ci.etc_merge')
    ap.add_argument('--day', type=_day, help='비우면 오늘(리야드)')
    ap.add_argument('--from', dest='frm', type=_day, help='32차 범위 병합 시작(--to와 같이)')
    ap.add_argument('--to', type=_day, help='32차 범위 병합 끝(이 날 뒤의 기존 병합본도 다시)')
    ap.add_argument('--if-not-done', action='store_true', help="그날 이미 '완료'·'없음'이면 건너뜀(cron)")
    ap.add_argument('--workdir', default='.cache/etc')
    ap.add_argument('--check', action='store_true', help='ubuntu 사전 검사 — Windows 병합이 필요하면 GITHUB_OUTPUT에 need=true')
    ap.add_argument('--abort', action='store_true', help="워크플로 실패·취소 뒤: '병합 중'(과 --day가 대기면 그 날)을 실패로")
    ap.add_argument('--pending', action='store_true', help="--abort와 같이: '대기'인 날도 전부 실패로(32차 범위 실행이 병합 전에 끝남)")
    a = ap.parse_args(argv)
    if (a.frm is None) != (a.to is None) or (a.frm and (a.frm > a.to or a.day or a.if_not_done or a.check or a.abort)):
        ap.error('--from·--to는 같이, from ≤ to, --day·--if-not-done·--check·--abort와 섞지 않음')
    started = time.monotonic()
    env = os.environ
    supa_miss = [k for k in ('SUPABASE_URL', 'SUPABASE_SERVICE_KEY') if not env.get(k)]
    if supa_miss:
        print('환경 변수 없음: ' + ', '.join(supa_miss), file=sys.stderr)  # 이름만, 값은 출력하지 않는다
        return 2
    supa = make_supa(env['SUPABASE_URL'], env['SUPABASE_SERVICE_KEY'])
    if a.abort:
        n = supa.rpc('etc_merge_abort', {'p_day': a.day, 'p_error': ABORT_ERROR, 'p_pending': a.pending})
        print(json.dumps({'aborted': n}, ensure_ascii=False))
        if n:  # 12-17 점검: '병합 중'·'대기'를 실패로 닫았다 = 러너가 중간에 끝남
            notify(supa, PLACE, 'ETC 병합 러너가 중간에 끝났습니다 — 업로더에서 ETC 다시 병합 요청(또는 웹 [다시 병합])을 눌러 주세요',
                   f'{n}건 실패로 닫음 (Actions 로그 확인)')
        return 0
    day = a.day or riyadh_today()
    miss = [k for k in ('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN') if not env.get(k)]
    problem = None if a.check else password_problem(env.get('ETC_DB_PASSWORD'))
    if problem:  # 화면에 '실패'로 보이게 — 그날 + 대기 전부(리뷰 I2·m10). 값은 안 찍는다.
        supa.rpc('etc_merge_abort', {'p_day': day, 'p_error': problem, 'p_pending': True})
        notify(supa, PLACE, 'ETC 병합 설정 오류 — GitHub 비밀값 ETC_DB_PASSWORD를 확인해 주세요', problem)
    if miss or problem:
        print('환경 변수 없음·잘못됨: ' + ', '.join(miss + (['ETC_DB_PASSWORD'] if problem else [])), file=sys.stderr)
        return 2
    drive = make_drive(env['GOOGLE_CLIENT_ID'], env['GOOGLE_CLIENT_SECRET'], env['GOOGLE_REFRESH_TOKEN'])
    if a.check:
        run = 'true' if check(day, drive, supa, a.workdir) else 'false'
        print(f'need={run}')
        if env.get('GITHUB_OUTPUT'):
            with open(env['GITHUB_OUTPUT'], 'a', encoding='utf-8') as f:
                f.write(f'need={run}\n')
        return 0
    span = (a.frm, a.to) if a.frm else None
    results = run_all(day, a.if_not_done, drive, supa, run_toolkit, a.workdir, env['ETC_DB_PASSWORD'],
                      span=span, deadline=started + range_budget())
    for r in results:
        print(json.dumps(r, ensure_ascii=False))
    return 0 if all(r['status'] in ('완료', '없음', '밀림', '대기') for r in results) else 1


if __name__ == '__main__':
    sys.exit(main())
