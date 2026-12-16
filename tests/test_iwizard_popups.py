# 12-03 요청 12번: 업로드 완료 팝업이 메인 창 자식으로만 보여 uploading에서 멈췄다 — popups·ok_buttons가 잡는지.
import pytest

pytest.importorskip('pywinauto')  # ci.iwizard_shp가 ci.iwizard_preview(pywinauto)를 불러온다

from ci.iwizard_shp import close_popup, dialog_texts, ok_buttons, popups  # noqa: E402


class W:
    def __init__(self, handle, title='', texts=(), buttons=(), kids=()):
        self.handle, self.title, self.kids = handle, title, list(kids)
        self.texts = [W(None, t) for t in texts]
        self.buttons = [W(None, b) for b in buttons]
        self.clicked = 0

    def window_text(self):
        return self.title

    def descendants(self, control_type):
        return self.texts if control_type == 'Text' else self.buttons

    def children(self, control_type):
        return self.kids

    def invoke(self):
        self.clicked += 1


class App:
    def __init__(self, tops):
        self.tops = tops

    def windows(self):
        return self.tops


def test_popup_inside_main_window_is_found_and_closed():
    popup = W(None, '알림', ['작업이 완료되었습니다'], ['확인(O)'])
    main = W(1, 'iWizard', kids=[popup])
    main.app = App([main])
    assert popups(main) == [popup]
    assert dialog_texts(popup) == ['알림', '작업이 완료되었습니다']
    assert close_popup(main, seconds=1) is True
    assert popup.buttons[0].clicked == 1


def test_ok_buttons_variants_and_top_level_popup():
    top = W(2, '완료', buttons=['&OK', '취소', ' 확인 '])
    assert [b.window_text() for b in ok_buttons(top)] == ['&OK', ' 확인 ']
    main = W(1, 'iWizard')
    main.app = App([main, top])
    assert popups(main) == [top]


def test_close_wizard_closes_popup_then_kills_if_close_fails():
    from ci.iwizard_shp import close_wizard
    popup = W(None, '알림', ['작업이 완료되었습니다'], ['확인'])
    main = W(1, 'iWizard', kids=[popup])

    class A(App):
        killed = False
        def is_process_running(self):
            return not self.killed
        def kill(self):
            self.killed = True

    main.app = A([main])
    main.close = lambda: (_ for _ in ()).throw(RuntimeError('modal'))  # 팝업 때문에 닫기 실패
    import ci.iwizard_shp as s
    real = s.time.monotonic, s.time.sleep
    t = [0.0]
    s.time.sleep = lambda n: t.__setitem__(0, t[0] + n)
    s.time.monotonic = lambda: t[0]
    try:
        close_wizard(main)
    finally:
        s.time.monotonic, s.time.sleep = real
    assert popup.buttons[0].clicked >= 1 and main.app.killed


def test_close_wizard_false_when_kill_fails(monkeypatch):
    from ci import iwizard_shp as s
    main = W(1, 'iWizard')

    class Stuck(App):
        def is_process_running(self):
            return True
        def kill(self):
            raise OSError('access denied')

    main.app = Stuck([main])
    main.close = lambda: None
    t = [0.0]
    monkeypatch.setattr(s.time, 'sleep', lambda n: t.__setitem__(0, t[0] + n))
    monkeypatch.setattr(s.time, 'monotonic', lambda: t[0])
    assert s.close_wizard(main) is False


def test_no_popup_returns_false():
    main = W(1, 'iWizard')
    main.app = App([main])
    assert close_popup(main, seconds=0) is False
