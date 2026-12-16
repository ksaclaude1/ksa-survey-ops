"""12-09 조사도우미(KSA Explorer) [Complete] — 사용자 「조사도우미 한 번에 완료처리하는 툴 … 켤 때 자동으로 같이 켜지게 … 창닫기 버튼 옆에 …
바운더리 완료하면 포인트 전부 꺼지게」 · 버튼 글자는 영어(「Complete」).
방법(12-09 이 PC 조사도우미 v0.82로 시험): {Explorer 폴더}\\driving_area\\{바운더리}.txt.rst = 32B 레코드(상태 u32 @24, 2 = 끔/조사함)를
전부 2로 바꾸고(먼저 _complete_backup\\에 복사) [Load D.Area] → 열기 창에 그 .txt → 「This is an area where work has been completed.
(Total: N, Remained: 0)」 확인 창을 닫으면 화면도 다 꺼진다. 조사도우미는 다시 불러올 때 rst를 새로 읽는다."""
from __future__ import annotations

import ctypes
import os
import re
import shutil
import struct
import time
from ctypes import wintypes
from datetime import datetime
from pathlib import Path

TITLE_PREFIX = 'INAVI KSA Explorer'
REC = 32
STATUS_OFF = 24
DONE = 2
LOAD_ID = 1016  # [Load D.Area]
BACKUP_DIR = '_complete_backup'


# ---------- 파일(순수, 시험 가능) ----------
def rst_counts(path: Path) -> tuple[int, int]:
    """(링크 수, 아직 안 끈 수)."""
    b = path.read_bytes()
    if len(b) % REC:
        raise ValueError(f'Invalid rst size (not a multiple of 32): {path.name}')
    st =[struct.unpack_from('<I', b, i + STATUS_OFF)[0] for i in range(0, len(b), REC)]
    return len(st), sum(1 for s in st if s != DONE)


def recent_areas(area_dir: Path, n: int = 15) -> list[dict]:
    """rst가 있는 바운더리(최근에 바뀐 것부터): [{name, total, remained, mtime}]. 짝 .txt가 없는 rst는 뺀다."""
    out = []
    for p in area_dir.glob('*.txt.rst'):
        txt = p.with_suffix('')  # X.txt.rst → X.txt
        if not txt.is_file():
            continue
        try:
            total, remained = rst_counts(p)
        except (OSError, ValueError):
            continue
        out.append({'name': txt.stem, 'total': total, 'remained': remained, 'mtime': p.stat().st_mtime})
    out.sort(key=lambda a: a['mtime'], reverse=True)
    return out[:n]


def complete_rst(path: Path) -> tuple[int, int, Path]:
    """rst의 모든 링크를 2(끔)로. 먼저 같은 폴더 _complete_backup\\{이름}_{시각}.rst로 복사, 바꾼 내용은 임시 파일 → 바꿔 끼우기.
    (링크 수, 바꾸기 전 안 끈 수, 백업 경로)."""
    b = bytearray(path.read_bytes())
    if len(b) % REC:
        raise ValueError(f'Invalid rst size (not a multiple of 32): {path.name}')
    before =sum(1 for i in range(0, len(b), REC) if struct.unpack_from('<I', b, i + STATUS_OFF)[0] != DONE)
    bdir = path.parent / BACKUP_DIR
    bdir.mkdir(exist_ok=True)
    backup = bdir / f'{path.name}_{datetime.now():%Y%m%d_%H%M%S}'
    shutil.copy2(path, backup)
    for i in range(0, len(b), REC):
        struct.pack_into('<I', b, i + STATUS_OFF, DONE)
    tmp = path.with_name(path.name + '.tmp')
    tmp.write_bytes(bytes(b))
    os.replace(tmp, path)
    return len(b) // REC, before, backup


