"""화면 문구. §4 표의 모든 행을 글자 그대로 검증한다."""
from uploader.job import FileEntry, Job
from uploader.messages import ALREADY_UPLOADING, KIND_LABELS, STILL_WAITING, WAIT_DOWNLOAD, failed_aside_line, missing_line, past_day_label, status_view

_FORBIDDEN = ['—', '–', '토큰', 'md5', 'rst', '스테이징', 'broker']


def _job(state: str, files=None) -> Job:
    return Job(day='20261101', files=files or [], link_md5=None, state=state)


def test_status_view_matches_spec_table():
    start = status_view(None, None)
    assert (start.tone, start.title, start.detail) == ('muted', '아직 안 올렸습니다', '버튼을 누르면 오늘 파일을 올립니다.')
    assert start.primary == '오늘 조사DB 올리기' and start.primary_enabled is True
    assert start.secondary == '오늘은 조사DB 없음' and start.secondary_enabled is True

    staging = status_view(None, None, phase='staging')
    assert (staging.tone, staging.title, staging.detail) == ('busy', '파일을 준비하고 있습니다', '잠시만 기다려 주세요.')
    assert staging.primary == '오늘 조사DB 올리기' and staging.primary_enabled is True
    assert staging.secondary == '오늘은 조사DB 없음' and staging.secondary_enabled is False

    files = [FileEntry(rel='DB/etc.db', path='x', size=1, md5='a' * 32, done=True),
             FileEntry(rel='Log/x.gwl', path='y', size=1, md5='b' * 32, done=False)]
    uploading = status_view(_job('pending', files), None, phase='uploading')
    assert (uploading.tone, uploading.title, uploading.detail) == ('busy', '올리는 중입니다', '창을 닫아도 계속 올립니다.')
    assert uploading.primary == '오늘 조사DB 올리기' and uploading.primary_enabled is True
    assert uploading.secondary == '오늘은 조사DB 없음' and uploading.secondary_enabled is False
    assert uploading.progress == (1, 2)

    offline = status_view(_job('offline'), None)
    assert (offline.tone, offline.title, offline.detail) == (
        'wait', '업로드 대기 중 (인터넷 연결 안 됨)', '인터넷이 연결되면 자동으로 올립니다. 창을 닫아도 됩니다.')
    assert offline.primary == '지금 다시 시도' and offline.primary_enabled is True
    assert offline.secondary == '오늘은 조사DB 없음' and offline.secondary_enabled is False

    server = status_view(_job('server_wait'), None)  # 중개 함수 5xx: 인터넷 탓으로 보이지 않게
    assert (server.tone, server.title, server.detail) == (
        'wait', '업로드 대기 중', '잠시 뒤 자동으로 다시 올립니다. 창을 닫아도 됩니다.')
    assert server.primary == '지금 다시 시도' and server.primary_enabled is True and server.secondary_enabled is False

    quota = status_view(_job('quota'), None)
    assert (quota.tone, quota.title, quota.detail) == (
        'wait', '업로드 대기 중 (Drive 용량 부족)', '관리자가 정리하면 자동으로 올립니다. 창을 닫아도 됩니다.')
    assert quota.primary == '지금 다시 시도' and quota.primary_enabled is True
    assert quota.secondary == '오늘은 조사DB 없음' and quota.secondary_enabled is False

    done = status_view(None, {'day': '20261101', 'files': 9, 'bytes': 71 * 1_048_576, 'skipped': False})
    assert (done.tone, done.title, done.detail) == ('ok', '오늘 업로드를 마쳤습니다', '파일 9개, 71 MB를 올렸습니다.')
    assert done.primary == '조사DB 수정' and done.primary_enabled is True
    assert done.secondary is None and done.secondary_enabled is False

    skipped = status_view(None, {'day': '20261101', 'files': 0, 'bytes': 0, 'skipped': True})
    assert (skipped.tone, skipped.title, skipped.detail) == (
        'ok', '오늘은 조사DB 없음으로 알렸습니다', '잘못 눌렀다면 아래 조사DB 수정을 눌러 주세요.')
    assert skipped.primary == '조사DB 수정' and skipped.primary_enabled is True
    assert skipped.secondary is None and skipped.secondary_enabled is False

    auth = status_view(_job('auth'), None)
    assert (auth.tone, auth.title, auth.detail) == (
        'err', '업로드가 멈췄습니다', '이름과 PIN으로 다시 로그인해 주세요. 모르면 관리자에게 연락해 주세요.')
    assert auth.primary == '다시 로그인' and auth.primary_enabled is True
    assert auth.secondary == '오늘은 조사DB 없음' and auth.secondary_enabled is False

    failed = status_view(_job('failed'), None)
    assert (failed.tone, failed.title, failed.detail) == ('err', '업로드에 실패했습니다', '관리자에게 연락해 주세요.')
    assert failed.primary == '다시 시도' and failed.primary_enabled is True
    assert failed.secondary == '오늘은 조사DB 없음' and failed.secondary_enabled is False

    pending_idle = status_view(_job('pending'), None)  # R-b: 아무것도 안 도는 pending job → 처음과 같음
    assert (pending_idle.tone, pending_idle.title, pending_idle.detail) == (
        'muted', '아직 안 올렸습니다', '버튼을 누르면 오늘 파일을 올립니다.')
    assert pending_idle.secondary_enabled is True


