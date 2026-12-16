"""43차 업로더 스스로 새 버전으로 바꾸기 + 55차 이름에 버전(KSA_Uploader_v{N}.exe): 버전 비교·이름 읽기, sha 다르면 안 바꿈,
돌고 있는 exe 옆에 새 이름으로 받기, 시작 프로그램 옮기기, 옛 이름(v22)에서 옮겨 오기, 옛 판 지우기, 가장 높은 판 고르기(repair).
레지스트리·실제 exe는 안 쓴다 — 시작 프로그램은 read_run/write_run 가짜, 파일은 tmp_path(가짜 exe 바이트)."""
import hashlib
import time
import os
from pathlib import Path

import pytest

from uploader import startup as startup_mod
from uploader import update
from uploader.errors import BrokerError
from uploader.update import (LEGACY_NAME, NEW_NAME, OLD_NAME, Updater, cleanup, cleanup_until_done, download_to, exe_name,
                             is_newer, name_version, normalize, repair, startup)

BODY = b'MZ new-exe-bytes' * 100
SHA = hashlib.sha256(BODY).hexdigest()


class FakeShortcuts:
    """리뷰 I3: 진짜 COM 대신. links = [(바로가기, 대상)], fail = 못 옮길 바로가기, broken = 훑기 자체가 실패."""
    def __init__(self, links=(), fail=(), broken=False):
        self.links, self.fail, self.broken = list(links), set(fail), broken
        self.finds, self.moved = 0, []

    def find(self):
        self.finds += 1
        if self.broken:
            raise OSError('no powershell')
        return list(self.links)

    def retarget(self, links, new):
        self.moved.append((list(links), new))
        for i, (lnk, t) in enumerate(self.links):
            if lnk in links and lnk not in self.fail:
                self.links[i] = (lnk, new)
        return {lnk for lnk in links if lnk in self.fail}


@pytest.fixture(autouse=True)
def no_real_shortcuts(monkeypatch):
    fake = FakeShortcuts()
    monkeypatch.setattr(update, 'SHORTCUTS', fake)
    return fake


def _ls(folder):
    """숨김 표시 파일(.last_good·.tried-vN)은 빼고."""
    return sorted(n for n in os.listdir(folder) if not n.startswith('.'))


@pytest.mark.parametrize('server, mine, want', [
    ('20', 19, True), ('19', 19, False), ('18', 19, False), ('v21', 20, True), (21, 20, True),
    (None, 20, False), ('', 20, False), ('abc', 20, False), ('2x', 1, False), (True, 0, False),
])
def test_version_compare(server, mine, want):
    assert is_newer(server, mine) is want


@pytest.mark.parametrize('name, want', [
    ('KSA_Uploader_v23.exe', 23), ('ksa_uploader_V7.EXE', 7), (r'C:\KSA\KSA_Uploader_v123456.exe', 123456),
    ('KSA_Uploader.exe', None), ('KSA_Uploader_v023.exe', None), ('KSA_Uploader_v23.exe.part', None),
    ('KSA_Uploader_v23.exe.sha256', None), ('KSA_Uploader_v.exe', None), ('my_KSA_Uploader_v23.exe', None),
])
def test_name_version(name, want):
    assert name_version(name) == want


def test_exe_name_roundtrip():
    assert exe_name(23) == 'KSA_Uploader_v23.exe'
    assert name_version(exe_name(9)) == 9


def test_download_sha_mismatch_leaves_nothing(tmp_path):
    dest = str(tmp_path / exe_name(23))
    assert download_to(iter([BODY]), dest, '0' * 64, len(BODY)) is False
    assert download_to(iter([BODY]), dest, SHA, len(BODY) + 1) is False  # 크기도 본다
    assert _ls(tmp_path) == []
    assert download_to(iter([BODY[:10], BODY[10:]]), dest, SHA, len(BODY)) is True
    assert _ls(tmp_path) == [exe_name(23)] and Path(dest).read_bytes() == BODY  # .part는 이름이 바뀌어 없어짐


def test_download_writes_part_first(tmp_path):
    dest = tmp_path / exe_name(23)
    seen = []

    def chunks():
        yield BODY[:5]
        seen.append(sorted(os.listdir(tmp_path)))
        yield BODY[5:]
    assert download_to(chunks(), str(dest), SHA, len(BODY))
    assert seen == [[exe_name(23) + '.part']]


def test_download_error_midway_removes_part(tmp_path):
    def chunks():
        yield BODY[:5]
        raise BrokerError('offline')
    with pytest.raises(BrokerError):
        download_to(chunks(), str(tmp_path / exe_name(23)), SHA, len(BODY))
    assert _ls(tmp_path) == []


