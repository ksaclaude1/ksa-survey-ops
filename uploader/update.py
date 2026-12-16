"""43차 업로더 스스로 새 버전으로 바꾸기(사용자 2026-11-08 "exe 새 버전 다운로드 하면 이전 버전에 자동으로 덮어쓰여지게").
55차(사용자 "exe 파일도 이름에 버전을 넣어줘"): exe 이름은 KSA_Uploader_v{N}.exe.
시작할 때와 홈페이지가 ping할 때(CHECK_EVERY마다 한 번) 중개 함수 installer_info의 version이 내 VERSION보다 크면:
installer_get을 1MB씩 받아 돌고 있는 exe 옆 KSA_Uploader_v{새}.exe.part에 쓰며 sha256·크기를 맞춰 보고 → KSA_Uploader_v{새}.exe로 →
업로드가 돌지 않을 때까지 기다려(controller.begin_update: job 잠금을 쥐어 새 업로드를 막는다) → '.tried-v{새}' 표시를 남기고 새 exe를
같은 인자 + --after-update로 띄운다(__main__: 새 exe가 /api/ping에 답할 때까지 최대 CONFIRM_WAIT초 기다렸다 끝나고, 답이 없으면 계속 돈다).
지금 exe는 건드리지 않는다 — 새 exe가 포트를 잡고 뜬 뒤에야(startup) 표시를 지우고, 시작 프로그램 등록을 자기로 옮기고, 바로가기를
옮긴 뒤 옛 exe를 지운다(cleanup). 새 exe가 뜨지 못하면 표시가 남아 그날은 다시 띄우지 않는다(띄우고 죽고의 되풀이 방지, 리뷰 I2).
v22 이전 exe는 자기 방식(KSA_Uploader.new.exe로 받아 자기 이름 KSA_Uploader.exe에 바꿔 넣기)으로 v23을 받는다 — v23은 처음 뜰 때
KSA_Uploader_v23.exe로 복사하고(normalize) 등록을 옮긴 뒤 옛 이름·.old·.new를 지운다. 토큰·URL은 로그에 남기지 않는다(S7)."""
from __future__ import annotations

import ctypes
import hashlib
import http.client
import json
import logging
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from typing import Callable, Iterable, Iterator

import uploader
from uploader.errors import _OPENER, BrokerError, status_to_kind
from uploader.logsetup import LOGGER_NAME
from uploader.messages import UPDATE_FAILED, UPDATE_GETTING, UPDATE_LAUNCH_FAILED
from uploader.shortcuts import PowerShellShortcuts
from uploader.startup import register_startup, startup_target

LEGACY_NAME = 'KSA_Uploader.exe'  # v22까지의 고정 이름
NEW_NAME = 'KSA_Uploader.new.exe'  # v22까지의 바꾸기가 남길 수 있는 것
OLD_NAME = 'KSA_Uploader.old.exe'
_LEGACY = frozenset(n.lower() for n in (LEGACY_NAME, NEW_NAME, OLD_NAME))
_NAMED = re.compile(r'KSA_Uploader_v([1-9]\d{0,5})\.exe', re.I)
_SUFFIX = re.compile(r'(.*?)(\.part|\.sha256)?', re.I)
_TRIED = re.compile(r'\.tried-v(\d{1,6})')
LAST_GOOD = '.last_good'  # 이 폴더에서 마지막으로 제대로 뜬(포트를 잡은) exe 이름 — repair가 먼저 고른다(리뷰 M2)
# 53차: 창의 [내려받기] — 홈페이지(로그인 뒤 web/js/ui/updatepop.js가 ?uploader=update를 보고 바로 내려받기 안내를 띄운다)
DOWNLOAD_PAGE = 'https://ksa-survey.pages.dev/?uploader=update'
CHECK_EVERY = 15 * 60  # ping마다 묻지 않게(홈페이지는 [조사DB 올리기]마다 ping)
IDLE_POLL = 30  # 업로드가 끝나기를 기다리는 간격(초)
CLEANUP_TRIES, CLEANUP_WAIT = 30, 2  # 옛 exe 지우기: 옛 프로세스가 끝날 때까지 2초마다, 1분까지(못 지우면 다음 시작 때)
TRIED_AFTER = 120  # 초. '.tried-v{N}'이 이보다 오래됐는데 N이 안 떠 있으면(내가 포트를 잡음) 그날은 N을 다시 띄우지 않는다
_CHUNK = 1024 * 1024
_SHA = re.compile(r'[0-9a-f]{64}')
_VERSION = re.compile(r'v?(\d{1,6})')
_HIDDEN = 0x2