def backups(area_dir: Path) -> list[dict]:
    """12-09 [Undo]: 되돌릴 수 있는 바운더리(바운더리마다 가장 최근 백업, 최근 것부터): [{name, path, when}]."""
    latest: dict[str, Path] = {}
    bdir = area_dir / BACKUP_DIR
    for p in bdir.glob('*.txt.rst_*') if bdir.is_dir() else []:
        name = p.name.split('.txt.rst_')[0]
        if not (area_dir / f'{name}.txt.rst').exists():
            continue
        if name not in latest or p.name > latest[name].name:  # 끝의 YYYYMMDD_HHMMSS — 이름순 = 시간순
            latest[name] = p
    out = [{'name': n, 'path': p, 'when': p.name.rsplit('_', 2)[-2] + '_' + p.name.rsplit('_', 1)[-1]} for n, p in latest.items()]
    out.sort(key=lambda a: a['when'], reverse=True)
    return out


def undo_rst(rst: Path, backup: Path) -> None:
    """백업을 rst로 되돌리고(임시 파일 → 바꿔 끼우기) 쓴 백업은 지운다 — 다음 [Undo]는 그 전 백업으로."""
    tmp = rst.with_name(rst.name + '.tmp')
    shutil.copy2(backup, tmp)
    os.replace(tmp, rst)
    backup.unlink()


# ---------- 창 찾기(Win32) ----------
_user32 = ctypes.windll.user32 if os.name == 'nt' else None
_kernel32 = ctypes.windll.kernel32 if os.name == 'nt' else None


def find_explorer() -> tuple[int, int] | None:
    """(창 핸들, 프로세스 id) | None — 제목이 'INAVI KSA Explorer'로 시작하는 보이는 창."""
    found = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
    def cb(h, _):
        if _user32.IsWindowVisible(h):
            n = _user32.GetWindowTextLengthW(h)
            buf = ctypes.create_unicode_buffer(n + 1)
            _user32.GetWindowTextW(h, buf, n + 1)
            if buf.value.startswith(TITLE_PREFIX):
                pid = wintypes.DWORD()
                _user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
                found.append((h, pid.value))
                return False
        return True
    _user32.EnumWindows(cb, 0)
    return found[0] if found else None


def _dialogs(pid: int) -> list[tuple[int, str]]:
    """조사도우미의 보이는 대화상자(#32770) [(핸들, 제목)] — 본 창 빼고."""
    out = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
    def cb(h, _):
        if _user32.IsWindowVisible(h):
            p = wintypes.DWORD()
            _user32.GetWindowThreadProcessId(h, ctypes.byref(p))
            if p.value == pid:
                cls = ctypes.create_unicode_buffer(64)
                _user32.GetClassNameW(h, cls, 64)
                title = ctypes.create_unicode_buffer(256)
                _user32.GetWindowTextW(h, title, 256)
                if cls.value == '#32770' and not title.value.startswith(TITLE_PREFIX):
                    out.append((h, title.value))
        return True
    _user32.EnumWindows(cb, 0)
    return out


def loaded_popup(pid: int) -> tuple[int, int, int] | None:
    """바운더리를 불러온 뒤 뜨는 안내 창(「… (Total: N, Remained: R)」) → (창 핸들, N, R) | None."""
    for h, title in _dialogs(pid):
        if title == '열기':
            continue
        child = _user32.GetWindow(h, 5)  # GW_CHILD
        while child:
            buf = ctypes.create_unicode_buffer(512)
            _user32.GetWindowTextW(child, buf, 512)
            m = re.search(r'Total:\s*(\d+),\s*Remained:\s*(\d+)', buf.value)
            if m:
                return h, int(m.group(1)), int(m.group(2))
            child = _user32.GetWindow(child, 2)  # GW_HWNDNEXT
    return None


def match_area(area_dir: Path, total: int, remained: int, hint: str | None = None) -> str | None:
    """12-10(사용자 「지금 열린 바운더리를 인식 못하는데」): 안내 창 숫자(Total·Remained)와 같은 rst의 바운더리.
    하나면 그것, 여럿이면 열기 창에서 본 이름(hint)이 그중에 있을 때만, 없으면 None."""
    hits = [a['name'] for a in recent_areas(area_dir, n=100_000) if a['total'] == total and a['remained'] == remained]
    if len(hits) == 1:
        return hits[0]
    return hint if hint in hits else None