class FakeController:
    def __init__(self, busy_times=0):
        self.cfg = {'token': 't'}
        self.busy_times = busy_times
        self.began = self.ended = 0
        self.failed = None
        self.notes = []
        self.offered = None

    def begin_update(self):
        if self.busy_times:
            self.busy_times -= 1
            return False
        self.began += 1
        return True

    def end_update(self, failed):
        self.ended += 1
        self.failed = failed

    def set_update_note(self, text):
        self.notes.append(text)

    def set_update_available(self, version):
        self.offered = version


class FakeBroker:
    def __init__(self, info):
        self.info = info

    def installer_info(self):
        return self.info


def _updater(folder, ctl, info, version=22, body=BODY, name=None):
    folder.mkdir(exist_ok=True)
    exe = folder / (name or exe_name(version))
    exe.write_bytes(b'MZ running')
    restarted, slept = [], []
    u = Updater(str(exe), version, ctl, lambda tok: FakeBroker(info), restart=lambda: restarted.append(1),
                fetch=lambda broker: iter([body]), sleep=slept.append)
    return u, str(exe), restarted, slept


INFO = {'version': '23', 'sha256': SHA, 'size': len(BODY)}


def test_check_downloads_next_to_running_with_versioned_name(tmp_path):
    ctl = FakeController(busy_times=2)
    u, exe, restarted, slept = _updater(tmp_path, ctl, INFO)
    assert u.check() == 'swapped'
    assert slept == [update.IDLE_POLL, update.IDLE_POLL]  # 업로드가 끝날 때까지 기다림
    assert ctl.began == 1 and ctl.ended == 0 and restarted == [1]
    new = tmp_path / 'KSA_Uploader_v23.exe'
    assert u.next_exe == str(new) and new.read_bytes() == BODY
    assert Path(exe).read_bytes() == b'MZ running'  # 돌고 있는 exe는 그대로(새 exe가 뜬 뒤에 지운다)
    assert _ls(tmp_path) == ['KSA_Uploader_v22.exe', 'KSA_Uploader_v23.exe']


def test_b178_ask_before_update(tmp_path):
    """178차: 창이 있으면 바꾸기 전에 묻는다 — [아니요]면 받지 않고 이번 실행에선 다시 안 묻고(426 force만), [예]면 그대로 바꾼다."""
    ctl = FakeController()
    u, exe, restarted, _ = _updater(tmp_path, ctl, INFO)
    asked = []
    u.ask = lambda v: asked.append(v) or False
    assert u.check() == 'declined'
    assert asked == [23] and u.declined and ctl.offered == 23 and restarted == [] and _ls(tmp_path) == ['KSA_Uploader_v22.exe']
    u._last = None
    u.poke()  # 거절한 뒤 보통 확인은 안 함
    assert not u._running and asked == [23]
    u.ask = lambda v: True
    assert u.check() == 'swapped' and restarted == [1] and not u.declined


def test_check_from_legacy_named_running(tmp_path):
    """옛 이름으로 돌고 있어도(옮기기 실패) 새 판은 새 이름으로 받는다."""
    u, exe, restarted, _ = _updater(tmp_path, FakeController(), INFO, name=LEGACY_NAME)
    assert u.check() == 'swapped' and u.next_exe == str(tmp_path / 'KSA_Uploader_v23.exe')


def test_check_sha_mismatch_no_swap(tmp_path):
    ctl = FakeController()
    u, exe, restarted, _ = _updater(tmp_path, ctl, {**INFO, 'sha256': '1' * 64})
    assert u.check() == 'bad_file'
    assert Path(exe).read_bytes() == b'MZ running' and restarted == [] and ctl.began == 0
    assert ctl.notes == [update.UPDATE_GETTING.format(v=23), update.UPDATE_FAILED] and _ls(tmp_path) == ['KSA_Uploader_v22.exe']
    assert u.disabled and u.next_exe is None  # 같은 파일을 또 받지 않는다


def test_check_latest_or_no_info(tmp_path):
    for info in (None, {**INFO, 'version': '22'}, {**INFO, 'version': None}, {k: v for k, v in INFO.items() if k != 'sha256'}):
        u, exe, restarted, _ = _updater(tmp_path, FakeController(), info)
        assert u.check() == 'latest'
        assert restarted == []


