"""165차 업로더 창: 여러 상태를 넣어 그려 본다(그리다 오류가 나지 않는지·보일 것이 보이는지). 화면이 없는 환경이면 건너뛴다."""
import pytest

tk = pytest.importorskip('tkinter')
ttk = pytest.importorskip('tkinter.ttk')

from uploader.messages import PAGE_TEXT as T  # noqa: E402
from uploader.ui.window import Window  # noqa: E402


def _state(**kw):
    s = {'text': T, 'needs_setup': False, 'needs_paths': False, 'name': '배준호', 'accounts': ['배준호'], 'account_lock': None,
         'date': '11월 27일', 'tone': 'muted', 'title': '아직 안 올렸습니다', 'detail': 'd', 'extra': None, 'extra_tone': None,
         'progress': None, 'progress_text': None, 'files': [{'label': '조사DB', 'count': '1개', 'present': True}],
         'primary': '오늘 조사DB 올리기', 'primary_enabled': True, 'secondary': '없음', 'secondary_enabled': True,
         'edit_none_shown': False, 'edit_none_enabled': False, 'edit_none_reason': None, 'result': None, 'result_enabled': True,
         'romio': 'C:\\r', 'rst_dir': '', 'video_dir': '', 'day': '20261127', 'today': '20261127', 'day_min': '20261113',
         'vdb': {'dir': 'D:\\v', 'busy': False, 'rows': [{'day': '20261127', 'label': '배준호', 'files': '3개', 'status': '완료'}]},
         'close_day_shown': True, 'etc_busy': False, 'etc_last': '11-26', 'etc_note': None, 'auto_note': 'a', 'update_note': None,
         'notice': {'text': '새 공지', 'url': 'https://x'}, 'update_offer': {'text': '새 판', 'url': 'https://y'},
         'download': None, 'upload_busy': False, 'download_root': 'D:\\dl', 'romio_missing': False, 'relogin': False,
         'relogin_name': None}
    s.update(kw)
    return s


class _C:
    def __init__(self, s):
        self.s = s

    def state(self):
        return self.s

    def names(self):
        return ['배준호']

    def n1_worker_on(self):
        return False

    def vdb_cities(self):
        return [{'id': 1, 'name': '제다'}]


@pytest.fixture(scope='module')
def _one():
    """창은 하나만(실제 업로더도 프로세스에 하나) — Windows Tcl은 Tk를 거듭 만들면 가끔 초기화에 실패한다."""
    try:
        w = Window(_C(_state()), poke=None)
    except tk.TclError as e:
        pytest.skip(f'no display: {e}')
    # 12-10: 1초 조회가 뒤 스레드에서 읽은 지난 상태가 _put 뒤에 들어와 화면을 덮던 경쟁(가끔 실패) — 테스트는 _put만으로 그린다.
    # 조사도우미 감시도 끈다(이 PC에 조사도우미가 떠 있으면 버튼 창이 생긴다).
    w._fetch = lambda: None
    w._ex_tick = lambda: None
    yield w
    w.root.withdraw()  # 없애지 않는다(실제 업로더처럼 프로세스 끝까지 둠)
    _KEEP.append(w)  # tkinter 변수가 뒤 스레드의 GC에서 정리되면 Tcl이 프로세스를 죽인다 — 끝까지 잡아 둔다


_KEEP: list = []


@pytest.fixture
def win(_one):
    w = _one
    w.forced = w.dl_day = w.dl_started = None
    w.confirming = w.editing = w.adding = w.in_flight = False
    w.tab = 'db'
    w.tab_var.set('db')
    _put(w)
    return w


def _put(win, **kw):
    """상태를 넣고 그린다 — 가짜 controller도 같은 상태를 돌려준다(1초 조회가 덮지 않게)."""
    win.c.s = _state(**kw)
    win._apply(win.c.s)


def _txt(w):
    return str(w.cget('text'))


