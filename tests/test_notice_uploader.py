"""149차 업로더 새 공지 알림: 가짜 broker(최신 공지 한 줄). 상태 조회가 10분에 한 번 뒤에서 묻고, [닫기]는 이 PC 설정에 저장. tmp 폴더만."""
from pathlib import Path

import pytest

from uploader import config
from uploader.webui import controller as ctl
from uploader.webui.controller import Controller

DAY = '20261126'


class Stub:
    def __init__(self):
        self.latest = None
        self.asked = 0
        self.fail = False

    def notice_latest(self):
        self.asked += 1
        if self.fail:
            raise OSError('offline')
        return self.latest


@pytest.fixture
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    started = []
    monkeypatch.setattr(ctl.threading, 'Thread', lambda target, args, daemon: started.append((target, args)) or
                        type('T', (), {'start': lambda self: None})())
    state = tmp_path / 'state'
    state.mkdir()
    made = []

    def _make():
        config.save(str(state), {'name': '가', 'token': 't'})
        stub = Stub()
        c = Controller(str(state), lambda tok: stub, lambda: DAY)
        made.append(c)
        return c, stub, started, str(state)
    yield _make
    for c in made:
        c.close()


def _run_notice_threads(started):
    for target, args in [x for x in started if x[0].__name__ == '_fetch_notice']:
        target(*args)
    started.clear()


def test_b149_new_notice_shows_then_close_saves_seen(make):
    c, stub, started, sd = make()
    assert c.state()['notice'] is None
    stub.latest = {'id': 3, 'title': '제다 일정 변경', 'category': '일반'}
    _run_notice_threads(started)
    n = c.state()['notice']
    assert n['id'] == 3 and '제다 일정 변경' in n['text'] and n['url'].startswith('https://')
    assert not [x for x in started if x[0].__name__ == '_fetch_notice'], '10분 안엔 다시 안 묻는다'
    c.notice_seen()
    assert c.state()['notice'] is None
    assert config.load(sd)['notice_seen'] == 3
    # 새 글이 오면 다시 뜬다(10분 지나 다시 물음)
    stub.latest = {'id': 4, 'title': '둘째'}
    c._notice_at -= c.NOTICE_EVERY + 1
    c.state()
    _run_notice_threads(started)
    assert c.state()['notice']['id'] == 4


def test_b150_etc_last_day_from_statuses(make):
    c, stub, started, _ = make()
    asked = []
    stub.etc_merge_statuses = lambda days: asked.append(days) or [
        {'day': '2026-11-26', 'status': '대기'}, {'day': '2026-11-24', 'status': '완료'}, {'day': '2026-11-25', 'status': '완료'}]
    c.state()
    _run_notice_threads(started)
    assert asked[0][0] == '2026-11-26' and len(asked[0]) == ctl.ETC_GET_DAYS
    assert c.state()['etc_last'] == '11-25'
    stub.etc_merge_statuses = lambda days: (_ for _ in ()).throw(OSError('offline'))
    c._notice_at -= c.NOTICE_EVERY + 1
    c.state()
    _run_notice_threads(started)
    assert c.state()['etc_last'] == '11-25'  # 못 물어도 앞 값


def test_b176_ci_last_day_from_mine(make):
    c, stub, started, _ = make()
    stub.control_info_mine = lambda: {'city_id': 11, 'days': [{'day': '2026-11-29', 'size': 10}]}
    c.state()
    _run_notice_threads(started)
    assert c.state()['ci_last'] == '11-29'
    stub.control_info_mine = lambda: (_ for _ in ()).throw(OSError('offline'))
    c._notice_at -= c.NOTICE_EVERY + 1
    c.state()
    _run_notice_threads(started)
    assert c.state()['ci_last'] == '11-29'  # 못 물어도 앞 값


def test_b180_last_dates_kept_in_config_and_shown_at_start(make):
    c, stub, started, sd = make()
    stub.etc_merge_statuses = lambda days: [{'day': '2026-11-25', 'status': '완료'}]
    stub.control_info_mine = lambda: {'city_id': 11, 'days': [{'day': '2026-11-26', 'size': 10}]}
    c.state()
    _run_notice_threads(started)
    assert (config.load(sd)['etc_last'], config.load(sd)['ci_last']) == ('11-25', '11-26')
    c2 = Controller(sd, lambda tok: stub, lambda: DAY)  # 다시 켬: 서버에 묻기 전에 이미 보인다
    s = c2.state()
    assert (s['etc_last'], s['ci_last']) == ('11-25', '11-26')
    c2.close()