def test_check_never_overwrites_itself(tmp_path):
    """이름은 v23인데 VERSION은 22(손으로 이름을 바꿈) — 돌고 있는 자기 자신 위엔 안 받는다."""
    u, exe, restarted, _ = _updater(tmp_path, FakeController(), INFO, name='KSA_Uploader_v23.exe')
    assert u.check() == 'latest' and restarted == [] and Path(exe).read_bytes() == b'MZ running'


def test_check_same_file_not_redownloaded(tmp_path):
    """리뷰 M3: 버전 줄만 크고 파일이 지금 exe와 같으면 안 받는다(다시 시작 되풀이 없음)."""
    ctl = FakeController()
    u, exe, restarted, _ = _updater(tmp_path, ctl, {**INFO, 'sha256': hashlib.sha256(b'MZ running').hexdigest(), 'size': 10})
    assert u.check() == 'latest' and restarted == []


def test_check_download_error_is_offline(tmp_path):
    ctl = FakeController()
    u, exe, restarted, _ = _updater(tmp_path, ctl, INFO)
    u.fetch = lambda broker: (_ for _ in ()).throw(BrokerError('offline'))
    assert u.check() == 'offline' and restarted == [] and _ls(tmp_path) == ['KSA_Uploader_v22.exe']


def test_check_needs_exe_and_token(tmp_path):
    ctl = FakeController()
    ctl.cfg = {}
    u, *_ = _updater(tmp_path, ctl, INFO)
    assert u.check() == 'no_token'
    assert Updater(None, 19, ctl, lambda tok: None, restart=lambda: None).check() == 'not_frozen'
    u.disabled = True
    assert u.check() == 'disabled'


def test_poke_throttled(tmp_path, monkeypatch):
    u, *_ = _updater(tmp_path, FakeController(), None)
    started = []
    monkeypatch.setattr(update.threading, 'Thread', lambda target, daemon: type('T', (), {'start': lambda self: started.append(1)})())
    now = [1000.0]
    u.clock = lambda: now[0]
    u.poke()
    u.poke()
    assert started == [1]
    u._running = False
    now[0] += update.CHECK_EVERY + 1
    u.poke()
    assert started == [1, 1]


def test_check_offers_download_when_newer(tmp_path):
    """150차: 받는 동안은 '받는 중' 안내만, [내려받기](53차)는 못 받았을 때만. 최신이면 둘 다 없음."""
    ctl = FakeController()
    u, *_ = _updater(tmp_path / 'a', ctl, INFO)
    assert u.check() == 'swapped' and ctl.offered is None and ctl.notes == [update.UPDATE_GETTING.format(v=23)]
    ctl = FakeController()
    u, *_ = _updater(tmp_path / 'b', ctl, {**INFO, 'sha256': '1' * 64})
    assert u.check() == 'bad_file' and ctl.offered == 23
    ctl = FakeController()
    u, *_ = _updater(tmp_path / 'c', ctl, {**INFO, 'version': '19'})
    assert u.check() == 'latest' and ctl.offered is None
    assert update.DOWNLOAD_PAGE.startswith('https://ksa-survey.pages.dev/')


# ---- 시작 프로그램(Run) 가짜 ----
class FakeRun:
    def __init__(self, target=None, fail=False):
        self.target, self.fail, self.writes = target, fail, []

    def read(self):
        return self.target

    def write(self, path):
        if self.fail:
            raise PermissionError('registry')
        self.writes.append(path)
        self.target = path


def _exe(path: Path, tag: bytes = b'') -> str:
    path.write_bytes(b'MZ' + tag)
    return str(path)


def _start(running, version, run):
    return startup(running, version, read_run=run.read, write_run=run.write)


def test_startup_moves_run_from_older_version(tmp_path):
    old = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    run = FakeRun(old)
    assert _start(me, 24, run) == me
    assert run.writes == [me]


def test_startup_moves_run_from_legacy_names(tmp_path):
    me = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    for legacy in (LEGACY_NAME, OLD_NAME, NEW_NAME):
        run = FakeRun(_exe(tmp_path / legacy))
        _start(me, 23, run)
        assert run.writes == [me], legacy
    other = tmp_path / 'other'
    other.mkdir()
    run = FakeRun(_exe(other / LEGACY_NAME))  # 다른 폴더의 옛 이름(v22 이전 판)도 — 그 파일은 안 지운다
    _start(me, 23, run)
    assert run.writes == [me] and (other / LEGACY_NAME).exists()