log = logging.getLogger(LOGGER_NAME)
SHORTCUTS = PowerShellShortcuts()  # 테스트가 가짜로 바꾼다(진짜 COM 안 부름)


def _version(v) -> int | None:
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    m = _VERSION.fullmatch(v) if isinstance(v, str) else None
    return int(m[1]) if m else None


def is_newer(server, mine: int) -> bool:
    """서버 버전('20'·'v20'·20)이 내 것보다 큰가. 버전이 없거나 모양이 틀리면 False(모르면 안 바꾼다)."""
    v = _version(server)
    return v is not None and v > mine


def exe_name(version: int) -> str:
    return f'KSA_Uploader_v{version}.exe'


def name_version(path: str) -> int | None:
    """'…\\KSA_Uploader_v23.exe' → 23. 다른 이름(옛 고정 이름 포함)은 None."""
    m = _NAMED.fullmatch(os.path.basename(path))
    return int(m[1]) if m else None


def _older(path: str, version: int) -> bool:
    """우리 exe 이름 중 version보다 옛것인가: 옛 고정 이름·.new·.old, 또는 KSA_Uploader_v{n<version}.exe."""
    n = name_version(path)
    return os.path.basename(path).lower() in _LEGACY or (n is not None and n < version)


def _key(path: str) -> str:
    """같은 파일인지 비교할 열쇠 — 짧은 이름(8.3)·..·subst를 풀어서(리뷰 M4). 못 풀면 문자열 그대로."""
    try:
        return os.path.normcase(os.path.realpath(path))
    except (OSError, ValueError):
        return os.path.normcase(os.path.abspath(path))


def fetch_installer(broker, timeout: float = 120) -> Iterator[bytes]:
    """중개 함수 installer_get(로그인한 누구나)의 exe 바이트를 1MB씩. 401 → BrokerError('auth'), 끊김 → 'offline'."""
    req = urllib.request.Request(
        broker.url, data=json.dumps({'action': 'installer_get'}).encode('utf-8'), method='POST',
        headers={'Authorization': f'Bearer {broker.token}', 'Content-Type': 'application/json',
                 'X-Uploader-Version': str(uploader.VERSION)})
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


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def _remove_quiet(path: str) -> None:
    try:
        _remove(path)
    except OSError:
        pass


def download_to(chunks: Iterable[bytes], dest: str, sha256: str, size: int) -> bool:
    """dest + '.part'에 쓰며 sha256을 같이 세고, 크기·sha256이 맞을 때만 디스크에 내린 뒤(fsync) dest로. 안 맞으면 지우고 False,
    오류면(이름 바꾸기 포함, 리뷰 M6) 지우고 다시 던진다. 그래서 dest 이름의 파일은 늘 확인된 것이다."""
    part = dest + '.part'
    h, n = hashlib.sha256(), 0
    try:
        with open(part, 'wb') as f:
            for chunk in chunks:
                h.update(chunk)
                n += len(chunk)
                f.write(chunk)
            f.flush()
            os.fsync(f.fileno())
        if n != size or h.hexdigest() != sha256.lower():
            _remove(part)
            return False
        os.replace(part, dest)
    except BaseException:
        _remove_quiet(part)
        raise
    return True


def _file_sha(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(_CHUNK), b''):
            h.update(chunk)
    return h.hexdigest()


def _usable(path: str) -> bool:
    """쓸 수 있는 exe: 머리 'MZ', 옆에 .sha256(빌드가 쓴 것)이 있으면 그 해시와도 같아야(리뷰 M2)."""
    try:
        with open(path, 'rb') as f:
            if f.read(2) != b'MZ':
                return False
        try:
            with open(path + '.sha256', encoding='ascii', errors='replace') as f:
                want = f.readline().strip().lower()
        except FileNotFoundError:
            return True  # sidecar 없음 — MZ만
        return bool(_SHA.fullmatch(want)) and _file_sha(path) == want
    except OSError:  # exe가 없거나 못 읽음
        return False


