"""12-16 iWizard 창 숨기기 — 실행기(ci/iwizard_agent.py v12~)와 업로더 N1 업로드(ci/iwizard_oci.py, 사용자 「N1도 화면 숨겨줘」)가 같이 쓴다.
창을 켤 때부터 모든 모니터의 왼쪽 바깥으로(OffScreen), 실패하면 화면 안으로(show·reveal)."""
import ctypes
from ctypes import wintypes
import logging
import os
import threading


def _exile(handle):
    """창 하나를 모든 모니터의 왼쪽 바깥으로(보통 창 상태 그대로, 활성화 없이). 이미 밖이면 그대로."""
    user32 = ctypes.windll.user32
    if user32.IsIconic(handle) or user32.IsZoomed(handle):
        user32.ShowWindow(handle, 4)  # SW_SHOWNOACTIVATE: 보통 크기로(최대화 창은 옮겨지지 않는다)
    rect = wintypes.RECT()
    user32.GetWindowRect(handle, ctypes.byref(rect))
    x = user32.GetSystemMetrics(76) - (rect.right - rect.left) - 50  # SM_XVIRTUALSCREEN: 모니터 여러 개여도 맨 왼쪽
    if rect.left != x:
        # NOSIZE·NOZORDER·NOACTIVATE·ASYNCWINDOWPOS(바쁜 iWizard 때문에 감시 스레드가 멈추지 않게)
        user32.SetWindowPos(handle, 0, x, rect.top, 0, 0, 0x0001 | 0x0004 | 0x0010 | 0x4000)


def hide(window):
    """12-04(사용자 「누가 랩탑 쓰고 있을 때 요청하면 작업 겹치잖아」): 최소화는 iWizard가 [시작]에서 FATAL을 낸다(요청 13번) —
    보통 창 상태는 두고 위치만 모든 모니터의 왼쪽 바깥으로, 활성화 없이. 못 옮겨도 작업은 계속."""
    try:
        _exile(window.handle)
    except Exception:
        logging.warning('iWizard 창 화면 밖으로 옮기기 실패 — 띄운 채 계속', exc_info=True)