def test_startup_leaves_run_alone(tmp_path):
    me = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    for target in (me, _exe(tmp_path / 'KSA_Uploader_v24.exe'), _exe(tmp_path / '업로더.exe')):  # 나·더 높은 판·사람이 바꾼 이름
        run = FakeRun(target)
        _start(me, 23, run)
        assert run.writes == [], target
    run = FakeRun(None)  # 등록 안 됨(폴더를 아직 안 고름) — 새로 등록하지 않는다
    _start(me, 23, run)
    assert run.writes == []


def test_startup_run_target_missing_picks_me_not_unrun_higher(tmp_path):
    """리뷰 M2: Run이 없는 파일을 가리키면 — 방금 포트를 잡은 나(LAST_GOOD)를 쓴다. 한 번도 안 뜬 더 높은 판(v24)은 안 고른다."""
    me = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    _exe(tmp_path / 'KSA_Uploader_v24.exe')
    for missing in (str(tmp_path / 'KSA_Uploader_v20.exe'), ''):  # 지워진 파일·모양이 이상한 값
        run = FakeRun(missing)
        _start(me, 23, run)
        assert run.writes == [me]
    assert (tmp_path / '.last_good').read_text(encoding='utf-8') == 'KSA_Uploader_v23.exe'


def test_repair_prefers_last_good_then_highest_verified(tmp_path):
    """repair: LAST_GOOD(쓸 수 있으면) → 아니면 쓸 수 있는 가장 높은 판. 쓸 수 있음 = 'MZ' + 옆 .sha256이 있으면 해시도 맞음. .part·빈 파일 제외."""
    _exe(tmp_path / 'KSA_Uploader_v23.exe')
    v24 = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    (tmp_path / 'KSA_Uploader_v26.exe').write_bytes(b'')  # 0바이트
    _exe(tmp_path / 'KSA_Uploader_v27.exe.part')
    v25 = _exe(tmp_path / 'KSA_Uploader_v25.exe', b'built')
    (tmp_path / 'KSA_Uploader_v25.exe.sha256').write_text('0' * 64 + '\nversion=25\n', encoding='ascii')  # 해시가 안 맞음
    assert repair(str(tmp_path)) == v24
    (tmp_path / 'KSA_Uploader_v25.exe.sha256').write_text(hashlib.sha256(b'MZbuilt').hexdigest() + '\n', encoding='ascii')
    assert repair(str(tmp_path)) == v25
    (tmp_path / '.last_good').write_text('KSA_Uploader_v23.exe', encoding='utf-8')
    assert repair(str(tmp_path)) == str(tmp_path / 'KSA_Uploader_v23.exe')  # 뜬 적 있는 것이 먼저
    (tmp_path / '.last_good').write_text('KSA_Uploader_v9.exe', encoding='utf-8')  # 없어진 파일이면 무시
    assert repair(str(tmp_path)) == v25
    assert repair(str(tmp_path / 'nope')) is None


def test_startup_registry_failure_keeps_going(tmp_path):
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    run = FakeRun(_exe(tmp_path / 'KSA_Uploader_v23.exe'), fail=True)
    assert _start(me, 24, run) == me
    assert run.target.endswith('KSA_Uploader_v23.exe')  # 그대로 옛 exe — cleanup이 그 exe를 지우지 않는다
    assert cleanup(me, me, 24, read_run=run.read) == 0
    assert (tmp_path / 'KSA_Uploader_v23.exe').exists()


def test_normalize_copies_legacy_name(tmp_path):
    legacy = _exe(tmp_path / LEGACY_NAME, b'v23')
    assert normalize(legacy, 23) == str(tmp_path / 'KSA_Uploader_v23.exe')
    assert (tmp_path / 'KSA_Uploader_v23.exe').read_bytes() == b'MZv23' and Path(legacy).exists()
    assert normalize(str(tmp_path / 'KSA_Uploader_v23.exe'), 23) == str(tmp_path / 'KSA_Uploader_v23.exe')
    assert normalize(str(tmp_path / '업로더.exe'), 23) == str(tmp_path / '업로더.exe')  # 사람이 바꾼 이름은 그대로


def test_normalize_copy_failure_keeps_running_name(tmp_path, monkeypatch):
    legacy = _exe(tmp_path / LEGACY_NAME)
    monkeypatch.setattr(update.os, 'replace', lambda a, b: (_ for _ in ()).throw(PermissionError('av')))
    run = FakeRun(legacy)
    assert _start(legacy, 23, run) == legacy
    assert run.writes == [] and _ls(tmp_path) == [LEGACY_NAME]  # .part도 안 남김