def test_b180_refresh_asks_again_now(make):
    c, stub, started, _ = make()
    stub.control_info_mine = lambda: {'city_id': 11, 'days': [{'day': '2026-11-26', 'size': 10}]}
    c.state()
    _run_notice_threads(started)
    c.state()
    assert not [x for x in started if x[0].__name__ == '_fetch_notice']  # 10분 안엔 안 묻는다
    c.refresh_dates()
    c.state()
    assert [x for x in started if x[0].__name__ == '_fetch_notice']  # [새로고침]은 바로


def test_b180_morning_tick_gets_etc_and_todays_control_info(make, tmp_path):
    import datetime
    c, stub, started, sd = make()
    romio = tmp_path / 'ROMIO'
    romio.mkdir()
    c.cfg['romio'] = str(romio)
    at = lambda h: datetime.datetime(2026, 11, 26, h, 1)
    assert c.morning_tick(at(5)) == []  # 6시 전엔 안 받는다
    assert c.morning_tick(at(6)) == ['etc', 'ci']
    assert [x[0].__name__ for x in started] == ['_etc_get_work', '_ci_get_work']
    assert started[1][1][2] == '2026-11-26'  # 통제정보는 그날 것만
    started.clear()
    c.etc_busy = c.ci_busy = False
    assert c.morning_tick(at(6)) == []  # 방금 시도 — 30분 기다림
    # 통제정보가 아직 어제 것: 받지 않고 '아직' 안내, 그날은 다시 시도 대상
    stub.control_info_mine = lambda: {'city_id': 11, 'days': [{'day': '2026-11-25', 'size': 10}]}
    c._ci_get_work(stub, str(romio), '2026-11-26')
    assert c.state()['etc_note'] == ctl.CI_NOT_YET.format(day='11-26')
    c._etc_got = DAY  # ETC는 받음
    c._morning_try = {k: v - ctl.MORNING_RETRY for k, v in c._morning_try.items()}
    assert c.morning_tick(at(7)) == ['ci']
    assert config.load(sd)['morning_got'] == {'day': DAY, 'etc': True, 'ci': False}
    c.ci_busy = False
    c._ci_got = '2026-11-26'
    c._morning_try = {}
    assert c.morning_tick(at(8)) == []  # 둘 다 받음 — 그날은 끝
    assert config.load(sd)['morning_got'] == {'day': DAY, 'etc': True, 'ci': True}
    assert c.morning_tick(at(12)) == []


def test_b180_morning_tick_waits_while_uploading(make, tmp_path):
    import datetime
    c, stub, started, _ = make()
    c.cfg['romio'] = str(tmp_path)
    c.busy = True  # etc.db는 조사DB 업로드가 같이 올리는 파일 — 올리는 중엔 덮어쓰지 않는다
    assert c.morning_tick(datetime.datetime(2026, 11, 26, 6, 0)) == []
    c.busy = False
    assert c.morning_tick(datetime.datetime(2026, 11, 26, 6, 5)) == ['etc', 'ci']