def test_main_and_tabs(win):
    _put(win, progress=[3, 10], progress_text='3/10', extra='주의', extra_tone='wait',
                      result={'title': '오늘 계산 결과', 'status': '끝', 'tone': 'ok', 'km_label': '오늘 거리', 'km': '40.0 km',
                              'sheet': True, 'done': '1 km', 'done_boundaries': '1', 'again': True,
                              'boundaries': [{'bid': 'ZD_1', 'change': '진행중', 'links': '+3'}], 'warnings': ['w1']})
    win.root.update()
    assert win.shown == 'main' and _txt(win.who) == '배준호' and '아직 안 올렸습니다' in _txt(win.st_title)
    assert win.st_extra.grid_info() != {} and win.st_prog.grid_info() != {} and win.res.grid_info() != {}
    assert win.r_bd.get_children() and 'w1' in _txt(win.r_warn) and '[' in _txt(win.r_km)
    assert win.notice_bar.grid_info() != {} and win.offer.grid_info() != {} and not win.vdb.grid_info() != {}
    win.tab_var.set('vdb')
    win._tab()
    win.root.update()
    assert win.vdb.grid_info() != {} and not win.res.grid_info() != {} and win.notice_bar.grid_info() != {}
    assert len(win.vdb_list.get_children()) == 1
    win.tab_var.set('db')
    win._tab()
    win.root.update()
    assert win.res.grid_info() != {} and not win.vdb.grid_info() != {}  # 숨겼던 줄이 돌아온다


def test_edit_and_skip_boxes(win):
    _put(win, primary=T['edit'], edit_none_shown=True, edit_none_reason='이유')
    win._primary()  # [조사DB 수정] → 칸 열림
    win.root.update()
    assert win.editing and win.edit_box.grid_info() != {} and not win.primary.grid_info() != {}
    win._edit_cancel()
    win._secondary()
    win.root.update()
    assert win.skip_box.grid_info() != {} and not win.secondary.grid_info() != {}


def test_login_paths_download_views(win):
    _put(win, needs_setup=True)
    win.root.update()
    assert win.shown == 'login' and win.login.grid_info() != {}
    _put(win, needs_paths=True)
    win.root.update()
    assert win.shown == 'paths' and win.p_romio.get() == 'C:\\r'
    win._handle('show', '20261101')
    _put(win, download={'phase': 'running', 'day': '20261101', 'progress': [1, 4], 'progress_text': '1/4'})
    win.root.update()
    assert win.shown == 'download' and win.d_status.grid_info() != {} and win.d_prog.grid_info() != {}
    _put(win, download={'phase': 'done', 'day': '20261101', 'tone': 'err', 'title': '일부 실패', 'summary': 's',
                                'failed': ['a.db'], 'conflicts': [], 'not_on_drive': None, 'relogin': False})
    win.dl_started = '20261101'
    win._render()
    win.root.update()
    assert 'a.db' in _txt(win.d_lists) and win.d_again.grid_info() != {}
    win._dl_close()
    win.root.update()
    assert win.shown == 'main'  # 받기 칸을 닫으면 본 화면


def test_hide_and_show(win):
    win._handle('show', None)
    win.root.update()
    assert win.visible
    win._hide()
    assert not win.visible
    win.show()
    win._drain()
    assert win.visible


def test_b165_render_survives_popdown_focus(win, monkeypatch):
    """리뷰 #2·#3: 콤보박스 목록이 열려 있으면 focus_get()이 KeyError — 그래도 다 그리고, 버튼이 잠긴 채 남지 않는다."""
    def boom():
        raise KeyError('popdown')
    monkeypatch.setattr(win.root, 'focus_get', boom)
    _put(win, notice={'text': '공지', 'url': 'u'})
    win.root.update()
    assert win.notice_bar.grid_info() != {}  # focus 줄 뒤의 것도 그려졌다
    win._act(lambda: None, None, None)
    for _ in range(50):
        win._drain()
        if not win.in_flight:
            break
        win.root.after(20)
        win.root.update()
    assert not win.in_flight


