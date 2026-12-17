"""웹 화면 뒤의 컨트롤러: 예전 tk 화면(MainWindow)이 하던 판단을 화면 없이 한다(문구는 전부 messages.py).
HTTP 서버는 요청마다 스레드를 따로 돌리므로 모든 상태는 self._mu 안에서만 읽고 바꾼다. 업로드는 백그라운드 스레드
하나에서 runner.perform으로 돌고, 돌고 있는 동안(busy) 또 부르면 Busy다.
busy인 동안엔 디스크(job.json·잠금)를 다시 읽지 않는다: 같은 프로세스에서 job_lock을 또 열면 '다른 곳이 쥠'으로
보이고, Windows에선 job.json을 연 순간 run_job의 저장(os.replace)이 거부된다. 진행은 스레드가 넘겨 준 Job 객체
(run_job이 entry.done을 제자리에서 바꾼다)로 센다."""
from __future__ import annotations

import dataclasses
import datetime
import errno
import logging
import os
import re
import shutil
import socket
import sys
import threading
import time
from collections import Counter
from contextlib import ExitStack
from typing import Callable

from uploader.broker import Broker
from uploader.collect import collect, missing_kinds, rst_bids
from uploader.config import load, save
from uploader.discover import find_link_dat, find_romio, romio_running
from uploader.download import DEFAULT_ROOT, download_day, drive_fetch
from uploader.errors import BrokerError, UserError, os_cause
from uploader.history import last_done
from uploader.job import Job
from uploader.logsetup import LOGGER_NAME
from uploader.messages import AUTO_DL_DONE, CLOSE_DAY_WAIT, RESUME_CRASHED, VIDEO_NO_LAUNCHER
from uploader.messages import DASHBOARD_URL, IWIZARD_DONE, NOTICE_NEW
from uploader.messages import ETC_GET_BUSY, ETC_GET_DONE, ETC_GET_FAILED, ETC_GET_LOCKED, ETC_GET_NONE, NO_ROMIO_FOR_GET
from uploader.messages import ETC_AUTO_HELD, ETC_BACKUP_FAILED
from uploader.messages import BACKUP_EXISTS, BACKUP_FAILED, BACKUP_MADE, BACKUP_NO_NAME, BACKUP_ROOT_BAD
from uploader.messages import N1_BUSY, N1_DONE, N1_FAILED, N1_FAILED_PARTIAL, N1_NO_FILE, N1_NO_GEOJSON, N1_NO_PAR, N1_RUN
from uploader.messages import (CI_GET_BUSY, CI_GET_DONE, CI_GET_FAILED, CI_GET_LOCKED, CI_GET_NONE, CI_NOT_YET, CI_OLD_REMOVED,
                               CI_OLD_STUCK)
from uploader import control_info
from uploader.messages import ACCOUNT_LOCKED, ACCOUNT_UNKNOWN, BD_NO_MATCH, BD_NO_RST, MARKED_NONE, UNSKIP_FAILED, UNSKIP_OFFLINE
from uploader.messages import VDB_DAY_BAD, VDB_DAYS_BACK, VDB_LABEL_BAD
from uploader.messages import LINK_REQUIRED, PAST_SENT, PAST_SENT_OLD, PICK_DAY_BAD, PICK_DAY_DAYS, RECOMPUTE_DAYS, UPDATE_AVAILABLE, UPDATE_FAILED, UPDATE_REQUIRED_DETAIL, UPDATING
from uploader.messages import (ALREADY_UPLOADING, AUTH_DETAIL, DRIVE_ONLY, EDIT, EDIT_NONE_HAS_FILES, DOWNLOAD_ADMIN_ONLY, DOWNLOAD_FAILED, DOWNLOAD_ROOT_BAD, DOWNLOAD_STOPPED,
                               DOWNLOAD_SHP_INCOMPLETE, DOWNLOAD_SHP_NONE,
                               DROPPED_FILES, KIND_LABELS, PAGE_TEXT, RETRY_LATER, ROMIO_NOT_FOUND, RST_NOT_FOUND,
                               JUST_TRIED, RETRYING, SETUP_OFFLINE, STILL_WAITING, WAIT_DOWNLOAD, count_label, day_label, download_result_title, download_summary, failed_aside_line, failed_view, missing_line,
                               not_on_drive_line, past_day_label, progress_label, result_view, status_view)
from uploader.paths import EXPLORER_BASE, RST_DIR
from uploader.resume import job_lock
from uploader.rules import KIND_ORDER, load_rules
from uploader.runner import RETRY_SECONDS, Action, perform, plan_action, stale_failure
from uploader.stage import stage
from uploader import video
from uploader import video_db
from uploader.messages import VDB_AUTH, VDB_BLOCKED, VDB_BUSY, VDB_DONE, VDB_FAIL, VDB_NOFILE, VDB_OFFLINE, VDB_RUN, VDB_WAIT
from uploader.startup import register_startup
from uploader.store import clear_job, failed_aside_days, load_job, save_job
from uploader.update import DOWNLOAD_PAGE

_UNFINISHED = ('pending', *RETRY_SECONDS)
# [지금 다시 시도] 쿨다운(초). 누를 때마다 주소를 받으면(issued) 하루 발급 상한(429)에 걸려 실패로 굳으니 연타는 막되,
# 인터넷·서버 대기는 자동(60초)보다 빨리 누를 수 있게 30초. quota는 관리자가 정리해야 풀리니 자동과 같은 600초.
MANUAL_COOLDOWN = {'offline': 30, 'server_wait': 30, 'quota': 600}
# 48차: 서버의 그날 제출 상태(day_state)를 다시 묻는 간격(초). 홈페이지에서 '오늘 조사 없음'을 누르면 이 안에 창이 [조사DB 수정]으로 바뀐다.
DAY_STATE_TTL = 60
DAY_STATE_ASK_TIMEOUT = 5  # 리뷰 M8: 버튼을 누른 뒤 서버에 바로 물을 때(초) — 서버가 마지막에 막으니 짧아도 안전은 같다

# 113차 "오늘 계산 결과": 업로드가 끝나면 30초마다 my_day_result를 묻고, 올린 뒤 끝난 계산(covers_upload)이 보이거나 15분이
# 지나면 멈춘다. 사용자 「supabase 할당량 최대한 쓰지 마」 — 업로드 하나에 많아야 30번(버튼은 바로 한 번 + 30번), 올리는 중엔 안 묻는다.
RESULT_POLL_SECONDS = 30
RESULT_POLL_LIMIT = 15 * 60
# 128차 관리자 PC 자동 받기: 받는 폴더가 있으면 5분마다 오늘 ETC 병합 상태를 묻는다(하루 많아야 288번, RPC 하나씩).
AUTO_DL_SECONDS = 5 * 60
# 136차 [ETC 내려받기]: 오늘부터 하루씩 거슬러 이만큼 날 안에서 가장 최근 병합본(아침엔 보통 어제 것)
ETC_GET_DAYS = 7
# 180차 아침 자동 받기(morning_tick): 6시부터 12시 전까지, 못 받았으면 30분마다 다시
MORNING_HOUR, MORNING_UNTIL, MORNING_RETRY = 6, 12, 30 * 60
# 12-09(v48 자동 받기가 12-08 다섯 명의 안 올린 입력을 덮어씀): 덮어쓰기 전 DB\etc_백업\에 남기는 개수
ETC_BACKUP_DIR, ETC_BACKUP_KEEP = 'etc_백업', 20


def _etc_fp(romio: str | None) -> str | None:
    """ROMIO\\DB\\etc.db 지문 '크기:mtime_ns' — 없으면 None."""
    try:
        st = os.stat(os.path.join(romio or '', 'DB', 'etc.db'))
    except OSError:
        return None
    return f'{st.st_size}:{st.st_mtime_ns}'


def _backup_etc(full: str, now: datetime.datetime | None = None) -> None:
    """덮어쓰기 전에 etc.db를 DB\\etc_백업\\etc_YYYYMMDD_HHMMSS.db로 복사, 오래된 것부터 ETC_BACKUP_KEEP개만 남긴다. 실패면 OSError."""
    if not os.path.isfile(full):
        return
    d = os.path.join(os.path.dirname(full), ETC_BACKUP_DIR)
    os.makedirs(d, exist_ok=True)
    shutil.copy2(full, os.path.join(d, f"etc_{(now or datetime.datetime.now()).strftime('%Y%m%d_%H%M%S')}.db"))
    old = sorted(n for n in os.listdir(d) if n.startswith('etc_') and n.endswith('.db'))
    for n in old[:-ETC_BACKUP_KEEP]:
        try:
            os.remove(os.path.join(d, n))
        except OSError:
            pass


def _ci_latest(st) -> tuple[int, str, int] | None:
    """176차 control_info_mine 응답 → (city_id, 가장 최근 파일 있는 날 'YYYY-MM-DD', 크기) | None(받을 것 없음·모양이 다름)."""
    if not isinstance(st, dict) or not isinstance(st.get('city_id'), int) or not isinstance(st.get('days'), list) or not st['days']:
        return None
    d = st['days'][0]
    ok = isinstance(d, dict) and isinstance(d.get('day'), str) and isinstance(d.get('size'), int) and d['size'] > 0
    return (st['city_id'], d['day'], d['size']) if ok else None


def _pc_folder(folder: str) -> str:
    """텔레그램에서 적은 폴더 — 드라이브부터인 절대 경로, 있는 드라이브, Windows·Program Files 밑은 안 됨. 없으면 만든다."""
    p = os.path.normpath(folder.strip())
    drive = os.path.splitdrive(p)[0]
    if not os.path.isabs(p) or not drive or not os.path.isdir(drive + os.sep):
        raise UserError(f'폴더를 쓸 수 없습니다: {folder} (D:\\보고서처럼 있는 드라이브부터)')
    low = p.casefold()
    for bad in (os.environ.get('WINDIR', r'C:\Windows'), os.environ.get('ProgramFiles', r'C:\Program Files'),
                os.environ.get('ProgramFiles(x86)', r'C:\Program Files (x86)')):
        if bad and (low == bad.casefold() or low.startswith(bad.casefold() + os.sep)):
            raise UserError(f'시스템 폴더에는 받지 않습니다: {folder}')
    os.makedirs(p, exist_ok=True)
    return p


def _dl_cause(r: dict) -> str:
    """12-17 점검: download_day 첫 실패 이유 → 사람이 할 일 한 줄(디스크 꽉 참·잠김은 그대로, 그 밖은 서버 종류와 함께)."""
    if isinstance(r.get('os_error'), OSError):
        return os_cause(r['os_error'])
    return f"서버·인터넷 문제({r.get('cause') or '?'}). 인터넷 연결을 확인하고 잠시 뒤 다시 해 주세요"


def _pc_pull(listing: dict, relist, dest: str, tag: str) -> int:
    """Drive 목록을 dest 밑 임시 폴더에 다 받고(md5 확인) 같은 상대 경로로 바꿔 끼운다 — 다시 받으면 덮어쓴다. 받은 파일 수."""
    tmp = os.path.join(dest, f'.ksa_tg_{tag}')
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    try:
        r = download_day(listing, tmp, drive_fetch, relist, lambda *_: None)
        if r['failed'] or r['conflicts']:
            logging.getLogger(LOGGER_NAME).warning('텔레그램 받기 파일 실패: %s', r.get('cause'))
            raise UserError(f"받기 실패 {len(r['failed']) + len(r['conflicts'])}개 — "
                            + (_dl_cause(r) if r.get('cause') else '잠시 뒤 다시 요청하세요'))
        n = 0
        for here, _dirs, files in os.walk(tmp):
            for name in files:
                if name.endswith('.part'):
                    continue
                rel = os.path.relpath(os.path.join(here, name), tmp)
                out = os.path.join(dest, rel)
                os.makedirs(os.path.dirname(out), exist_ok=True)
                os.replace(os.path.join(here, name), out)
                n += 1
        return n
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _pc_fetch(broker, job: dict, root: str) -> str:
    """요청 한 건 받기 → 저장한 곳(텔레그램에 보일 한 줄). folder가 있으면 그 폴더에 바로, 없으면 받는 곳 밑 정해진 자리."""
    import base64
    from uploader import control_info
    day, kind, jid = job['day'], job['kind'], job['id']
    ymd = day.replace('-', '')
    base = _pc_folder(job['folder']) if job.get('folder') else None
    if kind == 'etc':
        f = broker.etc_merged_file(day)
        if not f:
            raise UserError(f'{day} ETC 병합본이 없습니다(아직 병합 전이거나 실패)')
        dest = base or os.path.join(root, 'ETC', f'{ymd}_ETC')
        name = f'{ymd}_ETC_병합본.db'
        listing = {'files': [{'id': f['id'], 'path': name, 'size': f['size'], 'md5': f['md5']}], 'access_token': f['access_token']}
        os.makedirs(dest, exist_ok=True)
        _pc_pull(listing, lambda: broker.etc_merged_file(day) or {'access_token': ''}, dest, str(jid))
        return os.path.join(dest, name)
    if kind == 'control':
        st = broker.control_info_mine()
        days = (st or {}).get('days') or []
        hit = next((d for d in days if isinstance(d, dict) and d.get('day') == day and int(d.get('size') or 0) > 0), None)
        if not hit:
            latest = days[0].get('day') if days and isinstance(days[0], dict) else None
            raise UserError(f'{day} 통제정보가 없습니다' + (f'(가장 최근 {latest})' if latest else ''))
        dest = base or os.path.join(root, '통제정보', f"{ymd}_{st.get('city') or st['city_id']}")
        names = control_info.extract_flat(control_info.fetch_zip(broker, st['city_id'], day, int(hit['size'])), dest)
        return f'{dest} ({len(names)}개)'
    if kind == 'shp':
        listing = broker.shp_list(ymd)  # 12-16: 서버는 'YYYYMMDD'만(버튼과 같게) — 'YYYY-MM-DD'면 400(SHP 1·4번)
        if not listing.get('files'):
            raise UserError(f'{day} iWizard SHP가 아직 없습니다(추출 전)')
        zip_path = f'{ymd}_survey_Data.zip'  # 12-17: 서버가 zip 하나만 주면(실행기 v21~) 받는 곳\SHP\ 밑(항목별 폴더), 폴더를 정했으면 그 폴더 바로 밑
        is_zip = [f['path'] for f in listing['files']] == [zip_path]
        dest = base or (os.path.join(root, 'SHP') if is_zip else root)
        os.makedirs(dest, exist_ok=True)
        n = _pc_pull(listing, lambda: broker.shp_list(ymd), dest, str(jid))
        if is_zip:
            return os.path.join(dest, zip_path)
        return f'{os.path.join(dest, f"{ymd}_SHP")} ({n}개)' + (' ⚠ 빠진 짝 파일 있음' if listing.get('incomplete') else '')
    if kind == 'weekly':
        files = broker.pc_job_files(jid)
        if not files:
            raise UserError('위클리 이미지가 서버에 없습니다 — 다시 요청하세요')
        dest = base or os.path.join(root, '위클리')
        os.makedirs(dest, exist_ok=True)
        for f in files:
            name = os.path.basename(str(f['name']))
            with open(os.path.join(dest, name), 'wb') as out:
                out.write(base64.b64decode(f['data']))
        return f'{dest} ({len(files)}장)'
    raise UserError(f'모르는 종류: {kind}')


def _after(seconds: float, fn: Callable[[], None]) -> threading.Timer:
    t = threading.Timer(seconds, fn)
    t.daemon = True
    t.start()
    return t


class Busy(Exception):
    """업로드가 이미 돌고 있다(이 화면 또는 잠금을 쥔 --resume). args[0]이 있으면 화면에 알릴 messages.py 문구."""


class LinkMissing(Exception):
    """37차: 오늘 모은 파일에 링크가 없다 — 오늘 것은 아무것도 안 올린다(앞서 남은 다른 날 job은 그대로 끝낸다)."""


class UnskipFailed(Exception):
    """48차: [조사DB 수정] → 다시 올리기에서 그날 '없음'을 못 지움. args[0] = 화면 문구. 아무것도 안 올렸다."""


class _UnskipFirst:
    """48차 리뷰 I2: 그날 '없음' 지우기(day_unskip)를 그날 첫 sessions 바로 앞으로 — upload()의 막는 검사·모으기(staging)가 다 끝난 뒤.
    그 밖의 호출은 원래 Broker 그대로. removed = 실제로 지웠다(옛 중개 함수 400 = 그 액션 없음, 막지도 않음 → False)."""

    def __init__(self, broker: Broker, day: str):
        self._b, self._day = broker, day
        self.asked = self.removed = self.staged = False

    def __getattr__(self, name):
        return getattr(self._b, name)

    def sessions(self, day: str, files: list[dict], edit: bool = False) -> list[dict]:
        if day == self._day and not self.asked:
            try:
                self._b.day_unskip(day)
                self.removed = True
            except BrokerError as e:
                if e.status != 400:
                    raise UnskipFailed(UNSKIP_OFFLINE if e.kind == 'offline' else UNSKIP_FAILED) from None
            self.asked = True
        return self._b.sessions(day, files, edit)


