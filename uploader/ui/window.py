"""165차(사용자 11-27 「업로더를 브라우저 말고 exe 파일로」 → tkinter · 「숨기기로」 · 「1번」): 업로더 창.
같은 프로세스의 Controller를 직접 부른다. 1초마다 controller.state()를 뒤 스레드에서 읽어 화면 스레드에서 다시 그린다.
버튼 요청도 뒤 스레드에서(화면이 멈추지 않게) — 끝나면 큐로 화면 스레드에 넘긴다. tkinter 위젯은 화면 스레드에서만 만진다.
X = 숨기기(프로세스는 계속: 이어올리기·자동 받기·업데이트). show()는 어느 스레드에서 불러도 된다."""
from __future__ import annotations

import logging
import os
import queue
import threading
import time
import tkinter as tk
import webbrowser
from tkinter import filedialog, font as tkfont, messagebox, ttk

from uploader.logsetup import LOGGER_NAME
from uploader import explorer_tool as EX
from uploader.ui import view as V
from uploader.ui.round import RoundButton, RoundCard

POLL_MS = 1000
DRAIN_MS = 80
NOTICE_MS = 10_000
POKE_MS = 60_000  # 업데이트 확인 부르기(Updater가 15분 안 다시 묻지 않는다)
# 166차 디자인 토큰(ui-ux-pro-max: Navy professional) — 바탕·카드·글자·보조 글자·테두리·주색·강조·오류
BG, CARD, INK, MUTED, LINE, NAVY, BLUE, ERR = '#F8FAFC', '#FFFFFF', '#0F172A', '#64748B', '#E2E8F0', '#1E3A5F', '#2563EB', '#DC2626'
NOTICE_ACCENT = '#C2410C'  # 12-09 공지 띠·제목(주황 — 오류 빨강과 구분, 흰 바탕 대비 4.5:1 이상)
NAVY_HOVER, NAVY_DOWN, SOFT = '#2A4D7A', '#15304F', '#F1F5F9'
log = logging.getLogger(LOGGER_NAME)


