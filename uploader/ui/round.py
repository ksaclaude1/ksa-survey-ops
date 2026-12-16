"""167차(사용자 「디자인을 조금 동글동글하게」): 둥근 카드·버튼. ttk 그림 요소의 9칸 늘이기(-border)는 Windows Tk에서 보이는 동안
다시 그리기가 끝나지 않아(CPU 100%, 위젯 수에 비례) 못 쓴다. 대신 Canvas 바탕에 그 크기에 딱 맞는 둥근 그림(가장자리 부드럽게)을
크기가 바뀔 때만 한 번 만들어 깐다 — 늘이기 없음.
"""
from __future__ import annotations

import tkinter as tk
from tkinter import ttk

_CACHE: dict = {}  # (크기·색) → PhotoImage — 같은 모양 버튼끼리 같이 쓴다(지우지 않음: 크기 수가 적다)


def _rgb(c: str) -> tuple[int, int, int]:
    return tuple(int(c[i:i + 2], 16) for i in (1, 3, 5))


def _mix(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def round_image(master, w: int, h: int, r: int, fill: str, line: str | None, bg: str, bw: int = 1) -> tk.PhotoImage:
    """w×h 둥근 사각형(반지름 r, 테두리 line·bw). 바깥 모서리는 bg로 칠한다(투명 없음). 판 채우기 + 네 모서리만 점마다."""
    r = max(1, min(r, w // 2, h // 2))
    key = (w, h, r, fill, line, bg, bw)
    img = _CACHE.get(key)
    if img is not None:
        return img
    img = tk.PhotoImage(master=master, width=w, height=h)
    img.put(line or fill, to=(0, 0, w, h))
    if line:
        img.put(fill, to=(bw, bw, w - bw, h - bw))
    f, ln, bgc = _rgb(fill), _rgb(line or fill), _rgb(bg)
    hexc = '#%02x%02x%02x'
    for y in range(r):
        row = []
        for x in range(r):
            d = ((x + 0.5 - r) ** 2 + (y + 0.5 - r) ** 2) ** 0.5
            cover = max(0.0, min(1.0, r - d + 0.5))
            inner = max(0.0, min(1.0, (r - bw) - d + 0.5)) if line else 1.0
            row.append(hexc % _mix(bgc, _mix(ln, f, inner), cover))
        left = '{' + ' '.join(row) + '}'
        right = '{' + ' '.join(reversed(row)) + '}'
        img.put(left, to=(0, y))
        img.put(right, to=(w - r, y))
        img.put(left, to=(0, h - 1 - y))
        img.put(right, to=(w - r, h - 1 - y))
    _CACHE[key] = img
    return img


def parent_bg(master, default: str) -> str:
    """부모 바탕색 — ttk면 스타일의 background, tk면 bg."""
    try:
        style = str(master.cget('style')) or master.winfo_class()
        return ttk.Style(master).lookup(style, 'background') or default
    except tk.TclError:
        try:
            return str(master.cget('bg'))
        except tk.TclError:
            return default


class RoundCard(tk.Canvas):
    """둥근 카드: 바탕 그림 + 안쪽 프레임(.inner — 여기에 내용을 넣는다). 높이는 내용에 맞춰, 폭은 놓인 자리에 맞춰.
    처음엔 캔버스 높이가 1이라 안쪽 프레임이 보이는 영역 밖 = 화면에 안 붙어 <Configure>가 안 온다 — refit_all()로 맞춘다."""
    _all: list = []

    @classmethod
    def refit_all(cls) -> None:
        """모든 카드 높이를 내용에 맞춘다(그린 뒤 한가할 때 부른다). 없어진 카드는 뺀다."""
        alive = []
        for c in cls._all:
            try:
                c._fit_height()
                alive.append(c)
            except tk.TclError:
                pass
        cls._all = alive

    def __init__(self, master, *, radius: int, fill: str, line: str | None, bg: str | None = None, pad=(16, 14),
                 inner_style: str = 'Inner.TFrame'):
        bg = bg or parent_bg(master, '#ffffff')
        super().__init__(master, bg=bg, highlightthickness=0, bd=0, height=1, width=1)
        self._r, self._fill, self._line, self._bg = radius, fill, line, bg
        self._off = int(radius * 0.3) + 2  # 안쪽 프레임 모서리가 둥근 선 안에 들게(0.293r 이상)
        self.inner = ttk.Frame(self, style=inner_style, padding=(max(0, pad[0] - self._off), max(0, pad[1] - self._off)))
        self._win = self.create_window(self._off, self._off, window=self.inner, anchor='nw')
        self._bgitem = self.create_image(0, 0, anchor='nw')
        self.tag_lower(self._bgitem)
        self._size = (0, 0)
        self.inner.bind('<Configure>', self._fit_height)
        self.bind('<Configure>', self._fit_width)
        RoundCard._all.append(self)
        self.after_idle(self._fit_height)

    def _fit_height(self, _e=None) -> None:
        h = self.inner.winfo_reqheight() + 2 * self._off
        if int(self.cget('height')) != h:
            super().configure(height=h)

    def _fit_width(self, e) -> None:
        if (e.width, e.height) == self._size:
            return
        self._size = (e.width, e.height)
        self.itemconfigure(self._win, width=max(1, e.width - 2 * self._off))
        if e.width > 2 and e.height > 2:
            self.itemconfigure(self._bgitem, image=round_image(self, e.width, e.height, self._r, self._fill, self._line, self._bg))


# 버튼 모양: (바탕, 테두리, 글자) — 보통·올림·누름·꺼짐
_KIND = {
    'TButton': {'normal': ('#FFFFFF', '#CBD5E1', '#0F172A'), 'hover': ('#F1F5F9', '#CBD5E1', '#0F172A'),
                'down': ('#E2E8F0', '#CBD5E1', '#0F172A'), 'off': ('#F1F5F9', '#E2E8F0', '#94A3B8'), 'bold': False},
    'Primary.TButton': {'normal': ('#1E3A5F', None, '#FFFFFF'), 'hover': ('#2A4D7A', None, '#FFFFFF'),
                        'down': ('#15304F', None, '#FFFFFF'), 'off': ('#94A3B8', None, '#FFFFFF'), 'bold': True},
    'Tab': {'normal': ('#FFFFFF', '#CBD5E1', '#64748B'), 'hover': ('#F1F5F9', '#CBD5E1', '#0F172A'),
            'down': ('#E2E8F0', '#CBD5E1', '#0F172A'), 'off': ('#F1F5F9', '#E2E8F0', '#94A3B8'), 'bold': True,
            'selected': ('#1E3A5F', None, '#FFFFFF')},
    'Link.TButton': {'normal': (None, None, '#2563EB'), 'hover': (None, None, '#1E3A5F'), 'down': (None, None, '#1E3A5F'),
                     'off': (None, None, '#94A3B8'), 'bold': False},
}


class RoundButton(tk.Canvas):
    """둥근 버튼(ttk.Button 대신). 쓰는 것만: command·text·state·style, configure/cget, invoke. 스타일 이름은 예전 그대로
    ('TButton'·'Primary.TButton'·'Link.TButton') + 'Tab'(selected 표시)."""
    fonts: dict = {}  # Window가 채운다: {'normal': Font, 'bold': Font}
    scale = 1.0

    def __init__(self, master, command=None, style: str = 'TButton', text: str = '', **kw):
        self._bg = parent_bg(master, '#ffffff')
        super().__init__(master, bg=self._bg, highlightthickness=0, bd=0, cursor='hand2', takefocus=1)
        self._cmd, self._style, self._text, self._state = command, style, text, 'normal'
        self._hover = self._down = self.selected = False
        self._size = (0, 0)
        self._img = self.create_image(0, 0, anchor='nw')
        self._lab = self.create_text(0, 0, anchor='center')
        self.bind('<Configure>', self._on_size)
        self.bind('<Enter>', lambda e: self._set(hover=True))
        self.bind('<Leave>', lambda e: self._set(hover=False, down=False))
        self.bind('<ButtonPress-1>', lambda e: self._set(down=True))
        self.bind('<ButtonRelease-1>', self._release)
        self.bind('<KeyPress-space>', lambda e: self.invoke())
        self.bind('<KeyPress-Return>', lambda e: self.invoke())
        if kw:
            super().configure(**kw)
        self._measure()
        self._draw()

    # ---- ttk.Button 흉내 ----
    def configure(self, cnf=None, **kw):
        kw.update(cnf or {})
        changed = False
        for k in ('text', 'state', 'style', 'command'):
            if k in kw:
                v = kw.pop(k)
                if k == 'command':
                    self._cmd = v
                    continue
                v = str(v)
                if getattr(self, '_' + k) != v:
                    setattr(self, '_' + k, v)
                    changed = True
        if kw:
            super().configure(**kw)
        if changed:
            self._measure()
            self._draw()

    config = configure

    def cget(self, key):
        if key in ('text', 'state', 'style'):
            return getattr(self, '_' + key)
        return super().cget(key)

    def __getitem__(self, key):
        return self.cget(key)

    def invoke(self):
        if self._state != 'disabled' and self._cmd:
            return self._cmd()

    def set_selected(self, on: bool) -> None:
        if self.selected != on:
            self.selected = on
            self._draw()

    # ---- 그리기 ----
    def _kind(self) -> dict:
        return _KIND.get(self._style, _KIND['TButton'])

    def _font(self):
        return self.fonts.get('bold' if self._kind()['bold'] else 'normal')

    def _measure(self) -> None:
        f = self._font()
        if f is None:
            return
        s = self.scale
        link = self._style == 'Link.TButton'
        padx, pady = (int(4 * s), int(3 * s)) if link else (int(18 * s), int(9 * s))
        super().configure(width=f.measure(self._text or ' ') + 2 * padx, height=f.metrics('linespace') + 2 * pady)

    def _set(self, **kw) -> None:
        for k, v in kw.items():
            setattr(self, '_' + k, v)
        self._draw()

    def _release(self, e) -> None:
        inside = 0 <= e.x < self.winfo_width() and 0 <= e.y < self.winfo_height()
        was = self._down
        self._set(down=False)
        if was and inside:
            self.invoke()

    def _on_size(self, e) -> None:
        if (e.width, e.height) != self._size:
            self._size = (e.width, e.height)
            self._draw()

    def _draw(self) -> None:
        k = self._kind()
        state = ('off' if self._state == 'disabled' else 'selected' if self.selected and 'selected' in k
                 else 'down' if self._down else 'hover' if self._hover else 'normal')
        fill, line, fg = k[state]
        w, h = self._size if self._size != (0, 0) else (int(self.cget('width')), int(self.cget('height')))
        if fill and w > 2 and h > 2:
            r = max(6, int(10 * self.scale))
            self.itemconfigure(self._img, image=round_image(self, w, h, r, fill, line, self._bg), state='normal')
        else:
            self.itemconfigure(self._img, state='hidden')
        self.coords(self._lab, w / 2, h / 2)
        self.itemconfigure(self._lab, text=self._text, fill=fg, font=self._font())
        super().configure(cursor='arrow' if self._state == 'disabled' else 'hand2')