def test_b182_new_merge_done_gets_etc_automatically(make, tmp_path):
    c, stub, started, sd = make()
    c.cfg['romio'] = str(tmp_path)
    merges = [{'day': '2026-11-25', 'status': '완료', 'finished_at': 'a', 'notify_at': 'a'}]
    stub.etc_merge_statuses = lambda days: merges

    def ask():
        c._notice_at = None
        c.state()
        for target, args in [x for x in started if x[0].__name__ == '_fetch_notice']:
            target(*args)
        got = [x for x in started if x[0].__name__ == '_etc_get_work']
        started.clear()
        c.etc_busy = False
        return len(got)

    assert ask() == 0  # 처음 보는 PC: 기준만 적고 덮어쓰지 않는다
    assert config.load(sd)['etc_mark'] == '2026-11-25|a'
    assert ask() == 0  # 같은 병합
    merges.append({'day': '2026-11-26', 'status': '병합 중'})
    assert ask() == 0  # 아직 안 끝남
    merges[1] = {'day': '2026-11-26', 'status': '완료', 'finished_at': 'b', 'notify_at': 'b'}
    c.busy = True  # 올리는 중엔 기다린다
    assert ask() == 0 and c._etc_pending
    c.busy = False
    assert c.etc_new_tick() and not c._etc_pending  # 다음 차례(5분)에 받는다
    started.clear()
    c.etc_busy = False
    merges[1]['finished_at'] = 'c'  # 12-09 v52: 한 명 다시 올림 병합(알림 아님)은 받지 않는다
    assert ask() == 0 and not c._etc_pending
    merges[1]['finished_at'] = merges[1]['notify_at'] = 'c2'  # 관리자 [다시 병합]은 같은 날이어도 새로 받는다
    assert ask() == 1
    # 12-09: 오늘 병합이 아직 없을 때 지난 날 다시 병합(12-08 낮의 12-07)은 받지 않는다 — 기준만 옮긴다
    merges[:] = [{'day': '2026-11-25', 'status': '완료', 'finished_at': 'd', 'notify_at': 'd'}]
    assert ask() == 0 and not c._etc_pending and config.load(sd)['etc_mark'] == '2026-11-25|d'


def test_backup_folder_made_under_root_as_day_name(make, tmp_path, monkeypatch):
    """12-09 [백업 폴더 생성하기]: 백업 경로 아래 {날}_{이름}, 있으면 그대로, 경로 저장 · 없는 경로는 안내."""
    monkeypatch.setattr(ctl.os, 'startfile', lambda p: None, raising=False)
    c, stub, started, sd = make()
    root = tmp_path / 'bk'
    root.mkdir()
    assert '만들었습니다' in c.make_backup_folder(str(root))
    assert (root / f'{DAY}_가').is_dir()
    assert '이미 있어' in c.make_backup_folder(str(root))
    assert config.load(sd)['backup_dir'] == str(root)
    with pytest.raises(ctl.UserError):
        c.make_backup_folder(str(tmp_path / 'none'))


def test_n1_upload_downloads_zip_then_names_r_after_failure(make, tmp_path, monkeypatch):
    """12-09 [N1 업로드]: 관리자(받는 곳 있음)만 · 폴더 없으면 공사정보 zip 받아 풀기 · 업로드명 {날}_1, 시작 뒤 실패면 다음엔 _1_R1."""
    import io
    import zipfile
    from ci import iwizard_oci as oci
    c, stub, started, sd = make()
    with pytest.raises(ctl.UserError):
        c.n1_upload()  # 받는 곳 없음 = 관리자 업로더 아님
    root = tmp_path / 'dl'
    root.mkdir()
    c.cfg['download_root'] = str(root)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr(f'N1_road_control_{DAY}/N1_road_control_{DAY}.geojson', '{}')
        z.writestr(f'N1_road_control_{DAY}_SHP/a.shp', 'x')
    stub.road_control_get = lambda day: buf.getvalue()
    stub.n1_par = lambda: 'https://a.oci.customer-oci.com/p/t/n/n/b/b/o/'
    calls = []

    fails = [oci.UploadFailed('하나도 안 올라감', partial=False), oci.UploadFailed('중간에 끊김', partial=True),
             oci.UploadFailed('또 끊김', partial=True)]

    def fake(exe, par, folder, name, log, on_log=None):
        calls.append((folder, name))
        log('업로드 시작: ' + name)
        if fails:
            raise fails.pop(0)
    monkeypatch.setattr(oci, 'n1_upload', fake)

    def press(use_r=True):
        c.n1_upload(use_r)
        for target, args in [x for x in started if x[0].__name__ == '_n1_work']:
            target(*args)
        started.clear()
    press()
    assert calls[0] == (oci.n1_dir(str(root), DAY), f'{DAY}_1')
    assert (oci.n1_dir(str(root), DAY) / f'N1_road_control_{DAY}.geojson').is_file()
    assert '실패' in c.state()['n1_note'] and not c.state()['n1_busy']
    assert c.n1_r_name() is None  # 12-11: 하나도 안 올라간 실패 = 물을 것 없음
    press()
    assert calls[1][1] == f'{DAY}_1' and '_R' in c.state()['n1_note']
    assert c.n1_r_name() == f'{DAY}_1_R1'  # 중간에 끊김 → 창이 _R1 붙일지 묻는다
    press(use_r=False)  # 아니요 = _R 없이
    assert calls[2][1] == f'{DAY}_1'
    press()  # 예 = 끊긴 횟수대로 _R2
    assert calls[3][1] == f'{DAY}_1_R2' and '마쳤습니다' in c.state()['n1_note']
    assert not config.load(sd).get('n1_fail')