def test_primary_never_greyed_out():
    """18차: 어느 행이든 primary는 누를 수 있다(회색 없음)."""
    done = {'day': 'x', 'files': 1, 'bytes': 1, 'skipped': False}
    views = [status_view(None, None), status_view(None, None, phase='staging'),
             status_view(_job('pending'), None, phase='uploading'), status_view(None, done),
             status_view(None, {**done, 'skipped': True})]
    views += [status_view(_job(s), None) for s in ('pending', 'offline', 'server_wait', 'quota', 'auth', 'failed')]
    assert all(v.primary and v.primary_enabled for v in views)


def test_no_dash_or_jargon_in_messages():
    done = {'day': 'x', 'files': 9, 'bytes': 71 * 1_048_576, 'skipped': False}
    skipped = {'day': 'x', 'files': 0, 'bytes': 0, 'skipped': True}
    views = [status_view(None, None), status_view(None, None, phase='staging'),
             status_view(_job('offline'), None), status_view(_job('quota'), None), status_view(_job('server_wait'), None),
             status_view(_job('auth'), None), status_view(_job('failed'), None),
             status_view(None, done), status_view(None, skipped)]

    texts = [missing_line(['Link', 'GPSLog', 'rst']), failed_aside_line('20261031'), past_day_label('20261031'),
             ALREADY_UPLOADING, WAIT_DOWNLOAD, STILL_WAITING]
    for sv in views:
        texts += [sv.title, sv.detail, sv.primary or '', sv.secondary or '']

    for text in texts:
        _assert_clean(text)


def _assert_clean(text: str) -> None:
    for bad in _FORBIDDEN:
        assert bad not in text, f'{bad!r} in {text!r}'
    assert text.count('·') <= 1


def test_missing_line():
    assert missing_line([]) is None
    # 37차: 링크가 없으면 올릴 수 없다(다른 것은 없어도 됨)
    assert missing_line(['Link']) == '링크 파일이 없어 올릴 수 없습니다. 링크를 넣고 다시 올려 주세요.'
    assert missing_line(['Link', 'GPSLog']) == missing_line(['Link'])
    assert missing_line(['GPSLog', 'rst']) == 'GPS 기록, 바운더리 rst 파일이 없습니다. 그래도 올릴 수 있습니다.'
    assert set(KIND_LABELS) == {'DB', 'GPSLog', 'Log', 'Link', 'rst'}


def test_screen_copy_constants_have_no_dash_or_jargon():
    import uploader.messages as m
    consts = [v for k, v in vars(m).items() if k.isupper() and isinstance(v, str)]
    assert m.ROMIO_NOT_FOUND in consts and m.CONFIG_EMPTY in consts and m.PORT_TAKEN in consts
    assert set(m.PAGE_TEXT.values()) <= set(consts)  # 화면 고정 문구도 같은 검사를 받는다
    for text in consts:
        if text in (m.PAST_SENT, m.MARKED_NONE, m.UNSKIPPED_FAILED, m.UPDATE_AVAILABLE, m.UPDATE_LAUNCH_FAILED, m.UPDATE_REQUIRED_DETAIL):  # 43·48·53·55·111차 brief·조정자가 준 문구 그대로(em-dash 포함) — 이것만 예외
            continue
        _assert_clean(text)


def test_failed_view_is_the_failed_row():
    from uploader.messages import failed_view
    assert failed_view() == status_view(_job('failed'), None)  # 작업 중 예기치 못한 오류도 같은 행으로 보인다


def test_day_and_count_labels():
    from uploader.messages import count_label, day_label, progress_label
    assert day_label('20261102') == '11월 2일 월요일'
    assert day_label('20261108') == '11월 8일 일요일'
    assert count_label(0) == '없음' and count_label(6) == '6개'
    assert progress_label(7, 12) == '7 / 12개'


def test_failed_aside_and_past_day_lines():
    from uploader.messages import DROPPED_FILES
    assert failed_aside_line('20261101') == '지난 업로드(11월 1일) 실패분은 따로 보관했습니다. 관리자에게 알려 주세요.'
    assert past_day_label('20261101') == '11월 1일 업로드'
    assert DROPPED_FILES.format(n=2) == '2개 파일은 올릴 수 없는 형식이라 건너뜁니다.'
