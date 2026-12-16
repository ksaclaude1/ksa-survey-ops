"""129차 [찾기]: 화면이 브라우저라 폴더 고르기 창을 못 띄운다 — 이 PC에서 도는 업로더가 대신 Windows 폴더 선택창을 띄운다.
창은 한 번에 하나(두 번째 요청은 Busy). 고르지 않고 닫으면 ''."""
from __future__ import annotations

import os
import threading

_one = threading.Lock()


class PickBusy(Exception):
    pass


def ask_directory(initial: str) -> str:
    import tkinter as tk  # exe에서도 이 버튼을 누를 때만 불러온다
    from tkinter import filedialog
    root = tk.Tk()
    try:
        root.withdraw()
        root.attributes('-topmost', True)  # 브라우저 뒤에 숨지 않게
        got = filedialog.askdirectory(parent=root, initialdir=initial if initial and os.path.isdir(initial) else None,
                                      mustexist=True)
    finally:
        root.destroy()
    return os.path.normpath(got) if got else ''


def pick_folder(initial: str, ask=ask_directory) -> str:
    if not _one.acquire(blocking=False):
        raise PickBusy
    try:
        return ask(initial)
    finally:
        _one.release()


if __name__ == '__main__':  # 최소 확인: 동시에 두 번이면 두 번째는 PickBusy
    gate = threading.Event()
    t = threading.Thread(target=pick_folder, args=('', lambda i: gate.wait(5) and ''))
    t.start()
    try:
        pick_folder('', lambda i: 'x')
        raise AssertionError('막혀야 함')
    except PickBusy:
        pass
    gate.set()
    t.join()
    assert pick_folder('C:\\', lambda i: i) == 'C:\\'
    print('ok')