def _locked(monkeypatch, *paths):
    """돌고 있는 exe처럼 지우기가 막힌 파일."""
    real = os.remove
    blocked = {os.path.normcase(str(p)) for p in paths}

    def remove(p):
        if os.path.normcase(p) in blocked:
            raise PermissionError('in use')
        real(p)
    monkeypatch.setattr(update.os, 'remove', remove)
    return blocked


def test_cleanup_removes_old_versions_and_leftovers(tmp_path):
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    for name in (LEGACY_NAME, OLD_NAME, NEW_NAME, NEW_NAME + '.sha256', 'KSA_Uploader_v22.exe', 'KSA_Uploader_v23.exe',
                 'KSA_Uploader_v23.exe.sha256', 'KSA_Uploader_v23.exe.part', 'KSA_Uploader_v24.exe.part', 'KSA_Uploader_v24.exe.sha256',
                 'KSA_Uploader_v25.exe', 'KSA_Uploader_v26.exe.part', '업로더.exe', 'notes.txt', 'ksa_uploader_v9.EXE'):
        _exe(tmp_path / name)
    assert cleanup(me, me, 24, read_run=FakeRun(me).read) == 0
    assert _ls(tmp_path) == sorted(['KSA_Uploader_v24.exe', 'KSA_Uploader_v24.exe.sha256', 'KSA_Uploader_v25.exe',
                                    'KSA_Uploader_v26.exe.part', '업로더.exe', 'notes.txt'])  # 더 높은 판·받는 중·내 .sha256(M3)·다른 파일은 남김


def test_cleanup_keeps_running_and_run_target(tmp_path):
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    old = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    legacy = _exe(tmp_path / LEGACY_NAME)
    assert cleanup(me, legacy, 24, read_run=FakeRun(old).read) == 0  # running = 옛 이름(나), Run = v23
    assert _ls(tmp_path) == sorted([LEGACY_NAME, 'KSA_Uploader_v23.exe', 'KSA_Uploader_v24.exe'])


def test_cleanup_counts_locked_and_retries_until_free(tmp_path, monkeypatch):
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    old = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    blocked = _locked(monkeypatch, old)
    assert cleanup(me, me, 24, read_run=FakeRun(me).read) == 1
    slept = []

    def sleep(s):
        slept.append(s)
        if len(slept) == 3:
            blocked.clear()  # 옛 프로세스가 끝남
    cleanup_until_done(me, me, 24, sleep=sleep, read_run=FakeRun(me).read)
    assert slept == [update.CLEANUP_WAIT] * 3 and not Path(old).exists()
    slept.clear()
    cleanup_until_done(me, me, 24, sleep=sleep, read_run=FakeRun(me).read)
    assert slept == []  # 지울 게 없으면 바로 끝


def test_cleanup_until_done_gives_up(tmp_path, monkeypatch):
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    old = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    _locked(monkeypatch, old)
    slept = []
    cleanup_until_done(me, me, 24, sleep=slept.append, read_run=FakeRun(me).read)
    assert len(slept) == update.CLEANUP_TRIES - 1 and Path(old).exists()  # 다음 시작 때 다시


# ---- v22(옛 이름) → v23 옮겨 오기: v22의 바꾸기(ca85cd6 uploader/update.py swap, 되돌리기 재시도만 줄임)로 v23을 받은 뒤 v23이 처음 뜸 ----
def _v22_swap(exe: str) -> None:
    d = os.path.dirname(exe)
    new, old = os.path.join(d, NEW_NAME), os.path.join(d, OLD_NAME)
    if os.path.exists(old):
        os.remove(old)
    os.replace(exe, old)
    try:
        os.replace(new, exe)
    except OSError:
        os.replace(old, exe)
        raise
    try:
        os.remove(new + '.sha256')
    except FileNotFoundError:
        pass