def _write_marker(path: str, text: str) -> None:
    """작은 표시 파일(숨김). 숨김 파일은 'w'로 못 연다(Windows) — 지우고 새로 쓴다. 숨김 표시는 되는 만큼만."""
    _remove(path)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)
    try:
        ctypes.windll.kernel32.SetFileAttributesW(path, _HIDDEN)
    except (AttributeError, OSError):
        pass


def _read_marker(path: str) -> str | None:
    try:
        with open(path, encoding='utf-8') as f:
            return f.read().strip()
    except (OSError, ValueError):
        return None


def tried_path(folder: str, version: int) -> str:
    return os.path.join(folder, f'.tried-v{version}')


def mark_tried(folder: str, version: int, now: Callable[[], float] = time.time) -> None:
    """리뷰 I2: 새 판을 띄우기 직전 — 그 판이 포트를 잡으면 startup이 지운다."""
    try:
        _write_marker(tried_path(folder, version), repr(now()))
    except OSError as e:
        log.warning('띄우기 표시를 못 남김: %s', type(e).__name__)


def tried_today(folder: str, version: int, now: Callable[[], float] = time.time) -> bool:
    """오늘 이 판을 띄웠는데 TRIED_AFTER초가 지나도 뜨지 않았나(표시가 그대로 남음). 날이 바뀌면 다시 해 본다."""
    text = _read_marker(tried_path(folder, version))
    try:
        t = float(text) if text else None
    except ValueError:
        return False
    if t is None:
        return False
    n = now()
    return n - t >= TRIED_AFTER and time.localtime(t)[:3] == time.localtime(n)[:3]


def repair(folder: str) -> str | None:
    """시작 프로그램이 없는 파일을 가리킬 때 고를 exe: 마지막으로 제대로 뜬 exe(LAST_GOOD)가 쓸 수 있으면 그것, 아니면 쓸 수 있는
    KSA_Uploader_v*.exe 중 가장 높은 판(.part는 이름이 달라 안 걸린다). 없으면 None."""
    good = _read_marker(os.path.join(folder, LAST_GOOD))
    if good and name_version(good) is not None and _usable(os.path.join(folder, good)):
        return os.path.join(folder, good)
    best: tuple[int, str] | None = None
    try:
        names = os.listdir(folder)
    except OSError:
        return None
    for name in names:
        n = name_version(name)
        path = os.path.join(folder, name)
        if n is not None and (best is None or n > best[0]) and _usable(path):
            best = (n, path)
    return best[1] if best else None


def normalize(running: str, version: int) -> str:
    """옛 이름(KSA_Uploader.exe·.new·.old — v22가 바꿔 넣은 v23 등)으로 돌고 있으면 옆에 KSA_Uploader_v{version}.exe로 복사해
    그 경로를 돌려준다(돌고 있는 exe는 지울 수 없어 복사; 옛 이름은 다음 시작에 cleanup이 지운다). 못 하면 그대로(다음 시작 때 다시)."""
    if os.path.basename(running).lower() not in _LEGACY:
        return running
    target = os.path.join(os.path.dirname(running), exe_name(version))
    part = target + '.part'
    try:
        shutil.copyfile(running, part)
        with open(part, 'rb+') as f:
            os.fsync(f.fileno())
        os.replace(part, target)
    except OSError as e:
        log.error('업로더 exe 새 이름으로 복사 실패: %s', type(e).__name__)
        _remove_quiet(part)
        return running
    log.info('업로더 exe를 %s로 옮김', exe_name(version))
    return target