def test_b178_ask_update_modal(win, monkeypatch):
    """178차: 업데이트 확인 스레드가 부르면 창 스레드에서 묻고 답을 돌려준다."""
    import threading
    import uploader.ui.window as W
    asked = []
    monkeypatch.setattr(W.messagebox, 'askyesno', lambda title, text, parent=None: asked.append(text) or True)
    got = {}
    t = threading.Thread(target=lambda: got.setdefault('yes', win.ask_update(41, timeout=5)))
    t.start()
    for _ in range(100):
        win._drain()
        if not t.is_alive():
            break
        win.root.after(20)
        win.root.update()
    t.join(1)
    assert got == {'yes': True} and 'v41' in asked[0]


def test_1210_iwizard_done_pops_up_once_then_marks_seen(win, monkeypatch):
    """12-10 사용자 「팝업창으로도 띄워줘」: 새 iWizard 완료면 팝업 한 번, [확인] = 막대 [닫기](notice_seen)."""
    import uploader.ui.window as W
    shown, seen = [], []
    monkeypatch.setattr(W.messagebox, 'showinfo', lambda title, text, parent=None: shown.append(text))
    win.c.notice_seen = lambda: seen.append(1)
    n = {'id': 21, 'text': 'iWizard 업로드 완료: 12-10 김', 'url': 'u', 'kind': 'iwizard'}
    _put(win, notice=n)
    _put(win, notice=n)  # 같은 id는 다시 안 뜸
    _pump(win, lambda: bool(seen))
    assert shown == [n['text']] and seen == [1]
    _put(win, notice={'id': 5, 'text': '새 공지', 'url': 'u'})  # 공지는 팝업 없음
    win.root.update()
    assert shown == [n['text']]


def test_b178_vdb_done_row_stands_out(win):
    """178차: 영상조사DB 업로드 완료 줄은 '✔ 업로드 완료' + 초록 표시(done 태그)."""
    _put(win, vdb={'dir': 'D:\\v', 'busy': False, 'rows': [
        {'day': '2026-12-02', 'label': '배준호', 'files': '3개', 'status': T['vdb_done_text']},
        {'day': '2026-12-02', 'label': '맹수영', 'files': '3개', 'status': '올리는 중'}]})
    win.root.update()
    tags = [win.vdb_list.item(i, 'tags') for i in win.vdb_list.get_children()]
    assert T['vdb_done_text'] == '✔ 업로드 완료' and 'done' in tags[0] and 'done' not in (tags[1] or ())


def test_vdb_pick_rows_and_click(win, monkeypatch):
    """12-13: 고르기 목록 = ☑/☐ + 이름(GPSLog 폴더는 끝에 /), etc.db는 ✔ 늘. 줄을 누르면 vdb_toggle(그 key)."""
    _put(win, vdb={'dir': 'D:\\v', 'busy': False, 'rows': [
        {'day': '2026-12-02', 'label': '배준호', 'files': '3개', 'status': '', 'etc': True, 'dropped': [],
         'cands': [{'key': 'GPSLog/20261202', 'on': True, 'dir': True, 'size': '1 KB', 'mtime': '12-02 10:00'},
                   {'key': 'Log/20261201_a.gwl', 'on': False, 'dir': False, 'size': '1 KB', 'mtime': '12-01 10:00'}]}]})
    win.root.update()
    vals = [tuple(win.vdb_files.item(i, 'values')[:2]) for i in win.vdb_files.get_children()]
    # 12-13 처음엔 구역이 다 접혀 있다
    assert vals == [('✔', 'DB/etc.db  · 늘 같이 올라감'), ('▶', 'GPSLog  (1/1)'), ('▶', 'Log  (0/1)')]
    got = []
    monkeypatch.setattr(win, '_act', lambda fn, *a, **k: got.append(fn))
    click = lambda n: (monkeypatch.setattr(win.vdb_files, 'identify_row', lambda y: win.vdb_files.get_children()[n]),
                       win._vdb_click(type('E', (), {'y': 0})()))
    click(2)  # Log 펴기
    click(1)  # GPSLog 펴기
    vals = [win.vdb_files.item(i, 'values') for i in win.vdb_files.get_children()]
    # 12-13 etc.db 고정 줄 맨 위, 구역 머리 줄(고른 수/전체) 밑에 이름만
    assert [tuple(v[:2]) for v in vals] == [('✔', 'DB/etc.db  · 늘 같이 올라감'), ('▼', 'GPSLog  (1/1)'), ('☑', '    20261202/'),
                                            ('▼', 'Log  (0/1)'), ('☐', '    20261201_a.gwl')]
    click(0)  # etc.db 고정 — 아무것도 안 함
    click(1)  # GPSLog 접기
    vals = [tuple(win.vdb_files.item(i, 'values')[:2]) for i in win.vdb_files.get_children()]
    assert vals[1:] == [('▶', 'GPSLog  (1/1)'), ('▼', 'Log  (0/1)'), ('☐', '    20261201_a.gwl')] and got == []
    click(1)  # 다시 펴기
    assert len(win.vdb_files.get_children()) == 5
    click(4)
    calls = []
    monkeypatch.setattr(win.c, 'vdb_toggle', calls.append, raising=False)
    got[0]()
    assert calls == ['Log/20261201_a.gwl']