def open_dialog_name(pid: int) -> str | None:
    """12-09(사용자 「지금 열려있는 거만 선택되게」): 조사도우미의 [Load D.Area] 열기 창이 떠 있으면 파일 이름 칸 글(없으면 None).
    창이 닫히고 「Total:」 안내 창이 뜨면 마지막 글 = 지금 연 바운더리. 조사도우미는 연 바운더리 이름을 밖으로 안 알려 줘서 이렇게 지켜본다."""
    found = [h for h, title in _dialogs(pid) if title == '열기']
    if not found:
        return None
    item = _user32.GetDlgItem(found[0], 1148)  # ComboBoxEx32 → ComboBox → Edit(실제 글)
    for cls in ('ComboBox', 'Edit'):
        inner = _user32.FindWindowExW(item, None, cls, None)
        if inner:
            item = inner
    buf = ctypes.create_unicode_buffer(1024)
    _user32.SendMessageW(item, 0x000D, 1024, buf)  # WM_GETTEXT
    return buf.value


def area_name(text: str | None) -> str | None:
    """열기 창 파일 이름 칸 글 → 바운더리 이름('"…\\ZD_172.txt"' → 'ZD_172'). 모양이 아니면 None."""
    t = (text or '').strip().strip('"')
    if not t.lower().endswith('.txt'):
        return None
    name = Path(t).name[:-4]
    return name or None


def front_is(hwnd: int) -> bool:
    """맨 앞 창이 조사도우미이거나 이 프로그램(업로더 — [Complete]·고르기 창) 것인가. 다른 프로그램 위에는 안 띄운다."""
    fg = _user32.GetForegroundWindow()
    if not fg:
        return False
    if fg == hwnd:
        return True
    pid = wintypes.DWORD()
    _user32.GetWindowThreadProcessId(fg, ctypes.byref(pid))
    return pid.value == os.getpid()


def window_rect(hwnd: int) -> tuple[int, int, int, int] | None:
    """(왼, 위, 오른, 아래) — 최소화면 None."""
    if _user32.IsIconic(hwnd):
        return None
    r = wintypes.RECT()
    if not _user32.GetWindowRect(hwnd, ctypes.byref(r)):
        return None
    return r.left, r.top, r.right, r.bottom


def area_dir(pid: int) -> Path | None:
    """조사도우미 exe 폴더\\driving_area(PC마다 설치 위치가 다르다 — 이 PC는 C:\\Install_KSA_Explorer)."""
    h = _kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return None
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wintypes.DWORD(1024)
        if not _kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return None
        d = Path(buf.value).parent / 'driving_area'
        return d if d.is_dir() else None
    finally:
        _kernel32.CloseHandle(h)


# ---------- 다시 불러오기(Win32 메시지 — 12-10 사용자 「Complete 누르면 다시 불러오는 게 느려」: pywinauto 창 훑기·고정 1초 대기 뺌) ----------
BM_CLICK, WM_SETTEXT = 0x00F5, 0x000C


def _children(h: int):
    """바로 아래 자식 창들(핸들, 클래스, 글)."""
    out = []
    c = _user32.GetWindow(h, 5)  # GW_CHILD
    while c:
        cls = ctypes.create_unicode_buffer(64)
        _user32.GetClassNameW(c, cls, 64)
        buf = ctypes.create_unicode_buffer(512)
        _user32.GetWindowTextW(c, buf, 512)
        out.append((c, cls.value, buf.value))
        c = _user32.GetWindow(c, 2)  # GW_HWNDNEXT
    return out


def _poll(fn, secs: float, step: float = 0.1):
    end = time.monotonic() + secs
    while time.monotonic() < end:
        got = fn()
        if got:
            return got
        time.sleep(step)
    return None