def startup(running: str, version: int, read_run: Callable[[], str | None] = startup_target,
            write_run: Callable[[str], None] = register_startup) -> str:
    """포트를 잡은 뒤(= 이 exe가 제대로 뜸) 한 번: 옛 이름이면 새 이름으로(normalize), 내 '.tried' 표시를 지우고 LAST_GOOD = 나.
    시작 프로그램이 등록돼 있고 옛 exe(옛 이름·낮은 판)나 없는 파일을 가리키면 이 exe로(없는 파일이면 repair — 방금 LAST_GOOD가 된 나).
    다른 이름(사람이 바꾼 이름)·더 높은 판은 안 건드리고, 등록을 못 읽으면(없음이 아닌 오류, 리뷰 I1) 아무것도 안 바꾼다. 쓸 exe 경로."""
    exe = normalize(running, version)
    folder = os.path.dirname(exe)
    _remove_quiet(tried_path(folder, version))
    try:
        _write_marker(os.path.join(folder, LAST_GOOD), os.path.basename(exe))
    except OSError as e:
        log.warning('LAST_GOOD 못 씀: %s', type(e).__name__)
    try:
        target = read_run()
    except OSError as e:
        log.error('시작 프로그램을 못 읽어 그대로 둠: %s', type(e).__name__)
        return exe
    try:
        pick = None
        if target is not None and (not target or not os.path.isfile(target)):
            pick = repair(folder)
            if pick is None or (name_version(pick) or 0) < version:
                pick = exe
        elif target and _older(target, version) and _key(target) != _key(exe):
            pick = exe
        if pick and _key(pick) != _key(target or ''):
            write_run(pick)
            log.info('시작 프로그램을 %s로 옮김', os.path.basename(pick))
    except (OSError, ValueError) as e:  # 등록이 옛 exe에 남으면 cleanup이 그 exe를 안 지운다
        log.error('시작 프로그램 옮기기 실패: %s', type(e).__name__)
    return exe


def _in_build_dir(exe: str) -> bool:
    """리뷰 M3: 빌드 폴더(dist\\uploader-vNN)에서 시험 삼아 띄운 exe — 옆의 빌드 파일(.sha256 등)을 지우지 않는다."""
    return '\\dist\\uploader-v' in os.path.normcase(os.path.abspath(exe)).replace('/', '\\')


def protect_links(old_exes: list[str], new: str, shortcuts=None) -> set[str]:
    """리뷰 I3: 옛 exe를 가리키는 바로가기(바탕화면·시작 메뉴·작업 표시줄)를 new로 옮긴다. 못 옮긴 바로가기가 있는 옛 exe의 열쇠(_key)를
    돌려준다 — 그 exe는 이번엔 안 지운다(다음 시작 때 다시). 바로가기를 아예 못 훑으면 옛 exe 전부를 남긴다."""
    sc = shortcuts or SHORTCUTS
    olds = {_key(p): p for p in old_exes}
    try:
        todo = [(lnk, _key(t)) for lnk, t in sc.find() if t and _key(t) in olds]
    except Exception as e:  # PowerShell 없음·시간 초과·이상한 출력
        log.error('바로가기를 못 훑어 옛 exe를 남김: %s', type(e).__name__)
        return set(olds)
    if not todo:
        return set()
    try:
        failed = sc.retarget([lnk for lnk, _ in todo], new)
    except Exception as e:
        log.error('바로가기 옮기기 실패: %s', type(e).__name__)
        failed = {lnk for lnk, _ in todo}
    kept = {k for lnk, k in todo if lnk in failed}
    log.info('바로가기 %d개를 새 exe로 옮김', len(todo) - len([1 for lnk, _ in todo if lnk in failed]))
    if kept:
        log.warning('못 옮긴 바로가기가 있어 옛 exe %d개를 남김(다음 시작 때 다시)', len(kept))
    return kept


def cleanup(exe: str, running: str, version: int, read_run: Callable[[], str | None] = startup_target,
            memo: dict | None = None) -> int:
    """exe 폴더에서 옛 exe(옛 이름·.new·.old·낮은 판 KSA_Uploader_v*.exe)와 그 .sha256·.part, 내 판의 남은 .part, 지난 '.tried' 표시를
    지운다. 지우지 않는 것: 돌고 있는 exe·쓸 exe·시작 프로그램이 가리키는 exe·더 높은 판·내 판 .sha256·못 옮긴 바로가기가 가리키는 exe.
    시작 프로그램을 못 읽으면(리뷰 I1) 이번엔 아무것도 안 지운다. 빌드 폴더면(M3) 아무것도 안 한다. 아직 돌고 있어 못 지운 개수."""
    if _in_build_dir(exe):
        return 0
    try:
        target = read_run()
    except Exception as e:
        log.error('시작 프로그램을 못 읽어 이번엔 안 지움: %s', type(e).__name__)
        return 0
    keep = {_key(p) for p in (exe, running, target) if p}
    folder = os.path.dirname(exe)
    try:
        names = os.listdir(folder)
    except OSError:
        return 0
    doomed = []
    for name in names:
        tried = _TRIED.fullmatch(name)
        base, suffix = _SUFFIX.fullmatch(name).groups()
        if tried:
            if int(tried[1]) > version:
                continue
        elif not (_older(base, version) or (suffix and suffix.lower() == '.part' and name_version(base) == version)):
            continue
        path = os.path.join(folder, name)
        if _key(path) not in keep:
            doomed.append(path)
    old_exes = [p for p in doomed if p.lower().endswith('.exe')]
    memo = {} if memo is None else memo
    if old_exes and 'links' not in memo:
        memo['links'] = protect_links(old_exes, exe)
    kept = memo.get('links', set())
    left = 0
    for path in doomed:
        if _key(path) in kept:
            continue
        try:
            _remove(path)
            log.info('옛 업로더 파일 지움: %s', os.path.basename(path))
        except OSError:
            left += 1
    return left