class OffScreen:
    """v12(12-13 사용자 「로그인 화면부터 모니터 밖으로, 아예 보이는 화면에 뜨지 않게 — 혼자 쓰는 게 아니라서」):
    iWizard를 켜기 전부터 Windows 창 이벤트(SetWinEventHook)를 받아, iWizard 프로세스(exe 이름)의 최상위 창이나 그 창이 주인인 창
    (로그인·업데이트·확인 창 포함)이 보이는 즉시, 또 스스로 화면 안으로 움직이면 그때마다 왼쪽 바깥으로 옮긴다.
    hide()는 메인 창만, 그것도 로그인이 끝난 뒤에야 옮겼다. 다른 프로그램(브라우저·Windows 로그인 창)의 창은 건드리지 않는다."""
    EVENT_SHOW, EVENT_LOCATION = 0x8002, 0x800B
    _PROC = ctypes.WINFUNCTYPE(None, wintypes.HANDLE, wintypes.DWORD, wintypes.HWND, wintypes.LONG, wintypes.LONG,
                               wintypes.DWORD, wintypes.DWORD)

    def __init__(self, exe_name):
        self.exe = exe_name.casefold()
        self._mine: dict[int, bool] = {}  # pid → iWizard인지
        self._hooked: set[int] = set()  # 위치 이벤트를 따로 받는 pid
        self._hooks: list = []
        self._tid = None
        self._ready = threading.Event()
        self._cb = self._PROC(self._on_event)  # 참조를 쥐고 있어야 콜백이 사라지지 않는다

    def _is_mine(self, pid):
        if pid not in self._mine:
            name = ''
            k32 = ctypes.windll.kernel32
            h = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            if h:
                try:
                    buf, size = ctypes.create_unicode_buffer(1024), wintypes.DWORD(1024)
                    if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                        name = os.path.basename(buf.value).casefold()
                finally:
                    k32.CloseHandle(h)
            self._mine[pid] = name == self.exe
        return self._mine[pid]

    def _pid(self, hwnd):
        pid = wintypes.DWORD()
        ctypes.windll.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value

    def _on_event(self, _hook, _event, hwnd, id_object, id_child, _thread, _time):
        try:
            user32 = ctypes.windll.user32
            if id_object != 0 or id_child != 0 or not hwnd or user32.GetAncestor(hwnd, 2) != hwnd:  # OBJID_WINDOW·최상위만
                return
            pid = self._pid(hwnd)
            owner = user32.GetWindow(hwnd, 4)  # GW_OWNER: iWizard 창이 주인인 다른 프로세스 창(로그인 창 등)
            if not (self._is_mine(pid) or (owner and self._is_mine(self._pid(owner)))):
                return
            if pid not in self._hooked:  # 이 프로세스 창이 움직일 때도 받는다(전체 위치 이벤트는 마우스 커서까지 와서 프로세스로 좁힘)
                self._hooked.add(pid)
                self._hooks.append(user32.SetWinEventHook(self.EVENT_LOCATION, self.EVENT_LOCATION, 0, self._cb, pid, 0, 0))
            _exile(hwnd)  # 만들어질 때(보이기 전)부터 — 보인 뒤 옮기면 0.1초쯤 화면에 비친다
        except Exception:
            logging.warning('iWizard 창 화면 밖으로 옮기기 실패(이벤트)', exc_info=True)

    def _loop(self):
        user32 = ctypes.windll.user32
        user32.SetWinEventHook.restype = wintypes.HANDLE
        user32.UnhookWinEvent.argtypes = [wintypes.HANDLE]
        self._tid = ctypes.windll.kernel32.GetCurrentThreadId()
        # EVENT_OBJECT_CREATE(0x8000)~SHOW(0x8002), OUTOFCONTEXT, 모든 프로세스(켜기 전이라 pid를 모른다)
        self._hooks.append(user32.SetWinEventHook(0x8000, self.EVENT_SHOW, 0, self._cb, 0, 0, 0))
        self._ready.set()
        msg = wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(msg), 0, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
        for h in self._hooks:  # 훅은 건 스레드에서 푼다
            if h:
                user32.UnhookWinEvent(h)

    def __enter__(self):
        threading.Thread(target=self._loop, daemon=True, name='iwizard-offscreen').start()
        self._ready.wait(5)
        return self

    def __exit__(self, *_):
        if self._tid:
            ctypes.windll.user32.PostThreadMessageW(self._tid, 0x0012, 0, 0)  # WM_QUIT
        return False


def reveal(executable):
    """v18(12-16 요청 29·30번: 켜다가 5분 만에 실패, 창은 화면 밖에 남음): iWizard 프로세스의 창을 모두 화면 안으로."""
    try:
        from pywinauto import Desktop
        from pywinauto.application import process_from_module
        pid = process_from_module(str(executable))
        for w in Desktop(backend='uia').windows(process=pid):
            ctypes.windll.user32.SetWindowPos(w.handle, 0, 100, 100, 0, 0, 0x0001 | 0x0004 | 0x0010)
    except Exception:
        logging.warning('iWizard 창 화면 안으로 되돌리기 실패(켜기 실패)', exc_info=True)


def show(window):
    """실패 때는 확인하라고 iWizard를 남긴다 — 화면 밖에 두면 아무도 못 보고 다음 요청도 'iWizard 켜져 있음'으로 막힌다."""
    try:
        ctypes.windll.user32.SetWindowPos(window.handle, 0, 100, 100, 0, 0, 0x0001 | 0x0004 | 0x0010)
    except Exception:
        logging.warning('iWizard 창 화면 안으로 되돌리기 실패', exc_info=True)