def test_v22_self_update_to_v23_then_normalizes(tmp_path, monkeypatch):
    legacy = _exe(tmp_path / LEGACY_NAME, b'v22')
    run = FakeRun(legacy)  # v22가 등록한 "…\KSA_Uploader.exe" --resume
    # v22: KSA_Uploader.new.exe(+ 받을 때 쓴 .sha256)로 받아 자기 이름에 바꿔 넣는다 — 서버 이름(KSA_Uploader_v23.exe)과 무관
    (tmp_path / NEW_NAME).write_bytes(b'MZv23')
    (tmp_path / (NEW_NAME + '.sha256')).write_text('x\n')
    _v22_swap(legacy)
    assert Path(legacy).read_bytes() == b'MZv23' and (tmp_path / OLD_NAME).read_bytes() == b'MZv22'
    # v22는 KSA_Uploader.old.exe로 아직 끝나는 중, v23은 KSA_Uploader.exe로 떴다(둘 다 지울 수 없음)
    blocked = _locked(monkeypatch, legacy, tmp_path / OLD_NAME)
    exe = _start(legacy, 23, run)
    assert exe == str(tmp_path / 'KSA_Uploader_v23.exe') and Path(exe).read_bytes() == b'MZv23'
    assert run.writes == [exe]  # 시작 프로그램은 새 이름으로
    assert cleanup(exe, legacy, 23, read_run=run.read) == 1  # .old(v22)는 막힘, 돌고 있는 옛 이름은 안 건드림
    blocked.clear()
    assert cleanup(exe, legacy, 23, read_run=run.read) == 0
    assert _ls(tmp_path) == [LEGACY_NAME, 'KSA_Uploader_v23.exe']
    # 다음 시작(시작 프로그램 = 새 이름): 옛 이름도 지운다
    assert _start(exe, 23, run) == exe and run.writes == [exe]
    assert cleanup(exe, exe, 23, read_run=run.read) == 0
    assert _ls(tmp_path) == ['KSA_Uploader_v23.exe']


def test_v23_to_v24_relaunch_failure_keeps_old(tmp_path, monkeypatch):
    """새 exe를 받았지만 띄우지 못하면(또는 뜨자마자 죽으면) startup이 안 돌아 시작 프로그램·옛 exe는 그대로. 뜨면 옮기고 지운다."""
    ctl = FakeController()
    u, exe, restarted, _ = _updater(tmp_path, ctl, {**INFO, 'version': '24'}, version=23)
    run = FakeRun(exe)
    assert u.check() == 'swapped'
    assert run.target == exe and Path(exe).exists()  # 띄우기 실패 = 여기서 멈춘 것과 같다
    # 다음 시작에 옛 exe(v23)가 다시 뜨면: 등록은 그대로, 받은 v24는 남는다(더 높은 판)
    assert _start(exe, 23, run) == exe and run.writes == []
    assert cleanup(exe, exe, 23, read_run=run.read) == 0 and (tmp_path / 'KSA_Uploader_v24.exe').exists()
    # v24가 뜸(옛 v23 프로세스는 아직 끝나는 중)
    new = u.next_exe
    blocked = _locked(monkeypatch, exe)
    assert _start(new, 24, run) == new and run.writes == [new]
    assert cleanup(new, new, 24, read_run=run.read) == 1
    blocked.clear()
    assert cleanup(new, new, 24, read_run=run.read) == 0 and _ls(tmp_path) == ['KSA_Uploader_v24.exe']


def test_startup_target_parses_run_value(monkeypatch):
    """Run 값 "<exe>" --resume → <exe>. 등록 안 됨 = None, 이상한 모양 = ''. 진짜 레지스트리 대신 가짜 winreg."""
    values = {}

    class Key:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def open_key(root, path):
        if path not in values:
            raise FileNotFoundError(path)
        return Key()

    monkeypatch.setattr(startup_mod.winreg, 'OpenKey', open_key)
    monkeypatch.setattr(startup_mod.winreg, 'QueryValueEx', lambda key, name: (values['k'], 1))
    assert startup_mod.startup_target('k') is None
    values['k'] = r'"D:\02_KSA 프로그램\KSA_Uploader_v23.exe" --resume'
    assert startup_mod.startup_target('k') == r'D:\02_KSA 프로그램\KSA_Uploader_v23.exe'
    values['k'] = 'garbage'
    assert startup_mod.startup_target('k') == ''


# ---- 55차 리뷰 고침 ----
def test_startup_target_other_read_errors_raise(monkeypatch):
    """리뷰 I1: '없음'(FileNotFoundError)만 등록 안 됨 — 권한 등 다른 오류는 던진다."""
    def open_key(root, path):
        raise PermissionError('denied')
    monkeypatch.setattr(startup_mod.winreg, 'OpenKey', open_key)
    with pytest.raises(PermissionError):
        startup_mod.startup_target('k')


def _read_fails():
    raise PermissionError('registry')