def test_n1_upload_retries_same_name_until_partial(monkeypatch):
    """12-11: 하나도 안 올라간 실패 = iWizard 껐다 켜서 같은 이름으로 다시, 중간에 끊기면 바로 넘김(→ _R)."""
    from ci import iwizard_oci as oci
    from ci import iwizard_offscreen, iwizard_preview, iwizard_shp
    events = []
    monkeypatch.setattr(iwizard_preview, 'open_wizard', lambda exe: events.append('open') or 'w')
    monkeypatch.setattr(iwizard_shp, 'close_wizard', lambda w: events.append('close'))

    class Off:  # 12-16 「N1도 화면 숨겨줘」 — 시험에선 진짜 창 훅을 걸지 않는다
        def __init__(self, name):
            assert name == 'iw.exe'

        def __enter__(self):
            events.append('hide-on')
            return self

        def __exit__(self, *_):
            return False
    monkeypatch.setattr(iwizard_offscreen, 'OffScreen', Off)
    monkeypatch.setattr(iwizard_offscreen, 'hide', lambda w: None)
    monkeypatch.setattr(iwizard_offscreen, 'show', lambda w: events.append('show'))
    monkeypatch.setattr(iwizard_offscreen, 'reveal', lambda exe: events.append('reveal'))
    monkeypatch.setattr(oci, 'fill_form', lambda *a: None)
    results = [oci.UploadFailed('x', partial=False), None]
    def fake_run(*a, **kw):
        r = results.pop(0)
        if r:
            raise r
    monkeypatch.setattr(oci, 'run_upload', fake_run)
    oci.n1_upload('iw.exe', 'https://p', Path('f'), 'n', log=lambda t: None)
    assert events == ['hide-on', 'open', 'close', 'open', 'close']  # 12-16: 켤 때부터 화면 밖, 성공하면 iWizard를 끈다
    events.clear()
    results[:] = [oci.UploadFailed('x', partial=False), oci.UploadFailed('y', partial=True)]
    with pytest.raises(oci.UploadFailed) as got:
        oci.n1_upload('iw.exe', 'https://p', Path('f'), 'n', log=lambda t: None)
    assert got.value.partial
    assert events == ['hide-on', 'open', 'close', 'open', 'show']  # 실패는 끄지 않고 화면 안으로(확인하라고)
    results[:] = [oci.UploadFailed('x', partial=False)] * oci.RETRIES
    with pytest.raises(oci.UploadFailed) as got:
        oci.n1_upload('iw.exe', 'https://p', Path('f'), 'n', log=lambda t: None)
    assert not got.value.partial and not results


def test_run_upload_partial_from_progress_bar(monkeypatch):
    """12-11: 실패 때 진행 막대가 0보다 컸으면 partial, 계속 0이면 아님, 못 읽으면 partial(예전처럼 _R)."""
    from ci import iwizard_oci as oci

    class W:
        def __init__(self, bar):
            self.bar, self.app = bar, self
        def is_process_running(self):
            return True
        def child_window(self, **kw):
            return self
        def get_value(self):
            self.calls = getattr(self, 'calls', 0) + 1
            return '' if self.calls == 1 else '[ERROR] 끊김'
        def invoke(self):
            pass
    for bar, want in ((50.0, True), (0.0, False), (None, True)):
        monkeypatch.setattr(oci, '_progress', lambda w, b=bar: b)
        with pytest.raises(oci.UploadFailed) as got:
            oci.run_upload(W(bar), lambda w: [], None, None, None)
        assert got.value.partial is want