def _is_romio(folder: str) -> bool:
    return os.path.isfile(os.path.join(folder, 'DB', 'etc.db'))


def _valid_day(day: str) -> bool:
    try:
        return bool(re.fullmatch(r'\d{8}', day)) and bool(datetime.datetime.strptime(day, '%Y%m%d'))
    except ValueError:
        return False


def _shift(day: str, n: int) -> str:
    return (datetime.datetime.strptime(day, '%Y%m%d') + datetime.timedelta(days=n)).strftime('%Y%m%d')


def _no_today(text: str | None) -> str | None:
    """43차: 지난 날을 고른 동안 버튼·제목의 '오늘'을 뺀다('오늘 조사DB 올리기' → '조사DB 올리기')."""
    return text.replace('오늘은 ', '').replace('오늘 ', '') if text else text


N1_WORKER = socket.gethostname()[:100] or 'uploader'


N1_CANCELLED = '취소됨 — iWizard를 켜지 않았습니다'
OFFLINE_LONG = ('6시간 넘게 못 올리고 있습니다. 와이파이·랜선을 확인하고, 다른 인터넷(휴대폰 핫스팟 등)에 연결해 [지금 다시 시도]를 눌러 주세요. '
                '계속 안 되면 관리자에게 알려 주세요(관리자에게도 알림이 갑니다). 자동 다시 시도는 계속합니다.')
N1_NOT_SENT =' ⚠ 결과를 서버에 못 보냈습니다(웹 N1 기록이 실패로 보일 수 있음 — 이 화면 결과가 맞습니다)'


class N1Cancelled(UserError):
    """12-16 iWizard 켜기 전에 [취소]됨 — 서버 기록은 이미 '취소'(다시 적지 않는다)."""


class N1Log:
    """12-16 N1 실시간 로그·기록: [업로더] 단계 줄 + [iWizard 로그](이번 업로드, 끝 150줄). 바뀌었으면 5초에 한 번 서버(n1_update)와
    파일({받는 곳}\\N1_Road_control\\logs\\{날}_{번호}.txt)에, 끝날 때는 바로. 비밀값은 가린다. 보내기 실패는 업로드를 멈추지 않는다."""
    EVERY = 5

    def __init__(self, broker, rid: int | None, path: str):
        self.broker, self.rid, self.path = broker, rid, path
        self.lines: list[str] = []
        self.wiz = ''
        self.sent_at = 0.0
        self.sent = ''

    def text(self) -> str:
        from ci.redact import redact
        return redact('[업로더]\n' + '\n'.join(self.lines[-200:]) +
                      f'\n[iWizard 로그]\n{self.wiz or "(아직 iWizard 업로드를 시작하지 않았습니다)"}')[-20000:]

    def step(self, text: str) -> None:
        self.lines.append(f'{time.strftime("%H:%M:%S")} {text}')
        self._push()

    def wizard(self, text: str) -> None:
        self.wiz = '\n'.join((text or '').splitlines()[-150:])
        self._push()

    def _write(self, text: str) -> None:
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            with open(self.path, 'w', encoding='utf-8') as f:
                f.write(text)
        except OSError as e:
            logging.getLogger(LOGGER_NAME).warning('N1 로그 파일 실패: %s', type(e).__name__)

    def _send(self, status: str, tries: int = 1, **kw) -> bool:
        if self.rid is None:
            return True
        if kw.get('error'):
            from ci.redact import redact
            kw['error'] = redact(kw['error'])[:2000]  # 리뷰: 오류 글에도 iWizard 로그 끝줄·주소가 들어간다
        for i in range(tries):
            try:
                self.broker.n1_update(self.rid, status, **kw)
                return True
            except Exception as e:  # noqa: BLE001
                logging.getLogger(LOGGER_NAME).warning('N1 로그 보내기 실패: %s', type(e).__name__)
                if i + 1 < tries:
                    time.sleep(3)
        return False

    HEARTBEAT = 60  # 서버는 10분 넘게 소식 없는 running을 실패로 닫는다 — 글이 그대로여도 1분마다 알린다

    _lock = threading.Lock()  # 업로드 스레드와 1분 알림 스레드가 같이 부른다

    def _push(self) -> None:
        with self._lock:
            now = time.monotonic()
            text = self.text()
            quiet = now - self.sent_at
            if self.sent_at and (quiet < self.EVERY or (text == self.sent and quiet < self.HEARTBEAT)):
                return
            self.sent_at, self.sent = now, text
        self._write(text)
        self._send('running', log=text)

    def start_wizard(self) -> None:
        """12-16(사용자 「아직 iwizard 켜기 전이면 취소할 수 있게」): iWizard 켜기 직전 서버에 알린다 — 그새 취소됐으면(409) N1Cancelled.
        다른 이유로 못 알리면(오프라인) 그대로 켠다(업로드를 막지 않는다)."""
        if self.rid is None:
            return
        try:
            self.broker.n1_update(self.rid, 'running', log=self.text(), wizard=True)
        except BrokerError as e:
            if e.status == 409:
                raise N1Cancelled(N1_CANCELLED) from None
            logging.getLogger(LOGGER_NAME).warning('N1 iWizard 시작 알림 실패: %s', e.kind)

    def beat(self) -> None:
        """iWizard 켜기·로그인처럼 오래 걸리는 동안 바깥 타이머가 부른다."""
        self._push()

    def finish(self, status: str, name=None, error=None, partial=None) -> bool:
        text = self.text()
        self._write(text)
        return self._send(status, tries=4, name=name, error=error, partial=partial, log=text)  # 끝 알림은 몇 번 다시


def _download_error(e: BrokerError) -> str:
    if e.status == 403:  # 조사자 토큰: download_list는 관리자만
        return DOWNLOAD_ADMIN_ONLY
    return _why(e)


def _why(e: BrokerError) -> str:
    """12-17 점검: 서버 오류 → 사람이 할 일(서버 코드가 있으면 덧붙임 — 관리자가 원인을 바로 안다)."""
    text = {'auth': AUTH_DETAIL, 'offline': SETUP_OFFLINE, 'update': UPDATE_REQUIRED_DETAIL}.get(e.kind, RETRY_LATER)
    return f'{text} ({e.reason})' if getattr(e, 'reason', None) else text