def test_cleanup_deletes_nothing_when_run_unreadable(tmp_path, no_real_shortcuts):
    """리뷰 I1: Run을 못 읽으면 Run 대상을 모른다 — 이번엔 아무것도 안 지운다(다음 시작 때)."""
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    for name in ('KSA_Uploader_v23.exe', LEGACY_NAME, OLD_NAME):
        _exe(tmp_path / name)
    assert cleanup(me, me, 24, read_run=_read_fails) == 0
    assert _ls(tmp_path) == sorted([LEGACY_NAME, OLD_NAME, 'KSA_Uploader_v23.exe', 'KSA_Uploader_v24.exe'])
    assert no_real_shortcuts.finds == 0
    cleanup_until_done(me, me, 24, sleep=lambda s: None, read_run=_read_fails)
    assert len(_ls(tmp_path)) == 4


def test_startup_run_unreadable_changes_nothing(tmp_path):
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    writes = []
    assert startup(me, 24, read_run=_read_fails, write_run=writes.append) == me and writes == []


def test_check_marks_tried_before_restart_and_new_exe_clears_it(tmp_path):
    """리뷰 I2: 띄우기 직전 '.tried-v23'(시각), 새 exe가 포트를 잡으면(startup) 지운다."""
    ctl = FakeController()
    u, exe, restarted, _ = _updater(tmp_path, ctl, INFO)
    u.now = lambda: 1_000_000.0
    seen = []
    u.restart = lambda: seen.append((tmp_path / '.tried-v23').read_text(encoding='utf-8'))
    assert u.check() == 'swapped' and seen == ['1000000.0']
    _start(u.next_exe, 23, FakeRun(exe))
    assert not (tmp_path / '.tried-v23').exists()


def _tried(folder, at, v=23):
    (folder / f'.tried-v{v}').write_text(repr(at), encoding='utf-8')


NOON = time.mktime((2026, 11, 10, 12, 0, 0, 0, 0, -1))


def test_check_skips_version_that_failed_to_start_today(tmp_path):
    """리뷰 I2: 오늘 띄웠는데 2분이 지나도 안 떴다(표시가 남음, 지금 내가 포트를 잡음) — 그날은 안 받고 안 띄움, 창에 안내 + [내려받기]."""
    ctl = FakeController()
    u, exe, restarted, _ = _updater(tmp_path, ctl, INFO)
    u.now = lambda: NOON
    _tried(tmp_path, NOON - update.TRIED_AFTER - 1)
    assert u.check() == 'tried' and restarted == [] and u.disabled
    assert ctl.offered == 23 and ctl.notes == ['새 판(v23)을 켜지 못했습니다 — 홈페이지에서 직접 내려받아 주세요']
    assert _ls(tmp_path) == ['KSA_Uploader_v22.exe']  # 받지도 않음


@pytest.mark.parametrize('ago, label', [(30, '아직 뜨는 중일 수 있음(2분 안)'), (86_400, '어제 — 오늘 다시 해 봄')])
def test_check_retries_tried_marker_when_fresh_or_old(tmp_path, ago, label):
    ctl = FakeController()
    u, exe, restarted, _ = _updater(tmp_path, ctl, INFO)
    u.now = lambda: NOON
    _tried(tmp_path, NOON - ago)
    assert u.check() == 'swapped' and restarted == [1], label


def test_cleanup_retargets_shortcuts_then_deletes(tmp_path, no_real_shortcuts):
    """리뷰 I3: 옛 exe를 가리키는 바로가기(대소문자·경로 표기 무시)를 새 exe로 옮긴 뒤 지운다. 다른 대상 바로가기는 안 건드린다."""
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    old = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    legacy = _exe(tmp_path / LEGACY_NAME)
    (tmp_path / 'x').mkdir()
    no_real_shortcuts.links = [('desk.lnk', old.upper()), ('pin.lnk', str(tmp_path / 'x' / '..' / LEGACY_NAME)),
                               ('other.lnk', r'C:\Windows\notepad.exe')]
    assert cleanup(me, me, 24, read_run=FakeRun(me).read) == 0
    assert no_real_shortcuts.moved == [(['desk.lnk', 'pin.lnk'], me)]
    assert _ls(tmp_path) == ['KSA_Uploader_v24.exe', 'x'] and not Path(legacy).exists()
    assert ('other.lnk', r'C:\Windows\notepad.exe') in no_real_shortcuts.links