def cleanup_until_done(exe: str, running: str, version: int, sleep: Callable[[float], None] = time.sleep,
                       read_run: Callable[[], str | None] = startup_target) -> None:
    """--after-update 직후엔 옛 프로세스가 아직 끝나는 중일 수 있다 — 다 지울 때까지 CLEANUP_WAIT초마다 CLEANUP_TRIES번까지.
    바로가기 옮기기는 처음 한 번만(memo)."""
    memo: dict = {}
    try:
        for i in range(CLEANUP_TRIES):
            if cleanup(exe, running, version, read_run, memo) == 0:
                return
            if i < CLEANUP_TRIES - 1:
                sleep(CLEANUP_WAIT)
    except Exception as e:  # 스레드에서 새면 아무도 못 본다. 타입만(경로, S7)
        log.error('옛 업로더 지우기 실패: %s', type(e).__name__)


def relaunch(exe: str, args: list[str]) -> None:
    """새 exe를 같은 인자로 따로 띄운다. PYINSTALLER_RESET_ENVIRONMENT: onefile exe가 띄운 자식이 부모의 풀린 폴더(_MEI…)를
    물려받지 않고 자기 것으로 새로 시작하게(PyInstaller 6.9+)."""
    env = {**os.environ, 'PYINSTALLER_RESET_ENVIRONMENT': '1'}
    subprocess.Popen([exe, *args], env=env, close_fds=True,
                     creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)