class Controller:
    def __init__(self, state_dir: str, broker_factory: Callable[[str], Broker], today: Callable[[], str]):
        """broker_factory(token) → Broker. today() → 'yyyymmdd'(PC 날짜; Riyadh 날짜 검증은 중개 함수가 한다)."""
        self.sd, self.broker_factory, self.today = state_dir, broker_factory, today
        self.cfg = load(state_dir)
        self._notice: dict | None = None  # 149차: 서버 최신 공지 한 줄(notice_latest)
        self._iwz: dict | None = None  # 12-08: 지정된 사람만 — 최근 iWizard 완료 한 건(iwizard_done_latest)
        self._notice_at: float | None = None  # 마지막으로 물은 때(monotonic)
        # 150차: 받을 수 있는 가장 최근 ETC 병합 날 'MM-DD'(공지와 같이 10분에 한 번 묻는다).
        # 180차(사용자 「v47로 바로 뜨게」): 지난번 값을 config에 두고 켜자마자 보인다 — 서버 답이 오면 바뀐다
        self._etc_last: str | None = self.cfg.get('etc_last')
        self._notice_busy = False
        self.cfg.setdefault('accounts', {})  # 110차: 이 PC에 로그인한 조사자들 {이름: token} (config.py)
        self.rules = load_rules()
        self._mu = threading.Lock()
        self.busy = False
        self.phase = 'idle'
        self.live_job: Job | None = None  # busy인 동안 스레드가 넘겨 준 job
        self.crashed = False  # 작업 스레드가 예기치 못한 오류로 끝남 → 실패 행
        self.romio_rejected = False
        self.exe: str | None = None  # 55차: 쓸 exe 경로(__main__이 update.startup 뒤 정한다 — 옛 이름에서 옮긴 새 이름)
        self.link_missing = False  # 37차: 마지막 작업이 오늘 링크가 없어 오늘 것을 안 올림 → 안내 줄
        self.downloading = False  # 내려받기 스레드가 도는 중(업로드와 같은 Busy 규칙: 서로 막는다)
        self.dl: dict | None = None  # 마지막 내려받기 화면 상태(토큰 없음)
        self._timer: threading.Timer | None = None  # 대기(offline·quota…) job 자동 다시 시도
        self._closed = False  # close() 뒤엔 타이머를 다시 걸지 않는다
        self._manual_retry = False  # 지금 도는 작업이 대기 job을 사람이 [지금 다시 시도]한 것
        self.still_waiting = False  # 그 다시 시도가 또 대기로 끝남 → 알림 줄
        self._resume_wake = threading.Event()  # 같은 프로세스의 --resume 쉬는 시간을 [지금 다시 시도]가 깨운다
        self._resume_sleeping = False
        self._last_try: float | None = None  # 마지막 업로드 시도가 끝난 때(monotonic): 이 화면 _work·--resume 둘 다
        # 마지막으로 디스크에서 읽은 것(_read). busy인 동안은 이 값을 그대로 쓴다.
        self.foreign = False
        self.job: Job | None = None
        self.done: dict | None = None
        self.aside: list[str] = []
        self.romio: str | None = None
        self.dropped = 0
        self.missing: list[str] = []
        self.rst_bids: list[str] = []  # 113차: 고른 날 올릴 rst에서 알아본 바운더리 이름 후보
        self.per_kind: Counter = Counter()
        self.pick: str | None = None  # 43차: 고른 조사 날짜(yyyymmdd). None = 오늘
        self.past_sent: set[str] = set()  # 이 프로세스에서 지난 날로 올려 끝낸 날 → 'YYYY-MM-DD 자료로 올렸습니다' 안내
        self.updating = False  # 43차: 새 버전으로 바꾸는 중(job 잠금을 쥐고 새 업로드를 막는다, uploader.update)
        self.update_note: str | None = None  # 창의 짧은 안내(바꾸는 중 / 못 바꿈)
        self.update_available: int | None = None  # 53차: 서버에 더 새 업로더(버전) — 창에 [내려받기]
        self._update_stack: ExitStack | None = None
        # 48차: (조사자, day) → (물은 때 monotonic, '완료'|'없음'|None). 110차: 조사자마다 — 한 사람의 '없음'을 다른 사람에게 안 보인다
        self._day_state: dict[tuple[str | None, str], tuple[float, str | None]] = {}
        self._day_state_busy = False
        self.unskip_error: str | None = None  # 48차: 마지막 다시 올리기가 '없음'을 못 지워 멈춤 → 안내 줄
        # 113차 계산 결과: {name, day, data, polling, timed_out, error}. _result_gen이 바뀌면 옛 타이머는 아무것도 안 한다
        self.result: dict | None = None
        self._result_gen = 0
        self._result_until = 0.0
        self._result_timer = None
        self._after = _after  # 테스트가 바꿔 끼운다
        # 128차 자동 받기: closed_day = [오늘 마감]을 누른 날, auto_got = (날, 병합 seq) 받은 것, auto_off = 관리자가 아니라 멈춘 날
        self.closed_day: str | None = None
        self.auto_got: tuple[str, object] | None = None
        self.auto_off: str | None = None
        self.auto_day: str | None = None  # 지금 받는 것이 자동 받기면 그 날(끝나면 문구)
        self.auto_note: str | None = None
        self._auto_timer = None
        self.etc_busy = False  # 136차 [ETC 내려받기]
        self.n1_busy, self.n1_note = False, None  # 12-09 [N1 업로드]
        self.pc_busy = False  # 12-16 텔레그램 PC로 받기(한 번에 하나)
        self._pc_fails, self.pc_note = 0, None  # 12-17 점검: 잇달아 못 물은 수 · 화면 한 줄
        self._reported: dict[str, float] = {}  # 12-17 점검: error_report 마지막으로 보낸 때(monotonic) — 같은 자리는 30분에 한 번
        self.crash_note: str | None = None  # 12-17 점검: crashed 행에 보일 이유(로컬 파일 오류·이어올리기 멈춤)
        self.ci_busy = False  # 176차 [통제정보 다운받기] — 안내는 etc_note 한 줄을 같이 쓴다
        self._ci_last: str | None = self.cfg.get('ci_last')  # 176차: 내 도시 가장 최근 통제정보 날 'MM-DD'(180차: config에서 먼저)
        self._ci_got: str | None = None  # 180차: 이 프로세스가 마지막으로 받은 통제정보 날 'YYYY-MM-DD'(아침 자동 받기 확인)
        self._etc_got: str | None = None  # 180차: ETC를 마지막으로 받아 덮어쓴 PC 날짜 'yyyymmdd'
        self._morning_try: dict[str, float] = {}  # 180차: 아침 자동 받기 마지막 시도(monotonic) — 'etc'·'ci'
        self._etc_pending = False  # 182차: 새 병합 완료를 봤고 아직 받기 시작 안 함(etc_new_tick이 받는다)
        self.refreshing, self.refreshed = False, None  # 12-09 [새로고침] 진행·끝난 시각
        self.vdb_busy = False  # 152차 [영상조사DB] 올리는 중
        self.vdb_status: dict[str, str] = {}  # 폴더 경로 → 이번 실행에서의 상태 문구
        self._vdb_pick: tuple[str, set[str]] | None = None  # 12-13 (폴더, 고른 key) — 폴더가 바뀌면 최신 날짜 기본으로
        # 12-13(사용자 「사용자랑 날짜 입력칸을 조사DB랑 영상조사DB 탭을 아예 나눠줘」·「영상조사DB만 날짜를 전체로」): 영상 탭 따로.
        self._vdb_day: str | None = None  # None = 폴더 안 최신 날짜(없으면 오늘)
        self._vdb_label: str | None = None  # None = 로그인한 사람
        self.etc_note: str | None = None

    # ---------- 읽기 ----------
    def _read(self, day: str) -> None:
        """잠금·job·완료 기록·ROMIO 파일을 다시 읽는다(_mu 안, busy 아닐 때만). OSError는 부른 쪽이 다룬다."""
        self.foreign = self._locked_elsewhere()
        self.job, self.done = load_job(self.sd), self._last_done(day)
        if self.done is None and self._server_none(day):
            # 48차: 이 PC 기록은 없지만 서버엔 그날 '없음'(홈페이지·다른 PC) — 이 PC에서 없음을 낸 것과 같은 화면([조사DB 수정]만,
            # 다시 올리기는 edit)으로. [조사DB 올리기]는 안 보인다.
            self.done = {'day': day, 'files': 0, 'bytes': 0, 'skipped': True}
        self.aside = failed_aside_days(self.sd)
        saved = self.cfg.get('romio')
        # 139차(사용자 「경로 설정할 때 마지막에 설정한 경로로 유지」): 저장한 폴더가 있으면 그것만 쓴다 — 잠깐 DB\\etc.db가 없어도
        # (ETC 바꾸는 중 등) 기본 위치의 다른 폴더로 말없이 바꾸지 않는다(남의 폴더를 올릴 수 있음). 없으면 ROMIO 못 찾음 안내.
        self.romio = (saved if _is_romio(saved) else None) if saved else find_romio()
        items, dropped = collect(day, self.romio, self._rst_dir(), self.rules) if self.romio else ([], [])
        self.dropped = len(dropped)
        self.per_kind = Counter(it.rel.split('/', 1)[0] for it in items)
        self.missing = missing_kinds(items)
        self.rst_bids = rst_bids([it.rel for it in items])

    def _last_done(self, day: str) -> dict | None:
        """_mu 안. 지금 고른 조사자의 그날 완료 기록(110차: 다른 사람 기록은 안 본다)."""
        return last_done(self.sd, day, self.cfg.get('name'), self.cfg.get('legacy_name'))

    def _server_none(self, day: str) -> bool:
        """_mu 안. 서버가 그날 '없음'이라고 알고 있나(캐시). 없거나 DAY_STATE_TTL보다 오래됐으면 뒤에서 다시 묻는다(화면을 막지 않게)."""
        name = self.cfg.get('name')
        got = self._day_state.get((name, day))
        token = self.cfg.get('token')
        if (got is None or time.monotonic() - got[0] > DAY_STATE_TTL) and token and not self._day_state_busy and not self._closed:
            self._day_state_busy = True
            threading.Thread(target=self._fetch_day_state, args=(day, token, name), daemon=True).start()
        return got is not None and got[1] == '없음'

    def _ask_day_state(self, day: str, token: str, timeout: float | None = None, name: str | None = None) -> str | None:
        """네트워크(_mu 밖). 못 물으면(옛 중개 함수 400·오프라인 등) None = 모름 → 막지 않는다(서버가 마지막으로 막는다)."""
        try:
            broker = self.broker_factory(token)
            if timeout is not None:
                broker.timeout = timeout  # 리뷰 M8: 버튼 처리 중에 묻을 때는 짧게
            state = broker.day_state(day)
        except Exception as e:  # noqa: BLE001 — 덤 기능: 어떤 실패도 업로드를 막지 않는다. 타입만 남긴다(S7)
            logging.getLogger(LOGGER_NAME).info('day_state 못 물음: %s', type(e).__name__)
            state = None
        with self._mu:
            self._day_state[(name, day)] = (time.monotonic(), state if state in ('완료', '없음') else None)
        return state

    def _fetch_day_state(self, day: str, token: str, name: str | None) -> None:
        try:
            self._ask_day_state(day, token, name=name)
        finally:
            with self._mu:
                self._day_state_busy = False

    def _check_marked_none(self, day: str) -> None:
        """[조사DB 올리기] 직전(_mu 밖) — 서버를 바꾸지 않는 확인만. 이 PC 기록이 없을 때: 캐시가 DAY_STATE_TTL 안이면 그 값을 믿고
        (리뷰 M8), 아니면 짧은 timeout으로 묻는다 — '없음'이면 UserError(MARKED_NONE)(화면은 다음 조회에서 [조사DB 수정]).
        '없음'인 날의 다시 올리기([조사DB 수정])는 upload()가 _start(unskip=True)로 — 지우기는 첫 sessions 직전(_UnskipFirst, 리뷰 I2)."""
        with self._mu:
            name = self.cfg.get('name')
            got = self._day_state.get((name, day))
            token = self.cfg.get('token')
            local = self._last_done(day)
        if not token or local is not None:
            return
        if got is not None and time.monotonic() - got[0] <= DAY_STATE_TTL:
            return  # '없음'이면 화면은 이미 [조사DB 수정] — 이 누름은 그 다시 올리기다
        if self._ask_day_state(day, token, timeout=DAY_STATE_ASK_TIMEOUT, name=name) == '없음':
            raise UserError(MARKED_NONE)

    def _locked_elsewhere(self) -> bool:
        with job_lock(self.sd) as free:  # 바로 얻고 바로 놓는다(기다리지 않음)
            return not free

    def _day(self) -> str:
        """업로드·화면이 쓰는 날: 고른 날(오늘 ~ PICK_DAY_DAYS일 전 안일 때만 — 창을 연 채 날이 바뀌면 오늘로), 아니면 오늘."""
        today, pick = self.today(), self.pick
        return pick if pick and _shift(today, -PICK_DAY_DAYS) <= pick <= today else today

    def set_day(self, day) -> None:
        """43차 [조사 날짜]. None·오늘 = 오늘로. 미래·14일 넘게 전·모양이 틀리면 UserError. 화면은 다음 상태 조회에서 그 날 파일을
        다시 모은다(_read). 돌고 있는 업로드는 자기 날 그대로 끝난다."""
        today = self.today()
        if day is not None and (not isinstance(day, str) or not _valid_day(day)
                                or not _shift(today, -PICK_DAY_DAYS) <= day <= today):
            raise UserError(PICK_DAY_BAD)
        with self._mu:
            self.pick = None if day in (None, today) else day

    def _rst_dir(self) -> str:
        return self.cfg.get('rst_dir') or RST_DIR

    def state(self) -> dict:
        day = self._day()
        with self._mu:
            if not self.busy and not self.updating:
                try:
                    self._read(day)
                except OSError:  # --resume이 같은 파일을 바꾸는 찰나 등: 지난번 값으로 보이고 다음 조회 때 다시
                    pass
            return self._view(day)

    NOTICE_EVERY = 10 * 60  # 149차: 최신 공지를 묻는 간격(창은 1초마다 상태를 받는다 — 서버엔 10분에 한 번, 작은 응답)

    def _notice_view(self) -> dict | None:
        """_mu 안. 새 공지 한 줄(이 PC에서 아직 안 닫은 것) | None. 오래됐으면 뒤에서 다시 묻는다(화면을 막지 않게)."""
        token = self.cfg.get('token')
        if (token and not self._notice_busy and not self._closed
                and (self._notice_at is None or time.monotonic() - self._notice_at > self.NOTICE_EVERY)):
            self._notice_busy = True
            try:
                threading.Thread(target=self._fetch_notice, args=(token,), daemon=True).start()
            except RuntimeError:  # 스레드를 못 띄움(자원 부족): 덤 기능이라 화면은 그대로, 다음 간격에 다시
                self._notice_busy, self._notice_at, self.refreshing = False, time.monotonic(), False
        key, n = self._notice_pick()
        if key == 'notice_seen':
            return {'id': n['id'], 'text': NOTICE_NEW.format(title=str(n.get('title') or '')), 'url': DASHBOARD_URL}
        if key == 'iwizard_seen':
            names = [str(x) for x in n.get('names') or []]
            shown = '·'.join(names[:6]) + (f' 외 {len(names) - 6}명' if len(names) > 6 else '')
            return {'id': n['id'], 'text': IWIZARD_DONE.format(day=str(n.get('day') or '')[5:], names=shown), 'url': DASHBOARD_URL,
                    'kind': 'iwizard'}  # 12-10: 창이 팝업으로도 띄운다
        return None

    def _notice_pick(self) -> tuple[str | None, dict | None]:
        """_mu 안. 막대에 띄울 것(설정 키, 값): 안 닫은 iWizard 완료 먼저(24시간 뒤 사라짐 — 12-10 안 닫은 공지 뒤에 가려 못 봄),
        그다음 안 닫은 공지."""
        for key, n in (('iwizard_seen', self._iwz), ('notice_seen', self._notice)):
            if isinstance(n, dict) and isinstance(n.get('id'), int) and n['id'] > int(self.cfg.get(key) or 0):
                return key, n
        return None, None

    def _fetch_notice(self, token: str) -> None:
        """12-17 점검: 무엇이 나도(설정 저장 실패 등) _notice_busy·refreshing을 풀어 둔다 — 예전엔 스레드가 죽으면 공지·[새로고침]이 영영 멈춤."""
        try:
            self._fetch_notice_work(token)
        except Exception as e:  # noqa: BLE001 — 덤 기능: 타입만(S7)
            logging.getLogger(LOGGER_NAME).error('공지 확인 실패: %s', type(e).__name__)
        finally:
            with self._mu:
                if self._notice_busy:  # 일이 중간에 끊겼다 — 다음 간격에 다시
                    self._notice_busy, self._notice_at = False, time.monotonic()
                if self.refreshing:
                    self.refreshing, self.refreshed = False, datetime.datetime.now().strftime('%H:%M:%S')

    def _fetch_notice_work(self, token: str) -> None:
        try:
            got = self.broker_factory(token).notice_latest()
        except Exception as e:  # noqa: BLE001 — 덤 기능: 어떤 실패도 업로드를 막지 않는다(옛 중개 함수 400·오프라인). 타입만(S7)
            logging.getLogger(LOGGER_NAME).info('공지 못 물음: %s', type(e).__name__)
            got = self._notice
        iwz = self._iwz
        try:
            iwz = self.broker_factory(token).iwizard_done_latest()
        except Exception as e:  # noqa: BLE001 — 덤: 옛 중개 함수 400·오프라인이면 앞 값 그대로
            logging.getLogger(LOGGER_NAME).info('iWizard 완료 못 물음: %s', type(e).__name__)
        etc_last, mark = self._etc_last, None
        try:  # 150차 [ETC 내려받기] 옆 「최종 MM-DD」: 최근 ETC_GET_DAYS일 병합 상태(RPC 한 번, Drive 안 봄)
            today = self.today()
            days = [_shift(today, -i) for i in range(ETC_GET_DAYS)]
            st = self.broker_factory(token).etc_merge_statuses([f'{d[:4]}-{d[4:6]}-{d[6:]}' for d in days])
            done = sorted((x['day'], str(x.get('finished_at') or '')) for x in st
                          if isinstance(x, dict) and x.get('status') == '완료' and isinstance(x.get('day'), str))
            etc_last = done[-1][0][5:] if done else None
            # 12-09 v52(사용자 「전원 올려서 병합되거나 관리자가 병합 눌러서 병합되거나 둘 중 하나일 때만」): 알릴 병합(notify_at)만 —
            # 한 명 다시 올림·cron 병합은 notify_at이 안 바뀐다(서버 20261209000200)
            told = sorted((x['day'], str(x['notify_at'])) for x in st if isinstance(x, dict) and x.get('notify_at')
                          and isinstance(x.get('day'), str))
            mark = '|'.join(told[-1]) if told else None
        except Exception as e:  # noqa: BLE001 — 덤: 못 물으면 앞 값 그대로
            logging.getLogger(LOGGER_NAME).info('ETC 최종일 못 물음: %s', type(e).__name__)
        ci_last = self._ci_last
        try:  # 176차 [통제정보 다운받기] 옆 「최종 MM-DD」
            ci = _ci_latest(self.broker_factory(token).control_info_mine())
            ci_last = ci[1][5:] if ci else None
        except Exception as e:  # noqa: BLE001 — 덤: 못 물으면(옛 중개 함수 400 포함) 앞 값 그대로
            logging.getLogger(LOGGER_NAME).info('통제정보 최종일 못 물음: %s', type(e).__name__)
        with self._mu:
            self._etc_last = etc_last
            self._ci_last = ci_last
            self._keep_last()
            # 182차(사용자 「etc 병합 완료되면 … 자동으로」): 새 병합이 끝났으면 etc.db 자동 받기. 처음 보는 PC는 기준만 적는다
            # (켜자마자 말없이 덮어쓰지 않게 — 그건 아침 6시 받기 몫).
            # 12-09: 오늘 병합(전원 제출)만 — 지난 날 다시 병합(12-07을 12-08 낮에)은 받지 않는다(그건 아침 받기 몫)
            if mark and mark != self.cfg.get('etc_mark'):
                self._etc_pending = self._etc_pending or (bool(self.cfg.get('etc_mark')) and mark[:10].replace('-', '') == self.today())
                self.cfg['etc_mark'] = mark
                self._save_quiet()
            self._notice = got if isinstance(got, dict) or got is None else self._notice
            self._iwz = iwz if isinstance(iwz, dict) or iwz is None else self._iwz
            self._notice_at = time.monotonic()
            self._notice_busy = False
            if self.refreshing:
                self.refreshing, self.refreshed = False, datetime.datetime.now().strftime('%H:%M:%S')
        self.etc_new_tick()

    def _keep_last(self) -> None:
        """_mu 안. 180차: 최종 날짜가 바뀌었으면 config에 — 다음에 켤 때 서버를 기다리지 않고 바로 보인다."""
        if (self.cfg.get('etc_last'), self.cfg.get('ci_last')) != (self._etc_last, self._ci_last):
            self.cfg['etc_last'], self.cfg['ci_last'] = self._etc_last, self._ci_last
            self._save_quiet()  # 12-17 점검: 덤 기록 — 못 써도 받기·공지는 성공으로

    def refresh_dates(self) -> None:
        """180차 [새로고침]: 공지·ETC·통제정보 최종 날짜를 다음 화면 조회 때 바로 다시 묻는다(10분 기다리지 않고)."""
        with self._mu:
            self._notice_at = None  # 토큰이 없으면 _notice_view가 묻지 않는다(그대로)
            # 12-09(사용자 「새로고침하면 돌아가는 거 — 되고 있는 건지 알 수가 없네」): 다시 묻는 동안·끝난 시각을 화면에
            self.refreshing = bool(self.cfg.get('token'))

    def notice_seen(self) -> None:
        """[닫기]: 지금 보이는 공지까지 본 것으로(이 PC 설정에 저장 — 다음 새 글에서 다시 뜬다)."""
        with self._mu:
            key, n = self._notice_pick()  # 지금 막대에 보이는 것(공지 또는 iWizard 완료)만 닫는다
            if key:
                self.cfg[key] = n['id']
                save(self.sd, self.cfg)

    def _view(self, day: str) -> dict:
        job, done, foreign = (self.live_job, None, False) if self.busy else (self.job, self.done, self.foreign)
        stale = stale_failure(job, day)  # 오늘 것을 누르면 따로 옮겨질 지난날 실패: 처음 화면을 보인다
        shown = None if stale or self.phase == 'staging' else job
        if foreign:  # --resume이 쥐고 있음: 올리는 중이면 그 진행을, 쉬는 중이면 대기 행을(primary는 누름 → upload())
            view = status_view(job, None, 'idle' if job is not None and job.state in RETRY_SECONDS else 'uploading')
        elif self.crashed and not self.busy:
            view = failed_view()
            if self.crash_note:  # 12-17 점검: '관리자에게 연락' 대신 무엇을 하면 되는지
                view = dataclasses.replace(view, detail=self.crash_note if '다시 시도' in self.crash_note
                                           else f'{self.crash_note}. 그다음 [다시 시도]를 눌러 주세요.')
        else:
            view = status_view(shown, done, self.phase)
        header = shown.day if shown is not None and view.tone != 'muted' else day
        today = self.today()
        if header != today:  # 43차: 지난 날을 보는 동안은 '오늘'을 빼고 쓴다
            view = dataclasses.replace(view, title=_no_today(view.title), detail=_no_today(view.detail),
                                       primary=_no_today(view.primary), secondary=_no_today(view.secondary))

        extra = extra_tone = None
        romio_missing = (self.romio is None and not self.busy and not foreign and view.tone != 'ok'
                         and plan_action(job, 'upload', day) == 'stage_new')
        if self.unskip_error and not self.busy:
            extra, extra_tone = self.unskip_error, 'err'
        elif self.romio_rejected or romio_missing:
            extra, extra_tone = ROMIO_NOT_FOUND, 'err'
        elif self.link_missing and not self.busy:
            extra, extra_tone = LINK_REQUIRED, 'err'
        elif day in self.past_sent and view.tone == 'ok' and not self.busy and header == day:
            iso = f'{day[:4]}-{day[4:6]}-{day[6:]}'
            extra = (PAST_SENT if day >= _shift(today, -RECOMPUTE_DAYS) else PAST_SENT_OLD).format(day=iso)
            extra_tone = 'ok'
        elif self._waiting_long(job) and not self.busy:
            extra, extra_tone = OFFLINE_LONG, 'err'
        elif self.still_waiting and view.tone == 'wait' and not foreign and not self.busy:
            extra, extra_tone = STILL_WAITING, 'wait'
        elif view.tone == 'muted':
            aside = self.aside + ([job.day] if stale else [])
            lines = [missing_line(self.missing), DROPPED_FILES.format(n=self.dropped) if self.dropped else None,
                     failed_aside_line(min(aside)) if aside else None]
            if any(lines):
                extra, extra_tone = '\n'.join(line for line in lines if line), 'wait'
        elif view.primary == EDIT and done.get('drive_only'):
            extra, extra_tone = DRIVE_ONLY.format(n=done['drive_only']), 'wait'
        # [조사DB 수정] 칸의 [조사DB 없음으로 바꾸기]: 이미 없음이면 숨기고, 올린 파일이 있으면 이유와 함께 못 누름
        edit_none = view.primary == EDIT and not done.get('skipped')
        edit_none_reason = EDIT_NONE_HAS_FILES if edit_none and done.get('files') else None

        if not foreign and not self.busy and job is not None and job.state in RETRY_SECONDS:
            self._arm(job.state)
        relogin = not foreign and not self.busy and job is not None and job.state == 'auth'
        # 110차 [등록할 조사자]: 고른 사람이 맨 앞. 올리는 중·남은 job이 있으면 못 바꾼다(이유 문구)
        name = self.cfg.get('name', '')
        locked = self.busy or foreign or self.updating or self.downloading or (job is not None and not stale_failure(job, today))
        return {'accounts': sorted(self.cfg['accounts'], key=lambda n: (n != name, n)),
                'account_lock': ACCOUNT_LOCKED if locked else None,
                'relogin_name': (job.owner or name) if relogin else None,  # 다시 로그인 칸에 미리 고를 이름 = job 주인
                **dataclasses.asdict(view), 'romio_missing': romio_missing,  # 화면: primary를 누르면 폴더 칸을 연다
                'progress': list(view.progress) if view.progress else None,
                'progress_text': progress_label(*view.progress) if view.progress else None,
                'relogin': relogin,
                'needs_paths': not self.cfg.get('romio'), 'text': PAGE_TEXT,
                'phase': self.phase, 'name': self.cfg.get('name', ''), 'romio': self.romio or self.cfg.get('romio') or '',
                'rst_dir': self.cfg.get('rst_dir') or (RST_DIR if os.path.isdir(RST_DIR) else ''),
                'video_dir': self.cfg.get('video_dir', ''), 'backup_dir': self.cfg.get('backup_dir', ''),
                'vdb': self._vdb_view(),
                'etc_last': self._etc_last, 'etc_busy': self.etc_busy,
                'etc_note': ETC_GET_BUSY if self.etc_busy else CI_GET_BUSY if self.ci_busy else self.etc_note,
                'ci_last': self._ci_last, 'ci_busy': self.ci_busy,
                'refreshing': self.refreshing, 'refreshed': self.refreshed,
                'n1_shown': bool(self.cfg.get('download_root')), 'n1_busy': self.n1_busy, 'n1_note': self.n1_note,
                'close_day_shown': bool(self.cfg.get('download_root')) and self.auto_off != today,
                'auto_note': (None if self.auto_note == CLOSE_DAY_WAIT and self.closed_day != today else self.auto_note)
                or self.pc_note,  # 12-17 점검: 텔레그램 요청을 잇달아 못 물음
                'needs_setup': not self.cfg.get('token'), 'day': day, 'today': today,
                'day_min': _shift(today, -PICK_DAY_DAYS), 'update_note': self.update_note, 'updating': self.updating,
                'notice': self._notice_view(),  # 149차
                # 53차: 바꾸는 중엔 숨긴다(곧 다시 시작). 못 바꿨거나 받는 중이면 [내려받기](홈페이지)
                'update_offer': ({'text': UPDATE_AVAILABLE.format(v=self.update_available), 'url': DOWNLOAD_PAGE}
                                 if self.update_available and not self.updating else None),
                'secondary_enabled': view.secondary_enabled and not self.downloading,
                'download': dict(self.dl) if self.dl else None, 'upload_busy': self.busy or foreign,
                'download_root': self.cfg.get('download_root') or DEFAULT_ROOT,
                'date': day_label(day) if header == day else past_day_label(header),
                'extra': extra, 'extra_tone': extra_tone, 'edit_none_shown': edit_none,
                'result': self._result_view(name, day, today),
                'result_enabled': bool(self.cfg.get('token')) and not self.busy and not foreign,
                'edit_none_enabled': edit_none and edit_none_reason is None, 'edit_none_reason': edit_none_reason,
                'files': [{'kind': k, 'label': KIND_LABELS[k], 'count': count_label(self.per_kind[k]),
                           'present': self.per_kind[k] > 0} for k in KIND_ORDER]}

    WAIT_LONG = 6 * 60 * 60

    def _waiting_long(self, job: Job | None) -> bool:
        """_mu 안. 12-17 점검: 인터넷·서버 대기가 WAIT_LONG을 넘었나 — 자동 다시 시도는 계속(올림 누락 0), 화면엔 할 일, 관리자에겐 한 번."""
        since = getattr(job, 'waiting_since', None)
        if job is None or job.state not in ('offline', 'server_wait') or not since or time.time() - since < self.WAIT_LONG:
            return False
        place = f'업로드 대기 {job.day}'
        last = self._reported.get(place)
        if last is not None and time.monotonic() - last < self.REPORT_EVERY:
            return True
        threading.Thread(target=self.report, args=(place, f'{job.owner or self.cfg.get("name") or "?"} {job.day} '
                         f'조사DB가 {int((time.time() - since) // 3600)}시간째 못 올라가고 있습니다({job.state}) — 그 PC 인터넷을 확인해 주세요.',
                         job.state), daemon=True).start()  # report가 _mu를 잡으니 뒤 스레드로(30분에 한 번)
        return True

    def unfinished(self) -> bool:
        if self.busy:
            return True
        try:
            job = load_job(self.sd)
        except OSError:
            return True  # 못 읽으면 남아 있다고 본다
        return job is not None and job.state in _UNFINISHED

    # ---------- 로그인·설정 ----------
    def names(self) -> list[str]:
        return self.broker_factory('').names()

    def login(self, name: str, pin: str) -> None:
        """토큰을 config에 저장(DPAPI). 인증 만료(auth)로 멈춘 job이 있으면 pending으로 되돌려 이어 올린다.
        110차: 로그인한 사람을 accounts에 더하고 고른 사람으로(다른 사람이면 바꾸기와 같은 규칙 — _check_switch)."""
        with self._mu:
            self._check_switch(name)  # 못 바꿀 때 PIN을 서버에 보내지 않는다(로그인 시도 횟수도 안 깎는다)
        token = self.broker_factory('').login(name, pin)  # 네트워크는 _mu 밖에서(상태 조회를 막지 않게)
        with self._mu:
            self._check_switch(name)  # 그사이 다른 사람 업로드가 시작됐을 수 있다
            self.cfg['accounts'][name] = token
            self.cfg.update(name=name, token=token)
            save(self.sd, self.cfg)
            if self.busy:
                return  # 돌고 있는 작업은 자기 Broker를 쥐고 있다. 다음 작업부터 새 토큰
            resumed = False
            with job_lock(self.sd) as mine:
                job = load_job(self.sd) if mine else None  # 아니면 --resume이 도는 중: 그쪽에 맡긴다
                if job is not None and job.state == 'auth' and (job.owner or name) == name:
                    job.state = 'pending'
                    save_job(job, self.sd)
                    resumed = True
            if resumed:
                self.job = job
                self._start('retry', self.today())

    def select_account(self, name) -> None:
        """110차 [등록할 조사자]: 이 PC에 토큰이 있는 사람으로 바꾸고 기억한다(다음 업로드부터 그 사람 이름·폴더로 올라간다 —
        서버는 토큰으로 조사자를 정한다). 토큰이 없는 사람이면 UserError(ACCOUNT_UNKNOWN) — 화면은 그 사람 PIN을 묻는다(login)."""
        if not isinstance(name, str) or not name:
            raise ValueError
        with self._mu:
            if not self.cfg['accounts'].get(name):
                raise UserError(ACCOUNT_UNKNOWN)
            self._check_switch(name)
            self.cfg.update(name=name, token=self.cfg['accounts'][name])
            save(self.sd, self.cfg)

    def _check_switch(self, name: str) -> None:
        """_mu 안. 고른 사람을 name으로 바꿔도 되나 — 안 되면 UserError(ACCOUNT_LOCKED). 올리는 중(이 화면·--resume)·바꾸는 중·
        내려받는 중이거나, 이어 올릴 job(대기·auth·오늘 실패 등, 지난날 실패만 빼고)이 남아 있으면 못 바꾼다 — 그 job 주인으로는
        된다(auth job의 주인 다시 로그인). 바꿔도 되면 주인 없는 옛 job에 지금 이름을 적는다(나중 사람 것으로 보이지 않게)."""
        current = self.cfg.get('name')
        if name == current:
            return
        if self.busy or self.updating or self.downloading:
            raise UserError(ACCOUNT_LOCKED)
        try:
            with job_lock(self.sd) as mine:
                if not mine:
                    raise UserError(ACCOUNT_LOCKED)
                job = load_job(self.sd)
                if job is None:
                    return
                if not stale_failure(job, self.today()) and (job.owner or current) != name:
                    raise UserError(ACCOUNT_LOCKED)
                if job.owner is None and current:
                    job.owner = current
                    save_job(job, self.sd)
        except OSError:
            raise UserError(ACCOUNT_LOCKED) from None

    def set_paths(self, romio: str, rst_dir: str) -> None:
        """romio = DB\\etc.db가 있는 폴더. rst_dir = 있는 폴더, 빈 값이면 설정을 지운다: 그러면 기본 폴더(RST_DIR)가
        있으면 그걸 쓰고, 없으면 바운더리 rst 없이 올린다. 저장되면(exe일 때) 시작 프로그램에 등록한다(첫 실행 설정 완료)."""
        romio = os.path.normpath(romio) if romio else ''
        rst_dir = os.path.normpath(rst_dir) if rst_dir else ''
        with self._mu:
            if not romio or not _is_romio(romio):
                self.romio_rejected = True
                raise UserError(ROMIO_NOT_FOUND)
            if rst_dir and not os.path.isdir(rst_dir):
                raise UserError(RST_NOT_FOUND)
            self.romio_rejected = False
            self.cfg['romio'] = romio
            if rst_dir:
                self.cfg['rst_dir'] = rst_dir
            else:
                self.cfg.pop('rst_dir', None)
            save(self.sd, self.cfg)
        if getattr(sys, 'frozen', False):  # 개발 중엔 venv python을 시작 프로그램에 올리지 않는다
            try:
                register_startup(self.exe or sys.executable)  # 등록 문자열은 "<exe>" --resume 그대로(이미 깔린 PC와 같게)
            except (OSError, ValueError) as e:  # ValueError = 경로에 인용부호. 폴더는 저장됐다. 다음 설정 때 다시 등록한다. 타입만 남긴다(경로, S7/S8)
                logging.getLogger(LOGGER_NAME).error('시작 프로그램 등록 실패: %s', type(e).__name__)

    # 139차: [찾기]로 고른 폴더를 그 자리에서 저장(다음에 열어도 마지막 경로). romio는 DB\\etc.db가 있을 때만(아니면 저장 안 함 —
    # [저장]이 안내). rst_dir·download_root·video_dir는 있는 폴더면.
    PICK_KEYS = {'paths-romio': 'romio', 'paths-rst': 'rst_dir', 'download-root': 'download_root', 'video-dir': 'video_dir',
                 'vdb-dir': 'video_db_dir', 'backup-dir': 'backup_dir'}

    def _broker(self):
        with self._mu:
            token = self.cfg.get('token') or ''
        return self.broker_factory(token)

    def iwizard_live(self) -> dict:
        """12-15 [iWizard 실시간 로그] 창이 3초마다(뒤 스레드) — 서버 그대로."""
        return self._broker().iwizard_live()

    # 12-15(사용자 「배준호 계정으로 로그인 했을 때만 조사DB 업로드 현황 · iwizard 업로드 요청 · ETC 병합 요청」): 관리자 [현황] 탭.
    # 보일지는 서버가 정한다(웹 [설정] 「업로더 현황 탭」에서 체크한 관리자 — status_tab_mine) — 뒤 스레드에서 부른다.
    def status_tab(self) -> bool:
        return self._broker().status_tab_mine()

    def admin_day(self, day: str) -> dict:
        return self._broker().admin_day(day)

    def iwizard_candidates(self, day: str) -> dict:
        return self._broker().iwizard_candidates(day)

    def iwizard_request(self, day: str, names: list[str], videos: list[str]) -> int:
        try:
            return self._broker().iwizard_request(day, names, videos)
        except BrokerError as e:  # 12-16 서버 겹침 막기(20261216000700) — '잠시 뒤 다시' 대신 이유를
            if e.status == 409:
                raise UserError('그날 같은 조사자가 든 iWizard 요청이 이미 대기·진행 중입니다 — 끝난 뒤 다시 요청하세요') from None
            raise

    def etc_merge_request_day(self, day: str) -> dict:
        return self._broker().etc_merge_request(day)

    def n1_r_name(self, day: str | None = None) -> str | None:
        """12-11(사용자 「R 붙히기 전에 물어보기」): 그날(기본 고른 날, YYYYMMDD) 앞서 중간에 끊긴 업로드가 있으면 다음 업로드명({날}_1_R{n}), 없으면 None."""
        from ci import iwizard_oci as oci
        with self._mu:
            day = day or self._day()
            fails = int((self.cfg.get('n1_fail') or {}).get(day) or 0)
            fails += day in (self.cfg.get('n1_started') or {})  # 12-17 점검: 끝 기록 없이 끊긴 업로드도(_n1_work가 올림)
        return oci.upload_name(day, fails) if fails else None

    # 12-16 N1 요청(사용자 「N1은 자동아니야 내가 요청했을 때만」): 요청은 왓츠앱·[현황] 탭 단추로만 생기고, 이 PC는
    # 「이 PC에서 N1 요청 받기」가 켜져 있을 때만 대기 요청을 확인해 가져간다(창이 30초마다 n1_poll).
    def n1_worker_on(self) -> bool:
        with self._mu:
            return bool(self.cfg.get('n1_worker'))

    def set_n1_worker(self, on: bool) -> None:
        with self._mu:
            self.cfg['n1_worker'] = bool(on)
            save(self.sd, self.cfg)

    def n1_request(self, day: str, use_r: bool) -> int:
        """[현황] 탭 [N1 업로드 요청] — day = 'YYYY-MM-DD'."""
        return self._broker().n1_request(day, use_r)

    def n1_live(self) -> dict:
        return self._broker().n1_live()

    def n1_log(self, id: int) -> dict:
        return self._broker().n1_log(id)

    def n1_cancel(self, id: int) -> None:
        """12-16 [N1 실시간 로그] [취소]: 대기, 또는 iWizard 켜기 전(업로더 소식 2분 넘게 없으면 그 뒤라도)."""
        try:
            self._broker().n1_cancel(id)
        except BrokerError as e:
            if e.status == 409:
                raise UserError('이미 iWizard를 켜서 올리는 중이거나 끝났습니다 — 취소할 수 없습니다') from None
            raise

    # 12-16 텔레그램 PC로 받기(사용자 「업로더 받는 곳을 그대로 쓰되 필요시 다른 폴더」): 창이 30초마다 pc_poll —
    # 내 이름으로 온 요청 하나를 가져가 받는 곳(없으면 기본 폴더) 또는 요청에 적힌 폴더에 받는다. 결과·실패는 서버 → 텔레그램.
    PC_UPLOAD_WAIT = 3 * 60 * 60  # 큰 조사DB도 — 서버는 1분마다 살아 있음을 받는다(_pc_work beats)

    def _pc_upload(self, job: dict) -> str:
        """12-16(사용자 「텔레그램으로 조사db 업로드도 되게. 본인 컴퓨터에서만」): 그날로 [조사 날짜]를 바꿔 [조사DB 올리기]와 똑같이 올리고
        끝날 때까지 기다린다 → 결과 한 줄. 못 올리면(ROMIO 없음·링크 없음·이미 올리는 중 등) 화면과 같은 이유로 UserError.
        끝나면 고른 날을 원래대로 돌려 둔다(그 PC 화면을 쓰던 사람이 헷갈리지 않게)."""
        day = str(job['day']).replace('-', '')
        with self._mu:
            prev = self.pick
        self.set_day(day)
        try:
            try:
                self.upload()
            except Busy as e:
                raise UserError(e.args[0] if e.args and e.args[0] else '업로더가 다른 일을 하는 중입니다 — 잠시 뒤 다시') from None
            deadline = time.monotonic() + self.PC_UPLOAD_WAIT
            time.sleep(1)
            while time.monotonic() < deadline:
                with self._mu:
                    if not self.busy:
                        break
                time.sleep(3)
            with self._mu:
                still = self.busy
            if still:
                raise UserError('3시간이 지나도 끝나지 않았습니다 — 업로더 화면을 확인하세요')
            v = self.state()  # 화면과 같은 결과 글(그날 다시 읽고)
            title, detail = str(v.get('title') or ''), str(v.get('detail') or '')
            if v.get('tone') != 'ok':
                raise UserError(' — '.join(x for x in (title, detail) if x) or '올리지 못했습니다')
            return ' — '.join(x for x in (title, detail) if x)
        finally:
            try:
                self.set_day(prev if prev and prev != day else None)
            except UserError:
                pass

    def pc_jobs_on(self) -> bool:
        with self._mu:
            return self.cfg.get('pc_jobs') is not False

    def set_pc_jobs(self, on: bool) -> None:
        with self._mu:
            self.cfg['pc_jobs'] = bool(on)
            save(self.sd, self.cfg)

    PC_POLL_WARN = 3  # 12-17 점검: 이만큼 잇달아 못 물으면 화면에 한 줄

    def pc_poll(self) -> bool:
        """12-17 점검: 가져가기(claim) 전에 pc_busy를 잡는다 — 예전엔 느린 claim 동안 다음 차례가 또 가져가 두 건이 같이 돌 수 있었다.
        잇달아 못 물으면 화면 한 줄(pc_note), 가져간 뒤 시작을 못 하면 그 요청을 서버에 실패로."""
        with self._mu:
            token = self.cfg.get('token')
            if self.cfg.get('pc_jobs') is False or self.pc_busy or not token:
                return False
            broker = self.broker_factory(token)
            root = self.cfg.get('download_root') or DEFAULT_ROOT
            self.pc_busy = True
        started = False
        try:
            try:
                job = broker.pc_job_claim(N1_WORKER)
            except Exception as e:  # noqa: BLE001 — 다음 차례에 다시. 이유는 로그와(잇달아면) 화면에
                with self._mu:
                    self._pc_fails += 1
                    why = f'{e.kind} {e.status or ""}'.strip() if isinstance(e, BrokerError) else type(e).__name__
                    logging.getLogger(LOGGER_NAME).info('텔레그램 요청 못 물음(%d번째): %s', self._pc_fails, why)
                    if self._pc_fails >= self.PC_POLL_WARN:
                        self.pc_note = (f'텔레그램 요청 못 받음: {_download_error(e) if isinstance(e, BrokerError) else RETRY_LATER}'
                                        f' ({why}) — 계속 다시 확인합니다')
                return False
            with self._mu:
                self._pc_fails, self.pc_note = 0, None
            if not job:
                return False
            try:
                threading.Thread(target=self._pc_work, args=(broker, job, root), daemon=True).start()
                started = True
            except RuntimeError:  # 스레드를 못 띄움: 가져간 요청이 '받는 중'으로 남지 않게
                self._pc_finish(broker, job['id'], 'failed', error='업로더가 일을 시작하지 못했습니다 — 업로더를 껐다 켠 뒤 다시 요청하세요')
            return True
        finally:
            if not started:
                with self._mu:
                    self.pc_busy = False

    def _pc_finish(self, broker, jid, status: str, **kw) -> bool:
        """12-17 점검: 끝 알림은 몇 번 다시(N1Log.finish처럼) — 예전엔 'done' 알림 한 번 실패로 성공한 일이 실패로 보고됐다."""
        for i in range(4):
            try:
                broker.pc_job_update(jid, status, **kw)
                return True
            except Exception as e:  # noqa: BLE001
                logging.getLogger(LOGGER_NAME).warning('텔레그램 결과 보내기 실패(%d): %s %s', i + 1, type(e).__name__,
                                                       getattr(e, 'status', ''))
                if i < 3:
                    time.sleep(self.PC_FINISH_WAIT)
        self.report('텔레그램 요청 결과 보내기', f'텔레그램 요청 {jid}번은 이 PC에서 {"끝났" if status == "done" else "실패했"}지만 결과를 서버에'
                    ' 못 보냈습니다 — 텔레그램에는 잠시 뒤 실패로 보일 수 있습니다. 그 PC 업로더 화면·받는 곳을 확인하세요.', 'pc_job_update')
        return False

    PC_FINISH_WAIT = 3

    def _pc_work(self, broker, job: dict, root: str) -> None:
        stop = threading.Event()

        def beats():  # 서버는 10분 넘게 소식 없는 '받는 중'을 실패로 닫는다 — 큰 SHP도 1분마다 살아 있음을
            while not stop.wait(60):
                try:
                    broker.pc_job_update(job['id'], 'running')
                except Exception:  # noqa: BLE001
                    pass
        try:
            threading.Thread(target=beats, daemon=True).start()
            if job.get('kind') == 'upload':
                result = self._pc_upload(job)
            else:
                result, why = self._pc_romio(broker, job)
                if result is None:
                    result = _pc_fetch(broker, job, root) + (f' — {why}' if why else '')
        except Exception as e:  # noqa: BLE001 — 이유를 서버(→ 텔레그램)로. 경로·토큰이 섞일 수 있어 가린다
            stop.set()
            from ci.redact import redact
            # 12-16: 'BrokerError'만으로는 원인을 몰랐다(SHP 1번) — 서버 답의 종류·상태를 같이
            reason = (e.args[0] if isinstance(e, UserError) and e.args
                      else f'받기 실패(서버 {e.kind} {e.status or ""}{" " + e.reason if e.reason else ""}) — {_download_error(e)}'
                      if isinstance(e, BrokerError)
                      else f'받기 실패 — {os_cause(e)}' if isinstance(e, OSError)
                      else f'받기 실패({type(e).__name__})')
            logging.getLogger(LOGGER_NAME).warning('텔레그램 받기 %s번 실패: %s %s %s %s', job.get('id'), type(e).__name__,
                                                   getattr(e, 'kind', ''), getattr(e, 'status', ''), getattr(e, 'errno', ''))
            self._pc_finish(broker, job.get('id'), 'failed', error=redact(str(reason))[:500])
        else:
            stop.set()
            logging.getLogger(LOGGER_NAME).info('텔레그램 받기 %s번 끝: %s', job.get('id'), job.get('kind'))
            self._pc_finish(broker, job['id'], 'done', result=result)  # 일은 됐다 — 알림을 못 보내도 실패로 바꾸지 않는다
        finally:
            stop.set()
            with self._mu:
                self.pc_busy = False

    def _pc_romio(self, broker, job: dict) -> tuple[str | None, str | None]:
        """12-16(사용자 「etc나 통제정보는 업로더에 기본으로 등록한 폴더에 자동으로」): 폴더를 따로 안 정했으면 버튼과 같은 자리 —
        ETC = ROMIO\\DB\\etc.db(백업 뒤 덮어쓰기), 통제정보 = ROMIO\\shape. → (결과 한 줄, None). 그 자리에 못 넣으면 (None, 이유) —
        ROMIO 없음 · 안 올린 etc.db 입력이 있음(12-09 사고 — 덮어쓰지 않는다) · 그날이 가장 최근 통제정보가 아님 → 받는 곳에."""
        kind = job.get('kind')
        if kind not in ('etc', 'control') or job.get('folder'):
            return None, None
        # 12-17 점검: 요청 값은 busy를 잡기 전에 — 예전엔 잡은 뒤 job['day'].replace가 터지면 etc_busy가 영영 True(버튼·자동 받기 멈춤)
        day = str(job['day'])
        ymd = day.replace('-', '')
        if not _valid_day(ymd):
            raise UserError(f'날짜가 이상합니다: {day}')
        with self._mu:
            romio = self.romio or self.cfg.get('romio')
            if not romio or not os.path.isdir(romio):
                return None, 'ROMIO 폴더가 정해지지 않아 받는 곳에 저장'
            if kind == 'etc':
                if self.etc_busy:
                    raise UserError(ETC_GET_BUSY)
                if not self._etc_auto_ok():
                    return None, '이 PC etc.db에 아직 안 올린 입력이 있어 덮어쓰지 않고 받는 곳에 저장'
                self.etc_busy, self.etc_note, self._etc_pending = True, None, False
            else:
                if self.ci_busy:
                    raise UserError(CI_GET_BUSY)
                self.ci_busy, self.etc_note = True, None
        if kind == 'etc':
            ok = self._etc_get_work(broker, romio, ymd)
        else:
            ok = self._ci_get_work(broker, romio, day)
        with self._mu:
            note = self.etc_note
        if ok:
            return note, None
        if kind == 'control':  # 그날이 가장 최근 것이 아니면 ROMIO\shape(지금 쓰는 것)를 옛날 것으로 바꾸지 않는다
            return None, 'ROMIO\\shape에는 가장 최근 통제정보만 넣어 받는 곳에 저장'
        raise UserError(note or ETC_GET_FAILED)

    def n1_poll(self) -> bool:
        """켜져 있고 쉬는 중이면 대기 요청 하나를 가져가 올린다 → 가져갔으면 True. 가져간 뒤 시작을 못 하면 그 요청을 실패로 닫는다."""
        with self._mu:
            token = self.cfg.get('token')
            if not self.cfg.get('n1_worker') or self.n1_busy or not token or not self.cfg.get('download_root'):
                return False
            broker = self.broker_factory(token)
        job = broker.n1_claim(N1_WORKER)
        if not job:
            return False
        try:
            self.n1_upload(use_r=bool(job.get('use_r', True)), day=job['day'].replace('-', ''), request_id=job['id'])
        except Exception as e:  # noqa: BLE001 — 바쁨·설정 없음 등: 요청이 running으로 남지 않게
            try:
                from ci.redact import redact
                broker.n1_update(job['id'], 'failed', error=redact(str(e.args[0] if e.args else type(e).__name__))[:500])
            except Exception:  # noqa: BLE001
                pass
        return True

    def n1_upload(self, use_r: bool = True, day: str | None = None, request_id: int | None = None) -> None:
        """12-09 [N1 업로드](관리자 업로더 — 받는 곳 download_root가 정해진 PC): 고른 날 공사정보 geojson 폴더를 iWizard
        「OCI 데이터 업로드」로 올린다. 그 폴더가 없으면 공사정보 zip을 받아 {받는 곳}/N1_Road_control/에 푼다. 뒤 스레드, 진행은 n1_note.
        use_r=False = 앞서 끊긴 적이 있어도 _R 없이 {날}_1(창에서 물어본 답).
        12-16: day(YYYYMMDD)·request_id = 요청으로 온 것(n1_poll). 손으로 누르면 기록 한 줄을 새로 만든다(n1_manual)."""
        with self._mu:
            if self.n1_busy:
                raise Busy(N1_BUSY)
            token, root = self.cfg.get('token'), self.cfg.get('download_root')
            if not token or not root:
                raise UserError(DOWNLOAD_ADMIN_ONLY)
            day = day or self._day()
            self.n1_busy, self.n1_note = True, N1_RUN.format(day=day, step='준비')
            broker = self.broker_factory(token)
            exe = self.cfg.get('iwizard_exe') or ''
        try:
            threading.Thread(target=self._n1_work, args=(broker, root, day, exe, use_r, request_id), daemon=True).start()
        except BaseException:
            with self._mu:
                self.n1_busy, self.n1_note = False, None
            raise

    def _n1_work(self, broker, root: str, day: str, exe: str, use_r: bool = True, request_id: int | None = None) -> None:
        from ci import iwizard_oci as oci
        iso = f'{day[:4]}-{day[4:6]}-{day[6:]}'
        if request_id is None:
            try:
                request_id = broker.n1_manual(N1_WORKER, iso)
            except Exception as e:  # noqa: BLE001 — 기록을 못 만들어도 업로드는 한다
                logging.getLogger(LOGGER_NAME).warning('N1 기록 만들기 실패: %s', type(e).__name__)
        live = N1Log(broker, request_id, os.path.join(root, 'N1_Road_control', 'logs', f'{day}_{request_id or "local"}.txt'))

        def step(text):
            with self._mu:
                self.n1_note = N1_RUN.format(day=day, step=text)
            live.step(text)
        stop = threading.Event()

        def beats():  # iWizard 켜기·로그인처럼 글이 안 바뀌는 동안에도 1분마다 살아 있음을(서버 10분 상한)
            while not stop.wait(N1Log.HEARTBEAT):
                live.beat()
        threading.Thread(target=beats, args=(), daemon=True).start()
        sent = True  # 끝 알림을 서버에 보냈나
        try:
            with self._mu:  # 12-17 점검: 지난번 iWizard 업로드 중 PC가 꺼졌다(표시가 남음) — 끊긴 업로드로 보고 _R{n}을 올린다
                started = dict(self.cfg.get('n1_started') or {})
                if started.pop(day, None) is not None:
                    fails = dict(self.cfg.get('n1_fail') or {})
                    fails[day] = int(fails.get(day) or 0) + 1
                    self.cfg['n1_fail'], self.cfg['n1_started'] = fails, started
                    self._save_quiet()
                    logging.getLogger(LOGGER_NAME).warning('N1 %s: 지난 업로드가 끝 기록 없이 끊김 → 실패 %d', day, fails[day])
            folder = oci.n1_dir(root, day)
            if not folder.is_dir():
                step('공사정보 받는 중')
                try:
                    data = broker.road_control_get(iso)
                except BrokerError as e:
                    raise UserError(N1_NO_FILE.format(day=day) if e.status == 404 else _download_error(e)) from None
                z = folder.parent.parent / f'N1_road_control_{day}.zip'
                z.parent.mkdir(parents=True, exist_ok=True)
                z.write_bytes(data)
                oci.extract_n1(z, root, day)
            if not any(folder.glob('*.geojson')):
                raise UserError(N1_NO_GEOJSON.format(path=folder))
            step('PAR 확인')
            par = broker.n1_par()
            if not par:
                raise UserError(N1_NO_PAR)
            with self._mu:
                fails = int((self.cfg.get('n1_fail') or {}).get(day) or 0) if use_r else 0
            name = oci.upload_name(day, fails)
            if not exe:
                from ci.iwizard_preview import DEFAULT_EXE
                exe = str(DEFAULT_EXE)
            step(f'업로드명 {name}')
            live.start_wizard()  # 12-16 그새 [취소]됐으면 여기서 멈춘다(iWizard 안 켬)
            with self._mu:  # 12-17 점검: 켜기 직전 표시 — 끝(성공·실패)에 지운다. 남아 있으면 다음 번이 _R을 올린다
                self.cfg['n1_started'] = {**(self.cfg.get('n1_started') or {}), day: request_id or 0}
                self._save_quiet()
            oci.n1_upload(exe, par, folder, name, log=step, on_log=live.wizard)
            stop.set()
            sent = live.finish('done', name=name)  # 리뷰: 기록 먼저(설정 저장이 실패해도 업로드는 끝난 것)
            with self._mu:
                left = {k: v for k, v in (self.cfg.get('n1_fail') or {}).items() if k != day}
                self.cfg['n1_fail'] = left
                self.n1_note = N1_DONE.format(day=day, name=name)
                self._save_quiet()
        except N1Cancelled as e:
            stop.set()
            live.lines.append(f'{time.strftime("%H:%M:%S")} {e.args[0]}')
            live._write(live.text())  # 서버는 이미 '취소' — 이 PC 기록 파일만
            with self._mu:
                self.n1_note = N1_FAILED.format(day=day, reason=e.args[0])
        except Exception as e:  # noqa: BLE001 — 화면에 이유 한 줄, 업로드 중간에 끊겼으면(partial) 다음엔 _R{n}
            stop.set()
            logging.getLogger(LOGGER_NAME).warning('N1 업로드 실패: %s', type(e).__name__)
            partial = isinstance(e, oci.UploadFailed) and e.partial
            reason = e.args[0] if isinstance(e, UserError) and e.args else str(e)[:200] or type(e).__name__
            live.step(f'실패: {reason}')
            sent = live.finish('failed', error=reason, partial=partial)
            with self._mu:
                if partial:
                    fails = dict(self.cfg.get('n1_fail') or {})
                    fails[day] = int(fails.get(day) or 0) + 1
                    self.cfg['n1_fail'] = fails
                    self._save_quiet()
                self.n1_note = N1_FAILED.format(day=day, reason=reason) + (N1_FAILED_PARTIAL if partial else '')
        finally:
            stop.set()
            with self._mu:
                started = dict(self.cfg.get('n1_started') or {})
                if started.pop(day, None) is not None:
                    self.cfg['n1_started'] = started
                    self._save_quiet()
                if not sent:  # 12-17 점검: 끝 기록을 못 보냄 — 웹 N1 기록이 '진행 중'으로 남다 10분 뒤 실패로 보인다
                    self.n1_note = (self.n1_note or '') + N1_NOT_SENT
                self.n1_busy = False
            if not sent:
                self.report('N1 업로드 결과 보내기', f'{day} N1 업로드 결과를 서버에 못 보냈습니다. 웹 N1 기록이 실패로 보여도 '
                            '그 PC 업로더 화면의 결과가 맞습니다 — 받는 곳 N1_Road_control\\logs 기록 파일을 확인하세요.', 'n1_update')

    def _save_quiet(self) -> None:
        """_mu 안에서 — 설정 저장 실패가 N1 결과 기록을 막지 않게."""
        try:
            save(self.sd, self.cfg)
        except OSError as e:
            logging.getLogger(LOGGER_NAME).warning('설정 저장 실패: %s errno=%s', type(e).__name__, e.errno)

    REPORT_EVERY = 30 * 60

    def _report_os(self, place: str, e: OSError) -> None:
        """잠김(ROMIO가 쥠)·디스크 꽉 참만 관리자에게 — 사람이 손써야 풀린다."""
        if isinstance(e, PermissionError) or e.errno == errno.ENOSPC or getattr(e, 'winerror', None) in (32, 33, 39, 112):
            self.report(place, f'{place} 못 함 ({N1_WORKER}): {os_cause(e)}', f'{type(e).__name__} errno={e.errno}')

    def report(self, place: str, message: str, detail: str = '') -> None:
        """12-17 점검: 관리자에게 오류 알림(서버 error_report) — 뒤 스레드, 어떤 실패도 올리지 않는다. 같은 place는 30분에 한 번."""
        try:
            with self._mu:
                token = self.cfg.get('token')
                now = time.monotonic()
                last = self._reported.get(place)
                if not token or (last is not None and now - last < self.REPORT_EVERY):
                    return
                self._reported[place] = now
            broker = self.broker_factory(token)

            def send():
                try:
                    broker.error_report(place, message, detail, socket.gethostname())
                except Exception as e:  # noqa: BLE001 — 알림은 덤(옛 서버 400·오프라인)
                    logging.getLogger(LOGGER_NAME).info('오류 알림 못 보냄: %s', type(e).__name__)
            threading.Thread(target=send, daemon=True).start()
        except Exception as e:  # noqa: BLE001
            logging.getLogger(LOGGER_NAME).info('오류 알림 준비 실패: %s', type(e).__name__)

    def make_backup_folder(self, root: str) -> str:
        """12-09(사용자 「영상 백업 폴더 … 설정한 경로 아래에 날짜_조사자이름」): 백업 경로 아래 {고른 날 YYYYMMDD}_{이름} 폴더를
        만들고(있으면 그대로) 탐색기로 연다. 경로를 저장한다. 돌려주는 것 = 안내 한 줄."""
        root = os.path.normpath(root.strip()) if root and root.strip() else ''
        if not os.path.isabs(root) or not os.path.isdir(root):
            raise UserError(BACKUP_ROOT_BAD)
        with self._mu:
            name, day = (self.cfg.get('name') or '').strip(), self._day()
            if self.cfg.get('backup_dir') != root:
                self.cfg['backup_dir'] = root
                save(self.sd, self.cfg)
        if not name:
            raise UserError(BACKUP_NO_NAME)
        path = os.path.join(root, f'{day}_{name}')
        existed = os.path.isdir(path)
        try:
            os.makedirs(path, exist_ok=True)
        except OSError:
            raise UserError(BACKUP_FAILED.format(path=path)) from None
        try:
            os.startfile(path)  # noqa: S606 — 만든 폴더를 탐색기로(못 열어도 폴더는 있다)
        except (OSError, AttributeError):
            pass
        return (BACKUP_EXISTS if existed else BACKUP_MADE).format(path=path)

    def remember_folder(self, field: str, path: str) -> bool:
        key = self.PICK_KEYS.get(field)
        if not key or not path:
            return False
        path = os.path.normpath(path)
        ok = _is_romio(path) if key == 'romio' else os.path.isdir(path)
        if not ok:
            return False
        with self._mu:
            if self.cfg.get(key) != path:
                self.cfg[key] = path
                save(self.sd, self.cfg)
            if key == 'romio':
                self.romio, self.romio_rejected = path, False
        return True

    def launch_video(self, video_dir: str) -> str | None:
        """127차 [영상 변환]: 영상 프로그램 폴더를 저장하고 설정을 채워 띄운다(별도 프로세스 — 올리는 중에도 된다).
        돌려주는 것 = 덧붙일 안내(None = 그대로 띄움). 폴더가 틀리면 UserError, 저장도 안 한다."""
        video_dir = os.path.normpath(video_dir) if video_dir else ''
        if not os.path.isabs(video_dir) or not os.path.isfile(os.path.join(video_dir, video.LAUNCHER)):
            raise UserError(VIDEO_NO_LAUNCHER)
        with self._mu:
            saved = self.cfg.get('romio')
            romio = saved if saved and _is_romio(saved) else self.romio or find_romio()  # _read와 같은 순서
            name, day = self.cfg.get('name', ''), self._day()
            if self.cfg.get('video_dir') != video_dir:
                self.cfg['video_dir'] = video_dir
                save(self.sd, self.cfg)
        if not romio:
            raise UserError(ROMIO_NOT_FOUND)
        try:
            return video.launch(video_dir, romio, day, name)
        except video.VideoError as e:
            raise UserError(e.args[0]) from None

    # ---------- 128차 자동 받기 ----------
    def start_auto(self) -> None:
        """__main__이 한 번 부른다: AUTO_DL_SECONDS마다 auto_tick(테스트는 auto_tick을 바로 부른다)."""
        def tick():
            for fn in (self.auto_tick, self.morning_tick, self.etc_new_tick):
                try:
                    fn()
                except Exception as e:  # 타이머가 죽지 않게. 타입만(S7)
                    logging.getLogger(LOGGER_NAME).error('자동 받기 실패: %s', type(e).__name__)
            with self._mu:
                if not self._closed:
                    self._auto_timer = self._after(AUTO_DL_SECONDS, tick)
        with self._mu:
            self._auto_timer = self._after(AUTO_DL_SECONDS, tick)

    def auto_tick(self) -> bool:
        """받는 폴더가 있는 PC: 오늘 (전원 제출 또는 [오늘 마감]) + 병합 '완료' + 아직 안 받은 병합이면 download(오늘). 받기 시작 = True.
        조사자 토큰이면(403) 그날은 더 안 묻는다. 올리는 중·받는 중(Busy)·오프라인은 다음 차례에."""
        day = self.today()
        with self._mu:
            token = self.cfg.get('token')
            if self._closed or not self.cfg.get('download_root') or not token or self.auto_off == day:
                return False
            closed = self.closed_day == day
        try:
            st = self.broker_factory(token).etc_merge_status(f'{day[:4]}-{day[4:6]}-{day[6:]}')
        except BrokerError:
            return False
        if st.get('status') != '완료' or not (st.get('all_in') or closed) or self.auto_got == (day, st.get('seq')):
            return False
        try:
            self.download(day)
        except Busy:
            return False
        with self._mu:
            self.auto_got, self.auto_day = (day, st.get('seq')), day
        return True

    def morning_tick(self, now: datetime.datetime | None = None) -> list[str]:
        """180차(사용자 「etc랑 통제 정보 아침 6시에 자동으로 해당 폴더로」): 누구나, ROMIO 폴더가 정해진 PC.
        MORNING_HOUR 뒤 첫 차례에 ETC(→ROMIO\\DB\\etc.db)와 그날 통제정보(→ROMIO\\shape)를 받는다 — 버튼과 같은 일.
        통제정보는 서버가 5시대에 URL에서 가져온 '그날' 것만(아직이면 MORNING_RETRY마다 다시). 실패(오프라인·파일 잠김)도
        MORNING_RETRY마다 다시, MORNING_UNTIL시까지. 받으면 config morning_got에 적어 다시 켜도 그날은 또 안 받는다.
        올리는 중·받는 중이면 다음 차례에(etc.db는 조사DB 업로드가 같이 올리는 파일). 시작한 것 이름 목록을 돌려준다."""
        now = now or datetime.datetime.now()
        day = self.today()
        iso = f'{day[:4]}-{day[4:6]}-{day[6:]}'
        if not MORNING_HOUR <= now.hour < MORNING_UNTIL:
            return []
        with self._mu:
            if (self._closed or not self.cfg.get('token') or self.busy or self.downloading or self.updating or self.vdb_busy
                    or not (self.romio or self.cfg.get('romio'))):
                return []
            got = self.cfg.get('morning_got') if isinstance(self.cfg.get('morning_got'), dict) else {}
            if got.get('day') != day:
                got = {'day': day}
            done = {'etc': got.get('etc') or self._etc_got == day, 'ci': got.get('ci') or self._ci_got == iso}
            if done != {k: got.get(k, False) for k in done}:
                self.cfg['morning_got'] = {'day': day, **done}
                save(self.sd, self.cfg)
            t = time.monotonic()
            due = [k for k in ('etc', 'ci') if not done[k] and not (self.etc_busy if k == 'etc' else self.ci_busy)
                   and t - self._morning_try.get(k, -MORNING_RETRY) >= MORNING_RETRY]
            if 'etc' in due and not self._etc_auto_ok():  # 12-09: 안 올린 입력이 있으면 아침에도 덮어쓰지 않는다(올리면 다음 차례에)
                due.remove('etc')
                self.etc_note = ETC_AUTO_HELD
            for k in due:
                self._morning_try[k] = t
        started = []
        for k in due:
            try:
                self.etc_get() if k == 'etc' else self.control_info_get(only_day=iso)
                started.append(k)
            except (Busy, UserError):
                pass
        return started

    def etc_new_tick(self) -> bool:
        """182차: 새 ETC 병합 완료를 봤으면(_fetch_notice, 10분마다) [ETC 다운받기]와 같은 일 — ROMIO\\DB\\etc.db 덮어쓰기.
        올리는 중·받는 중·ROMIO 없음이면 기다렸다 다음 차례(AUTO_DL_SECONDS)에. 시작했으면 True."""
        with self._mu:
            if (not self._etc_pending or self._closed or self.busy or self.downloading or self.updating or self.vdb_busy
                    or self.etc_busy or not (self.romio or self.cfg.get('romio'))):
                return False
            if not self._etc_auto_ok():  # 12-09: 남의 병합 완료로 내 안 올린 입력을 덮어쓰지 않는다 — 올리면 다음 차례에 받는다
                self.etc_note = ETC_AUTO_HELD
                return False
        try:
            self.etc_get()
        except (Busy, UserError):
            return False
        return True

    def _etc_auto_ok(self) -> bool:
        """_mu 안. 12-09: 자동으로 덮어써도 되나 — etc.db가 없거나, 지금 지문이 '받은 직후' 또는 '업로드에 담긴 때' 것이면."""
        fp = _etc_fp(self.romio or self.cfg.get('romio'))
        return fp is None or fp in (self.cfg.get('etc_safe_fp') or [])

    def _remember_etc_safe(self, romio: str | None) -> None:
        """_mu 안. 지금 etc.db 지문을 '덮어써도 되는 것'으로(최근 3개)."""
        fp = _etc_fp(romio)
        if fp:
            self.cfg['etc_safe_fp'] = ([x for x in self.cfg.get('etc_safe_fp') or [] if x != fp] + [fp])[-3:]
            self._save_quiet()  # 12-17 점검: 못 써도 받기·업로드는 그대로(다음 자동 받기만 보수적으로 멈춤)

    def close_day(self) -> None:
        """128차 [오늘 마감](관리자 PC): 그날을 마감으로 기억하고 다시 병합을 요청한다 — 끝나면 auto_tick이 받는다."""
        day = self.today()
        with self._mu:
            token = self.cfg.get('token')
            if not self.cfg.get('download_root') or not token:
                raise UserError(DOWNLOAD_ADMIN_ONLY)
        try:
            self.broker_factory(token).etc_merge_request(f'{day[:4]}-{day[4:6]}-{day[6:]}')
        except BrokerError as e:
            raise UserError(_download_error(e)) from None
        with self._mu:
            self.closed_day, self.auto_note = day, CLOSE_DAY_WAIT

    def _get_romio(self) -> str:
        """_mu 안. 176차 내려받기 자리 = 정해 둔 ROMIO 폴더(없으면 UserError)."""
        romio = self.romio or self.cfg.get('romio')
        if not romio or not os.path.isdir(romio):
            raise UserError(NO_ROMIO_FOR_GET)
        return romio

    def etc_get(self) -> None:
        """136차 [ETC 다운받기](누구나): 오늘부터 ETC_GET_DAYS일 거슬러 가장 최근 병합본을 Drive에서 바로 받는다.
        176차(사용자 11-30 「romeo 폴더 경로에 있는 db 폴더에 … etc.db이고 기존 파일에 덮어쓰기」): ROMIO\\DB\\etc.db에 덮어쓴다.
        (그 etc.db는 조사DB 업로드가 날짜와 상관없이 같이 올리는 파일 — 사용자가 알고 고름: 「그냥 덮어쓰기」.)"""
        with self._mu:
            if self.etc_busy:
                raise Busy(ETC_GET_BUSY)
            token = self.cfg.get('token')
            if not token:
                raise UserError(ETC_GET_FAILED)
            romio = self._get_romio()
            self.etc_busy, self.etc_note = True, None
            self._etc_pending = False  # 182차: 손·아침·자동 누구든 받기 시작하면 가장 최근 병합본을 받으니 기다리던 것도 끝
            broker = self.broker_factory(token)
        try:
            threading.Thread(target=self._etc_get_work, args=(broker, romio, self.today()), daemon=True).start()
        except BaseException:
            with self._mu:
                self.etc_busy = False
            raise

    def control_info_get(self, only_day: str | None = None) -> None:
        """176차 [통제정보 다운받기](누구나): 내 도시 가장 최근 통제정보 zip을 ROMIO\\shape에 풀어 덮어쓴다.
        180차 only_day('YYYY-MM-DD', 아침 자동 받기): 가장 최근 것이 그날이 아니면 받지 않는다(서버가 아직 못 가져옴 — 다음에 다시)."""
        with self._mu:
            if self.ci_busy:
                raise Busy(CI_GET_BUSY)
            token = self.cfg.get('token')
            if not token:
                raise UserError(CI_GET_FAILED)
            romio = self._get_romio()
            self.ci_busy, self.etc_note = True, None
            broker = self.broker_factory(token)
        try:
            threading.Thread(target=self._ci_get_work, args=(broker, romio, only_day), daemon=True).start()
        except BaseException:
            with self._mu:
                self.ci_busy = False
            raise

    def _ci_get_work(self, broker: Broker, romio: str, only_day: str | None = None) -> bool:
        note, last, ok = CI_GET_FAILED, None, False
        dest = os.path.join(romio, 'shape')
        try:
            st = broker.control_info_mine()
            ci = _ci_latest(st)
            if not ci or (only_day and ci[1] != only_day):
                note = CI_GET_NONE if not ci else CI_NOT_YET.format(day=only_day[5:])
                if ci:
                    last = ci[1][5:]
                return False
            city_id, day, size = ci
            names = control_info.extract_flat(control_info.fetch_zip(broker, city_id, day, size), dest)
            gone, stuck = control_info.remove_older(dest, day)  # 다 푼 뒤에만 — 받기 실패면 옛 파일이 그대로 남는다
            old = (CI_OLD_REMOVED.format(n=gone) if gone else '') + (CI_OLD_STUCK.format(n=stuck) if stuck else '')
            note, last, ok = CI_GET_DONE.format(day=day[5:], n=len(names), old=old, path=dest), day[5:], True
            with self._mu:
                self._ci_got = day
        except PermissionError as e:
            logging.getLogger(LOGGER_NAME).warning('통제정보 덮어쓰기 잠김: errno=%s', e.errno)
            note = CI_GET_LOCKED.format(path=dest)
            self._report_os('통제정보 받기', e)
        except BrokerError as e:  # 12-17 점검: 이유를 로그에, 인터넷 문제가 아니면 화면에도
            logging.getLogger(LOGGER_NAME).warning('통제정보 받기 서버 실패: %s', e)
            if e.kind != 'offline':
                note = f'통제정보를 받지 못했습니다. {_why(e)}'
        except ConnectionError:  # 빈 조각(fetch_zip) — 인터넷 문제, note = CI_GET_FAILED
            logging.getLogger(LOGGER_NAME).warning('통제정보 받기 끊김')
        except OSError as e:
            logging.getLogger(LOGGER_NAME).error('통제정보 받기 실패: %s errno=%s', type(e).__name__, e.errno)
            note = f'통제정보를 받지 못했습니다. {os_cause(e)}'
            self._report_os('통제정보 받기', e)
        except Exception as e:  # 타입만(경로·토큰이 메시지에 있을 수 있음). 깨진 zip·연결 끊김 포함
            logging.getLogger(LOGGER_NAME).error('통제정보 받기 실패: %s', type(e).__name__)
        finally:
            with self._mu:
                self.ci_busy, self.etc_note = False, note
                if last:
                    self._ci_last = last
                    self._keep_last()
        return ok

    def _vdb_view(self) -> dict:
        """_mu 안. 152차 [영상조사DB] 탭: 고른 폴더(조사DB와 같은 구조) 한 줄 — [조사 날짜]·[등록할 조사자]·올릴 파일 수·상태."""
        root = self.cfg.get('video_db_dir', '')
        rows = []
        for d, label, p in self._vdb_targets(root):
            cands = video_db.candidates(p)
            keys = self._vdb_keys(p, cands)
            kept, dropped = video_db.collect_sel(p, keys, self.rules)
            rows.append({'day': f'{d[:4]}-{d[4:6]}-{d[6:]}', 'label': label, 'status': self.vdb_status.get(p, ''),
                         'files': count_label(len(kept)), 'cands': video_db.cand_rows(cands, keys),  # 12-13 고르기 목록
                         'etc': any(it.rel == 'DB/etc.db' for it in kept), 'dropped': [it.rel for it in dropped]})
        cands = video_db.candidates(root) if root else []
        days = sorted({c['day'] for c in cands if c['day'] and _valid_day(c['day'])} | {self.today()}, reverse=True)
        return {'dir': root, 'busy': self.vdb_busy, 'rows': rows, 'day': self._vdb_the_day(root),
                'days': [f'{d[:4]}-{d[4:6]}-{d[6:]}' for d in days], 'label': self._vdb_who(),
                'names': sorted(set(self.cfg['accounts']) | ({self.cfg['name']} if self.cfg.get('name') else set())),
                'city': self.cfg.get('vdb_city')}

    def _vdb_who(self) -> str:
        return self._vdb_label or self.cfg.get('name') or ''

    def vdb_cities(self) -> list[dict]:
        """12-17 영상조사DB [도시] 목록 [{id, name}] — 로그인한 사람으로 묻는다."""
        token = self.cfg.get('token')
        if not token:
            raise UserError(VDB_AUTH)
        return self.broker_factory(token).cities()

    def vdb_city_set(self, city: dict | None) -> None:
        """12-17 사용자 「영상 조사db는 올릴 때 지역 넣을 수 있게 … 마지막 입력한 도시 쭉 기억되게」: 고른 도시 {id, name}(None = 지움)를 config에."""
        with self._mu:
            if city:
                self.cfg['vdb_city'] = {'id': int(city['id']), 'name': str(city['name'])}
            else:
                self.cfg.pop('vdb_city', None)
            self._save_quiet()

    def _vdb_the_day(self, root: str) -> str:
        """_mu 안. 영상 탭 [조사 날짜]: 고른 날, 아니면 폴더 안 최신 날짜(오늘보다 뒤면 오늘), 없으면 오늘."""
        if self._vdb_day:
            return self._vdb_day
        today = self.today()
        days = [c['day'] for c in video_db.candidates(root) if c['day'] and _valid_day(c['day']) and c['day'] <= today] if root else []
        return max(days) if days else today

    def vdb_set(self, label: str | None = None, day: str | None = None) -> None:
        """12-13 영상 탭 [등록할 조사자]·[조사 날짜](yyyymmdd — 오늘 ~ VDB_DAYS_BACK일 전, 중개 함수 내려받기 범위와 같음)."""
        today = self.today()
        if day is not None and (not isinstance(day, str) or not _valid_day(day) or not _shift(today, -VDB_DAYS_BACK) <= day <= today):
            raise UserError(VDB_DAY_BAD)
        if label is not None and (not isinstance(label, str) or not 0 < len(label.strip()) <= 40
                                  or re.search(r'[\\/:*?"<>|()]', label)):
            raise UserError(VDB_LABEL_BAD)
        with self._mu:
            if day is not None:
                self._vdb_day = day
            if label is not None:
                self._vdb_label = label.strip()

    def _vdb_keys(self, path: str, cands: list[dict]) -> set[str]:
        """_mu 안. 고른 것 — 이 폴더에서 아직 안 건드렸으면 최신 날짜 기본(새 날 파일이 생기면 그 날로 따라감)."""
        pick = self._vdb_pick
        return pick[1] if pick and pick[0] == path else video_db.default_keys(cands)

    def vdb_toggle(self, key: str) -> None:
        """12-13 [영상조사DB] 체크 한 줄 켜기·끄기."""
        with self._mu:
            path = self.cfg.get('video_db_dir', '')
            cands = video_db.candidates(path)
            if key not in {c['key'] for c in cands}:
                return
            self._vdb_pick = (path, self._vdb_keys(path, cands) ^ {key})

    def _vdb_targets(self, root: str) -> list[tuple[str, str, str]]:
        name = self._vdb_who()
        return [(self._vdb_the_day(root), name, root)] if name and video_db.is_romio(root) else []

    def video_db_upload(self, folder: str | None = None) -> None:
        """152차 [영상조사DB 올리기]: 찾은 폴더를 차례로(날짜순) 올린다 — 뒤에서. 같은 내용은 서버가 건너뛴다.
        folder = 칸에 쓴 경로(있으면 먼저 저장 — [찾기]로 고른 것은 이미 저장됨)."""
        if folder:
            self.remember_folder('vdb-dir', folder)
        with self._mu:
            if self.vdb_busy:
                raise Busy(VDB_BUSY)
            if self.busy or self.updating:
                raise Busy(VDB_BLOCKED)
            token = self.cfg.get('token')
            if not token:
                raise UserError(VDB_AUTH)
            dbs = self._vdb_targets(self.cfg.get('video_db_dir', ''))
            if not dbs:
                raise UserError(PAGE_TEXT['vdb_empty'])
            dbs = [(d, label, p, self._vdb_keys(p, video_db.candidates(p))) for d, label, p in dbs]  # 누른 때 고른 것
            city_id = (self.cfg.get('vdb_city') or {}).get('id')  # 12-17 고른 도시(없으면 도시 없이)
            self.vdb_busy = True
            self.vdb_status = {p: VDB_WAIT for _, _, p, _ in dbs}
            broker = self.broker_factory(token)
        try:
            threading.Thread(target=self._vdb_work, args=(broker, dbs, city_id), daemon=True).start()
        except BaseException:
            with self._mu:
                self.vdb_busy = False
            raise

    def _vdb_work(self, broker: Broker, dbs: list[tuple[str, str, str, set[str]]], city_id: int | None = None) -> None:
        try:
            for day, label, path, keys in dbs:
                with self._mu:
                    self.vdb_status[path] = VDB_RUN
                try:
                    job, _ = video_db.upload_db(broker, self.sd, day, label, path, self.rules, keys, city_id)
                    note = VDB_NOFILE if job is None else VDB_DONE if job.state == 'done' else (
                        VDB_OFFLINE if job.state == 'offline' else VDB_AUTH if job.state == 'auth' else VDB_FAIL)
                except Exception as e:  # noqa: BLE001 — 한 폴더가 실패해도 다음 폴더는 올린다. 타입만 남긴다(경로가 메시지에 있을 수 있음)
                    logging.getLogger(LOGGER_NAME).error('영상조사DB 올리기 실패: %s', type(e).__name__)
                    note = e.args[0] if isinstance(e, UserError) and e.args else VDB_FAIL  # 12-17 점검: 못 읽은 파일·할 일
                with self._mu:
                    self.vdb_status[path] = note
                if note == VDB_AUTH:
                    break
        finally:
            with self._mu:
                self.vdb_busy = False

    def _etc_get_work(self, broker: Broker, romio: str, today: str) -> bool:
        note, ok = ETC_GET_FAILED, False
        db_dir = os.path.join(romio, 'DB')
        full = os.path.join(db_dir, 'etc.db')
        tmp = os.path.join(db_dir, '.ksa_etc_get')  # 다 받고 md5가 맞을 때만 etc.db와 바꿔 끼운다
        try:
            for i in range(ETC_GET_DAYS):
                day = _shift(today, -i)
                f = broker.etc_merged_file(f'{day[:4]}-{day[4:6]}-{day[6:]}')
                if f:
                    break
            else:
                note = ETC_GET_NONE
                return False
            listing = {'files': [{'id': f['id'], 'path': 'etc.db', 'size': f['size'], 'md5': f['md5']}],
                       'access_token': f['access_token']}
            relist = lambda: broker.etc_merged_file(f'{day[:4]}-{day[4:6]}-{day[6:]}') or {'access_token': ''}
            shutil.rmtree(tmp, ignore_errors=True)  # 지난번에 끊긴 찌꺼기
            os.makedirs(tmp)
            r = download_day(listing, tmp, drive_fetch, relist, lambda *_: None)
            if not r['got']:  # 12-17 점검: 예전엔 이유 없이 '인터넷 확인' — 디스크 꽉 참·잠김이면 그대로 알린다
                logging.getLogger(LOGGER_NAME).warning('ETC 받기 파일 실패: %s', r.get('cause'))
                note = f'ETC를 받지 못했습니다. {_dl_cause(r)}' if r.get('cause') else ETC_GET_FAILED
                if isinstance(r.get('os_error'), OSError):
                    self._report_os('ETC 받기', r['os_error'])
                return False
            try:  # 12-09: 손으로든 자동으로든 덮어쓰기 전에 늘 백업 — 못 남기면 덮어쓰지 않는다
                _backup_etc(full)
            except OSError as e:
                logging.getLogger(LOGGER_NAME).warning('ETC 백업 실패: %s errno=%s', type(e).__name__, e.errno)
                note = ETC_BACKUP_FAILED.format(path=full)
                return False
            os.replace(os.path.join(tmp, 'etc.db'), full)
            note, ok = ETC_GET_DONE.format(day=f'{day[4:6]}-{day[6:]}', path=full), True
            try:  # 12-17 점검: 바꿔 끼운 뒤 기록은 덤 — 실패해도 받기는 성공으로(예전엔 설정 저장 오류가 '잠김'으로 보임)
                with self._mu:
                    self._etc_got, self._etc_last = today, f'{day[4:6]}-{day[6:]}'
                    self._keep_last()
                    self._remember_etc_safe(romio)
            except Exception as e:  # noqa: BLE001
                logging.getLogger(LOGGER_NAME).warning('ETC 받은 뒤 기록 실패: %s', type(e).__name__)
        except PermissionError as e:
            logging.getLogger(LOGGER_NAME).warning('ETC 덮어쓰기 잠김: errno=%s', e.errno)
            note = ETC_GET_LOCKED.format(path=full)
            self._report_os('ETC 받기', e)
        except BrokerError as e:
            logging.getLogger(LOGGER_NAME).warning('ETC 받기 서버 실패: %s', e)
            note = ETC_GET_FAILED if e.kind == 'offline' else f'ETC를 받지 못했습니다. {_why(e)}'
        except OSError as e:
            logging.getLogger(LOGGER_NAME).error('ETC 받기 실패: %s errno=%s', type(e).__name__, e.errno)
            note = f'ETC를 받지 못했습니다. {os_cause(e)}'
            self._report_os('ETC 받기', e)
        except Exception as e:  # 타입만(경로·토큰이 메시지에 있을 수 있음)
            logging.getLogger(LOGGER_NAME).error('ETC 받기 실패: %s', type(e).__name__)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            with self._mu:
                self.etc_busy, self.etc_note = False, note
        return ok

    # ---------- 버튼 ----------
    def romio_running(self) -> bool:
        """12-14: [조사DB 올리기] 전에 화면이 묻는다 — ROMIO가 켜져 있으면 경고(그래도 올릴 수는 있음)."""
        return romio_running(self.romio or self.cfg.get('romio'))

    def upload(self) -> None:
        """18차: 버튼은 늘 눌린다. 못 올리는 때는 Busy(알림 문구). 대기 job이면 바로 다시 시도한다(_start가 타이머를
        끈다). --resume이 대기 job을 두고 쉬는 중이면 깨워 그쪽이 바로 다시 시도한다. 같은 job을 두 곳이 동시에
        돌리지 않는 건 그대로 job_lock이 지킨다. 43차: day = 고른 조사 날짜(_day).
        48차: 그날 서버에 '없음'이 있으면(이 PC가 모르는) UserError(MARKED_NONE) — 화면은 다음 조회에서 [조사DB 수정]으로 바뀐다."""
        day = self._day()
        self._check_marked_none(day)
        with self._mu:
            if self.updating:
                raise Busy(UPDATING)
            if self.downloading:
                raise Busy(WAIT_DOWNLOAD)
            if self.busy:  # phase idle = 조용한 자동 다시 시도(화면은 대기 행)
                raise Busy(RETRYING if self.phase == 'idle' else ALREADY_UPLOADING)
            try:
                self._read(day)
            except OSError:
                raise Busy(ALREADY_UPLOADING) from None  # --resume이 job.json을 바꾸는 찰나: 잠시 뒤 다시
            waiting = self.job is not None and self.job.state in RETRY_SECONDS
            if (waiting or self._resume_sleeping) and self._cooling():  # 쉬는 resume의 job이 pending이면 30초
                raise Busy(JUST_TRIED)
            if self.foreign:
                if self._resume_sleeping:
                    self._resume_wake.set()
                    self._last_try = time.monotonic()
                    raise Busy(RETRYING)  # 그쪽이 다시 시도한다: 이 화면은 알림만(새 업로드 없음)
                raise Busy(RETRYING if waiting else ALREADY_UPLOADING)
            if self.job is not None and self.job.state == 'auth':
                raise UserError(AUTH_DETAIL)  # 새 토큰 없이 다시 돌려도 또 멈춘다: 화면은 로그인 칸을 연다
            failed_today = self.job is not None and self.job.state == 'failed' and not stale_failure(self.job, day)
            action: Action = 'retry' if failed_today else 'upload'
            if action == 'upload' and self.romio is None and plan_action(self.job, action, day) == 'stage_new':
                self.romio_rejected = True  # 새로 모아야 하는데 ROMIO가 없다
                raise UserError(ROMIO_NOT_FOUND)
            self.romio_rejected = False
            # 37차: 새로 모을 때 링크 파일이 없으면 아무것도 올리지 않는다(있으면 나머지는 있는 것만)
            if action == 'upload' and plan_action(self.job, action, day) == 'stage_new' and not self.per_kind['Link']:
                raise UserError(LINK_REQUIRED)
            # 오늘 이미 끝냈으면(완료·없음) = [조사DB 수정]의 다시 올리기: 새로 모으는 job에 edit를 단다.
            # 43차: 지난 날을 골랐으면 늘 edit — 이 PC에 기록이 없어도 이미 끝낸 지난날을 교체할 수 있게(중개 함수 already_completed).
            # 48차 리뷰 I2: 그날이 '없음'(이 PC 기록 또는 서버)이면 이건 [조사DB 수정] → 다시 올리기 — 위 검사를 다 통과했으니
            # 지우기를 예약한다(첫 sessions 직전에 실제로, _UnskipFirst).
            unskip = self.done is not None and bool(self.done.get('skipped'))
            self._start(action, day, edit=self.done is not None or day < self.today(), unskip=unskip)

    # ---------- 37차 [바운더리 완료] ----------
    def boundaries(self) -> dict:
        """[바운더리 완료] 목록 — 113차: 고른 날 올릴 rst에서 알아본 바운더리만(모든 도시, 도시 이름 붙음). 알아본 것이 없으면
        중개 함수를 부르지 않고 안내 줄만(할당량). 업로드와 따로 — 돌고 있어도 된다(그땐 마지막으로 모은 rst로)."""
        with self._mu:
            bids, token = list(self.rst_bids), self.cfg.get('token') or ''
        if not bids:
            return {'boundaries': {'boundaries': [], 'note': BD_NO_RST}}
        data = self.broker_factory(token).uploader_boundaries_bids(bids)
        return {'boundaries': {**data, 'note': None if data.get('boundaries') else BD_NO_MATCH}}

    def _rst_bid(self, city_id, bid) -> None:
        """178차 [수동 완료 처리]: 이번에 올릴 rst에서 알아본 바운더리만 고친다."""
        with self._mu:
            known = bid in self.rst_bids
        if not isinstance(city_id, int) or isinstance(city_id, bool) or city_id < 1 or not isinstance(bid, str) or not known:
            raise ValueError

    def set_status(self, city_id: int, bid: str, status: str) -> dict:
        self._rst_bid(city_id, bid)
        if status not in ('진행예정', '진행중', '완료'):
            raise ValueError
        return {'row': self.broker_factory(self.cfg.get('token') or '').set_status(city_id, bid, status)}

    def set_dates(self, city_id: int, bid: str, which: str, date: str | None, clear: bool = False) -> dict:
        self._rst_bid(city_id, bid)
        if which not in ('start', 'end') or (date is not None and not re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(date))):
            raise ValueError
        return {'row': self.broker_factory(self.cfg.get('token') or '').set_dates(city_id, bid, which, date, clear)}

    def take(self, city_id: int, bid: str) -> dict:
        """178차 [내 이름으로]: 이번에 올릴 rst에서 알아본 바운더리만(목록에 없는 bid는 거절) 담당자를 나로."""
        with self._mu:
            known = bid in self.rst_bids
        if not isinstance(city_id, int) or isinstance(city_id, bool) or city_id < 1 or not isinstance(bid, str) or not known:
            raise ValueError
        return {'take': self.broker_factory(self.cfg.get('token') or '').uploader_take(city_id, bid)}

    def finish(self, city_id: int, bids: list, day: str, video: bool) -> dict:
        """고른 바운더리 처리. 아무것도 안 고르면 부르지 않는다(화면) — 여기서도 빈 목록은 거절(아무것도 안 씀)."""
        if (not isinstance(city_id, int) or isinstance(city_id, bool) or city_id < 1 or not isinstance(bids, list) or not bids
                or not all(isinstance(b, str) and 0 < len(b) <= 60 for b in bids)
                or not isinstance(day, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', day) or not isinstance(video, bool)):
            raise ValueError
        return {'finish': self.broker_factory(self.cfg.get('token') or '').boundaries_finish(city_id, bids, day, video)}

    # ---------- 113차 오늘 계산 결과 ----------
    def show_result(self) -> None:
        """[결과 다시 보기]: 고른 날·고른 사람의 결과를 바로 한 번 묻고, 계산이 안 끝났으면 30초마다(15분까지) 다시 묻는다.
        이미 같은 결과를 묻는 중이면 아무것도 안 한다(할당량)."""
        day = self._day()
        with self._mu:
            name = self.cfg.get('name')
            r = self.result
            if r is not None and r['polling'] and (r['name'], r['day']) == (name, day):
                return
            self._begin_result(name, day, 0)

    def _begin_result(self, name: str | None, day: str, delay: float) -> None:
        """_mu 안. 결과 묻기를 (다시) 시작한다 — delay초 뒤 첫 물음, 그 뒤 RESULT_POLL_SECONDS마다, RESULT_POLL_LIMIT까지."""
        if self._result_timer is not None:
            self._result_timer.cancel()
        self._result_gen += 1
        self._result_until = time.monotonic() + RESULT_POLL_LIMIT
        self.result = {'name': name, 'day': day, 'data': None, 'polling': True, 'timed_out': False, 'error': False}
        self._result_arm(delay)

    def _result_arm(self, delay: float) -> None:
        """_mu 안."""
        if self._closed:
            self.result['polling'] = False
            return
        gen = self._result_gen
        self._result_timer = self._after(delay, lambda: self._result_tick(gen))

    def _result_tick(self, gen: int) -> None:
        with self._mu:
            r = self.result
            if gen != self._result_gen or r is None or not r['polling']:
                return
            if time.monotonic() >= self._result_until:
                r.update(polling=False, timed_out=True)
                return
            if self.busy or self.foreign:  # 올리는 중엔 묻지 않는다 — 다음 차례에
                return self._result_arm(RESULT_POLL_SECONDS)
            token = self.cfg['accounts'].get(r['name']) or (self.cfg.get('token') if r['name'] == self.cfg.get('name') else None)
            day = r['day']
        data, error = None, not token
        if token:
            try:
                data = self.broker_factory(token).my_day_result(day)
            except Exception as e:  # noqa: BLE001 — 덤 기능: 화면에 '못 받음'만. 타입만 남긴다(S7)
                logging.getLogger(LOGGER_NAME).info('계산 결과 못 받음: %s', type(e).__name__)
                error = True
        with self._mu:
            if gen != self._result_gen:
                return
            r = self.result
            if error or not isinstance(data, dict):  # 못 받으면 더 묻지 않는다(할당량) — [결과 다시 보기]로
                r.update(polling=False, error=True)
                return
            r['data'] = data
            if data.get('covers_upload'):
                r['polling'] = False
            elif time.monotonic() + RESULT_POLL_SECONDS > self._result_until:
                r.update(polling=False, timed_out=True)
            else:
                self._result_arm(RESULT_POLL_SECONDS)

    def _result_view(self, name: str, day: str, today: str) -> dict | None:
        """_mu 안. 지금 고른 사람·날의 결과만 보인다(다른 사람·날 것은 숨김)."""
        r = self.result
        if r is None or (r['name'] or '', r['day']) != (name, day):
            return None
        view = result_view(r['data'], r['polling'], r['timed_out'], r['error'])
        if day != today:  # 지난 날: '오늘'을 뺀다
            view.update(title=_no_today(view['title']), km_label=_no_today(view['km_label']))
        return view

    def skip(self) -> None:
        day = self._day()
        with self._mu:
            self._check_idle(day)
            if self.done is not None and not self.done['skipped'] and self.done['files']:
                raise UserError(EDIT_NONE_HAS_FILES)  # 중개 함수도 거절한다(already_uploaded): 실패 행으로 굳지 않게 먼저
            self._start('skip', day)

    def retry(self) -> None:
        day = self._day()
        with self._mu:
            self._check_idle(day)
            self._start('retry', day)

    def download(self, day: str, root: str | None = None, kind: str = 'db') -> None:
        """관리자 PC: 그날 조사DB·ETC를 받는 루트 밑에 받는다(백그라운드). root가 오면 설정 download_root로 저장한다.
        업로드가 돌거나 --resume이 잠금을 쥐었으면 Busy. 폴더는 여기서 만들지 않는다(받을 때 download_day가).
        178차 kind = 'shp': 같은 방식으로 그날 iWizard SHP를 루트/{day}_SHP 밑에."""
        if not _valid_day(day) or kind not in ('db', 'shp'):
            raise ValueError
        with self._mu:
            self._check_idle(self.today())
            if root is not None:
                root = os.path.normpath(root.strip())
                drive = os.path.splitdrive(root)[0]
                if not os.path.isabs(root) or not drive or not os.path.isdir(drive + os.sep):
                    raise UserError(DOWNLOAD_ROOT_BAD)
                self.cfg['download_root'] = root
                save(self.sd, self.cfg)
            root = self.cfg.get('download_root') or DEFAULT_ROOT
            broker = self.broker_factory(self.cfg.get('token') or '')
            self.downloading = True
            self.dl = {'day': day, 'kind': kind, 'phase': 'listing', 'progress': None, 'progress_text': None}
        try:
            threading.Thread(target=self._download_work, args=(day, root, broker, kind), daemon=True).start()
        except BaseException:  # 스레드를 못 띄우면 '받는 중'으로 굳지 않게
            with self._mu:
                self.downloading, self.dl = False, None
            raise

    def _download_progress(self, done: int, total: int) -> None:
        with self._mu:
            self.dl = {**self.dl, 'phase': 'running', 'progress': [done, total],
                       'progress_text': progress_label(done, total)}

    def _download_work(self, day: str, root: str, broker: Broker, kind: str = 'db') -> None:
        final: dict = {'phase': 'error', 'title': DOWNLOAD_STOPPED, 'tone': 'err', 'message': DOWNLOAD_FAILED,
                       'relogin': False}
        lister = (lambda: broker.shp_list(day)) if kind == 'shp' else (lambda: broker.download_list(day))
        try:
            listing = lister()
            if kind == 'shp' and not listing.get('files'):  # 178차: 추출 전이면 빈 폴더를 만들지 않고 안내만
                final = {'phase': 'done', 'title': DOWNLOAD_SHP_NONE, 'tone': 'muted', 'relogin': False}
                return
            if kind == 'shp' and [f['path'] for f in listing['files']] == [f'{day}_survey_Data.zip']:
                root = os.path.join(root, 'SHP')  # 12-17: zip(실행기 v21~)은 받는 곳\SHP\ — 텔레그램 /받기와 같은 자리
            result = download_day(listing, root, drive_fetch, lister, self._download_progress)
            names = list(listing.get('skipped_names') or [])
            not_on_drive = len(names) + int(listing.get('placeholders') or 0)
            title, tone = download_result_title(result)
            final = {'phase': 'done', 'title': title, 'tone': tone, 'relogin': False,
                     'summary': download_summary(result), 'conflicts': result['conflicts'],
                     'failed': result['failed'], 'not_on_drive': not_on_drive_line(not_on_drive) if not_on_drive else None,
                     'not_on_drive_names': names,
                     'message': DOWNLOAD_SHP_INCOMPLETE if kind == 'shp' and listing.get('incomplete') else None}
        except BrokerError as e:  # 목록(download_list)을 못 받음. 파일 하나의 오류는 download_day가 failed로 센다
            final.update(message=_download_error(e), relogin=e.kind == 'auth')  # 화면이 [다시 로그인]을 연다
        except Exception as e:  # 타입만 남긴다(경로·토큰이 메시지에 있을 수 있음, S7/S8)
            logging.getLogger(LOGGER_NAME).error('내려받기 실패: %s', type(e).__name__)
        finally:
            with self._mu:
                self.dl = {**self.dl, **final}
                self.downloading = False
                if self.auto_day == day:  # 128차: 자동 받기 결과를 본 화면에 한 줄
                    self.auto_day, self.auto_note = None, AUTO_DL_DONE.format(day=f'{day[4:6]}-{day[6:]}', title=final['title'])
                    if final.get('message') == DOWNLOAD_ADMIN_ONLY:
                        self.auto_off = day

    def resume_crashed(self) -> None:
        """12-17 점검: 이어올리기(--resume 스레드)가 예기치 않게 끝남 — 화면에 [다시 시도] 행, 관리자에게 한 번."""
        with self._mu:
            if not self.busy:
                self.crashed, self.crash_note = True, RESUME_CRASHED
        self.report('이어올리기', f'{N1_WORKER} 업로더의 이어올리기가 예기치 않게 멈췄습니다 — 그 PC에서 [다시 시도]를 눌러야 합니다.', 'resume')

    def close(self) -> None:
        """자동 다시 시도 타이머를 멈추고 다시 걸지 않는다(돌고 있는 작업은 끝까지 둔다)."""
        with self._mu:
            self._closed = True
            self._cancel_timer()
            if self._result_timer is not None:
                self._result_timer.cancel()
            if self._auto_timer is not None:
                self._auto_timer.cancel()

    def _check_idle(self, day: str) -> None:
        """_mu 안. 이 화면이 돌리는 중이거나 --resume이 잠금을 쥐었으면 Busy. 판단 전에 디스크를 다시 읽는다."""
        if self.updating:
            raise Busy(UPDATING)
        if self.busy or self.downloading:
            raise Busy
        try:
            self._read(day)
        except OSError:
            raise Busy from None  # --resume이 job.json을 바꾸는 찰나: 잠시 뒤 다시
        if self.foreign:
            raise Busy

    def _cooling(self) -> bool:
        """_mu 안, _read 뒤. 마지막 시도 뒤 지금 job 상태의 쿨다운(MANUAL_COOLDOWN)이 안 지났으면 True."""
        state = self.job.state if self.job is not None else None
        cooldown = MANUAL_COOLDOWN.get(state, MANUAL_COOLDOWN['offline'])
        return self._last_try is not None and time.monotonic() - self._last_try < cooldown

    def resume_sleep(self, seconds: float) -> None:
        """__main__의 --resume(같은 프로세스 스레드)이 대기 job 사이에 쓰는 sleep. upload()가 깨우면 일찍 끝난다.
        clear는 끝에서: 깨운 직후 다시 자려 해도 깨움을 잃지 않는다(남은 깨움은 한 번 일찍 다시 시도할 뿐)."""
        self._last_try = time.monotonic()  # 쉬기 시작 = --resume이 방금 시도를 마침(쿨다운 기준)
        self._resume_sleeping = True
        try:
            self._resume_wake.wait(seconds)
        finally:
            self._resume_sleeping = False
            self._resume_wake.clear()

    # ---------- 43차 새 버전으로 바꾸기(uploader.update.Updater가 부른다) ----------
    def begin_update(self) -> bool:
        """업로드·내려받기가 안 돌고 job 잠금을 얻으면 True — 잠금은 프로세스가 끝날 때까지(또는 end_update) 쥐어 --resume·
        자동 다시 시도·버튼이 새로 올리지 못하게 한다. 대기 job(offline 등)은 그대로 두고 새 exe가 이어 올린다."""
        with self._mu:
            if self.busy or self.downloading or self.updating or self.vdb_busy:
                return False
            stack = ExitStack()
            try:
                mine = stack.enter_context(job_lock(self.sd))
            except OSError:
                mine = False
            if not mine:  # --resume이 올리는 중
                stack.close()
                return False
            self._cancel_timer()
            self.updating, self._update_stack, self.update_note = True, stack, UPDATING
            return True

    def end_update(self, failed: bool) -> None:
        """바꾸기를 그만둠(실패): 잠금을 놓고 다시 올릴 수 있게. failed면 창에 '지금 버전으로 계속' 안내."""
        with self._mu:
            if self._update_stack is not None:
                self._update_stack.close()
                self._update_stack = None
            self.updating = False
            self.update_note = UPDATE_FAILED if failed else None

    def set_update_note(self, text: str | None) -> None:
        with self._mu:
            self.update_note = text

    def set_update_available(self, version: int | None) -> None:
        with self._mu:
            self.update_available = version

    # ---------- 작업 스레드 ----------
    def _arm(self, job_state: str) -> None:
        if self._timer is None and not self._closed:
            self._timer = threading.Timer(RETRY_SECONDS[job_state], self._auto_retry)
            self._timer.daemon = True
            self._timer.start()

    def _cancel_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _auto_retry(self) -> None:
        with self._mu:
            if self._timer is not threading.current_thread():
                return  # 취소된 옛 타이머가 _mu를 기다리다 늦게 들어옴: 새 타이머를 지우지 않는다
            self._timer = None
            day = self.today()
            try:
                self._check_idle(day)
            except Busy:
                return
            if self.job is not None and self.job.state in RETRY_SECONDS:
                self._start('retry', day, silent=True)  # 조용히: 화면은 대기 행 그대로, 끝나면 결과로

    def _start(self, action: Action, day: str, silent: bool = False, edit: bool = False, unskip: bool = False) -> None:
        """_mu 안. 작업에 쓸 값(ROMIO·폴더·토큰)은 지금 것으로 고정해 스레드에 넘긴다. unskip = 그날 첫 sessions 직전에 '없음'을 지운다(48차)."""
        self._cancel_timer()
        self.unskip_error = None
        self.crashed = False
        self._manual_retry = not silent and self.job is not None and self.job.state in RETRY_SECONDS
        self.still_waiting = False
        self.busy, self.phase, self.live_job = True, 'idle' if silent else 'staging', self.job
        self.link_missing = False
        romio, rst_dir = self.romio, self._rst_dir()
        explorer = self.cfg.get('explorer_dir') or EXPLORER_BASE
        broker = self.broker_factory(self.cfg.get('token') or '')
        wrap = _UnskipFirst(broker, day) if unskip else None
        owner, accounts = self.cfg.get('name'), dict(self.cfg['accounts'])

        def owner_broker(job: Job) -> Broker | None:
            """110차: 남아 있던 job은 그 주인 토큰으로만. 주인 토큰이 없으면 None(→ auth, 다른 사람 토큰으로 안 올린다)."""
            if (job.owner or owner) == owner:
                return wrap or broker
            token = accounts.get(job.owner)
            return self.broker_factory(token) if token else None

        def stage_today() -> Job:
            self._set_phase('staging', None)
            items, _ = collect(day, romio, rst_dir, self.rules)
            # 37차: 실제로 모은 파일로 본다 — 앞서 남은 다른 날 job을 먼저 끝낸 뒤(run_existing)에도 같은 검사
            if not any(it.rel.split('/', 1)[0] == 'Link' for it in items):
                raise LinkMissing
            job = stage(day, items, find_link_dat(explorer), self.sd, edit=edit, owner=owner)
            if romio:  # 12-09: 이 etc.db는 업로드에 담겼다 — 이제 자동 받기로 덮어써도 입력이 안 사라진다
                with self._mu:
                    self._remember_etc_safe(romio)
            if wrap is not None:
                wrap.staged = True  # 못 지우면 이 job은 지운다(아무것도 안 바꾼 채로)
            return job

        def on_run(job: Job) -> None:
            self._set_phase('idle' if silent else 'uploading', job)

        threading.Thread(target=self._work, args=(action, day, wrap or broker, stage_today, on_run, romio is not None),
                         kwargs={'owner': owner, 'owner_broker': owner_broker}, daemon=True).start()

    def _unskip_failed(self, day: str, wrap, message: str) -> None:
        """job 잠금 안. '없음'을 못 지웠다 — 서버는 그대로이니 이 PC도 그대로: 이번에 모은 job은 지우고, 원래 있던 job은 실패로 되돌린다."""
        job = load_job(self.sd)
        if job is not None and job.day == day:
            if wrap.staged:
                clear_job(self.sd, day)
            else:
                job.state = 'failed'
                save_job(job, self.sd)
        with self._mu:
            self.unskip_error = message

    def _mark_unskipped(self, day: str, broker) -> None:
        """job 잠금 안. '없음'을 지운 뒤 업로드가 실패로 끝났으면 실패 행이 "그날은 미제출로 바뀌었다"를 보이게."""
        if not isinstance(broker, _UnskipFirst) or not broker.removed:
            return
        job = load_job(self.sd)
        if job is not None and job.day == day and job.state == 'failed' and not job.unskipped:
            job.unskipped = True
            save_job(job, self.sd)

    def _set_phase(self, phase: str, job: Job | None) -> None:
        with self._mu:
            self.phase, self.live_job = phase, job

    def _work(self, action: Action, day: str, broker: Broker, stage_today: Callable[[], Job],
              on_run: Callable[[Job], None], can_stage: bool, owner: str | None = None,
              owner_broker: Callable[[Job], Broker | None] | None = None) -> None:
        crashed = link_missing = False
        crash_note = None
        try:
            with job_lock(self.sd) as mine:
                if mine:  # 아니면 --resume이 돌리는 중: 화면은 끝난 뒤 그쪽 진행을 보여 준다
                    try:
                        perform(action, day, broker, self.sd, stage_today, on_run=on_run, can_stage=can_stage,
                                owner=owner, owner_broker=owner_broker)
                    except UnskipFailed as e:
                        self._unskip_failed(day, broker, e.args[0])
                    else:
                        self._mark_unskipped(day, broker)
        except LinkMissing:  # 오늘 것은 하나도 안 올림(앞 날 job은 이미 끝남) — 실패가 아니라 안내
            link_missing = True
        except UserError as e:  # 12-17 점검: 올릴 파일을 못 읽음(잠김·지워짐·디스크) — 어느 파일·할 일을 실패 행에, 관리자에게도
            logging.getLogger(LOGGER_NAME).error('작업 실패(로컬 파일)')
            crashed, crash_note = True, e.args[0]
            self.report('조사DB 올리기', f'{owner or "?"} {day} 업로드가 멈췄습니다: {e.args[0]}', 'local_file')
        except Exception as e:  # 예: 사본 만들다 OSError. 타입만 남긴다(경로·URL이 메시지에 있을 수 있음, S7/S8)
            logging.getLogger(LOGGER_NAME).error('작업 실패: %s errno=%s', type(e).__name__, getattr(e, 'errno', ''))
            crashed = True
            if isinstance(e, OSError):
                crash_note = os_cause(e)
        finally:
            with self._mu:
                try:  # 화면을 아무도 안 보고 있어도 대기 job은 다시 시도한다
                    job = load_job(self.sd)
                except OSError:
                    job = None
                if job is not None and job.state in RETRY_SECONDS:
                    self._arm(job.state)
                self._last_try = time.monotonic()
                self.still_waiting = self._manual_retry and job is not None and job.state in RETRY_SECONDS
                self.busy, self.phase, self.live_job, self.crashed = False, 'idle', None, crashed
                self.crash_note = crash_note
                self.link_missing = link_missing
                done = last_done(self.sd, day, owner, self.cfg.get('legacy_name')) if not crashed and not link_missing and job is None else None
                if day < self.today() and done is not None and not done['skipped']:
                    self.past_sent.add(day)
                if done is not None and not done['skipped']:  # 113차: 올린 날의 계산 결과를 30초 뒤부터 묻는다
                    self._begin_result(owner, day, RESULT_POLL_SECONDS)