def test_vdb_selected_box(win, monkeypatch):
    """12-13: 위 올릴 목록 = etc.db + 체크한 것만. 줄을 누르면 vdb_toggle(체크 해제)."""
    _put(win, vdb={'dir': 'D:\\v', 'busy': False, 'rows': [
        {'day': '2026-12-02', 'label': '배준호', 'files': '3개', 'status': '', 'etc': True, 'dropped': [],
         'cands': [{'key': 'GPSLog/20261202', 'on': True, 'dir': True, 'size': '1 KB', 'mtime': '12-02 10:00'},
                   {'key': 'Log/20261201_a.gwl', 'on': False, 'dir': False, 'size': '1 KB', 'mtime': '12-01 10:00'}]}]})
    win.root.update()
    assert [win.vdb_sel.item(i, 'values')[0] for i in win.vdb_sel.get_children()] == ['DB/etc.db', 'GPSLog/20261202/']
    assert win.vdb_sel_head.cget('text').endswith('1개')
    got, calls = [], []
    monkeypatch.setattr(win, '_act', lambda fn, *a, **k: got.append(fn))
    monkeypatch.setattr(win.c, 'vdb_toggle', calls.append, raising=False)
    for n in (0, 1):  # etc.db는 안 빠짐
        monkeypatch.setattr(win.vdb_sel, 'identify_row', lambda y, n=n: win.vdb_sel.get_children()[n])
        win._vdb_sel_click(type('E', (), {'y': 0})())
    for f in got:
        f()
    assert calls == ['GPSLog/20261202']


def test_vdb_sel_fixed_height_and_own_scroll(win):
    """12-13: 올릴 목록은 6줄 고정(비어도). 넘치면 휠이 그 목록만 굴리고 화면은 그대로."""
    cands = [{'key': f'Link/202612{d:02d}_a.link', 'on': True, 'dir': False, 'size': '1 KB', 'mtime': ''} for d in range(1, 11)]
    _put(win, vdb={'dir': 'D:\\v', 'busy': False, 'rows': [
        {'day': '2026-12-02', 'label': '배준호', 'files': '3개', 'status': '', 'etc': True, 'dropped': [], 'cands': cands}]})
    win.tab_var.set('vdb')
    win._tab()
    win.root.update()
    t = win.vdb_sel
    assert int(t.cget('height')) == 6 and str(t.cget('style')) == 'Sel.Treeview'
    page = win.canvas.yview()
    t.event_generate('<MouseWheel>', delta=-120)
    win.root.update()
    assert t.yview()[0] > 0 and win.canvas.yview() == page