def test_cleanup_keeps_old_exe_when_shortcut_retarget_fails(tmp_path, no_real_shortcuts):
    """리뷰 I3: 못 옮긴 바로가기가 가리키는 옛 exe는 이번엔 안 지운다(다른 옛 exe·sidecar는 지움). 바로가기 훑기는 재시도 동안 한 번만."""
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    old = _exe(tmp_path / 'KSA_Uploader_v23.exe')
    _exe(tmp_path / 'KSA_Uploader_v23.exe.sha256')
    _exe(tmp_path / OLD_NAME)
    no_real_shortcuts.links = [('pin.lnk', old)]
    no_real_shortcuts.fail = {'pin.lnk'}
    cleanup_until_done(me, me, 24, sleep=lambda s: None, read_run=FakeRun(me).read)
    assert _ls(tmp_path) == ['KSA_Uploader_v23.exe', 'KSA_Uploader_v24.exe']
    assert no_real_shortcuts.finds == 1
    no_real_shortcuts.fail = set()  # 다음 시작: 이번엔 옮겨짐 → 지움
    assert cleanup(me, me, 24, read_run=FakeRun(me).read) == 0 and _ls(tmp_path) == ['KSA_Uploader_v24.exe']


def test_cleanup_keeps_all_old_exes_when_shortcuts_unreadable(tmp_path, no_real_shortcuts):
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    _exe(tmp_path / 'KSA_Uploader_v23.exe')
    _exe(tmp_path / LEGACY_NAME)
    _exe(tmp_path / 'KSA_Uploader_v23.exe.part')
    no_real_shortcuts.broken = True
    assert cleanup(me, me, 24, read_run=FakeRun(me).read) == 0
    assert _ls(tmp_path) == sorted([LEGACY_NAME, 'KSA_Uploader_v23.exe', 'KSA_Uploader_v24.exe'])  # .part만 지움


def test_cleanup_skips_build_folder(tmp_path):
    """리뷰 M3: dist\\uploader-vNN에서 띄워 본 exe는 옆 빌드 파일을 안 지운다."""
    build = tmp_path / 'dist' / 'uploader-v24'
    build.mkdir(parents=True)
    me = _exe(build / 'KSA_Uploader_v24.exe')
    _exe(build / 'KSA_Uploader_v24.exe.sha256')
    _exe(build / 'KSA_Uploader_v23.exe')
    assert cleanup(me, me, 24, read_run=FakeRun(me).read) == 0
    assert _ls(build) == ['KSA_Uploader_v23.exe', 'KSA_Uploader_v24.exe', 'KSA_Uploader_v24.exe.sha256']


def test_cleanup_removes_old_tried_markers(tmp_path):
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    for v in (23, 24, 25):
        _tried(tmp_path, 1.0, v)
    cleanup(me, me, 24, read_run=FakeRun(me).read)
    assert sorted(n for n in os.listdir(tmp_path) if n.startswith('.tried')) == ['.tried-v25']


def test_download_rename_failure_removes_part(tmp_path, monkeypatch):
    """리뷰 M6: 확인은 됐지만 이름 바꾸기가 막히면(백신) .part도 지우고 다시 던진다."""
    monkeypatch.setattr(update.os, 'replace', lambda a, b: (_ for _ in ()).throw(PermissionError('av')))
    with pytest.raises(PermissionError):
        download_to(iter([BODY]), str(tmp_path / exe_name(23)), SHA, len(BODY))
    assert os.listdir(tmp_path) == []


def test_real_shortcut_scan_error_keeps_old_exe(tmp_path, monkeypatch):
    """리뷰 N1: 진짜 PowerShellShortcuts의 훑기 스크립트가 오류로 끝나면(exit 1) '바로가기 없음'이 아니라 '훑기 실패' — 옛 exe를 남긴다.
    PowerShell은 안 띄운다(subprocess.run 가짜)."""
    import subprocess
    from uploader import shortcuts
    calls = []

    def fake_run(cmd, **kw):
        calls.append(cmd)
        raise subprocess.CalledProcessError(1, cmd, output=b'', stderr=b'COMException')
    monkeypatch.setattr(shortcuts.subprocess, 'run', fake_run)
    monkeypatch.setattr(update, 'SHORTCUTS', shortcuts.PowerShellShortcuts())
    with pytest.raises(subprocess.CalledProcessError):
        shortcuts.PowerShellShortcuts().find()
    me = _exe(tmp_path / 'KSA_Uploader_v24.exe')
    _exe(tmp_path / 'KSA_Uploader_v23.exe')
    _exe(tmp_path / LEGACY_NAME)
    assert cleanup(me, me, 24, read_run=FakeRun(me).read) == 0
    assert _ls(tmp_path) == sorted([LEGACY_NAME, 'KSA_Uploader_v23.exe', 'KSA_Uploader_v24.exe'])
    assert len(calls) == 2 and calls[-1][0] == 'powershell.exe'
    assert "exit 1" in shortcuts._FIND and "'Stop'" in shortcuts._FIND and 'SilentlyContinue' not in shortcuts._FIND