def _visible(h: int) -> bool:
    return bool(_user32.IsWindow(h) and _user32.IsWindowVisible(h))


def reload_area(pid: int, hwnd: int, txt: Path, timeout: float = 25) -> str:
    """[Load D.Area] → 열기 창에 txt → [열기] → 뜨는 안내 창 글(확인으로 닫음). 실패면 RuntimeError."""
    if _dialogs(pid):
        raise RuntimeError('A window is open in KSA Explorer. Close it and try again.')
    load = _user32.GetDlgItem(hwnd, LOAD_ID)
    dlg = None
    for _ in range(8):  # 12-09 시험: 클릭이 가끔 안 먹는다(조사도우미가 그리는 중) — 열기 창이 안 뜨면 1.5초마다 다시
        _user32.PostMessageW(load, BM_CLICK, 0, 0)
        dlg = _poll(lambda: next((h for h, t in _dialogs(pid) if t == '열기'), None), 1.5)
        if dlg:
            break
    if not dlg:
        raise RuntimeError('The Load D.Area window did not open.')
    combo = _user32.GetDlgItem(dlg, 1148)  # ComboBoxEx32 → ComboBox → Edit
    edit = combo
    for cls in ('ComboBox', 'Edit'):
        inner = _user32.FindWindowExW(edit, None, cls, None)
        if inner:
            edit = inner
    ok = _user32.GetDlgItem(dlg, 1)  # [열기]

    def popup():
        return next((h for h, t in _dialogs(pid) if t != '열기'), None)
    msg = None
    for i in range(int(timeout / 0.5)):  # 열기 창이 막 떴을 때 [열기]가 안 먹을 때가 있다 — 닫힐 때까지 0.5초마다 다시
        if _visible(dlg) and i % 2 == 0:  # 1초마다
            _user32.SendMessageW(edit, WM_SETTEXT, 0, str(txt))
            _user32.PostMessageW(ok, BM_CLICK, 0, 0)
        msg = _poll(popup, 0.5)
        if msg:
            break
    if not msg:
        raise RuntimeError('Could not confirm that KSA Explorer reloaded the area.')
    kids = _children(msg)
    text = ' '.join(t for _, cls, t in kids if cls == 'Static' and t).strip()
    btn = next((h for h, cls, t in kids if cls == 'Button' and t.replace('&', '') in ('확인', 'OK')), None)
    if btn:
        _user32.PostMessageW(btn, BM_CLICK, 0, 0)
    return text


def complete(pid: int, hwnd: int, name: str) -> str:
    """name 바운더리 전부 끄기 + 다시 불러오기. 돌려주는 것 = 결과 한 줄."""
    d = area_dir(pid)
    if not d:
        raise RuntimeError('Could not find the KSA Explorer driving_area folder.')
    rst, txt = d / f'{name}.txt.rst', d / f'{name}.txt'
    if not rst.is_file() or not txt.is_file():
        raise RuntimeError(f'{name}.txt or {name}.txt.rst not found.')
    total, before, _backup = complete_rst(rst)
    shown = reload_area(pid, hwnd, txt)
    return f'{name}: turned off all {before} remaining of {total} links. ({shown.splitlines()[0] if shown else ""})'


def undo(pid: int, hwnd: int, name: str) -> str:
    """name 바운더리를 마지막 [Complete] 바로 전으로 + 다시 불러오기."""
    d = area_dir(pid)
    if not d:
        raise RuntimeError('Could not find the KSA Explorer driving_area folder.')
    got = next((b for b in backups(d) if b['name'] == name), None)
    if not got:
        raise RuntimeError(f'{name} has nothing to undo.')
    rst = d / f'{name}.txt.rst'
    undo_rst(rst, got['path'])
    total, remained = rst_counts(rst)
    shown = reload_area(pid, hwnd, d / f'{name}.txt')
    return f'{name}: restored to before Complete (remaining {remained} / {total}). ({shown.splitlines()[0] if shown else ""})'