def test_wheel_on_combobox_never_scrolls_page_with_list(win, monkeypatch):
    """12-13: 펼친 콤보 목록 위 휠은 화면을 안 굴린다. 닫힌 콤보 상자 위 휠은 값을 안 바꾼다(화면만)."""
    moved = []
    monkeypatch.setattr(win.canvas, 'yview_scroll', lambda *a: moved.append(a))
    pop = win.vdb_who.tk.call('ttk::combobox::PopdownWindow', str(win.vdb_who))
    win._wheel(type('E', (), {'widget': f'{pop}.f.l', 'delta': -120})())
    assert moved == []
    assert win.root.bind_class('TCombobox', '<MouseWheel>') and 'combobox::Scroll' not in win.root.bind_class('TCombobox', '<MouseWheel>')
    win._wheel(type('E', (), {'widget': win.vdb_who, 'delta': -120})())
    assert moved == [(1, 'units')]


def test_vdb_own_who_and_day(win, monkeypatch):
    """12-13: 영상 탭은 자기 조사자·날짜 칸(조사DB 탭의 계정·날짜 카드는 숨김). 날짜는 써서 Enter → vdb_set(day=yyyymmdd)."""
    _put(win, vdb={'dir': 'D:\\v', 'busy': False, 'rows': [], 'day': '20261202', 'days': ['2026-12-02', '2026-11-30'],
                   'label': '배준호', 'names': ['배준호', '말릭1']})
    win.tab_var.set('vdb')
    win._tab()
    win.root.update()
    assert win.vdb_form.grid_info() != {} and not win.pd.winfo_ismapped() and not win.acc.winfo_ismapped()
    assert win.vdb_day.get() == '2026-12-02' and win.vdb_who.get() == '배준호' and '말릭1' in win.vdb_who.cget('values')
    got = []
    monkeypatch.setattr(win, '_act', lambda fn, *a, **k: got.append(fn))
    sets = []
    monkeypatch.setattr(win.c, 'vdb_set', lambda **k: sets.append(k), raising=False)
    win.vdb_day.set('2026-11-30')
    win._vdb_day_set()
    win.vdb_who.set('말릭1')
    win._vdb_who_set()
    for f in got:
        f()
    assert sets == [{'day': '20261130'}, {'label': '말릭1'}]
    win.tab_var.set('db')
    win._tab()


def _pump(win, done):
    for _ in range(100):
        win._drain()
        if done():
            return
        win.root.after(20)
        win.root.update()


def test_b178_manual_panel_waits_for_result_then_edits(win):
    """178차 [수동 완료 처리]: 계산 결과 전에는 목록을 안 부르고, 결과가 나오면 줄마다 이번 조사 변화·상태·날짜·[저장]."""
    asked, calls = [], []
    win.c.boundaries = lambda: asked.append(1) or {'boundaries': {'me': {'name': '배준호'}, 'boundaries': [
        {'city_id': 1, 'city': '리야드', 'bid': 'A1', 'status': '완료', 'start_date': '2026-11-25', 'end_date': '2026-11-27',
         'mine': True, 'field': False, 'field_done': False, 'video_done': False},
        {'city_id': 1, 'city': '리야드', 'bid': 'B2', 'status': '진행중', 'assignee': '김', 'mine': False}]}}
    win.c.set_dates = lambda *a: calls.append(('dates', *a))
    win.c.set_status = lambda *a: calls.append(('status', *a))
    _put(win, result={'ready': False, 'boundaries': []})
    win._bd_load()
    assert asked == [] and win.bd_msg.cget('text') == T['bd_wait']
    _put(win, result={'ready': True, 'boundaries': [{'bid': 'A1', 'change': '진행중 → 완료', 'links': '+12링크'}]})
    win._bd_load()
    _pump(win, lambda: bool(win._bd_rows))
    texts = [w.cget('text') for w in win.bd_list.winfo_children() if isinstance(w, tk.ttk.Label)]
    assert any('A1 · 진행중 → 완료 · +12링크' in t for t in texts) and any('담당: 김' in t for t in texts)
    win._bd_save(win._bd_rows[0], '진행중', '2026-11-25', '')  # 자동 완료 되돌리기
    _pump(win, lambda: len(calls) == 2)
    assert calls == [('dates', 1, 'A1', 'end', None, True), ('status', 1, 'A1', '진행중')]