class Updater:
    def __init__(self, exe: str | None, version: int, controller, broker_factory: Callable, restart: Callable[[], None],
                 fetch: Callable = fetch_installer, sleep: Callable[[float], None] = time.sleep):
        """exe = 돌고 있는 exe 경로(개발 중 None — 아무것도 안 함). controller: cfg·begin_update()·end_update(failed)·
        set_update_note(text)·set_update_available(v). restart() = 서버를 멈추고 next_exe를 띄우게 __main__에 알린다."""
        self.exe, self.version, self.controller, self.factory = exe, version, controller, broker_factory
        self.restart, self.fetch, self.sleep = restart, fetch, sleep
        self.clock = time.monotonic
        self.now = time.time
        self.disabled = False  # 띄우기가 한 번 실패하면 이 프로세스에선 다시 안 한다
        # 178차: ask(v) → 바꿀까(창의 [예]/[아니요]). None이면 묻지 않고 바꾼다(창이 없을 때). [아니요]면 이 프로세스에선 다시 안 묻는다
        # (다음에 켤 때 다시) — 중개 함수가 옛 판을 막으면(426, force) 다시 묻는다.
        self.ask: Callable[[int], bool] | None = None
        self.declined = False
        self.next_exe: str | None = None  # 받아서 확인한 새 exe(restart 전에 정해 둔다)
        self._mu = threading.Lock()
        self._running = False
        self._last: float | None = None

    def poke(self, force: bool = False) -> None:
        """시작·홈페이지 ping 때. CHECK_EVERY 안에 이미 봤거나 보는 중이면 아무것도 안 한다. 화면 요청을 막지 않게 스레드로.
        111차: force = 중개 함수가 옛 판이라고 막음(426) — CHECK_EVERY를 기다리지 않고 바로 본다(보는 중·disabled면 그대로)."""
        now = self.clock()
        with self._mu:
            if self._running or self.disabled or (self.declined and not force) or (
                    not force and self._last is not None and now - self._last < CHECK_EVERY):
                return
            self._running, self._last = True, now
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self) -> None:
        try:
            self.check()
        except Exception as e:  # 스레드에서 새면 아무도 못 본다. 타입만(경로·URL, S7)
            log.error('업데이트 확인 실패: %s', type(e).__name__)
        finally:
            self._running = False

    def launch_failed(self, version: int) -> None:
        """새 판을 띄웠지만 뜨지 않음: 이 프로세스에선 다시 안 하고 창에 안내 + 53차 [내려받기]."""
        self.disabled = True
        self.controller.set_update_available(version)
        self.controller.set_update_note(UPDATE_LAUNCH_FAILED.format(v=version))

    def check(self) -> str:
        """한 번 확인하고 결과 이름을 돌려준다(테스트·로그용): disabled·not_frozen·no_token·offline·latest·tried·bad_file·swapped."""
        if self.disabled:
            return 'disabled'
        if not self.exe:
            return 'not_frozen'
        token = self.controller.cfg.get('token')
        if not token:
            return 'no_token'
        broker = self.factory(token)
        try:
            info = broker.installer_info()
        except BrokerError:
            return 'offline'
        if (not isinstance(info, dict) or not is_newer(info.get('version'), self.version)
                or not isinstance(info.get('sha256'), str) or not _SHA.fullmatch(info['sha256'])
                or type(info.get('size')) is not int):
            return 'latest'  # sha256 없는 exe는 확인할 수 없어 안 바꾼다
        nv = _version(info['version'])
        folder = os.path.dirname(self.exe)
        new = os.path.join(folder, exe_name(nv))
        if _key(new) == _key(self.exe):
            return 'latest'  # 이름은 새 판인데 내 VERSION은 낮음(손으로 이름을 바꿈) — 돌고 있는 자기 자신 위엔 못 쓴다
        try:  # 리뷰 M3: 이미 그 파일이면(버전 줄만 잘못 큼) 받지 않는다 — 다시 시작이 되풀이되지 않게
            if _file_sha(self.exe) == info['sha256']:
                return 'latest'
        except OSError:
            pass
        if tried_today(folder, nv, self.now):  # 리뷰 I2: 오늘 띄웠는데 뜨지 않았다 — 또 띄우면 업로더가 또 사라진다
            log.warning('새 판 v%d을 오늘 띄웠지만 뜨지 않아 다시 띄우지 않음', nv)
            self.launch_failed(nv)
            return 'tried'
        if self.ask is not None and not self.ask(nv):  # [아니요] — 창 위 [내려받기] 안내만 남긴다
            self.declined = True
            self.controller.set_update_available(nv)
            return 'declined'
        self.declined = False
        # 150차(사용자 「버전 업데이트 중이라고 표시를 해줘 … 그냥 에러만 뜨더라」): 받는 동안 '새 버전 받는 중' 안내.
        # 53차 '새 업로더(vNN) — [내려받기]'는 못 받았을 때만(받는 중에 '직접 설치해 주세요'가 보이면 오류로 읽힌다)
        self.controller.set_update_note(UPDATE_GETTING.format(v=nv))
        try:
            ok = download_to(self.fetch(broker), new, info['sha256'], info['size'])
        except (BrokerError, OSError) as e:
            log.warning('새 버전 받기 실패: %s', type(e).__name__)
            self.controller.set_update_note(None)
            self.controller.set_update_available(nv)
            return 'offline'
        if not ok:
            log.warning('새 버전 sha256·크기가 맞지 않아 안 바꿈')
            self.controller.set_update_available(nv)
            self.controller.set_update_note(UPDATE_FAILED)
            self.disabled = True  # 같은 파일을 15분마다 다시 받지 않게(다음 시작 때 다시)
            return 'bad_file'
        while not self.controller.begin_update():  # 업로드·내려받기가 도는 중: 끝나면
            self.sleep(IDLE_POLL)
        self.next_exe = new
        mark_tried(folder, nv, self.now)
        log.info('새 버전 %s 받음 — 다시 시작', info['version'])
        self.restart()
        return 'swapped'