def test_refresh_shows_running_then_done_time(make):
    """12-09 [새로고침]: 누르면 refreshing, 다시 물은 뒤 끝난 시각(refreshed)."""
    c, stub, started, sd = make()
    stub.etc_merge_statuses = lambda days: []
    c.refresh_dates()
    assert c.state()['refreshing'] and not c.state().get('refreshed')
    for target, args in [x for x in started if x[0].__name__ == '_fetch_notice']:
        target(*args)
    s = c.state()
    assert not s['refreshing'] and s['refreshed']


def test_iwizard_done_shows_before_notice_and_close_saves_its_own_seen(make):
    """12-10: 안 닫은 공지 뒤에 가려 iWizard 완료를 못 봄 → iWizard 완료가 먼저(창은 kind로 팝업도)."""
    c, stub, started, sd = make()
    stub.latest = {'id': 3, 'title': '공지'}
    stub.iwizard_done_latest = lambda: {'id': 12, 'day': '2026-12-08', 'names': [f'사람{i}' for i in range(8)]}
    c.state()
    _run_notice_threads(started)
    n = c.state()['notice']
    assert n['text'] == 'iWizard 업로드 완료: 12-08 사람0·사람1·사람2·사람3·사람4·사람5 외 2명' and n['kind'] == 'iwizard'
    c.notice_seen()
    assert c.state()['notice']['id'] == 3 and 'kind' not in c.state()['notice']  # 그다음 공지
    c.notice_seen()
    assert c.state()['notice'] is None
    assert (config.load(sd)['notice_seen'], config.load(sd)['iwizard_seen']) == (3, 12)
    stub.iwizard_done_latest = lambda: None  # 지정 해제·24시간 지남
    c._notice_at = None
    c.state()
    _run_notice_threads(started)
    assert c.state()['notice'] is None


def test_1209_auto_get_never_overwrites_unuploaded_input_and_always_backs_up(make, tmp_path):
    """12-08 사고: 남의 병합 완료로 안 올린 etc.db를 덮어썼다. 받은 뒤·업로드 뒤에 고친 파일이면 자동으로 안 받고, 받을 땐 늘 백업."""
    import datetime
    import os
    c, stub, started, sd = make()
    romio = tmp_path / 'ROMIO'
    (romio / 'DB').mkdir(parents=True)
    etc = romio / 'DB' / 'etc.db'
    etc.write_bytes(b'my input')
    c.cfg['romio'] = str(romio)
    c._etc_pending = True
    assert c.etc_new_tick() is False and c.state()['etc_note'] == ctl.ETC_AUTO_HELD  # 모르는 파일 = 안 올린 입력일 수 있음
    assert c.morning_tick(datetime.datetime(2026, 11, 26, 6, 1)) == ['ci']  # 아침에도 etc는 안 받는다
    started.clear()
    c.ci_busy = False
    with c._mu:
        c._remember_etc_safe(str(romio))  # 업로드에 담긴 때(stage_today)
    assert c.etc_new_tick() is True  # 이제 받아도 입력이 안 사라진다
    started.clear()
    c.etc_busy = False
    etc.write_bytes(b'my input + more')  # 올린 뒤 또 입력
    os.utime(etc, ns=(1, 1))
    assert c.etc_new_tick() is False
    # 백업: 덮어쓰기 전에 늘 남기고 ETC_BACKUP_KEEP개만
    for i in range(ctl.ETC_BACKUP_KEEP + 2):
        ctl._backup_etc(str(etc), datetime.datetime(2026, 12, 9, 8, 0, i))
    kept = sorted(os.listdir(romio / 'DB' / ctl.ETC_BACKUP_DIR))
    assert len(kept) == ctl.ETC_BACKUP_KEEP and kept[-1] == 'etc_20261209_080021.db'
    assert (romio / 'DB' / ctl.ETC_BACKUP_DIR / kept[-1]).read_bytes() == b'my input + more'


def test_b149_offline_keeps_last_and_never_blocks(make):
    c, stub, started, _ = make()
    stub.latest = {'id': 1, 'title': '첫 글'}
    c.state()
    _run_notice_threads(started)
    stub.fail = True
    c._notice_at -= c.NOTICE_EVERY + 1
    c.state()
    _run_notice_threads(started)
    assert c.state()['notice']['id'] == 1  # 못 물어도 앞 값 그대로, 오류 없음