class Window:
    def __init__(self, controller, poke=None):
        self.c = controller
        self.poke = poke
        self.q: queue.Queue = queue.Queue()
        self.S: dict | None = None
        self.T: dict = {}
        self.in_flight = False
        self.forced: str | None = None
        self.adding = False
        self.shown: str | None = None
        self.confirming = False
        self.editing = False
        self.dl_day: str | None = None
        self.dl_started: str | None = None
        self.dl_kind = 'db'  # 178차: 받기 화면이 받는 것 — 'db'(홈페이지 [내려받기]) | 'shp'([iWizard SHP 받기])
        self.tab = 'db'
        self.visible = False
        self._polling = False
        self._notice_after = None
        self._iwz_popped = None  # 12-10: 이번 실행에서 팝업으로 띄운 iWizard 완료 id
        self._names_loaded = False
        self._account_key = None
        self._edited: set[str] = set()  # 사람이 고친 입력칸(상태로 덮지 않음)
        self._bd_rows: list[dict] = []
        self._bd_ready = False  # 178차: [수동 완료 처리]를 마지막으로 그릴 때 계산 결과가 나와 있었나
        self._rows_key = {}
        self._wrapping: list = []  # 창 폭에 맞춰 줄바꿈할 글자들
        self._build()

    # ---------------- 바깥에서 부르는 것 ----------------
    def show(self, download_day: str | None = None) -> None:
        """어느 스레드에서나. 창을 보이고 앞으로(download_day = 홈페이지 [내려받기] 날짜)."""
        self.q.put(('show', V.valid_day(download_day)))

    def ask_update(self, version: int, timeout: float = 600) -> bool:
        """178차: 어느 스레드에서나(업데이트 확인 스레드). 창을 앞으로 띄우고 새 판으로 바꿀지 묻는다. timeout초 안에 답이 없으면
        바꾸지 않는다(자리에 없음 — 다음에 켤 때 다시 묻는다)."""
        done, out = threading.Event(), {'yes': False}
        self.q.put(('ask_update', (version, done, out)))
        done.wait(timeout)
        return out['yes']

    def run_until(self, stop) -> None:
        """mainloop — stop()이 참이 되면 돌아온다(서버가 멈춤 = 업데이트로 다시 시작). 창은 그대로 남는다."""
        def check():
            if stop():
                self.root.quit()
            else:
                self.root.after(200, check)
        self.root.after(200, check)
        self.root.mainloop()

    # ---------------- 뼈대 ----------------
    def _build(self) -> None:
        try:  # 화면 배율(125%·150%)에서 Windows가 늘려 그려 흐려지지 않게 — Tk가 배율대로 그린다
            import ctypes
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except (AttributeError, OSError):
            pass
        r = self.root = tk.Tk()
        r.withdraw()
        r.title('KSA Uploader')
        r.configure(bg=BG)
        self._px = r.winfo_fpixels('1i') / 96  # 화면 배율(1.0·1.25·1.5)
        # 178차(사용자 「최초에 열릴 때 바운더리 저장 버튼이 잘린다」): [수동 완료 처리] 한 줄(결과·상태·시작일·완료일·[저장])이 들어가게
        # 640 → 800. 화면보다 넓으면 화면에 맞춘다.
        w = min(int(800 * self._px), r.winfo_screenwidth() - 40)
        h = min(int(860 * self._px), r.winfo_screenheight() - 80)
        r.geometry(f'{w}x{h}')
        r.minsize(int(480 * self._px), int(420 * self._px))
        r.protocol('WM_DELETE_WINDOW', self._hide)
        fam = 'Malgun Gothic' if 'Malgun Gothic' in tkfont.families(r) else 'TkDefaultFont'
        self.f = tkfont.Font(r, family=fam, size=10)
        self.f_small = tkfont.Font(r, family=fam, size=9)
        self.f_big = tkfont.Font(r, family=fam, size=14, weight='bold')
        self.f_bold = tkfont.Font(r, family=fam, size=11, weight='bold')
        self.f_section = tkfont.Font(r, family=fam, size=9, weight='bold')
        r.option_add('*Font', self.f)
        self._style(r)
        self._header(r)

        # 스크롤되는 바탕(창이 작아도 다 보이게)
        self.canvas = tk.Canvas(r, bg=BG, highlightthickness=0)
        sb = ttk.Scrollbar(r, orient='vertical', command=self.canvas.yview)
        self.canvas.configure(yscrollcommand=sb.set)
        sb.pack(side='right', fill='y')
        self.canvas.pack(side='left', fill='both', expand=True)
        self.body = ttk.Frame(self.canvas, padding=(int(24 * self._px), int(20 * self._px)))
        win = self.canvas.create_window(0, 0, window=self.body, anchor='nw')
        # 167차: 값이 같아도 다시 넣으면 캔버스가 다시 그리고 <Configure>가 또 와서 끝없이 돈다(그림 요소와 함께면 CPU 100%) — 바뀔 때만
        seen = {}

        def region(_e=None):
            box = self.canvas.bbox('all')
            if box != seen.get('box'):
                seen['box'] = box
                self.canvas.configure(scrollregion=box)

        def fit(e):
            if e.width != seen.get('w'):
                seen['w'] = e.width
                self.canvas.itemconfigure(win, width=e.width)
        self.body.bind('<Configure>', region)
        self.canvas.bind('<Configure>', fit)
        r.bind_all('<MouseWheel>', self._wheel)
        # 닫힌 콤보 상자 위 휠이 값을 바꾸던 Tk 기본 동작을 끈다(화면 스크롤하다 조사자·날짜가 바뀌지 않게) — 화면은 _wheel이 굴린다
        r.bind_class('TCombobox', '<MouseWheel>', lambda e: None)
        self.body.columnconfigure(0, weight=1)

        self.notice = ttk.Label(self.body, style='Notice.TLabel', wraplength=int(480 * self._px))
        self.notice.grid(row=0, column=0, sticky='ew', pady=(0, 10))
        self.notice.grid_remove()
        self.btns: list[ttk.Button] = []  # 요청 중엔 막는 버튼
        # 12-09 조사도우미 [Complete] — 조사도우미가 맨 앞일 때 닫기 버튼 왼쪽에 작은 버튼(업로더가 켜져 있으면 늘)
        self._ex_win = None
        self._ex_target = None
        self._ex_busy = False
        self._ex_result = None
        self._ex_cur = None  # (pid, 바운더리) — 조사도우미가 지금 연 것(열기 창을 지켜봐서·[Complete]/[Undo]로 다시 불러온 것)
        self._ex_seen = None  # (pid, 열기 창 파일 이름 칸 마지막 글)
        self._ex_pending = None  # 이미 본 「Total:」 안내 창 핸들
        r.after(1500, self._ex_tick)
        self._build_login()
        self._build_paths()
        self._build_download()
        self._build_main()
        self.body.bind('<Configure>', self._wrap, add='+')
        self._hand(r)
        r.after(DRAIN_MS, self._drain)
        r.after(10, self._poll)
        self.n1_worker_var.set(self.c.n1_worker_on())
        if hasattr(self.c, 'pc_jobs_on'):
            self.pc_jobs_var.set(self.c.pc_jobs_on())
        r.after(30_000, self._n1_tick)  # 12-16 N1 요청 확인(체크가 켜져 있을 때만 서버에 묻는다)
        r.after(20_000, self._pc_tick)  # 12-16 텔레그램 PC로 받기 요청 확인(30초마다)
        if self.poke:
            r.after(POKE_MS, self._poke)

    def _style(self, r) -> None:
        """166·167차: clam 테마에 색만 — 둥근 카드·버튼은 uploader/ui/round.py(Canvas). ttk 그림 요소(-border)는 Windows에서
        다시 그리기가 끝나지 않아 쓰지 않는다. 입력칸·드롭다운은 평평한 테두리(포커스면 파랑)."""
        st = ttk.Style(r)
        try:
            st.theme_use('clam')
        except tk.TclError:
            return
        px = self._px
        st.configure('.', background=BG, foreground=INK, font=self.f, bordercolor=LINE, lightcolor=CARD, darkcolor=CARD,
                     troughcolor=SOFT, focuscolor=BLUE, selectbackground=BLUE, selectforeground='white')
        st.configure('TFrame', background=BG)
        st.configure('Inner.TFrame', background=CARD)
        st.configure('Card.TFrame', background=CARD)
        st.configure('TLabel', background=BG, foreground=INK, font=self.f)
        st.configure('Card.TLabel', background=CARD)
        st.configure('Muted.TLabel', foreground=MUTED, font=self.f_small)
        st.configure('CardMuted.TLabel', background=CARD, foreground=MUTED, font=self.f_small)
        st.configure('CardSection.TLabel', background=CARD, foreground=MUTED, font=self.f_section)
        st.configure('Err.TLabel', foreground=ERR)
        st.configure('Notice.TLabel', background='#FEF2F2', foreground='#B91C1C', font=self.f_bold, padding=(16, 10))
        st.configure('Big.TLabel', font=self.f_big)
        st.configure('Bold.TLabel', font=self.f_bold)
        st.configure('Section.TLabel', foreground=MUTED, font=self.f_section)
        edge = '#CBD5E1'
        for name in ('TEntry', 'TCombobox'):
            st.configure(name, fieldbackground=CARD, background=CARD, bordercolor=edge, lightcolor=CARD, darkcolor=CARD,
                         padding=(10, 7), arrowcolor=MUTED, insertcolor=INK, arrowsize=int(12 * px))
            st.map(name, bordercolor=[('focus', BLUE), ('disabled', LINE)], lightcolor=[('focus', BLUE)], darkcolor=[('focus', BLUE)],
                   fieldbackground=[('readonly', CARD), ('disabled', SOFT)], foreground=[('disabled', '#94A3B8')],
                   background=[('disabled', SOFT), ('active', CARD), ('readonly', CARD)],
                   selectbackground=[('readonly', CARD)], selectforeground=[('readonly', INK)])
        r.option_add('*TCombobox*Listbox.font', self.f)
        r.option_add('*TCombobox*Listbox.selectBackground', BLUE)
        st.configure('Horizontal.TProgressbar', troughcolor=LINE, background=BLUE, bordercolor=LINE, lightcolor=BLUE,
                     darkcolor=BLUE, thickness=max(6, int(8 * px)))
        st.configure('Treeview', background=CARD, fieldbackground=CARD, foreground=INK, bordercolor=CARD, lightcolor=CARD,
                     darkcolor=CARD, rowheight=int(28 * px), font=self.f)
        st.map('Treeview', background=[('selected', SOFT)], foreground=[('selected', INK)])
        # 12-13(사용자 「추가되는 칸도 구분 가능하게 색을」): 영상조사DB 올릴 목록 = 연한 파랑 바탕·파랑 테두리
        st.configure('Sel.Treeview', background='#EAF2FF', fieldbackground='#EAF2FF', bordercolor='#93C5FD',
                     lightcolor='#93C5FD', darkcolor='#93C5FD', borderwidth=1)
        st.configure('TCheckbutton', background=CARD, indicatorbackground=CARD, indicatorforeground=NAVY, padding=(2, 4))
        st.map('TCheckbutton', background=[('active', CARD)], indicatorbackground=[('selected', CARD), ('active', SOFT)])
        st.configure('Vertical.TScrollbar', background=BG, troughcolor=BG, bordercolor=BG, lightcolor=BG, darkcolor=BG,
                     arrowcolor='#94A3B8', gripcount=0)
        st.map('Vertical.TScrollbar', background=[('active', LINE)])
        RoundButton.fonts = {'normal': self.f, 'bold': self.f_bold}
        RoundButton.scale = px

    def _card(self, master, pad=(20, 16)) -> RoundCard:
        """둥근 카드(.inner에 내용)."""
        return RoundCard(master, radius=max(8, int(14 * self._px)), fill=CARD, line=LINE,
                         pad=(int(pad[0] * self._px), int(pad[1] * self._px)))

    def _header(self, r) -> None:
        """맨 위 남색 머리띠: 이름(크게)·날짜, 오른쪽 프로그램 이름."""
        h = tk.Frame(r, bg=NAVY, padx=int(18 * self._px), pady=int(12 * self._px))
        h.pack(side='top', fill='x')
        left = tk.Frame(h, bg=NAVY)
        left.pack(side='left', fill='x', expand=True)
        self.who = tk.Label(left, bg=NAVY, fg='white', font=self.f_big, anchor='w')
        self.who.pack(anchor='w')
        self.date = tk.Label(left, bg=NAVY, fg='#CBD5E1', font=self.f_small, anchor='w')
        self.date.pack(anchor='w')
        self.brand = tk.Label(h, text='KSA 업로더', bg=NAVY, fg='#94A3B8', font=self.f_small)
        self.brand.pack(side='right', anchor='n')

    def _hand(self, w) -> None:
        """누를 수 있는 것엔 손가락 커서."""
        for c in w.winfo_children():
            if isinstance(c, (ttk.Button, ttk.Radiobutton, ttk.Checkbutton, ttk.Combobox)):
                c.configure(cursor='hand2')
            self._hand(c)

    def _wrap(self, _e=None) -> None:
        w = max(200, self.body.winfo_width() - int(90 * self._px))
        for lab in self._wrapping:
            lab.configure(wraplength=w)


    def _lab(self, parent, style='TLabel', wrap=True, **kw) -> ttk.Label:
        lab = ttk.Label(parent, style=style, **kw)
        if wrap:
            self._wrapping.append(lab)
            lab.configure(wraplength=int(440 * self._px), justify='left')
        return lab

    def _btn(self, parent, cmd, primary=False, lock=True, **kw) -> ttk.Button:
        b = RoundButton(parent, command=cmd, style=kw.pop('style', 'Primary.TButton' if primary else 'TButton'), **kw)
        if lock:
            self.btns.append(b)
        return b

    def _entry(self, parent, key: str) -> ttk.Entry:
        e = ttk.Entry(parent)
        e.bind('<Key>', lambda _ev: self._edited.add(key))
        return e

    def _scroll_tree(self, parent, **kw) -> tuple[ttk.Frame, ttk.Treeview]:
        """목록 + 자기 세로 스크롤 막대(넘칠 때만 보임). 휠은 _wheel이 목록 위에선 목록만 굴린다."""
        box = ttk.Frame(parent, style='Inner.TFrame')
        box.columnconfigure(0, weight=1)
        tree = ttk.Treeview(box, **kw)
        sb = ttk.Scrollbar(box, orient='vertical', command=tree.yview)

        def setsb(lo, hi):
            sb.set(lo, hi)
            if (float(lo), float(hi)) == (0.0, 1.0):
                sb.grid_remove()
            else:
                sb.grid()
        tree.configure(yscrollcommand=setsb)
        tree.grid(row=0, column=0, sticky='ew')
        sb.grid(row=0, column=1, sticky='ns')
        sb.grid_remove()
        return box, tree

    def _wheel(self, e) -> None:
        """12-13(사용자 「어떤 항목이든 스크롤을 전체 화면이랑 따로」): 넘치는 목록 위에선 그 목록만(목록 자체 바인딩이 굴림), 아니면 화면."""
        # 12-13(사용자 「등록할 조사자, 날짜 선택할 때 스크롤해도 전체 창이 같이 스크롤 돼」): 고르는 칸과 그 펼친 목록
        # (콤보 상자 목록은 tkinter가 모르는 창이라 e.widget이 경로 글자로 온다 — 클래스는 Tk에 물어본다)
        w = e.widget
        try:
            cls = self.root.tk.call('winfo', 'class', str(w))
        except tk.TclError:
            return
        if cls in ('Listbox', 'ComboboxPopdown') or '.popdown' in str(w):  # 펼친 콤보 목록·그 막대: 그 목록만
            return
        if cls == 'Treeview' and tuple(map(float, self.root.tk.splitlist(self.root.tk.call(str(w), 'yview')))) != (0.0, 1.0):
            return
        self.canvas.yview_scroll(int(-e.delta / 120), 'units')

    def _pick_row(self, parent, key: str, field: str | None) -> tuple[ttk.Frame, ttk.Entry]:
        row = ttk.Frame(parent, style='Inner.TFrame' if str(parent.cget('style')) in ('Card.TFrame', 'Inner.TFrame') else 'TFrame')
        e = self._entry(row, key)
        e.pack(side='left', fill='x', expand=True)
        self._btn(row, lambda: self._pick(e, key, field), text='').pack(side='left', padx=(8, 0))
        row.pick_btn = row.winfo_children()[-1]
        return row, e

    def _focus(self):
        """지금 포커스 위젯 — 콤보박스 목록이 열려 있으면 tkinter가 KeyError('popdown')를 던진다: 그땐 None."""
        try:
            return self.root.focus_get()
        except (KeyError, tk.TclError):
            return None

    @staticmethod
    def _vis(w, on: bool) -> None:
        if on:
            w.grid()
        else:
            w.grid_remove()

    @staticmethod
    def _set(entry: ttk.Entry, value: str) -> None:
        entry.delete(0, 'end')
        entry.insert(0, value or '')

    # ---------------- 로그인 ----------------
    def _build_login(self) -> None:
        self.login = self._card(self.body, pad=(24, 22))
        self.login.grid(row=1, column=0, sticky='ew')
        f = self.login.inner
        f.columnconfigure(0, weight=1)
        self.l_title = self._lab(f, 'Card.TLabel', font=self.f_big)
        self.l_title.grid(row=0, sticky='w', pady=(0, 8))
        self.l_name_lab = self._lab(f, 'CardMuted.TLabel')
        self.l_name_lab.grid(row=1, sticky='w')
        self.l_name = ttk.Combobox(f, state='readonly')
        self.l_name.grid(row=2, sticky='ew')
        self.l_name.bind('<<ComboboxSelected>>', lambda e: self.l_pin.focus_set())
        self.l_pin_lab = self._lab(f, 'CardMuted.TLabel')
        self.l_pin_lab.grid(row=3, sticky='w', pady=(8, 0))
        self.l_pin = ttk.Entry(f, show='•')
        self.l_pin.grid(row=4, sticky='ew')
        self.l_pin.bind('<Return>', lambda e: self._login())
        self.l_err = self._lab(f, 'Card.TLabel', foreground=ERR)
        self.l_err.grid(row=5, sticky='w', pady=(6, 0))
        self.l_ok = self._btn(f, self._login, primary=True)
        self.l_ok.grid(row=6, sticky='ew', pady=(10, 0))
        self.l_retry = self._btn(f, self._names_retry)
        self.l_retry.grid(row=7, sticky='ew', pady=(6, 0))
        self.l_back = self._btn(f, self._back)
        self.l_back.grid(row=8, sticky='ew', pady=(6, 0))
        self._vis(f.master, False)

    def _open_login(self) -> None:
        S, T = self.S, self.T
        self.l_title.configure(text=T.get('setup_title') if S.get('needs_setup') else T.get('account_add_title') if self.adding else T.get('relogin'))
        self._vis(self.l_back, not S.get('needs_setup'))
        self.l_pin.delete(0, 'end')
        self._err(self.l_err, '')
        self._names_loaded = False
        self.l_name.configure(values=[])
        self.l_name.set('')
        self._vis(self.l_retry, False)

        def ok(names):
            names = names.get('names') or []
            if not names:
                self.l_name.configure(values=[])
                self.l_name.set(T.get('login_no_names', ''))
                return
            self.l_name.configure(values=names)
            pre = '' if self.adding else (S.get('relogin_name') or S.get('name'))
            self.l_name.set(pre if pre in names else '')
            self._names_loaded = True
            (self.l_pin if self.l_name.get() else self.l_name).focus_set()

        def err(text):
            self._err(self.l_err, text)
            self._vis(self.l_retry, True)
        self._act(lambda: {'names': self.c.names()}, ok, err, state=False)

    def _render_login(self) -> None:
        on = not self.in_flight and self._names_loaded
        self.l_name.configure(state='readonly' if on else 'disabled')
        self.l_ok.configure(state='normal' if on else 'disabled')

    def _login(self) -> None:
        if self.in_flight or not self._names_loaded:
            return
        T = self.T
        name, pin = self.l_name.get(), self.l_pin.get()
        self._err(self.l_err, '')
        if not name or name not in self.root.tk.splitlist(self.l_name.cget('values')):
            return self._err(self.l_err, T.get('login_need_name'))
        if not (pin.isdigit() and 1 <= len(pin) <= 6 and pin.isascii()):
            return self._err(self.l_err, T.get('login_need_pin'))

        def ok(_):
            self.forced, self.adding, self.dl_started = None, False, None

        def err(text):
            self._err(self.l_err, text)
            self.l_pin.delete(0, 'end')
            self.l_pin.focus_set()
        self._act(lambda: self.c.login(name, pin), ok, err)

    def _names_retry(self) -> None:
        self.shown = None
        self._render()

    def _back(self) -> None:
        self.forced, self.adding = None, False
        self._render()

    # ---------------- 폴더 ----------------
    def _build_paths(self) -> None:
        self.paths = self._card(self.body, pad=(24, 22))
        self.paths.grid(row=2, column=0, sticky='ew')
        f = self.paths.inner
        f.columnconfigure(0, weight=1)
        self.p_title = self._lab(f, 'Card.TLabel', font=self.f_big)
        self.p_title.grid(row=0, sticky='w', pady=(0, 8))
        self.p_romio_lab = self._lab(f, 'CardMuted.TLabel')
        self.p_romio_lab.grid(row=1, sticky='w')
        self.p_romio_row, self.p_romio = self._pick_row(f, 'romio', 'paths-romio')
        self.p_romio_row.grid(row=2, sticky='ew')
        self.p_rst_lab = self._lab(f, 'CardMuted.TLabel')
        self.p_rst_lab.grid(row=3, sticky='w', pady=(8, 0))
        self.p_rst_row, self.p_rst = self._pick_row(f, 'rst', 'paths-rst')
        self.p_rst_row.grid(row=4, sticky='ew')
        self.p_help = self._lab(f, 'CardMuted.TLabel')
        self.p_help.grid(row=5, sticky='w', pady=(6, 0))
        self.p_err = self._lab(f, 'Card.TLabel', foreground=ERR)
        self.p_err.grid(row=6, sticky='w')
        self.p_ok = self._btn(f, self._paths_ok, primary=True)
        self.p_ok.grid(row=7, sticky='ew', pady=(10, 0))
        self.p_back = self._btn(f, self._back)
        self.p_back.grid(row=8, sticky='ew', pady=(6, 0))
        self._vis(f.master, False)

    def _open_paths(self) -> None:
        self._set(self.p_romio, self.S.get('romio') or '')
        self._set(self.p_rst, self.S.get('rst_dir') or '')
        self._vis(self.p_back, not self.S.get('needs_paths'))
        self._err(self.p_err, '')
        self.p_romio.focus_set()

    def _paths_ok(self) -> None:
        self._err(self.p_err, '')
        romio, rst = self.p_romio.get().strip(), self.p_rst.get().strip()

        def ok(_):
            self.forced = None
        self._act(lambda: self.c.set_paths(romio, rst), ok, lambda t: self._err(self.p_err, t))

    # ---------------- 받기(관리자 PC) ----------------
    def _build_download(self) -> None:
        self.dl = self._card(self.body, pad=(24, 22))
        self.dl.grid(row=3, column=0, sticky='ew')
        f = self.dl.inner
        f.columnconfigure(0, weight=1)
        self.d_title = self._lab(f, 'Card.TLabel', font=self.f_big)
        self.d_title.grid(row=0, sticky='w', pady=(0, 8))
        c = self.d_confirm = ttk.Frame(f, style='Card.TFrame')
        c.grid(row=1, sticky='ew')
        c.columnconfigure(0, weight=1)
        self.d_text = self._lab(c, 'Card.TLabel')
        self.d_text.grid(row=0, sticky='w')
        self.d_root_lab = self._lab(c, 'CardMuted.TLabel')
        self.d_root_lab.grid(row=1, sticky='w', pady=(8, 0))
        self.d_root_row, self.d_root = self._pick_row(c, 'dlroot', 'download-root')
        self.d_root_row.grid(row=2, sticky='ew')
        self.d_root.bind('<KeyRelease>', lambda e: self._render(), add='+')
        self.d_wait = self._lab(c, 'CardMuted.TLabel')
        self.d_wait.grid(row=3, sticky='w')
        self.d_err = self._lab(c, 'Card.TLabel', foreground=ERR)
        self.d_err.grid(row=4, sticky='w')
        self.d_ok = self._btn(c, lambda: self._start_download(True), primary=True)
        self.d_ok.grid(row=5, sticky='ew', pady=(10, 0))
        s = self.d_status = ttk.Frame(f, style='Card.TFrame')
        s.grid(row=2, sticky='ew')
        s.columnconfigure(0, weight=1)
        self.d_st_title = self._lab(s, 'Card.TLabel', font=self.f_bold)
        self.d_st_title.grid(row=0, sticky='w')
        self.d_prog = ttk.Frame(s, style='Card.TFrame')
        self.d_prog.grid(row=1, sticky='ew', pady=4)
        self.d_bar = ttk.Progressbar(self.d_prog, mode='determinate')
        self.d_bar.pack(side='left', fill='x', expand=True)
        self.d_prog_text = ttk.Label(self.d_prog, style='CardMuted.TLabel')
        self.d_prog_text.pack(side='left', padx=(8, 0))
        self.d_summary = self._lab(s, 'Card.TLabel')
        self.d_summary.grid(row=2, sticky='w')
        self.d_message = self._lab(s, 'Card.TLabel')
        self.d_message.grid(row=3, sticky='w')
        self.d_lists = self._lab(s, 'CardMuted.TLabel')
        self.d_lists.grid(row=4, sticky='w', pady=(4, 0))
        self.d_again = self._btn(s, lambda: self._start_download(False))
        self.d_again.grid(row=5, sticky='ew', pady=(8, 0))
        self.d_relogin = self._btn(s, self._to_login, primary=True)
        self.d_relogin.grid(row=6, sticky='ew', pady=(6, 0))
        self.d_close = self._btn(f, self._dl_close)
        self.d_close.grid(row=3, sticky='ew', pady=(10, 0))
        self._vis(f.master, False)

    def _open_download(self) -> None:
        self._set(self.d_root, self.S.get('download_root') or '')
        self._err(self.d_err, '')

    def _render_download(self) -> None:
        S, T = self.S, self.T
        dv = V.download_view(S, self.dl_day, self.dl_started, self.dl_kind)
        d, running, mine = dv['d'], dv['running'], dv['mine']
        root = self.d_root.get().strip() or S.get('download_root') or ''
        self.d_title.configure(text=T.get('download_shp_title' if self.dl_kind == 'shp' else 'download_title') or '')
        self.d_text.configure(text=V.download_confirm(T, self.dl_day, root, self.dl_kind))
        self._vis(self.d_confirm, not mine)
        self._vis(self.d_wait, bool(S.get('upload_busy')))
        self.d_ok.configure(state='disabled' if self.in_flight or S.get('upload_busy') else 'normal')
        self._vis(self.d_status, mine)
        self.d_close.configure(state='disabled' if self.in_flight or running else 'normal')
        if not mine:
            return
        tone = 'busy' if running else d.get('tone') or 'muted'
        title = T.get('download_listing') if d.get('phase') == 'listing' else T.get('download_running') if running else d.get('title')
        self.d_st_title.configure(text=V.toned(tone, title), foreground=V.TONE_COLOR.get(tone, INK))
        prog = d.get('progress')
        self._vis(self.d_prog, bool(running and prog))
        if prog:
            done, total = prog
            self.d_bar.configure(maximum=max(1, total), value=done)
            self.d_prog_text.configure(text=d.get('progress_text') or '')
        for lab, key in ((self.d_summary, 'summary'), (self.d_message, 'message')):
            lab.configure(text=d.get(key) or '')
            self._vis(lab, bool(d.get(key)))
        lines = []
        for head, items, on in ((T.get('download_conflicts'), d.get('conflicts'), bool(d.get('conflicts'))),
                                (T.get('download_failed_list'), d.get('failed'), bool(d.get('failed'))),
                                (d.get('not_on_drive'), d.get('not_on_drive_names'), bool(d.get('not_on_drive')))):
            if on:
                lines.append(head or '')
                lines.extend(f'  · {x}' for x in (items or [])[:50])
        self.d_lists.configure(text='\n'.join(lines))
        self._vis(self.d_lists, bool(lines))
        self._vis(self.d_again, not running and not d.get('relogin'))
        self.d_again.configure(state='disabled' if self.in_flight or S.get('upload_busy') else 'normal')
        self._vis(self.d_relogin, not running and bool(d.get('relogin')))

    def _start_download(self, with_root: bool) -> None:
        self._err(self.d_err, '')
        day = self.dl_day
        root = self.d_root.get().strip() if with_root else None

        def ok(_):
            self.dl_started = day
        kind = self.dl_kind
        self._act(lambda: self.c.download(day, root, kind), ok, lambda t: self._err(self.d_err, t))

    def _shp_open(self) -> None:
        """178차 [iWizard SHP 받기]: 지금 고른 [조사 날짜]의 SHP — 받기 화면(같은 받는 폴더 확인)을 연다."""
        self.dl_kind, self.dl_day, self.dl_started = 'shp', self.S.get('day'), None
        self._open_download()
        self._render()

    def _dl_close(self) -> None:
        self.dl_started = self.dl_day = None
        self._render()

    def _to_login(self) -> None:
        self.forced = 'login'
        self._render()

    # ---------------- 본 화면 ----------------
    def _build_main(self) -> None:
        """167차(사용자 「동글동글하게·넓히고·대칭」): 내용을 카드로 묶고, 라벨 열을 맞추고, 버튼은 같은 폭으로 나란히."""
        m = self.main = ttk.Frame(self.body)
        m.grid(row=4, column=0, sticky='ew')
        m.columnconfigure(0, weight=1)
        self.tabs_only: list = []  # [영상조사DB] 탭에서도 보이는 것
        self.rows: list = []  # 본 화면 줄 전부(grid_slaves는 숨긴 것을 안 돌려준다)
        row = iter(range(100))
        gap = int(14 * self._px)

        def put(w, keep=False, **kw):
            kw.setdefault('pady', (0, gap))
            w.grid(row=next(row), column=0, sticky=kw.pop('sticky', 'ew'), **kw)
            self.rows.append(w)
            if keep:
                self.tabs_only.append(w)
            return w

        def card(**kw):
            return put(self._card(m), **kw)

        def halves(parent, n=2):  # 같은 폭 칸 n개
            for i in range(n):
                parent.columnconfigure(i, weight=1, uniform='half')

        # 탭: 같은 폭 두 칸(세그먼트)
        tabs = put(ttk.Frame(m), keep=True)
        halves(tabs)
        self.tab_var = tk.StringVar(value='db')
        self.tab_db = RoundButton(tabs, style='Tab', command=lambda: (self.tab_var.set('db'), self._tab()))
        self.tab_vdb = RoundButton(tabs, style='Tab', command=lambda: (self.tab_var.set('vdb'), self._tab()))
        self.tab_db.grid(row=0, column=0, sticky='ew', padx=(0, 4))
        self.tab_vdb.grid(row=0, column=1, sticky='ew', padx=(4, 0))
        # 12-15 [현황] 탭(웹 [설정] 「업로더 현황 탭」에서 체크한 관리자만 — 서버 status_tab_mine)
        self._tabs = tabs
        self.tab_adm = RoundButton(tabs, style='Tab', command=lambda: (self.tab_var.set('adm'), self._tab()))
        self.tab_adm.grid(row=0, column=2, sticky='ew', padx=(8, 0))
        self.tab_adm.grid_remove()
        self._admin: dict[str, bool] = {}  # 계정 이름 → [현황] 탭을 보일지(서버에 한 번 물어본 것 — 웹에서 바꾸면 업로더를 다시 켜야)
        self._admin_asking: str | None = None
        self._admin_retry_at = 0.0

        # 12-15 관리자 [현황]: 고른 날 조사자별 제출·영상조사DB + 계산·ETC 병합·iWizard, [iWizard 업로드 요청]·[ETC 병합 요청]
        self.adm = card(keep=True)
        a = self.adm.inner
        a.columnconfigure(1, weight=1)
        ttk.Label(a, text='조사DB 업로드 현황', style='Card.TLabel', font=self.f_bold).grid(row=0, column=0, sticky='w')
        self.adm_day = ttk.Combobox(a, state='readonly', width=12)
        self.adm_day.grid(row=0, column=1, sticky='e', padx=(8, 8))
        self.adm_day.bind('<<ComboboxSelected>>', lambda _e: (self.root.focus_set(), self._adm_load()))
        self.adm_ref = self._btn(a, self._adm_load, lock=False, text='새로고침')
        self.adm_ref.grid(row=0, column=2, sticky='e')
        self.adm_when = ttk.Label(a, style='CardMuted.TLabel')
        self.adm_when.grid(row=1, column=0, columnspan=3, sticky='e', pady=(2, 6))
        self.adm_sum = []
        for i in range(3):
            lab = tk.Label(a, bg=CARD, anchor='w', justify='left', font=self.f)
            lab.grid(row=2 + i, column=0, columnspan=3, sticky='w')
            self.adm_sum.append(lab)
        box, self.adm_tree = self._scroll_tree(a, columns=('n', 's', 't', 'r', 'v'), show='headings', height=10, selectmode='none')
        for col, text, w in (('n', '조사자', 110), ('s', '조사DB', 110), ('t', '올린 시각', 80), ('r', 'rst', 50), ('v', '영상조사DB', 100)):
            self.adm_tree.heading(col, text=text)
            self.adm_tree.column(col, width=int(w * self._px), anchor='w' if col == 'n' else 'center')
        self.adm_tree.tag_configure('miss', foreground=V.TONE_COLOR['wait'])
        box.grid(row=5, column=0, columnspan=3, sticky='ew', pady=(10, 10))
        ab = ttk.Frame(a, style='Inner.TFrame')
        ab.grid(row=6, column=0, columnspan=3, sticky='ew')
        halves(ab, 3)
        self._btn(ab, self._adm_iwizard, lock=False, primary=True, text='iWizard 업로드 요청').grid(row=0, column=0, sticky='ew', padx=(0, 4))
        self._btn(ab, self._adm_etc, lock=False, text='ETC 병합 요청').grid(row=0, column=1, sticky='ew', padx=4)
        self._btn(ab, self._iwz_open, lock=False, text='iWizard 실시간 로그').grid(row=0, column=2, sticky='ew', padx=(4, 0))
        # 12-16 N1(사용자 「N1은 자동아니야 내가 요청했을 때만」): 요청은 단추·왓츠앱으로만, 이 PC가 받으려면 체크(한 PC만)
        nb = ttk.Frame(a, style='Inner.TFrame')
        nb.grid(row=7, column=0, columnspan=3, sticky='ew', pady=(8, 0))
        halves(nb, 3)
        self.n1_worker_var = tk.BooleanVar(value=False)
        ttk.Checkbutton(nb, text='이 PC에서 N1 요청 받기', variable=self.n1_worker_var,
                        command=lambda: self.c.set_n1_worker(self.n1_worker_var.get())).grid(row=0, column=0, sticky='w')
        self._btn(nb, self._adm_n1, lock=False, text='N1 업로드 요청').grid(row=0, column=1, sticky='ew', padx=4)
        self._btn(nb, self._n1_open, lock=False, text='N1 실시간 로그').grid(row=0, column=2, sticky='ew', padx=(4, 0))
        self.adm_msg = self._lab(a, 'CardMuted.TLabel')
        self.adm_msg.grid(row=8, column=0, columnspan=3, sticky='w', pady=(8, 0))
        self._adm_after = None

        # 공지: 12-09(사용자 「공지가 너무 티가 안 난다 — 너무 크게는 아니어도 좀 보이게」) 탭 바로 아래 맨 위 + 왼쪽 주황 띠·「📢 공지」 제목
        self.notice_bar = card(keep=True)
        nb = self.notice_bar.inner
        nb.columnconfigure(1, weight=1)
        tk.Frame(nb, bg=NOTICE_ACCENT, width=max(4, int(4 * self._px))).grid(row=0, column=0, rowspan=3, sticky='ns', padx=(0, 14))
        self.nb_title = self._lab(nb, 'Card.TLabel', font=self.f_bold, foreground=NOTICE_ACCENT)
        self.nb_title.grid(row=0, column=1, columnspan=2, sticky='w', pady=(0, 4))
        self.nb_text = self._lab(nb, 'Card.TLabel')
        self.nb_text.grid(row=1, column=1, columnspan=2, sticky='w', pady=(0, 10))
        for i in (1, 2):
            nb.columnconfigure(i, weight=1, uniform='nb')
        self.nb_open = RoundButton(nb, command=lambda: webbrowser.open((self.S.get('notice') or {}).get('url') or ''))
        self.nb_open.grid(row=2, column=1, sticky='ew', padx=(0, 4))
        self.nb_close = self._btn(nb, self._notice_close)
        self.nb_close.grid(row=2, column=2, sticky='ew', padx=(4, 0))

        # 조사 정보: 라벨 열 | 입력 열 — 12-13 조사DB 탭에만(영상 탭은 자기 칸, 사용자 「아예 나눠줘」)
        info = card().inner
        info.columnconfigure(1, weight=1)
        self.acc_lab = ttk.Label(info, style='CardMuted.TLabel')
        self.acc_lab.grid(row=0, column=0, sticky='w', padx=(0, 16))
        self.acc = ttk.Combobox(info, state='readonly')
        self.acc.grid(row=0, column=1, sticky='ew')
        self.acc.bind('<<ComboboxSelected>>', self._account)
        self.acc_lock = self._lab(info, 'CardMuted.TLabel')
        self.acc_lock.grid(row=1, column=1, sticky='w', pady=(4, 0))
        self.pd_lab = ttk.Label(info, style='CardMuted.TLabel')
        self.pd_lab.grid(row=2, column=0, sticky='w', padx=(0, 16), pady=(10, 0))
        self.pd = ttk.Combobox(info, state='readonly')
        self.pd.grid(row=2, column=1, sticky='ew', pady=(10, 0))
        self.pd.bind('<<ComboboxSelected>>', self._pick_day)
        self.pd_help = self._lab(info, 'CardMuted.TLabel')
        self.pd_help.grid(row=3, column=1, sticky='w', pady=(6, 0))

        # 12-13 영상 탭 자기 [등록할 조사자]·[조사 날짜](둘 다 골라도 쓰고 Enter도 됨, 날짜는 400일 전까지)
        self.vdb_form = card()
        vf = self.vdb_form.inner
        vf.columnconfigure(1, weight=1)
        self.vdb_who_lab = ttk.Label(vf, style='CardMuted.TLabel')
        self.vdb_who_lab.grid(row=0, column=0, sticky='w', padx=(0, 16))
        self.vdb_who = ttk.Combobox(vf)
        self.vdb_who.grid(row=0, column=1, sticky='ew')
        self.vdb_day_lab = ttk.Label(vf, style='CardMuted.TLabel')
        self.vdb_day_lab.grid(row=1, column=0, sticky='w', padx=(0, 16), pady=(10, 0))
        self.vdb_day = ttk.Combobox(vf)
        self.vdb_day.grid(row=1, column=1, sticky='ew', pady=(10, 0))
        self.vdb_day_help = self._lab(vf, 'CardMuted.TLabel')
        self.vdb_day_help.grid(row=2, column=1, sticky='w', pady=(6, 0))
        for w, f in ((self.vdb_who, self._vdb_who_set), (self.vdb_day, self._vdb_day_set)):
            w.bind('<<ComboboxSelected>>', f)
            w.bind('<Return>', f)
            w.bind('<FocusOut>', f)
        self._vdb_all_names: list[str] = []
        # 12-17 사용자 「영상 조사db는 차라리 올릴 때 지역 넣을 수 있게 해줘. 마지막 입력한 도시 쭉 기억되게」
        ttk.Label(vf, text='도시', style='CardMuted.TLabel').grid(row=3, column=0, sticky='w', padx=(0, 16), pady=(10, 0))
        self.vdb_city = ttk.Combobox(vf, state='readonly')
        self.vdb_city.grid(row=3, column=1, sticky='ew', pady=(10, 0))
        self.vdb_city.bind('<<ComboboxSelected>>', self._vdb_city_set)
        self._vdb_cities: list[dict] = []
        self.vdb = card()
        v = self.vdb.inner
        v.columnconfigure(0, weight=1)
        self.vdb_lab = self._lab(v, 'CardMuted.TLabel')
        self.vdb_lab.grid(row=0, sticky='w', pady=(0, 6))
        self.vdb_row, self.vdb_dir = self._pick_row(v, 'vdb', 'vdb-dir')
        self.vdb_row.grid(row=1, sticky='ew')
        self.vdb_help = self._lab(v, 'CardMuted.TLabel')
        self.vdb_help.grid(row=2, sticky='w', pady=(8, 0))
        self.vdb_list = ttk.Treeview(v, columns=('a', 'b', 'c', 'd'), show='', height=4)
        self.vdb_list.grid(row=3, sticky='ew', pady=(10, 0))
        # 12-13(사용자 「위쪽에 칸을 하나 더, 체크한 파일들은 거기에 추가, 체크 해제하면 빠지고」): 올릴 목록 — 줄을 누르면 체크 해제
        self.vdb_sel_head = ttk.Label(v, style='CardSection.TLabel')
        self.vdb_sel_head.grid(row=4, sticky='w', pady=(12, 4))
        # 12-13(사용자 「항목이 있든 없든 높이 고정, 6개 정도」·「스크롤을 전체 화면이랑 따로」): 높이 6줄 고정 + 자기 스크롤 막대
        self.vdb_sel_box, self.vdb_sel = self._scroll_tree(v, columns=('f', 's', 't'), show='', height=6, selectmode='none',
                                                           style='Sel.Treeview')
        self.vdb_sel.column('f', stretch=True, width=int(252 * self._px))
        self.vdb_sel.column('s', stretch=False, width=80, anchor='e')
        self.vdb_sel.column('t', stretch=False, width=int(120 * self._px), anchor='center')
        self.vdb_sel_box.grid(row=5, sticky='ew')
        self.vdb_sel.bind('<ButtonRelease-1>', self._vdb_sel_click)
        self._vdb_sel_keys: list = []
        # 176차: 찾은 파일 하나하나(경로·크기·수정 시각) — 개수만으론 뭐가 잡혔는지 몰랐다
        self.vdb_files_head = ttk.Label(v, style='CardSection.TLabel')
        self.vdb_files_head.grid(row=6, sticky='w', pady=(12, 4))
        # 12-13: 첫 열 체크 — 줄을 누르면 켜고 끈다(GPSLog는 날짜 폴더, Link·Log는 파일)
        self.vdb_files_box, self.vdb_files = self._scroll_tree(v, columns=('c', 'f', 's', 't'), show='headings', height=4,
                                                               selectmode='none')
        self.vdb_files.column('c', stretch=False, width=int(52 * self._px), anchor='center')
        self.vdb_files.bind('<ButtonRelease-1>', self._vdb_click)
        self._vdb_keys: list = []  # 줄마다: 후보 key · ('kind', 구역) 머리 줄 · None(etc.db·건너뜀)
        self._vdb_closed: set[str] = {'Link', 'GPSLog', 'Log'}  # 접은 구역 — 12-13(사용자 「디폴트로 접혀 있게」) 처음엔 다 접힘
        self.vdb_files.column('f', stretch=True, width=int(200 * self._px))
        self.vdb_files.column('s', stretch=False, width=80, anchor='e')
        self.vdb_files.column('t', stretch=False, width=int(120 * self._px), anchor='center')
        self.vdb_files_box.grid(row=7, sticky='ew')
        self.vdb_note = self._lab(v, 'CardMuted.TLabel')
        self.vdb_note.grid(row=8, sticky='w', pady=(6, 0))
        self.vdb_empty = self._lab(v, 'CardMuted.TLabel')
        self.vdb_empty.grid(row=9, sticky='w', pady=(8, 0))
        self.vdb_up = self._btn(v, self._vdb_upload, primary=True)
        self.vdb_up.grid(row=10, sticky='ew', pady=(14, 0))

        self.update_note = put(self._lab(m, 'Muted.TLabel'), keep=True, sticky='w')
        self.offer = card(keep=True)
        uo = self.offer.inner
        uo.columnconfigure(0, weight=1)
        self.uo_text = self._lab(uo, 'Card.TLabel')
        self.uo_text.grid(row=0, column=0, sticky='w', pady=(0, 10))
        self.uo_btn = RoundButton(uo, command=lambda: webbrowser.open((self.S.get('update_offer') or {}).get('url') or ''),
                                 style='Primary.TButton')
        self.uo_btn.grid(row=1, column=0, sticky='ew')

        # 상태: 카드 안 왼쪽 색 띠(InfoBar처럼) + 기호
        s = card().inner
        s.columnconfigure(1, weight=1)
        self.st_stripe = tk.Frame(s, bg=MUTED, width=max(4, int(4 * self._px)))
        self.st_stripe.grid(row=0, column=0, rowspan=4, sticky='ns', padx=(0, 14))
        self.st_title = self._lab(s, 'Card.TLabel', font=self.f_bold)
        self.st_title.grid(row=0, column=1, sticky='w')
        self.st_detail = self._lab(s, 'CardMuted.TLabel')
        self.st_detail.grid(row=1, column=1, sticky='w', pady=(4, 0))
        self.st_extra = self._lab(s, 'Card.TLabel')
        self.st_extra.grid(row=2, column=1, sticky='w', pady=(6, 0))
        self.st_prog = ttk.Frame(s, style='Inner.TFrame')
        self.st_prog.grid(row=3, column=1, sticky='ew', pady=(10, 0))
        self.st_bar = ttk.Progressbar(self.st_prog, mode='determinate')
        self.st_bar.pack(side='left', fill='x', expand=True)
        self.st_prog_text = ttk.Label(self.st_prog, style='CardMuted.TLabel')
        self.st_prog_text.pack(side='left', padx=(10, 0))

        self.res = card()
        res = self.res.inner
        res.columnconfigure(1, weight=1)
        self.r_title = ttk.Label(res, style='CardMuted.TLabel')
        self.r_title.grid(row=0, column=0, columnspan=2, sticky='w')
        self.r_status = self._lab(res, 'Card.TLabel', font=self.f_bold)
        self.r_status.grid(row=1, column=0, columnspan=2, sticky='w', pady=(2, 10))
        self.r_km_lab = ttk.Label(res, style='CardMuted.TLabel')
        self.r_km_lab.grid(row=2, column=0, sticky='w', padx=(0, 16))
        self.r_km = ttk.Label(res, style='Card.TLabel')
        self.r_km.grid(row=2, column=1, sticky='e')
        self.r_done_lab = ttk.Label(res, style='CardMuted.TLabel')
        self.r_done_lab.grid(row=3, column=0, sticky='w', padx=(0, 16), pady=(4, 0))
        self.r_done = ttk.Label(res, style='Card.TLabel')
        self.r_done.grid(row=3, column=1, sticky='e', pady=(4, 0))
        self.r_db_lab = ttk.Label(res, style='CardMuted.TLabel')
        self.r_db_lab.grid(row=4, column=0, sticky='w', padx=(0, 16), pady=(4, 0))
        self.r_db = ttk.Label(res, style='Card.TLabel')
        self.r_db.grid(row=4, column=1, sticky='e', pady=(4, 0))
        self.r_bd_head = ttk.Label(res, style='CardSection.TLabel')
        self.r_bd_head.grid(row=5, column=0, columnspan=2, sticky='w', pady=(12, 4))
        self.r_bd = ttk.Treeview(res, columns=('a', 'b', 'c'), show='', height=4)
        self.r_bd.grid(row=6, column=0, columnspan=2, sticky='ew')
        self.r_warn_head = ttk.Label(res, style='CardSection.TLabel')
        self.r_warn_head.grid(row=7, column=0, columnspan=2, sticky='w', pady=(12, 4))
        self.r_warn = self._lab(res, 'CardMuted.TLabel')
        self.r_warn.grid(row=8, column=0, columnspan=2, sticky='w')
        self.r_again = put(self._btn(m, self._result, style='Link.TButton'), sticky='e', pady=(0, gap))

        # 올릴 파일: 표시 | 종류 | 개수(오른쪽 맞춤)
        fc = card().inner
        fc.columnconfigure(0, weight=1)
        self.files_head = ttk.Label(fc, style='CardSection.TLabel')
        self.files_head.grid(row=0, column=0, sticky='w', pady=(0, 8))
        self.files = ttk.Frame(fc, style='Inner.TFrame')
        self.files.grid(row=1, column=0, sticky='ew')
        self.files.columnconfigure(1, weight=1)
        self._file_labels: list = []

        # 올리기 | 없음: 같은 폭 두 칸(없음이 없으면 올리기가 한 줄 전체)
        a = self.actions = put(ttk.Frame(m))
        halves(a)
        self.primary = RoundButton(a, command=self._primary, style='Primary.TButton')  # 18차: 언제나 누를 수 있다
        self.primary.grid(row=0, column=0, sticky='ew', padx=(0, 4))
        self.secondary = self._btn(a, self._secondary)
        self.secondary.grid(row=0, column=1, sticky='ew', padx=(4, 0))
        self.skip_box = self._card(a, pad=(18, 14))
        self.skip_box.grid(row=1, column=0, columnspan=2, sticky='ew', pady=(10, 0))
        sk = self.skip_box.inner
        halves(sk)
        self.skip_text = self._lab(sk, 'Card.TLabel')
        self.skip_text.grid(row=0, column=0, columnspan=2, sticky='w', pady=(0, 10))
        self.skip_ok = self._btn(sk, self._skip_ok, primary=True)
        self.skip_ok.grid(row=1, column=0, sticky='ew', padx=(0, 4))
        self.skip_cancel = self._btn(sk, self._skip_cancel)
        self.skip_cancel.grid(row=1, column=1, sticky='ew', padx=(4, 0))
        self.edit_box = self._card(a, pad=(18, 14))
        self.edit_box.grid(row=2, column=0, columnspan=2, sticky='ew', pady=(10, 0))
        ed = self.edit_box.inner
        halves(ed, 3)
        self.edit_ask = self._lab(ed, 'Card.TLabel')
        self.edit_ask.grid(row=0, column=0, columnspan=3, sticky='w')
        self.edit_help = self._lab(ed, 'CardMuted.TLabel')
        self.edit_help.grid(row=1, column=0, columnspan=3, sticky='w', pady=(4, 10))
        self.edit_re = RoundButton(ed, command=lambda: self._edit_do(False), style='Primary.TButton')
        self.edit_re.grid(row=2, column=0, sticky='ew', padx=(0, 4))
        self.edit_none = self._btn(ed, lambda: self._edit_do(True))
        self.edit_none.grid(row=2, column=1, sticky='ew', padx=4)
        self.edit_cancel = self._btn(ed, self._edit_cancel)
        self.edit_cancel.grid(row=2, column=2, sticky='ew', padx=(4, 0))
        self.edit_reason = self._lab(ed, 'CardMuted.TLabel')
        self.edit_reason.grid(row=3, column=0, columnspan=3, sticky='w', pady=(8, 0))

        fo = put(ttk.Frame(m))
        fo.columnconfigure(1, weight=1)
        self.fo_lab = ttk.Label(fo, style='Muted.TLabel')
        self.fo_lab.grid(row=0, column=0, sticky='nw', padx=(0, 10))
        self.fo_path = ttk.Label(fo, style='Muted.TLabel', wraplength=int(340 * self._px))
        self.fo_path.grid(row=0, column=1, sticky='w')
        self.fo_btn = self._btn(fo, self._folder, style='Link.TButton')
        self.fo_btn.grid(row=0, column=2, sticky='ne')

        # 도구: 영상 폴더 | 버튼 세 칸(같은 폭) | ETC·오늘 마감 안내
        self.tools = card()
        t = self.tools.inner
        t.columnconfigure(0, weight=1)
        self.tools_head = ttk.Label(t, style='CardSection.TLabel')
        self.tools_head.grid(row=0, column=0, sticky='w', pady=(0, 8))
        self.vid_lab = ttk.Label(t, style='CardMuted.TLabel')
        self.vid_lab.grid(row=1, column=0, sticky='w', pady=(0, 6))
        vr = ttk.Frame(t, style='Inner.TFrame')
        vr.grid(row=2, column=0, sticky='ew')
        vr.columnconfigure(0, weight=1)
        self.vid_dir = self._entry(vr, 'video')
        self.vid_dir.grid(row=0, column=0, sticky='ew')
        self.vid_pick = self._btn(vr, lambda: self._pick(self.vid_dir, 'video', 'video-dir'))
        self.vid_pick.grid(row=0, column=1, padx=(8, 0))
        # 176차(사용자 A안): [영상 변환 툴 열기]·[대시보드 열기]는 한 줄씩 꽉 차게, 그 아래 「내려받기」에 ETC·통제정보 반반 + 최종 날
        vb = ttk.Frame(t, style='Inner.TFrame')  # 12-09: [영상 변환 툴 열기] + 그 밑 영상 백업 경로·[백업 폴더 생성하기]
        vb.grid(row=3, column=0, sticky='ew', pady=(12, 0))
        vb.columnconfigure(0, weight=1)
        self.vid_run = self._btn(vb, self._video)
        self.vid_run.grid(row=0, column=0, columnspan=2, sticky='ew')
        self.bk_lab = ttk.Label(vb, style='CardMuted.TLabel')
        self.bk_lab.grid(row=1, column=0, columnspan=2, sticky='w', pady=(10, 6))
        self.bk_dir = self._entry(vb, 'backup')
        self.bk_dir.grid(row=2, column=0, sticky='ew')
        self.bk_pick = self._btn(vb, lambda: self._pick(self.bk_dir, 'backup', 'backup-dir'))
        self.bk_pick.grid(row=2, column=1, padx=(8, 0))
        self.bk_make = self._btn(vb, self._backup)
        self.bk_make.grid(row=3, column=0, columnspan=2, sticky='ew', pady=(8, 0))
        # 12-16(사용자 「업로더에 폴더 지정하는 게 없어」): 텔레그램 /받기가 저장할 「받는 곳」 — 누구나 정한다(관리자 받기와 같은 설정)
        ttk.Label(vb, style='CardMuted.TLabel', text='받는 곳 — 텔레그램 /받기(ETC 병합본·통제정보·SHP·위클리)가 여기에 저장').grid(
            row=4, column=0, columnspan=2, sticky='w', pady=(12, 6))
        self.rcv_dir = self._entry(vb, 'receive')
        self.rcv_dir.grid(row=5, column=0, sticky='ew')
        self.rcv_dir.bind('<FocusOut>', lambda _e: self._act(  # 손으로 적은 경로도(있는 폴더일 때만) 저장
            lambda: self.c.remember_folder('download-root', self.rcv_dir.get().strip()),
            lambda _ok: self._edited.discard('receive'), lambda _t: None, state=False, lock=False), add='+')
        self._btn(vb, lambda: self._pick(self.rcv_dir, 'receive', 'download-root'), text='찾기').grid(row=5, column=1, padx=(8, 0))
        self.pc_jobs_var = tk.BooleanVar(value=True)
        ttk.Checkbutton(vb, text='텔레그램 받기 요청 받기(이 PC 업로더가 30초마다 확인)', variable=self.pc_jobs_var,
                        command=lambda: self.c.set_pc_jobs(self.pc_jobs_var.get())).grid(row=6, column=0, columnspan=2, sticky='w', pady=(6, 0))
        self.dash = RoundButton(t, command=lambda: webbrowser.open(self.T.get('dashboard_url') or ''))
        self.dash.grid(row=4, column=0, sticky='ew', pady=(8, 0))
        self.dl_head = ttk.Label(t, style='CardSection.TLabel')
        self.dl_head.grid(row=5, column=0, sticky='w', pady=(16, 8))
        # 180차 [새로고침]: ETC·통제정보 최종 날짜를 바로 다시 묻는다(제목 줄 오른쪽)
        self.dates_btn = self._btn(t, self._refresh_dates, lock=False)
        self.dates_btn.grid(row=5, column=0, sticky='e', pady=(16, 8))
        tb = ttk.Frame(t, style='Inner.TFrame')
        tb.grid(row=6, column=0, sticky='ew')
        halves(tb, 2)
        self.etc_btn = RoundButton(tb, command=self._etc_get)
        self.etc_btn.grid(row=0, column=0, sticky='ew', padx=(0, 4))
        self.ci_btn = RoundButton(tb, command=self._ci_get)
        self.ci_btn.grid(row=0, column=1, sticky='ew', padx=(4, 0))
        self.shp_btn = RoundButton(tb, command=self._shp_open)  # 178차: 고른 날 iWizard SHP 받기(한 줄 꽉 차게)
        self.shp_btn.grid(row=2, column=0, columnspan=2, sticky='ew', pady=(8, 0))
        # 12-09 [N1 업로드](관리자 업로더만): 고른 날 공사정보 geojson → iWizard OCI 데이터 업로드
        self.n1_btn = RoundButton(tb, command=self._n1_upload)
        self.n1_btn.grid(row=3, column=0, columnspan=2, sticky='ew', pady=(8, 0))
        self.n1_note = self._lab(tb, 'CardMuted.TLabel')
        self.n1_note.grid(row=4, column=0, columnspan=2, sticky='w', pady=(6, 0))
        self._iwz_win = None  # 12-15 [iWizard 실시간 로그] 창(관리자 [현황] 탭 버튼)
        self._n1_win = None  # 12-16 [N1 실시간 로그] 창
        self.etc_last = ttk.Label(tb, style='CardMuted.TLabel')
        self.etc_last.grid(row=1, column=0, pady=(6, 0))
        self.ci_last = ttk.Label(tb, style='CardMuted.TLabel')
        self.ci_last.grid(row=1, column=1, pady=(6, 0))
        self.etc_note = self._lab(t, 'CardMuted.TLabel')
        self.etc_note.grid(row=7, column=0, sticky='w', pady=(6, 0))
        cd = self.close_day = ttk.Frame(t, style='Inner.TFrame')
        cd.grid(row=8, column=0, sticky='ew', pady=(12, 0))
        cd.columnconfigure(1, weight=1)
        self.cd_btn = self._btn(cd, self._close_day)
        self.cd_btn.grid(row=0, column=0, sticky='w')
        self.cd_help = self._lab(cd, 'CardMuted.TLabel')
        self.cd_help.grid(row=0, column=1, sticky='w', padx=(10, 0))
        self.auto_note = self._lab(t, 'CardMuted.TLabel')
        self.auto_note.grid(row=9, column=0, sticky='w', pady=(6, 0))

        # 37차 [바운더리 완료](선택) — 접힌 칸. 펼치면 이번에 올릴 rst에서 알아본 바운더리를 받는다
        self.bd_open = False
        self.bd_toggle = put(RoundButton(m, command=self._bd_toggle))
        self.bd = card()
        b = self.bd.inner
        b.columnconfigure(1, weight=1)
        self.bd_help = self._lab(b, 'CardMuted.TLabel')
        self.bd_help.grid(row=0, column=0, columnspan=2, sticky='w', pady=(0, 10))
        self.bd_list = ttk.Frame(b, style='Inner.TFrame')  # 178차: 줄마다 결과·상태·시작일·완료일·[저장](grid)
        self.bd_list.grid(row=1, column=0, columnspan=2, sticky='ew')
        self.bd_msg = self._lab(b, 'Card.TLabel')
        self.bd_msg.grid(row=2, column=0, columnspan=2, sticky='w', pady=(6, 0))
        self.bd.grid_remove()
        m.grid_remove()

    def _texts(self) -> None:
        """고정 문구(state.text) — 바뀔 때만."""
        T = self.T
        self.root.title(T.get('title') or 'KSA Uploader')
        g = T.get
        pairs = [(self.l_name_lab, 'login_name'), (self.l_pin_lab, 'login_pin'), (self.l_ok, 'login_start'),
                 (self.l_retry, 'login_retry'), (self.l_back, 'skip_cancel'), (self.p_title, 'paths_title'),
                 (self.p_romio_lab, 'romio_label'), (self.p_rst_lab, 'rst_label'), (self.p_help, 'paths_help'),
                 (self.p_ok, 'paths_ok'), (self.p_back, 'skip_cancel'), (self.d_title, 'download_title'),
                 (self.d_root_lab, 'download_root_label'), (self.d_wait, 'download_wait_upload'), (self.d_ok, 'download_ok'),
                 (self.d_again, 'download_again'), (self.d_relogin, 'relogin'), (self.d_close, 'download_close'),
                 (self.tab_db, 'tab_db'), (self.tab_vdb, 'tab_vdb'), (self.acc_lab, 'account_label'),
                 (self.pd_lab, 'pick_day_label'), (self.pd_help, 'pick_day_help'), (self.vdb_lab, 'vdb_label'),
                 (self.vdb_who_lab, 'vdb_who_label'), (self.vdb_day_lab, 'vdb_day_label'), (self.vdb_day_help, 'vdb_day_help'),
                 (self.vdb_help, 'vdb_help'), (self.vdb_empty, 'vdb_empty'), (self.vdb_up, 'vdb_upload'),
                 (self.vdb_files_head, 'vdb_files_head'), (self.vdb_sel_head, 'vdb_sel_head'),
                 (self.vid_lab, 'video_label'), (self.vid_pick, 'pick_folder'), (self.vid_run, 'video_run'),
                 (self.bk_lab, 'backup_label'), (self.bk_pick, 'pick_folder'), (self.bk_make, 'backup_make'),
                 (self.dash, 'dashboard_open'), (self.etc_btn, 'etc_get'), (self.cd_btn, 'close_day'),
                 (self.ci_btn, 'ci_get'), (self.shp_btn, 'shp_get'), (self.n1_btn, 'n1_upload'), (self.dl_head, 'downloads_heading'),
                 (self.dates_btn, 'dates_refresh'),
                 (self.cd_help, 'close_day_help'), (self.nb_open, 'notice_open'), (self.nb_close, 'notice_close'), (self.nb_title, 'notice_title'),
                 (self.uo_btn, 'update_download'), (self.r_done_lab, 'result_done'), (self.r_db_lab, 'result_done_boundaries'),
                 (self.r_bd_head, 'result_boundaries'), (self.r_warn_head, 'result_warnings'), (self.r_again, 'result_again'),
                 (self.files_head, 'files_heading'), (self.tools_head, 'tools_heading'), (self.skip_text, 'skip_body'), (self.skip_ok, 'skip_ok'),
                 (self.skip_cancel, 'skip_cancel'), (self.edit_ask, 'edit_ask'), (self.edit_help, 'edit_help'),
                 (self.edit_re, 'reupload'), (self.edit_none, 'edit_to_none'), (self.edit_cancel, 'skip_cancel'),
                 (self.fo_lab, 'romio_label'), (self.fo_btn, 'change_folder'), (self.bd_help, 'bd_help')]
        for w, k in pairs:
            w.configure(text=g(k) or '')
        for row in (self.p_romio_row, self.p_rst_row, self.d_root_row, self.vdb_row):
            row.pick_btn.configure(text=g('pick_folder') or '')
        for col, k in (('c', 'vdb_col_pick'), ('f', 'vdb_col_file'), ('s', 'vdb_col_size'), ('t', 'vdb_col_time')):
            self.vdb_files.heading(col, text=g(k) or '')
        self.bd_toggle.configure(text=('▾ ' if self.bd_open else '▸ ') + (g('bd_title') or ''))

    def _render_main(self) -> None:
        S, T = self.S, self.T
        self.who.configure(text=S.get('name') or '')
        self.date.configure(text=S.get('date') or '')
        self._render_account()
        self.tab_db.set_selected(self.tab == 'db')
        self.tab_vdb.set_selected(self.tab == 'vdb')
        self._render_admin_tab(S.get('name'))
        tone = V.TONE_COLOR.get(S.get('tone'), INK)
        self.st_title.configure(text=V.toned(S.get('tone'), S.get('title')), foreground=tone)
        self.st_stripe.configure(bg=tone)
        self.st_detail.configure(text=S.get('detail') or '')
        self.st_extra.configure(text=S.get('extra') or '', foreground=V.TONE_COLOR.get(S.get('extra_tone') or 'wait'))
        self._vis(self.st_extra, bool(S.get('extra')))
        self._vis(self.st_prog, bool(S.get('progress')))
        if S.get('progress'):
            done, total = S['progress']
            self.st_bar.configure(maximum=max(1, total), value=done)
            self.st_prog_text.configure(text=S.get('progress_text') or '')
        self._render_files(S.get('files') or [])

        self.primary.configure(text=S.get('primary') or '', style='TButton' if S.get('primary') == T.get('edit') else 'Primary.TButton')
        if not S.get('secondary') or not S.get('secondary_enabled'):
            self.confirming = False
        self.secondary.configure(text=S.get('secondary') or '',
                                 state='disabled' if self.in_flight or not S.get('secondary_enabled') else 'normal')
        self._vis(self.secondary, bool(S.get('secondary')) and not self.confirming)
        self._vis(self.skip_box, self.confirming)
        if S.get('primary') != T.get('edit') or not S.get('primary_enabled'):
            self.editing = False
        self._vis(self.edit_box, self.editing)
        self._vis(self.edit_none, bool(S.get('edit_none_shown')))
        self.edit_none.configure(state='disabled' if self.in_flight or not S.get('edit_none_enabled') else 'normal')
        self.edit_reason.configure(text=S.get('edit_none_reason') or '')
        self._vis(self.edit_reason, bool(S.get('edit_none_shown') and S.get('edit_none_reason')))
        self._vis(self.primary, bool(S.get('primary')) and not self.confirming and not self.editing)
        two = bool(S.get('secondary')) and not self.confirming
        if self.primary.grid_info():  # 숨긴 걸 grid_configure하면 다시 보인다
            self.primary.grid_configure(columnspan=1 if two else 2, padx=(0, 4) if two else 0)
        self._render_result()
        self.fo_path.configure(text=S.get('romio') or '')

        days = V.day_options(S.get('day_min'), S.get('today'))
        if tuple(self.pd.cget('values') or ()) != tuple(days):
            self.pd.configure(values=days)
        if self._focus() is not self.pd:
            self.pd.set(V.iso(S.get('day')))
        self.pd.configure(state='disabled' if self.in_flight else 'readonly')
        self._render_vdb()
        if 'video' not in self._edited and self._focus() is not self.vid_dir:
            self._set_if(self.vid_dir, S.get('video_dir') or '')
        if 'backup' not in self._edited and self._focus() is not self.bk_dir:
            self._set_if(self.bk_dir, S.get('backup_dir') or '')
        if 'receive' not in self._edited and self._focus() is not self.rcv_dir:
            self._set_if(self.rcv_dir, S.get('download_root') or '')
        self.etc_btn.configure(state='disabled' if S.get('etc_busy') else 'normal')
        # 12-09 [새로고침]: 다시 묻는 동안 「새로고침 중…」(누를 수 없음), 끝나면 「새로고침 ✓ 시각」
        label = (T.get('dates_refreshing') if S.get('refreshing') else
                 (T.get('dates_refreshed') or '').replace('{time}', S['refreshed']) if S.get('refreshed') else T.get('dates_refresh'))
        self.dates_btn.configure(text=label or '', state='disabled' if S.get('refreshing') else 'normal')
        self.etc_last.configure(text=T.get('etc_last', '').replace('{day}', S['etc_last']) if S.get('etc_last') else '')
        self.ci_btn.configure(state='disabled' if S.get('ci_busy') else 'normal')
        self.n1_btn.configure(state='disabled' if S.get('n1_busy') else 'normal')
        self.n1_note.configure(text=S.get('n1_note') or '')
        self._vis(self.n1_btn, bool(S.get('n1_shown')))
        self._vis(self.n1_note, bool(S.get('n1_shown') and S.get('n1_note')))
        self.ci_last.configure(text=T.get('ci_last', '').replace('{day}', S['ci_last']) if S.get('ci_last') else '')
        for lab, key in ((self.etc_note, 'etc_note'), (self.auto_note, 'auto_note'), (self.update_note, 'update_note')):
            lab.configure(text=S.get(key) or '')
        n, o = S.get('notice'), S.get('update_offer')
        self.nb_text.configure(text=(n or {}).get('text') or '')
        self.uo_text.configure(text=(o or {}).get('text') or '')
        # 152차 탭: [영상조사DB]면 이름·날짜·탭·조사자·날짜·영상조사DB·공지·업데이트 안내만
        for w, on in ((self.etc_note, S.get('etc_note')), (self.auto_note, S.get('auto_note')),
                      (self.close_day, S.get('close_day_shown')), (self.etc_last, S.get('etc_last')),
                      (self.ci_last, S.get('ci_last'))):
            self._vis(w, bool(on))
        show = {self.update_note: bool(S.get('update_note')), self.notice_bar: bool(n), self.offer: bool(o),
                self.r_again: self._again_shown(), self.res: bool(S.get('result')),
                self.bd: self.bd_open, self.vdb: self.tab == 'vdb', self.vdb_form: self.tab == 'vdb', self.adm: self.tab == 'adm'}
        for w in self.rows:
            want = show.get(w, True)
            if self.tab in ('vdb', 'adm') and w not in self.tabs_only and w not in (self.vdb, self.vdb_form):
                want = False
            self._vis(w, want)

    def _set_if(self, entry, value: str) -> None:
        if entry.get() != value:
            self._set(entry, value)

    def _again_shown(self) -> bool:
        R = self.S.get('result')
        self.r_again.configure(state='disabled' if self.in_flight else 'normal')
        return bool(self.S.get('result_enabled')) and not (R and not R.get('again'))

    def _render_files(self, files: list[dict]) -> None:
        key = tuple((f['label'], f['count'], f['present']) for f in files)
        if self._rows_key.get('files') == key:
            return
        self._rows_key['files'] = key
        for w in self.files.winfo_children():
            w.destroy()
        for i, f in enumerate(files):  # 166차: 있는 것 ✓(초록)·없는 것 –(회색) — 색만으로 알리지 않게
            ok = f['present']
            pad = (0 if i == 0 else 6, 0)
            ttk.Label(self.files, text='✓' if ok else '–', style='Card.TLabel', foreground=V.TONE_COLOR['ok'] if ok else '#94A3B8',
                      font=self.f_bold).grid(row=i, column=0, sticky='w', padx=(0, 10), pady=pad)
            ttk.Label(self.files, text=f['label'], style='Card.TLabel', foreground=INK if ok else MUTED).grid(row=i, column=1, sticky='w', pady=pad)
            ttk.Label(self.files, text=f['count'], style='Card.TLabel', foreground=INK if ok else '#94A3B8').grid(row=i, column=2, sticky='e', pady=pad)

    def _tree(self, tree: ttk.Treeview, rows: list[tuple], name: str) -> None:
        if self._rows_key.get(name) == rows:
            return
        self._rows_key[name] = rows
        tree.delete(*tree.get_children())
        # 178차(사용자 「영상 조사DB 완료 표시 … 그냥 업로드 완료로만 해줘. 티나게」): 업로드 완료 줄은 초록 굵게
        tree.tag_configure('done', foreground='#15803D', background='#DCFCE7', font=self.f_bold)
        done = self.T.get('vdb_done_text') or '\0'
        for r in rows:
            tree.insert('', 'end', values=r, tags=('done',) if r and r[-1] == done else ())
        tree.configure(height=max(1, min(8, len(rows))))

    def _render_result(self) -> None:
        R = self.S.get('result')
        if not R:
            return
        self.r_title.configure(text=R.get('title') or '')
        self.r_status.configure(text=V.toned(R.get('tone'), R.get('status')), foreground=V.TONE_COLOR.get(R.get('tone'), INK))
        self.r_km_lab.configure(text=R.get('km_label') or '')
        self.r_km.configure(text=(R.get('km') or '') + (f'  [{self.T.get("result_sheet")}]' if R.get('sheet') else ''))
        self.r_done.configure(text=R.get('done') or '')
        self.r_db.configure(text=R.get('done_boundaries') or '')
        bds = [(b.get('bid'), b.get('change'), b.get('links')) for b in R.get('boundaries') or []]
        self._tree(self.r_bd, bds, 'bd')
        self._vis(self.r_bd_head, bool(bds))
        self._vis(self.r_bd, bool(bds))
        warns = R.get('warnings') or []
        self.r_warn.configure(text='\n'.join(f'· {w}' for w in warns))
        self._vis(self.r_warn_head, bool(warns))
        self._vis(self.r_warn, bool(warns))

    def _render_account(self) -> None:
        S, T = self.S, self.T
        opts = V.account_options(S, T)
        key = (tuple(opts), S.get('name'))
        if key != self._account_key and self._focus() is not self.acc:
            self._account_key = key
            self._acc_vals = [v for v, _ in opts]
            self.acc.configure(values=[t for _, t in opts])
            self.acc.set(S.get('name') or '')
        self.acc.configure(state='disabled' if self.in_flight or S.get('account_lock') else 'readonly')
        self.acc_lock.configure(text=S.get('account_lock') or '')
        self._vis(self.acc_lock, bool(S.get('account_lock')))

    def _render_vdb(self) -> None:
        v = self.S.get('vdb') or {'dir': '', 'busy': False, 'rows': []}
        if 'vdb' not in self._edited and self._focus() is not self.vdb_dir:
            self._set_if(self.vdb_dir, v.get('dir') or '')
        if getattr(self, 'tab', None) == 'vdb':
            self._vdb_names()
            self._vdb_city_list()
        names = sorted(set(v.get('names') or []) | set(self._vdb_all_names))
        # 12-17 [도시]: 서버 목록 + 기억한 도시(목록을 아직 못 받았어도 보이게)
        kept = (v.get('city') or {}).get('name') or ''
        cvals = [self.VDB_NO_CITY] + sorted({c['name'] for c in self._vdb_cities} | ({kept} if kept else set()))
        if tuple(self.vdb_city.cget('values') or ()) != tuple(cvals):
            self.vdb_city.configure(values=cvals)
        if self.vdb_city.get() != (kept or self.VDB_NO_CITY):
            self.vdb_city.set(kept or self.VDB_NO_CITY)
        self.vdb_city.configure(state='disabled' if v.get('busy') else 'readonly')
        for box, vals, cur in ((self.vdb_who, names, v.get('label') or ''), (self.vdb_day, v.get('days') or [], V.iso(v.get('day')))):
            if tuple(box.cget('values') or ()) != tuple(vals):
                box.configure(values=vals)
            if self._focus() is not box and box.get() != cur:
                box.set(cur)
            box.configure(state='disabled' if v.get('busy') else 'normal')
        rows = [(r.get('day'), r.get('label'), r.get('files'), r.get('status')) for r in v.get('rows') or []]
        self._tree(self.vdb_list, rows, 'vdb')
        self._vis(self.vdb_list, bool(rows))
        # 12-13: 고를 것(체크) — 그 뒤에 늘 같이 가는 etc.db·건너뛸 파일
        g = self.T.get
        rs = v.get('rows') or []
        cands = [c for r in rs for c in r.get('cands') or []]
        # 12-13(사용자 「Link, GPSLog, Log 구분 해줘야지」): 구역 머리 줄(굵게, 고른 수/전체) 밑에 이름만
        # 12-13(사용자 「각각 나눠 주고 접을 수 있게, ETC는 그냥 고정」): etc.db 고정 줄이 맨 위, 구역 머리 줄을 누르면 접고 편다
        files = [('✔', f"DB/etc.db  · {g('vdb_undated') or ''}", '', '', 'fixed') for r in rs if r.get('etc')]
        keys: list = [None] * len(files)
        for kind in ('Link', 'GPSLog', 'Log'):
            mine = [c for c in cands if c.get('key', '').split('/', 1)[0] == kind]
            if not mine:
                continue
            shut = kind in self._vdb_closed
            files.append(('▶' if shut else '▼', f"{kind}  ({sum(1 for c in mine if c.get('on'))}/{len(mine)})", '', '', 'head'))
            keys.append(('kind', kind))
            for c in [] if shut else mine:
                files.append(('☑' if c.get('on') else '☐', '    ' + c.get('key', '').split('/', 1)[1] + ('/' if c.get('dir') else ''),
                              c.get('size', ''), c.get('mtime', ''), ''))
                keys.append(c.get('key', ''))
        files += [('', f"{d}  · {g('vdb_dropped') or ''}", '', '', '') for r in rs for d in r.get('dropped') or []]
        self._vdb_keys = keys
        if self._rows_key.get('vdb_files') != files:
            self._rows_key['vdb_files'] = files
            t = self.vdb_files
            t.delete(*t.get_children())
            t.tag_configure('head', font=self.f_bold, background='#F1F5F9')
            t.tag_configure('fixed', foreground='#475569')
            for *vals, tag in files:
                t.insert('', 'end', values=vals, tags=(tag,) if tag else ())
            t.configure(height=max(1, min(12, len(files))))
        for w in (self.vdb_files_head, self.vdb_files_box):
            self._vis(w, bool(files))
        # 올릴 목록 = etc.db(고정) + 체크한 것(구역 순서, 최신 먼저) — 누르면 체크 해제
        on = [c for kind in ('Link', 'GPSLog', 'Log') for c in cands
              if c.get('on') and c.get('key', '').split('/', 1)[0] == kind]
        sel = [('DB/etc.db', '', '') for r in rs if r.get('etc')]
        sel_keys: list = [None] * len(sel)
        for c in on:
            sel.append((c.get('key', '') + ('/' if c.get('dir') else ''), c.get('size', ''), c.get('mtime', '')))
            sel_keys.append(c.get('key', ''))
        self._vdb_sel_keys = sel_keys
        if self._rows_key.get('vdb_sel') != sel:
            self._rows_key['vdb_sel'] = sel
            t = self.vdb_sel
            t.delete(*t.get_children())
            for vals in sel:
                t.insert('', 'end', values=vals)  # 높이는 6줄 고정(만들 때)
        self.vdb_sel_head.configure(text=f"{g('vdb_sel_head') or ''}  {len(on)}개" if on else g('vdb_sel_head') or '')
        for w in (self.vdb_sel_head, self.vdb_sel_box):  # 항목이 없어도 폴더를 읽었으면 빈 칸으로 보인다
            self._vis(w, bool(sel or files))
        none_on = bool(cands) and not any(c.get('on') for c in cands)
        self.vdb_note.configure(text=g('vdb_only_undated') or '' if none_on else '')
        self._vis(self.vdb_note, none_on)
        self._vis(self.vdb_empty, bool(v.get('dir')) and not rows)
        self.vdb_up.configure(state='disabled' if v.get('busy') or self.in_flight else 'normal')

    # ---------------- 본 화면 동작 ----------------
    def _tab(self) -> None:
        self.tab = self.tab_var.get()
        if self.tab == 'vdb':
            self._vdb_names()
        self._render()
        self._adm_load()  # 12-15: [현황]이면 바로 불러오고 30초마다(다른 탭이면 멈춤)

    def _account(self, _e=None) -> None:
        i = self.acc.current()
        vals = getattr(self, '_acc_vals', [])
        v = vals[i] if 0 <= i < len(vals) else self.S.get('name')
        self.acc.set(self.S.get('name') or '')
        self._account_key = None
        self.root.focus_set()
        if v == self.S.get('name'):
            return
        self._notice('')
        if v == V.ADD:
            self.adding, self.forced = True, 'login'
            return self._render()
        self._act(lambda: self.c.select_account(v), None, self._action_error)

    def _pick_day(self, _e=None) -> None:
        v = self.pd.get()
        self.root.focus_set()
        self._notice('')
        day = v.replace('-', '') or None
        self._act(lambda: self.c.set_day(day), None, self._action_error)  # [수동 완료 처리]는 그 날 결과가 나오면 _apply가 다시 불러온다

    def _pick(self, entry: ttk.Entry, key: str, field: str | None) -> None:
        """[찾기]: Windows 폴더 선택창. 고르면 그 칸에 넣고 그 설정으로 바로 저장(139차, controller.remember_folder)."""
        initial = entry.get().strip()
        got = filedialog.askdirectory(parent=self.root, initialdir=initial if initial and os.path.isdir(initial) else None,
                                      mustexist=True)
        if not got:
            return
        path = os.path.normpath(got)
        self._set(entry, path)
        self._edited.add(key)
        if field:
            self._act(lambda: self.c.remember_folder(field, path), None, self._notice, state=False, lock=False)

    def _primary(self) -> None:
        if self.in_flight:
            return  # 요청 중 두 번 누름: 보내지 않는다
        a = V.primary_action(self.S, self.T)
        if a == 'paths':  # ROMIO 폴더를 못 찾음: 폴더 칸을 같은 문구와 함께
            self.forced = 'paths'
            self._render()
            return self._err(self.p_err, self.S.get('extra'))
        if a == 'login':
            return self._to_login()
        if a == 'edit':
            self.editing = True
            return self._render()
        if not self._romio_ok():
            return
        self._notice('')
        self._act(self.c.upload, None, self._action_error)

    def _romio_ok(self) -> bool:
        """12-14: ROMIO가 켜져 있으면 끄고 올리라고 묻는다(아니오 = 안 올림)."""
        return not self.c.romio_running() or messagebox.askyesno(self.T.get('title') or '', self.T.get('romio_open_ask'),
                                                                 icon='warning', parent=self.root)

    def _secondary(self) -> None:
        self.confirming = True
        self._render()

    def _skip_cancel(self) -> None:
        self.confirming = False
        self._render()

    def _skip_ok(self) -> None:
        self.confirming = False
        self._notice('')
        self._act(self.c.skip, None, self._action_error)

    def _edit_cancel(self) -> None:
        self.editing = False
        self._render()

    def _edit_do(self, none: bool) -> None:
        if self.in_flight or (not none and not self._romio_ok()):
            return
        self._notice('')

        def close(_=None):
            self.editing = False

        def err(t):
            close()
            self._action_error(t)
        self._act(self.c.skip if none else self.c.upload, close, err)

    def _notice_close(self) -> None:
        self._vis(self.notice_bar, False)
        self._act(self.c.notice_seen, None, self._notice)

    def _vdb_who_set(self, _e=None) -> None:
        name = self.vdb_who.get().strip()
        if name and name != (self.S.get('vdb') or {}).get('label'):
            self._act(lambda: self.c.vdb_set(label=name), None, self._notice, lock=False)

    def _vdb_day_set(self, _e=None) -> None:
        day = self.vdb_day.get().strip().replace('-', '').replace('.', '').replace('/', '')
        if day and day != (self.S.get('vdb') or {}).get('day'):
            self._act(lambda: self.c.vdb_set(day=day), None, self._notice, lock=False)

    VDB_NO_CITY = '(도시 없음)'

    def _vdb_city_set(self, _e=None) -> None:
        name = self.vdb_city.get()
        city = next((c for c in self._vdb_cities if c.get('name') == name), None)
        if city is None and name != self.VDB_NO_CITY:
            return  # 기억한 도시를 다시 고름(목록을 아직 못 받음) — 그대로
        self._act(lambda: self.c.vdb_city_set(city), None, self._notice, lock=False)

    def _vdb_city_list(self) -> None:
        """12-17 영상 탭 [도시] 목록(한 번 받으면 끝, 못 받으면 60초 뒤 다시)."""
        if self._vdb_cities or getattr(self, '_vdb_cities_busy', False) or time.monotonic() < getattr(self, '_vdb_cities_next', 0):
            return
        self._vdb_cities_busy = True
        self._vdb_cities_next = time.monotonic() + 60

        def got(cities):
            self._vdb_cities_busy = False
            self._vdb_cities = [c for c in cities or [] if isinstance(c, dict) and c.get('name')]
            self._render_vdb()

        def fail(_t):
            self._vdb_cities_busy = False
        self._act(self.c.vdb_cities, got, fail, lock=False)

    def _vdb_names(self) -> None:
        """영상 탭 [등록할 조사자] 목록 = 이 PC 계정 + 서버 조사자 명단(한 번만 받는다 — 못 받으면 계정만)."""
        # 12-13(사용자 「등록할 사용자에 전체 넣어주고」): 탭을 바꾸지 않고 영상 탭으로 켜져도 받게 그릴 때마다 확인, 못 받으면 다음에 다시
        if self._vdb_all_names or getattr(self, '_vdb_names_busy', False) or time.monotonic() < getattr(self, '_vdb_names_next', 0):
            return
        self._vdb_names_busy = True
        self._vdb_names_next = time.monotonic() + 60

        def got(names):
            self._vdb_names_busy = False
            self._vdb_all_names = list(names or [])
            self._render_vdb()

        def fail(_t):
            self._vdb_names_busy = False
        self._act(self.c.names, got, fail, lock=False)

    def _vdb_click(self, e) -> None:
        row = self.vdb_files.identify_row(e.y)
        i = self.vdb_files.index(row) if row else -1
        key = self._vdb_keys[i] if 0 <= i < len(self._vdb_keys) else None
        if isinstance(key, tuple):  # 구역 머리 줄: 접기·펴기(이 창에서만)
            self._vdb_closed ^= {key[1]}
            return self._render_vdb()
        if key and not (self.S.get('vdb') or {}).get('busy'):
            self._act(lambda: self.c.vdb_toggle(key), None, self._notice, lock=False)

    def _vdb_sel_click(self, e) -> None:
        row = self.vdb_sel.identify_row(e.y)
        i = self.vdb_sel.index(row) if row else -1
        key = self._vdb_sel_keys[i] if 0 <= i < len(self._vdb_sel_keys) else None
        if key and not (self.S.get('vdb') or {}).get('busy'):
            self._act(lambda: self.c.vdb_toggle(key), None, self._notice, lock=False)

    def _vdb_upload(self) -> None:
        self._notice('')
        d = self.vdb_dir.get().strip() or None
        self._act(lambda: self.c.video_db_upload(d), lambda _: self._edited.discard('vdb'), self._notice)

    def _etc_get(self) -> None:
        self._notice('')
        self._act(self.c.etc_get, None, self._notice)

    def _refresh_dates(self) -> None:
        self._act(self.c.refresh_dates, None, self._notice, lock=False)

    def _ci_get(self) -> None:
        """176차 [통제정보 다운받기] — 뒤에서 받고, 결과는 etc_note 줄에."""
        self._notice('')
        self._act(self.c.control_info_get, None, self._notice)

    def _close_day(self) -> None:
        self._notice('')
        self._act(self.c.close_day, None, self._notice)

    def _video(self) -> None:
        self._notice('')
        d = self.vid_dir.get().strip()

        def ok(note):
            self._edited.discard('video')
            self._notice(note or self.T.get('video_started'))
        self._act(lambda: self.c.launch_video(d), ok, self._notice, state=False)

    def _n1_upload(self) -> None:
        """12-09 [N1 업로드] — 진행·결과는 버튼 밑 줄(n1_note). 12-11: 앞서 중간에 끊긴 날이면 _R을 붙일지 먼저 묻는다."""
        self._notice('')
        use_r = True
        name = self.c.n1_r_name()
        if name:
            plain = name.split('_R')[0]
            use_r = messagebox.askyesnocancel(self.T.get('title') or '', V.fill(self.T.get('n1_r_ask'), day=plain[:8], name=name, plain=plain),
                                              parent=self.root)
            if use_r is None:
                return
        self._act(lambda: self.c.n1_upload(use_r), None, self._notice, lock=False)

    # ---------------- 12-15 관리자 [현황] 탭 ----------------
    def _render_admin_tab(self, name: str | None) -> None:
        """웹에서 체크한 관리자면 [현황] 탭을 보인다 — 처음 보는 계정이면 서버(status_tab_mine)에 한 번 묻는다(뒤 스레드)."""
        if (name and name not in self._admin and self._admin_asking != name
                and time.monotonic() >= self._admin_retry_at):
            self._admin_asking = name

            def ok(yes):
                self._admin[name] = bool(yes)
                self._admin_asking = None

            def err(_t):
                self._admin_asking = None
                self._admin_retry_at = time.monotonic() + 60  # 실패(인터넷 등)면 1분 뒤 — 그리기마다 다시 묻지 않게
            self._act(lambda: self.c.status_tab(), ok, err, state=False, lock=False)  # 어떤 오류든 뒤 스레드 → err(물음 표시 풀림)
        admin = bool(name and self._admin.get(name))
        self.tab_adm.configure(text='현황')
        if admin:
            self._tabs.columnconfigure(2, weight=1, uniform='half')
            self.tab_adm.grid()
        else:
            self._tabs.columnconfigure(2, weight=0, uniform='')
            self.tab_adm.grid_remove()
            if self.tab == 'adm':
                self.tab = 'db'
                self.tab_var.set('db')
        self.tab_adm.set_selected(self.tab == 'adm')

    def _adm_selected_day(self) -> str:
        days = V.day_options(self.S.get('day_min') or '', self.S.get('today') or '')[:14]
        if tuple(self.adm_day.cget('values') or ()) != tuple(days):
            self.adm_day.configure(values=days)
        if self.adm_day.get() not in days and days:
            self.adm_day.set(days[0])
        return self.adm_day.get()

    def _adm_load(self) -> None:
        """고른 날 현황을 다시(뒤 스레드). [현황] 탭이 보이는 동안 30초마다 스스로."""
        if self._adm_after is not None:
            self.root.after_cancel(self._adm_after)
            self._adm_after = None
        if self.tab != 'adm':
            return
        day = self._adm_selected_day()
        if not day:
            return

        def ok(data):
            if self.adm_day.get() != day:
                return
            v = V.admin_day(data)
            for lab, (text, tone) in zip(self.adm_sum, (v['compute'], v['etc'], v['iwizard'])):
                lab.configure(text=text, fg=V.TONE_COLOR.get(tone, INK))
            self.adm_tree.delete(*self.adm_tree.get_children())
            for r in v['rows']:
                self.adm_tree.insert('', 'end', values=r, tags=('miss',) if r[1] == '안 올림' else ())
            self.adm_tree.configure(height=max(3, min(14, len(v['rows']))))
            self.adm_when.configure(text=f'{time.strftime("%H:%M:%S")} 기준 · 30초마다 새로')

        def err(text):
            self.adm_when.configure(text=f'불러오지 못함: {text}')
        self._act(lambda: self.c.admin_day(day), ok, err, state=False, lock=False)
        self._adm_after = self.root.after(30_000, self._adm_load)

    def _adm_etc(self) -> None:
        day = self._adm_selected_day()
        if not day or not messagebox.askyesno('ETC 병합 요청', f'{day} ETC 병합을 요청할까요?\n(그날 올라온 etc.db를 다시 합칩니다)', parent=self.root):
            return
        self.adm_msg.configure(text=f'{day} ETC 병합 요청 보내는 중…')
        self._act(lambda: self.c.etc_merge_request_day(day),
                  lambda _r: (self.adm_msg.configure(text=f'{day} ETC 병합을 요청했습니다 — 몇 분 뒤 위 「ETC 병합」 줄이 완료로 바뀝니다'), self._adm_load()),
                  lambda t: self.adm_msg.configure(text=f'ETC 병합 요청 실패: {t}'), state=False, lock=False)

    def _adm_n1(self) -> None:
        """고른 날 N1 업로드 요청 — 앞서 이 PC에서 중간에 끊긴 날이면 _R을 붙일지 먼저 묻는다(손 [N1 업로드]와 같은 창)."""
        day = self._adm_selected_day()
        if not day:
            return
        ymd = day.replace('-', '')
        r_name = self.c.n1_r_name(ymd)
        use_r = True
        if r_name:
            plain = r_name.split('_R')[0]
            use_r = messagebox.askyesnocancel('N1 업로드 요청', V.fill(self.T.get('n1_r_ask'), day=ymd, name=r_name, plain=plain), parent=self.root)
            if use_r is None:
                return
        elif not messagebox.askyesno('N1 업로드 요청', f'{day} N1 업로드를 요청할까요?\n「이 PC에서 N1 요청 받기」가 켜진 업로더가 가져가 올립니다.',
                                     parent=self.root):
            return
        self.adm_msg.configure(text=f'{day} N1 업로드 요청 보내는 중…')
        self._act(lambda: self.c.n1_request(day, bool(use_r)),
                  lambda rid: self.adm_msg.configure(text=f'N1 요청 {rid}번 등록 — {day}. 진행은 [N1 실시간 로그]에서'),
                  lambda t: self.adm_msg.configure(text=f'N1 요청 실패: {t}'), state=False, lock=False)

    def _pc_tick(self) -> None:
        """30초마다: 텔레그램 「PC로 받기」 요청이 내 이름으로 왔는지(뒤 스레드, 오류는 다음 차례에). 결과는 텔레그램으로."""
        self.root.after(30_000, self._pc_tick)
        if hasattr(self.c, 'pc_poll'):
            self._act(lambda: self.c.pc_poll(), None, lambda _t: None, state=False, lock=False)

    def _n1_tick(self) -> None:
        """30초마다: 「이 PC에서 N1 요청 받기」가 켜져 있으면 대기 요청이 있는지만 본다(뒤 스레드, 오류는 다음 차례에)."""
        self.root.after(30_000, self._n1_tick)
        if self.c.n1_worker_on():
            self._act(lambda: self.c.n1_poll(), None, lambda _t: None, state=False, lock=False)

    def _adm_iwizard(self) -> None:
        """그날 iWizard 업로드 요청 — 이름은 서버 iwizard_candidates(웹 요청 창과 같은 규칙: 현장 조사자·영상조사DB는 미리 체크 안 함)."""
        day = self._adm_selected_day()
        if not day:
            return
        self.adm_msg.configure(text=f'{day} 요청할 수 있는 이름 불러오는 중…')
        self._act(lambda: self.c.iwizard_candidates(day), lambda got: self._adm_iwizard_dialog(day, got),
                  lambda t: self.adm_msg.configure(text=f'이름을 불러오지 못했습니다: {t}'), state=False, lock=False)

    def _adm_iwizard_dialog(self, day: str, got: dict) -> None:
        self.adm_msg.configure(text='')
        w = tk.Toplevel(self.root, bg=CARD)
        w.title(f'iWizard 업로드 요청 · {day}')
        w.transient(self.root)
        pad = int(16 * self._px)
        tk.Label(w, text=f'{day} · {int(day[-2:])}차 iWizard 업로드 요청', bg=CARD, fg=INK, font=self.f_bold).pack(anchor='w', padx=pad, pady=(pad, 4))
        tk.Label(w, text='회사 랩탑이 가져가 iWizard 업로드·SHP 추출까지 합니다. 여러 날 한 번에는 웹 요청 창에서.', bg=CARD, fg=MUTED,
                 font=self.f_small).pack(anchor='w', padx=pad)
        field = set(got.get('field') or [])
        picks = []
        for title, names, kind in (('조사DB', got.get('names') or [], 'survey'), ('영상조사DB', got.get('videos') or [], 'video')):
            tk.Label(w, text=title, bg=CARD, fg=MUTED, font=self.f_section).pack(anchor='w', padx=pad, pady=(12, 2))
            if not names:
                tk.Label(w, text='이 날짜에 올린 사람이 없습니다', bg=CARD, fg=MUTED, font=self.f_small).pack(anchor='w', padx=pad)
            grid = tk.Frame(w, bg=CARD)
            grid.pack(anchor='w', padx=pad)
            for i, n in enumerate(names):
                var = tk.BooleanVar(value=kind == 'survey' and n not in field)
                ttk.Checkbutton(grid, text=n + (' (현장)' if n in field else ''), variable=var).grid(row=i // 4, column=i % 4, sticky='w', padx=(0, 12))
                picks.append((kind, n, var))
        status = tk.Label(w, text='', bg=CARD, fg=V.TONE_COLOR['err'], font=self.f_small)
        status.pack(anchor='w', padx=pad, pady=(8, 0))
        row = tk.Frame(w, bg=CARD)
        row.pack(fill='x', padx=pad, pady=pad)

        def send():
            names = [n for k, n, v in picks if k == 'survey' and v.get()]
            videos = [n for k, n, v in picks if k == 'video' and v.get()]
            if not names and not videos:
                status.configure(text='한 명 이상 고르세요')
                return
            go.configure(state='disabled')
            status.configure(text='등록하는 중…', fg=MUTED)

            def ok(rid):
                w.destroy()
                self.adm_msg.configure(text=f'iWizard 요청 {rid}번 등록 — {day} · {", ".join(names + [v + "(영상)" for v in videos])}. '
                                            '진행은 위 「iWizard」 줄과 [iWizard 실시간 로그]에서')
                self._adm_load()

            def err(t):
                go.configure(state='normal')
                status.configure(text=f'등록하지 못했습니다: {t}', fg=V.TONE_COLOR['err'])
            self._act(lambda: self.c.iwizard_request(day, names, videos), ok, err, state=False, lock=False)
        go = RoundButton(row, command=send, style='Primary.TButton', text='요청 등록')
        go.pack(side='right')
        RoundButton(row, command=w.destroy, text='닫기').pack(side='right', padx=(0, 8))
        w.grab_set()

    def _iwz_open(self) -> None:
        """12-15 [iWizard 실시간 로그]: 따로 창 — 맨 위 실행기 상태, 요청 줄, 로그(고정폭·끝으로 따라감). 열려 있는 동안 3초마다 서버에 묻는다."""
        self._live_window('_iwz_win', self.T.get('iwz_log_title') or '', lambda _sel: self.c.iwizard_live(),
                          lambda res: (*V.iwizard_live(res), None))

    def _n1_open(self) -> None:
        """12-16 [N1 실시간 로그]: 위와 같은 창 + 왼쪽 최근 기록 20건(누르면 그 기록의 로그, 「지금」 = 가장 최근)."""
        self._live_window('_n1_win', 'N1 실시간 로그 (3초마다 새로)',
                          lambda sel: (self.c.n1_live(), self.c.n1_log(sel) if sel else None), lambda res: V.n1_live(*res),
                          cancel=(lambda res: (res[0] or {}).get('job'), lambda i: self.c.n1_cancel(i)))

    def _live_window(self, attr: str, title: str, fetch, view, cancel=None) -> None:
        """실시간 로그 창 하나(attr = 창을 기억할 속성). fetch(고른 기록 id | None) → 서버 응답(뒤 스레드),
        view(응답) → (상태 줄, 톤, 머리 줄, 본문, 최근 목록 [(id, 글)] | None — None이면 목록 칸 없음).
        cancel = (응답 → 지금 요청 | None, 요청 id → 취소) — 12-16 사용자 「iwizard 켜기 전이면 취소할 수 있게」: [이 요청 취소] 단추
        (대기·진행 중일 때만 누를 수 있다, 되는지는 서버가 정한다 — iWizard를 켠 뒤면 거절)."""
        old = getattr(self, attr)
        if old is not None and old.winfo_exists():
            old.deiconify()
            old.lift()
            return
        w = tk.Toplevel(self.root, bg=BG)
        setattr(self, attr, w)
        w.title(title)
        w.geometry(f'{int(900 * self._px)}x{int(600 * self._px)}')
        pad = int(12 * self._px)
        agent = tk.Label(w, bg=BG, anchor='w', justify='left', font=self.f_bold)
        agent.pack(fill='x', padx=pad, pady=(pad, 2))
        head = tk.Label(w, bg=BG, fg=INK, anchor='w', justify='left', font=self.f)
        head.pack(fill='x', padx=pad, pady=(0, 6))
        shown = {'body': None, 'busy': False, 'job': None}
        if cancel:
            bar = tk.Frame(w, bg=BG)
            bar.pack(fill='x', padx=pad, pady=(0, 6))
            cmsg = tk.Label(bar, bg=BG, fg=MUTED, anchor='w', font=self.f_small)

            def do_cancel():
                job = shown['job']
                if not job or not messagebox.askyesno('요청 취소', f'{job.get("id")}번 요청을 취소할까요?\n(iWizard를 켜기 전이면 취소됩니다)', parent=w):
                    return
                cmsg.configure(text='취소하는 중…', fg=MUTED)
                self._act(lambda: cancel[1](job['id']), lambda _r: cmsg.configure(text=f'{job["id"]}번을 취소했습니다', fg=V.TONE_COLOR['ok']),
                          lambda t: cmsg.configure(text=t or '취소하지 못했습니다', fg=V.TONE_COLOR['err']), state=False, lock=False)
            cbtn = ttk.Button(bar, text='이 요청 취소', command=do_cancel, state='disabled')
            cbtn.pack(side='left')
            cmsg.pack(side='left', padx=(8, 0))
        picked = {'id': None, 'ids': []}
        lst = tk.Listbox(w, width=34, activestyle='none', exportselection=False, font=self.f_small, relief='flat')

        def on_pick(_e):
            sel = lst.curselection()
            picked['id'] = picked['ids'][sel[0] - 1] if sel and sel[0] > 0 else None
            shown['body'] = None  # 다른 기록 — 처음처럼 끝으로
            tick(again=False)
        lst.bind('<<ListboxSelect>>', on_pick)
        box = tk.Frame(w, bg=BG)
        box.pack(fill='both', expand=True, padx=pad, pady=(0, pad))
        # 12-16(사용자 「실시간 로그 자동 줄바꿈」): 창 폭에서 줄바꿈(띄어쓰기 없는 긴 경로는 글자 단위로) — 가로 스크롤 없음
        text = tk.Text(box, wrap='word', font=('Consolas', 10), bg='#0F172A', fg='#E2E8F0', insertbackground='#E2E8F0',
                       relief='flat', padx=8, pady=6)
        ys = ttk.Scrollbar(box, orient='vertical', command=text.yview)
        text.configure(yscrollcommand=ys.set, state='disabled')
        ys.pack(side='right', fill='y')
        text.pack(side='left', fill='both', expand=True)
        text.bind('<MouseWheel>', lambda e: (text.yview_scroll(int(-e.delta / 120), 'units'), 'break')[1])

        def paint(res, err):
            shown['busy'] = False
            if not w.winfo_exists():
                return
            if err is not None:
                agent.configure(text=f'✕  서버에 묻지 못함: {V.error_text(err, self.T) or type(err).__name__}', fg=V.TONE_COLOR['err'])
            else:
                a, tone, h, body, recent = view(res)
                if cancel:
                    job = cancel[0](res)
                    shown['job'] = job if job and job.get('status') in ('pending', 'running') else None
                    cbtn.configure(state='normal' if shown['job'] else 'disabled')
                agent.configure(text=a, fg=V.TONE_COLOR[tone])
                head.configure(text=h)
                if recent is not None:
                    if not lst.winfo_ismapped():
                        lst.pack(side='left', fill='y', padx=(pad, 0), pady=(0, pad), before=box)
                    ids = [i for i, _t in recent]
                    if ids != picked['ids'] or lst.size() != len(recent) + 1:
                        picked['ids'] = ids
                        lst.delete(0, 'end')
                        lst.insert('end', '● 지금(가장 최근)', *[t for _i, t in recent])
                        lst.selection_set(ids.index(picked['id']) + 1 if picked['id'] in ids else 0)
                if body != shown['body']:  # 바뀐 때만 — 끝에 있었으면 끝을 따라가고, 위로 올려 보는 중이면 그 자리
                    at_end = text.yview()[1] >= 0.999
                    text.configure(state='normal')
                    text.delete('1.0', 'end')
                    text.insert('1.0', body)
                    text.configure(state='disabled')
                    if at_end or shown['body'] is None:
                        text.see('end')
                    shown['body'] = body

        def tick(again=True):
            if not w.winfo_exists():
                return
            if not shown['busy']:
                shown['busy'] = True
                sel = picked['id']

                def work():
                    try:
                        res, err = fetch(sel), None
                    except Exception as e:  # noqa: BLE001 — 창에 이유를 보인다
                        res, err = None, e
                    self.q.put(('call', lambda: paint(res, err)))  # tkinter는 창 스레드에서만
                threading.Thread(target=work, daemon=True).start()
            if again:
                w.after(3000, tick)
        tick()

    def _backup(self) -> None:
        """12-09 [백업 폴더 생성하기] — 결과는 공지 줄에."""
        self._notice('')
        d = self.bk_dir.get().strip()

        def ok(note):
            self._edited.discard('backup')
            self._notice(note)
        self._act(lambda: self.c.make_backup_folder(d), ok, self._notice, state=False, lock=False)

    def _result(self) -> None:
        self._notice('')
        self._act(self.c.show_result, None, self._action_error)

    def _folder(self) -> None:
        self.forced = 'paths'
        self._render()

    # ---------------- [바운더리 완료] ----------------
    def _bd_toggle(self) -> None:
        self.bd_open = not self.bd_open
        self.bd_toggle.configure(text=('▾ ' if self.bd_open else '▸ ') + (self.T.get('bd_title') or ''))
        self._render()
        if self.bd_open:
            self._bd_load()

    def _bd_load(self, after: str | None = None) -> None:
        """178차 [수동 완료 처리]: 계산 결과(이번에 올린 조사DB를 담은 계산)가 나온 뒤에만 이번 rst의 바운더리를 — 줄마다 이번 조사로
        바뀐 것(결과의 '이전 → 지금 · +링크'), 상태 드롭다운, 시작일·완료일, [저장]. 남의 담당은 [내 이름으로]만."""
        self.bd_msg.configure(text='')
        for w in self.bd_list.winfo_children():
            w.destroy()
        self._bd_rows = []
        R = (self.S or {}).get('result') or {}
        self._bd_ready = bool(R.get('ready'))
        if not self._bd_ready:  # 계산 전: 현황을 보이지 않는다
            return self.bd_msg.configure(text=self.T.get('bd_wait') or '')
        changes = {x.get('bid'): x for x in R.get('boundaries') or []}

        def ok(res):
            data = (res or {}).get('boundaries') or {}
            self._bd_rows = data.get('boundaries') or []
            me = (data.get('me') or {}).get('name')
            T, last_city, r = self.T, object(), 0
            for b in self._bd_rows:
                if b.get('city_id') != last_city:
                    last_city = b.get('city_id')
                    ttk.Label(self.bd_list, text=b.get('city') or '', style='Card.TLabel', font=self.f_bold).grid(
                        row=r, column=0, columnspan=5, sticky='w', pady=(6, 2))
                    for i, k in enumerate(('bd_col_bid', 'bd_col_status', 'bd_col_start', 'bd_col_end')):
                        ttk.Label(self.bd_list, text=T.get(k) or '', style='CardMuted.TLabel').grid(row=r + 1, column=i, sticky='w', padx=(0, 8))
                    r += 2
                ch = changes.get(b.get('bid'))
                head = f'{b.get("bid")} · ' + (f'{ch.get("change")} · {ch.get("links")}' if ch else T.get('bd_no_change', ''))
                ttk.Label(self.bd_list, text=head, style='Card.TLabel').grid(row=r, column=0, sticky='w', padx=(0, 8), pady=2)
                if b.get('mine') is False:  # 남의 담당·미배정 — 고치기 전에 [내 이름으로]
                    ttk.Label(self.bd_list, text=V.bd_who(T, b), style='CardMuted.TLabel').grid(row=r, column=1, columnspan=2, sticky='w')
                    RoundButton(self.bd_list, text=T.get('bd_take') or '', command=lambda b=b: self._bd_take(b, me)).grid(
                        row=r, column=4, sticky='e')
                    r += 1
                    continue
                st = ttk.Combobox(self.bd_list, state='readonly', values=V.BD_STATUSES, width=8)
                st.set(b.get('status') or '')
                st.grid(row=r, column=1, sticky='w', padx=(0, 8))
                s, e = ttk.Entry(self.bd_list, width=11), ttk.Entry(self.bd_list, width=11)
                s.insert(0, b.get('start_date') or '')
                e.insert(0, b.get('end_date') or '')
                s.grid(row=r, column=2, sticky='w', padx=(0, 8))
                e.grid(row=r, column=3, sticky='w', padx=(0, 8))
                RoundButton(self.bd_list, text=T.get('bd_save') or '', style='Primary.TButton',
                            command=lambda b=b, st=st, s=s, e=e: self._bd_save(b, st.get(), s.get(), e.get())).grid(row=r, column=4, sticky='e')
                r += 1
            msg = after or ('' if self._bd_rows else (data.get('note') or T.get('bd_none')))
            self.bd_msg.configure(text=msg or '')
        self._act(self.c.boundaries, ok, lambda t: self.bd_msg.configure(text=t or ''), state=False, lock=False)

    def _bd_save(self, b: dict, status: str, start: str, end: str) -> None:
        """한 줄 [저장]: 바뀐 것만 — 시작일 → 완료일 지우기 → 상태 → 완료일 넣기 순(상태 고른 것이 이기게).
        완료로 바꾸면 boundaries_finish(그 날 = 완료일 칸, 비면 오늘 · 오늘−7 밖이면 오늘로 완료 뒤 완료일을 넣음 — 계산이 그 날을 다시 센다)."""
        T = self.T
        plan = V.bd_plan(b, status, start.strip(), end.strip(), V.iso(self.S.get('today')))
        if plan is None:
            return self.bd_msg.configure(text=T.get('bd_bad_date') or '')
        if not plan:
            return self.bd_msg.configure(text=T.get('bd_same') or '')
        video = False
        if any(step[0] == 'finish' for step in plan) and V.bd_needs_ask([b]):
            a = self._bd_ask()
            if a is None:
                return
            video = a == 'both'
        city, bid = b['city_id'], b['bid']

        def work():
            for step in plan:
                if step[0] == 'finish':
                    got = (self.c.finish(city, [bid], step[1], video) or {}).get('finish') or {}
                    if got.get('failed'):
                        raise ValueError(got['failed'][0].get('error'))
                elif step[0] == 'status':
                    self.c.set_status(city, bid, step[1])
                else:  # ('dates', which, date|None, clear)
                    self.c.set_dates(city, bid, step[1], step[2], step[3])
        self._act(work, lambda _: self._bd_load(after=V.fill(T.get('bd_saved'), bid=bid)),
                  lambda t: self.bd_msg.configure(text=t or ''), state=False, lock=False)

    def _bd_take(self, b: dict, me: str | None) -> None:
        """178차 [내 이름으로]: 묻고 → 담당자를 나로(홈페이지 현황도) → 목록을 다시 받으면 완료 칸이 생긴다."""
        me = me or self.S.get('name') or ''
        ask = V.fill(self.T.get('bd_take_ask'), bid=b.get('bid'), who=b.get('assignee') or self.T.get('bd_nobody'), me=me)
        if not messagebox.askyesno(self.T.get('title') or '', ask, parent=self.root):
            return
        self._act(lambda: self.c.take(b['city_id'], b['bid']),
                  lambda _: self._bd_load(after=V.fill(self.T.get('bd_taken'), bid=b.get('bid'), me=me)),
                  lambda t: self.bd_msg.configure(text=t or ''), state=False, lock=False)

    def _bd_ask(self) -> str | None:
        """영상 조사도 완료할지 묻는 창 → 'both' | 'one' | None(닫음)."""
        T, out = self.T, {'v': None}
        d = tk.Toplevel(self.root)
        d.title(T.get('title') or '')
        d.configure(bg=CARD)
        d.transient(self.root)
        d.resizable(False, False)
        f = ttk.Frame(d, style='Card.TFrame', padding=16)
        f.pack(fill='both')
        ttk.Label(f, text=T.get('bd_ask_video') or '', style='Card.TLabel', wraplength=380, justify='left').pack(anchor='w')
        row = ttk.Frame(f, style='Card.TFrame')
        row.pack(anchor='w', pady=(10, 0))

        def done(v):
            out['v'] = v
            d.destroy()
        RoundButton(row, text=T.get('bd_both') or '', style='Primary.TButton', command=lambda: done('both')).pack(side='left')
        RoundButton(row, text=T.get('bd_only') or '', command=lambda: done('one')).pack(side='left', padx=(6, 0))
        RoundButton(row, text=T.get('bd_close') or '', command=lambda: done(None)).pack(side='left', padx=(6, 0))
        d.protocol('WM_DELETE_WINDOW', lambda: done(None))
        d.grab_set()
        self.root.wait_window(d)
        return out['v']

    # ---------------- 공통: 그리기·요청·알림 ----------------
    def _render(self) -> None:
        try:
            self._render_now()
        except Exception as e:  # noqa: BLE001 — 그리기 오류 하나로 창이 멈추지 않게. 타입만(S7)
            log.error('화면 그리기 실패: %s', type(e).__name__)
        self.root.after_idle(RoundCard.refit_all)  # 167차: 내용이 바뀐 카드 높이

    def _render_now(self) -> None:
        if not self.S:
            return
        v = V.wanted(self.S, self.forced, self.dl_day)
        if v != self.shown:
            self._enter(v)
        for b in self.btns:
            try:
                b.configure(state='disabled' if self.in_flight else 'normal')
            except tk.TclError:
                pass
        if v == 'login':
            self._render_login()
        elif v == 'main':
            self._render_main()
        elif v == 'download':
            self._render_download()

    def _enter(self, v: str) -> None:
        self.shown = v
        for name, frame in (('login', self.login), ('paths', self.paths), ('download', self.dl), ('main', self.main)):
            self._vis(frame, name == v)
        self.confirming = self.editing = False
        if v != 'main':
            self.who.configure(text='KSA 업로더' if v == 'login' else (self.S or {}).get('name') or '')
            self.date.configure(text='')
        self.brand.configure(text='' if v == 'login' else 'KSA 업로더')
        if v == 'download':
            self._open_download()
        elif v == 'login':
            self._open_login()
        elif v == 'paths':
            self._open_paths()
        self.canvas.yview_moveto(0)

    def _err(self, lab, text) -> None:
        lab.configure(text=text or '')

    def _notice(self, text) -> None:
        self.notice.configure(text=text or '')
        self._vis(self.notice, bool(text))
        if self._notice_after:
            self.root.after_cancel(self._notice_after)
            self._notice_after = None
        if text:
            self._notice_after = self.root.after(NOTICE_MS, lambda: self._notice(''))

    def _action_error(self, text) -> None:
        """상태 카드가 이미 같은 문구를 보이면(ROMIO 없음·다시 로그인) 겹쳐 띄우지 않는다."""
        if text and text != (self.S or {}).get('extra') and text != (self.S or {}).get('detail'):
            self._notice(text)

    def _act(self, fn, on_ok=None, on_err=None, state=True, lock=True) -> None:
        """버튼 요청을 뒤 스레드에서. lock = 요청 중 다른 버튼을 막음(app.js inFlight). state = 끝나면 바로 상태를 다시 읽음."""
        if lock:
            if self.in_flight:
                return
            self.in_flight = True

        def work():
            try:
                res = fn()
                self.q.put(('done', (lock, state, on_ok, res, None)))
            except Exception as e:  # noqa: BLE001 — 화면에 보일 문구로(view.error_text)
                self.q.put(('done', (lock, state, on_err, None, e)))
        try:
            threading.Thread(target=work, daemon=True).start()
        except RuntimeError:  # 스레드를 못 띄움(자원 부족): 버튼이 잠긴 채 남지 않게
            if lock:
                self.in_flight = False
            if on_err:
                on_err(self.T.get('retry_later'))
            return
        if lock:
            try:
                self._render()
            except Exception as e:  # noqa: BLE001 — 그리기 실패가 요청을 막지 않게
                log.error('화면 그리기 실패: %s', type(e).__name__)

    # ---------------- 12-09 조사도우미 [Complete] ----------------
    def _ex_tick(self) -> None:
        """1초마다: 조사도우미가 떠 있고 맨 앞이면 [Complete]를 그 창 닫기 버튼 왼쪽에, 아니면 숨김. 끝난 결과는 여기서 알림."""
        try:
            if self._ex_result is not None:
                ok, text = self._ex_result
                self._ex_result = None
                (messagebox.showinfo if ok else messagebox.showerror)('Complete / Undo', text, parent=self.root)
            got = EX.find_explorer() if os.name == 'nt' else None
            rect = EX.window_rect(got[0]) if got else None
            fast = got is not None and self._ex_watch(got[1])
            if got and rect and not self._ex_busy and EX.front_is(got[0]):
                self._ex_place(got, rect)
            elif self._ex_win is not None and self._ex_win.winfo_viewable():
                self._ex_win.withdraw()
        except Exception as e:  # noqa: BLE001 — 덤 기능: 업로더를 멈추지 않는다
            fast = False
            log.warning('조사도우미 버튼: %s', type(e).__name__)
        self.root.after(250 if fast else 1000, self._ex_tick)

    def _ex_watch(self, pid: int) -> bool:
        """12-09(사용자 「지금 열려있는 거만 선택되게」): 열기 창 파일 이름을 지켜보다 창이 닫히고 「Total:」 안내 창이 뜨면 그것을 지금 연
        바운더리로. 돌려주는 것 = 빨리 다시 봐야 하나(열기 창이 떠 있거나 안내 창을 기다리는 중)."""
        # 12-10(사용자 「지금 열린 바운더리를 인식 못하는데」): 열기 창 이름은 늦게 읽거나 지난 이름일 수 있다 — 불러온 뒤 안내 창의
        # Total·Remained와 같은 rst로 정한다(같은 숫자가 여럿이면 열기 창에서 본 이름).
        if self._ex_cur and self._ex_cur[0] != pid:  # 조사도우미를 다시 켰다 — 아무것도 안 연 상태
            self._ex_cur = None
        text = EX.open_dialog_name(pid)
        if text is not None:
            self._ex_seen = (pid, EX.area_name(text) or (self._ex_seen[1] if self._ex_seen else None))
        pop = EX.loaded_popup(pid)  # 열기 창이 하나 더 떠 있어도 안내 창은 본다
        if pop and pop[0] != self._ex_pending:
            self._ex_pending = pop[0]  # 같은 안내 창을 두 번 보지 않게
            d = EX.area_dir(pid)
            hint = self._ex_seen[1] if self._ex_seen and self._ex_seen[0] == pid else None
            name = EX.match_area(d, pop[1], pop[2], hint) if d else None
            if name:
                self._ex_cur = (pid, name)
            self._ex_seen = None
        return pop is not None or text is not None

    def _ex_place(self, got, rect) -> None:
        if self._ex_win is None:
            t = self._ex_win = tk.Toplevel(self.root)
            t.withdraw()
            t.overrideredirect(True)
            t.attributes('-topmost', True)
            tk.Button(t, text='Complete', command=lambda: self._ex_click('complete'), bg='#16A34A', fg='white',
                      activebackground='#15803D', activeforeground='white', relief='flat', bd=0, font=self.f_bold,
                      padx=int(12 * self._px), pady=0, cursor='hand2').pack(side='left')
            # 12-09(사용자 「되돌리기도 — 바로 전으로 다시 킬 수 있도록」): 마지막 [Complete] 바로 전으로
            tk.Button(t, text='Undo', command=lambda: self._ex_click('undo'), bg='#475569', fg='white',
                      activebackground='#334155', activeforeground='white', relief='flat', bd=0, font=self.f_bold,
                      padx=int(10 * self._px), pady=0, cursor='hand2').pack(side='left', padx=(int(4 * self._px), 0))
            t.update_idletasks()
        self._ex_target = got
        t = self._ex_win
        x = rect[2] - int(150 * self._px) - t.winfo_reqwidth()  # 최소화·최대화·닫기(46px씩) 왼쪽
        y = rect[1] + int(3 * self._px)
        t.geometry(f'+{x}+{y}')
        if not t.winfo_viewable():
            t.deiconify()
        t.lift()

    def _ex_click(self, kind: str) -> None:
        """[Complete]: 바운더리 고르기(최근에 바뀐 rst부터, 남은 링크 수) → 확인하면 뒤에서 전부 끄기 + 다시 불러오기.
        [Undo]: 백업이 있는 바운더리(최근 [Complete]부터) → 마지막 [Complete] 바로 전으로 + 다시 불러오기."""
        if not self._ex_target or self._ex_busy:
            return
        hwnd, pid = self._ex_target
        d = EX.area_dir(pid)
        undo = kind == 'undo'
        areas = (EX.backups(d) if undo else EX.recent_areas(d, n=10_000)) if d else []
        cur = self._ex_cur[1] if self._ex_cur and self._ex_cur[0] == pid else None
        if cur:  # 12-09: 지금 연 바운더리를 알면 그것만
            areas = [a for a in areas if a['name'] == cur]
            if not areas:
                messagebox.showerror('Undo' if undo else 'Complete', f'{cur} has nothing to undo.' if undo else
                                     f'{cur}.txt.rst not found.', parent=self.root)
                return
        else:
            areas = areas[:15]
        title = 'Undo' if undo else 'Complete'
        if not areas:
            messagebox.showerror(title, 'Nothing to undo.' if undo else
                                 'No area (.txt.rst) found in the KSA Explorer driving_area folder.', parent=self.root)
            return
        dlg = tk.Toplevel(self.root)
        dlg.title(title)
        dlg.attributes('-topmost', True)
        dlg.resizable(False, False)
        f = ttk.Frame(dlg, padding=int(16 * self._px))
        f.pack(fill='both')
        ttk.Label(f, text='Area to restore to before Complete' if undo else 'Area to complete (turns off all points)').pack(anchor='w')
        if not cur:
            ttk.Label(f, text='The open area is not known yet. Open it with [Load D.Area] and only that area will be shown.',
                      style='Muted.TLabel').pack(anchor='w', pady=(4, 0))
        when = lambda w: f'{w[4:6]}-{w[6:8]} {w[9:11]}:{w[11:13]}'  # noqa: E731 — 'YYYYMMDD_HHMMSS'
        labels = ([f"{a['name']}  (before Complete at {when(a['when'])})" for a in areas] if undo else
                  [f"{a['name']}  (remaining {a['remained']} / {a['total']})" for a in areas])
        box = ttk.Combobox(f, values=labels, state='readonly', width=34)
        box.current(0)
        box.pack(fill='x', pady=(8, 12))
        row = ttk.Frame(f)
        row.pack(fill='x')

        def go():
            a = areas[box.current()]
            dlg.destroy()
            self._ex_busy = True
            if self._ex_win is not None:
                self._ex_win.withdraw()

            def work():
                try:
                    self._ex_result = (True, (EX.undo if undo else EX.complete)(pid, hwnd, a['name']))
                    self._ex_cur = (pid, a['name'])  # 다시 불러왔으니 지금 연 것
                except Exception as e:  # noqa: BLE001 — 이유를 그대로 알림
                    self._ex_result = (False, f"{a['name']} {'Undo' if undo else 'Complete'} failed: {e}")
                finally:
                    self._ex_busy = False
            threading.Thread(target=work, daemon=True).start()
        ttk.Button(row, text='Undo' if undo else 'Complete', command=go, style='Primary.TButton').pack(
            side='left', expand=True, fill='x', padx=(0, 4))
        ttk.Button(row, text='Cancel', command=dlg.destroy).pack(side='left', expand=True, fill='x', padx=(4, 0))
        dlg.update_idletasks()
        dlg.geometry(f'+{self._ex_win.winfo_rootx() - dlg.winfo_reqwidth() + self._ex_win.winfo_width()}+{self._ex_win.winfo_rooty() + self._ex_win.winfo_height() + 4}')
        dlg.focus_force()

    def _poll(self) -> None:
        self._fetch()
        self.root.after(POLL_MS, self._poll)

    def _fetch(self) -> None:
        """상태를 뒤 스레드에서 한 번 읽는다(이미 읽는 중이면 그대로)."""
        if self._polling:
            return
        self._polling = True

        def work():
            try:
                self.q.put(('state', self.c.state()))
            except Exception as e:  # noqa: BLE001 — 다음 차례에 다시. 타입만(S7)
                log.error('상태 읽기 실패: %s', type(e).__name__)
                self.q.put(('state', None))
        threading.Thread(target=work, daemon=True).start()

    def _poke(self) -> None:
        try:
            self.poke()
        except Exception as e:  # noqa: BLE001
            log.error('업데이트 확인 시작 실패: %s', type(e).__name__)
        self.root.after(POKE_MS, self._poke)

    def _drain(self) -> None:
        try:
            while True:
                kind, arg = self.q.get_nowait()
                try:
                    self._handle(kind, arg)
                except Exception as e:  # noqa: BLE001 — 그리기 오류 하나로 창이 멈추지 않게
                    log.error('화면 그리기 실패: %s', type(e).__name__)
        except queue.Empty:
            pass
        self.root.after(DRAIN_MS, self._drain)

    def _handle(self, kind: str, arg) -> None:
        if kind == 'call':  # 12-15: 뒤 스레드가 끝낸 일을 창 스레드에서(실시간 로그 창 — 전체 다시 그리기 없이)
            arg()
        elif kind == 'state':
            self._polling = False
            if arg:
                self._apply(arg)
        elif kind == 'done':
            lock, state, cb, res, exc = arg
            if lock:
                self.in_flight = False
            if exc is not None:
                text = V.error_text(exc, self.T)
                if cb and text:
                    cb(text)
            elif cb:
                cb(res)
            if isinstance(res, dict) and 'text' in res:
                self._apply(res)
            else:
                self._render()
                if state:
                    self._fetch()  # 바꾸는 요청은 바뀐 상태를 바로(예전 서버가 state를 돌려줌)
        elif kind == 'ask_update':
            version, done, out = arg
            try:
                self._show_now()
                out['yes'] = messagebox.askyesno(self.T.get('title') or '', V.fill(self.T.get('update_ask'), v=version),
                                                 parent=self.root)
            finally:
                done.set()
        elif kind == 'show':
            if arg:
                self.dl_day = arg
                self.dl_started = None
                self.dl_kind = 'db'  # 홈페이지 [내려받기]는 조사DB·ETC
            self._show_now()

    def _apply(self, S: dict) -> None:
        new_text = self.S is None or S.get('text') != self.T
        self.S, self.T = S, S.get('text') or {}
        if new_text:
            self._texts()
        self._render()
        # 12-10 사용자 「팝업창으로도 띄워줘」: 새 iWizard 완료는 창을 앞으로 띄우고 팝업 — [확인] = 막대 [닫기]와 같음(다시 안 뜸)
        n = S.get('notice') or {}
        if n.get('kind') == 'iwizard' and n.get('id') != self._iwz_popped:
            self._iwz_popped = n.get('id')
            self.root.after(0, lambda t=n.get('text') or '': self._iwz_popup(t))
        # 178차: [수동 완료 처리]를 펼친 채 계산 결과가 나왔거나(또는 날을 바꿔 사라졌으면) 다시 그린다
        if self.bd_open and bool(((S or {}).get('result') or {}).get('ready')) != self._bd_ready:
            self._bd_load()

    def _iwz_popup(self, text: str) -> None:
        self._show_now()
        messagebox.showinfo('iWizard', text, parent=self.root)
        self._notice_close()

    def _show_now(self) -> None:
        r = self.root
        r.deiconify()
        r.lift()
        r.attributes('-topmost', True)
        r.after(300, lambda: r.attributes('-topmost', False))
        r.focus_force()
        self.visible = True
        self._render()

    def pump(self, seconds: float) -> None:
        """mainloop 밖(업데이트로 새 exe를 기다리는 동안)에서 seconds초 동안 창 이벤트를 돌린다 — '응답 없음'이 되지 않게."""
        import time
        end = time.monotonic() + seconds
        while True:
            try:
                self.root.update()
            except tk.TclError:
                time.sleep(max(0.0, end - time.monotonic()))
                return
            left = end - time.monotonic()
            if left <= 0:
                return
            time.sleep(min(0.05, left))

    def _hide(self) -> None:
        self.root.withdraw()
        self.visible = False