def test_1216_n1_controls_and_live_window(win):
    """12-16 [현황] 탭 N1: 「이 PC에서 N1 요청 받기」 체크는 설정에 저장, [N1 실시간 로그] 창은 최근 목록·로그를 그린다."""
    saved = []
    win.c.set_n1_worker = lambda on: saved.append(on)
    win.n1_worker_var.set(True)
    win.c.set_n1_worker(win.n1_worker_var.get())
    assert saved == [True]
    win.c.n1_live = lambda: {'now': '2026-12-16T09:00:30+00:00', 'worker_seen': '2026-12-16T09:00:00+00:00',
                             'job': {'id': 3, 'day': '2026-12-15', 'status': 'running', 'source': 'request', 'requested_by': '배준호',
                                     'log': '[업로더]\n09:00 iWizard 켜는 중'},
                             'recent': [{'id': 3, 'day': '2026-12-15', 'status': 'running', 'source': 'request', 'created_at': None}]}
    win.c.n1_log = lambda i: {}
    win._n1_open()
    w = win._n1_win
    try:
        texts = lambda: [c for c in w.winfo_children() if isinstance(c, tk.Listbox)]
        _pump(win, lambda: texts() and texts()[0].size() == 2)
        assert '3번 2026-12-15 요청 · 올리는 중' in texts()[0].get(1)
        labels = [c.cget('text') for c in w.winfo_children() if isinstance(c, tk.Label)]
        assert labels[0].startswith('✓  N1 받는 업로더 · 30초 전')
        assert '3번 · 2026-12-15 · 요청(배준호) · 올리는 중' in labels[1]
        logs = [t for f in w.winfo_children() if isinstance(f, tk.Frame) for t in f.winfo_children() if isinstance(t, tk.Text)]
        assert [t.cget('wrap') for t in logs] == ['word']  # 12-16 자동 줄바꿈
        assert not [s for f in w.winfo_children() if isinstance(f, tk.Frame) for s in f.winfo_children()
                    if isinstance(s, ttk.Scrollbar) and str(s.cget('orient')) == 'horizontal']
    finally:
        w.destroy()


def test_1215_admin_tab_only_for_admin_and_loads_day(win):
    """12-15 [현황] 탭: 서버가 보이라고 하면(웹 [설정]에서 체크) 탭이 보이고, 누르면 그날 현황을 표로. 아니면 탭 없음."""
    win.c.status_tab = lambda: False
    _pump(win, lambda: win._admin_asking is None)  # 앞 테스트들이 물어 둔 것(가짜 controller엔 status_tab이 없어 실패)을 먼저 비운다
    win._admin.clear()
    win._admin_retry_at = 0  # 그 실패의 1분 쉬기를 푼다
    _put(win)
    _pump(win, lambda: '배준호' in win._admin)
    _put(win)
    assert not win.tab_adm.grid_info()
    win._admin.clear()
    win.c.status_tab = lambda: True
    win.c.admin_day = lambda day: {'people': [{'name': '배준호', 'state': '완료', 'at': '2026-11-27T10:00:00+00:00', 'rst_files': 2}],
                                   'compute': {'status': 'ok', 'finished_at': '2026-11-27T11:00:00+00:00'}, 'etc': {}, 'iwizard': []}
    _put(win)
    _pump(win, lambda: win._admin.get('배준호'))
    _put(win)
    win.root.update()
    assert win.tab_adm.grid_info()
    win.tab_var.set('adm')
    win._tab()
    _pump(win, lambda: bool(win.adm_tree.get_children()))
    assert win.adm_tree.item(win.adm_tree.get_children()[0])['values'][:3] == ['배준호', '✓ 완료', '13:00']
    assert win.adm_sum[0].cget('text') == '계산: 성공 14:00'
    win.tab_var.set('db')
    win._tab()
