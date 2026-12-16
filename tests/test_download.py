"""관리자 PC 내려받기(Task 23a): 그날 조사DB·ETC를 PC 구조 그대로. tmp 폴더만 쓴다(실데이터 폴더 금지)."""
import hashlib
import io
import os
import threading
import time
import urllib.error

import pytest

from uploader import config, errors
from uploader.broker import Broker
from uploader.download import DRIVE_MEDIA, download_day, drive_fetch
from uploader.errors import BrokerError
from uploader.webui import controller as ctl
from uploader.webui.controller import Busy, Controller
from tests.fake_broker import FakeBroker


def _route(c, path, body=None):
    """165차: 예전 서버 POST 경로 대신 controller를 바로 — 답 모양(상태 코드)은 예전 서버 그대로 흉내."""
    body = body or {}

    def text(key, optional=False):
        v = body.get(key)
        if v is None and optional:
            return None
        if not isinstance(v, str):
            raise ValueError
        return v
    fn = {'/api/upload': c.upload, '/api/download': lambda: c.download(text('day'), text('root', True))}[path]
    try:
        return 200, fn() or c.state()
    except Busy as e:
        return 409, {'error': 'busy', **({'message': e.args[0]} if e.args else {})}
    except ValueError:
        return 400, {'error': 'bad_request'}

DAY = '20261103'
DB = f'##조사데이터/{DAY}_배준호(조사DB)/DB/etc.db'
ETC = f'ETC/{DAY}_ETC/{DAY}_배준호_etc.db'


def _md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def _listing(files: dict, token='tok1', md5s=None):
    return {'files': [{'id': p, 'path': p, 'size': len(b), 'md5': (md5s or {}).get(p, _md5(b))}
                      for p, b in sorted(files.items())],
            'placeholders': 0, 'skipped_names': [], 'access_token': token, 'expires_in': 3600}


class Drive:
    """가짜 Drive: id(=경로) → 내용. valid 토큰이 아니면 401(auth)."""

    def __init__(self, files: dict, valid=('tok1',), broken=()):
        self.files, self.valid, self.broken = files, set(valid), set(broken)
        self.calls = []

    def fetch(self, file_id, token):
        self.calls.append((file_id, token))
        if token not in self.valid:
            raise BrokerError('auth', 401)
        data = self.files[file_id]
        if file_id in self.broken:  # 반쯤 주고 끊김
            yield data[:2]
            raise BrokerError('offline')
        yield data[:3]
        yield data[3:]


def _run(listing, root, drive, relist=None):
    seen = []
    result = download_day(listing, str(root), drive.fetch, relist or (lambda: pytest.fail('relist')),
                          lambda i, n: seen.append((i, n)))
    return result, seen


def _leftovers(root):
    return [os.path.join(d, f) for d, _, fs in os.walk(root) for f in fs if f.endswith('.part')]


def test_downloads_to_pc_layout(tmp_path):
    files = {DB: b'survey-db', ETC: b'etc-db-file'}
    root = tmp_path / 'root'  # 없는 루트: 실제로 받을 때만 만든다
    part = root / 'ETC' / f'{DAY}_ETC' / f'{DAY}_배준호_etc.db.part'
    part.parent.mkdir(parents=True)
    part.write_bytes(b'left from an interrupted run')
    result, seen = _run(_listing(files), root, Drive(files))
    assert result == {'got': 2, 'bytes': 20, 'skipped': 0, 'conflicts': [], 'failed': []}
    assert (root / '##조사데이터' / f'{DAY}_배준호(조사DB)' / 'DB' / 'etc.db').read_bytes() == b'survey-db'
    assert (root / 'ETC' / f'{DAY}_ETC' / f'{DAY}_배준호_etc.db').read_bytes() == b'etc-db-file'
    assert _leftovers(root) == []
    assert seen[0] == (0, 2) and seen[-1] == (2, 2)


def test_same_md5_skipped(tmp_path):
    files = {DB: b'survey-db'}
    target = tmp_path / '##조사데이터' / f'{DAY}_배준호(조사DB)' / 'DB' / 'etc.db'
    target.parent.mkdir(parents=True)
    target.write_bytes(b'survey-db')
    drive = Drive(files)
    result, _ = _run(_listing(files), tmp_path, drive)
    assert result == {'got': 0, 'bytes': 0, 'skipped': 1, 'conflicts': [], 'failed': []}
    assert drive.calls == []


def test_different_local_not_overwritten(tmp_path):
    files = {ETC: b'drive version'}
    target = tmp_path / 'ETC' / f'{DAY}_ETC' / f'{DAY}_배준호_etc.db'
    target.parent.mkdir(parents=True)
    target.write_bytes(b'admin merged version')
    drive = Drive(files)
    result, _ = _run(_listing(files), tmp_path, drive)
    assert result['conflicts'] == [ETC] and result['got'] == 0 and result['failed'] == []
    assert target.read_bytes() == b'admin merged version'
    assert drive.calls == [] and _leftovers(tmp_path) == []


def test_bad_md5_no_file_left(tmp_path):
    files = {DB: b'survey-db', ETC: b'etc-db-file'}
    result, _ = _run(_listing(files, md5s={DB: 'f' * 32}), tmp_path, Drive(files))
    assert result['failed'] == [DB] and result['got'] == 1
    assert not (tmp_path / '##조사데이터' / f'{DAY}_배준호(조사DB)' / 'DB' / 'etc.db').exists()
    assert _leftovers(tmp_path) == []


def test_token_expired_relists_once(tmp_path):
    files = {DB: b'survey-db', ETC: b'etc-db-file'}
    relists = []

    def relist():
        relists.append(1)
        return _listing(files, token='tok2')

    result, _ = _run(_listing(files, token='old'), tmp_path, Drive(files, valid=('tok2',)), relist)
    assert result['got'] == 2 and result['failed'] == [] and len(relists) == 1

    # 새 토큰도 거절되면 다시 받지 않고 실패로 남긴다(무한 반복 금지)
    relists.clear()
    result, _ = _run(_listing(files, token='old'), tmp_path / 'b', Drive(files, valid=()), relist)
    assert result['failed'] == [DB, ETC] and len(relists) == 1


def test_network_error_continues(tmp_path):
    files = {DB: b'survey-db', ETC: b'etc-db-file'}
    result, _ = _run(_listing(files), tmp_path, Drive(files, broken={DB}))
    assert result['failed'] == [DB] and result['got'] == 1 and _leftovers(tmp_path) == []
    # [다시 받기]: 이미 받은 건 건너뛰고 남은 것만
    drive = Drive(files)
    result, _ = _run(_listing(files), tmp_path, drive)
    assert result['got'] == 1 and result['skipped'] == 1 and [c[0] for c in drive.calls] == [DB]


@pytest.mark.parametrize('path', ['../escape.db', 'ETC/../../escape.db', 'C:/escape.db', '/escape.db',
                                  'ETC//x.db', 'ETC/./x.db', 'ETC\\..\\..\\escape.db'])
def test_path_escape_rejected(tmp_path, path):
    root = tmp_path / 'root'
    files = {path: b'evil'}
    drive = Drive(files)
    result, _ = _run(_listing(files), root, drive)
    assert result['failed'] == [path] and drive.calls == []
    assert [p for p in tmp_path.rglob('*') if p.is_file()] == []


def test_malformed_entries_fail_alone(tmp_path):
    files = {DB: b'survey-db'}
    listing = _listing(files)
    listing['files'] = [{'id': 'x', 'path': ETC, 'size': 1}, {'path': 'ETC/a.db', 'md5': 'a' * 32},
                        {'id': 'y', 'path': 5, 'md5': 'a' * 32}, 'junk', *listing['files']]
    result, seen = _run(listing, tmp_path, Drive(files))
    assert result['failed'] == [ETC, 'ETC/a.db', '?', '?'] and result['got'] == 1
    assert seen[-1] == (5, 5) and _leftovers(tmp_path) == []


def test_drive_fetch_request_and_401(monkeypatch):
    seen = []

    class Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            self.close()

    def ok(req, timeout=None):
        seen.append((req.full_url, req.get_header('Authorization'), req.get_method()))
        return Resp(b'x' * 10)

    monkeypatch.setattr(errors._OPENER, 'open', ok)
    assert b''.join(drive_fetch('abc_1-Z', 'tk')) == b'x' * 10
    assert seen == [(DRIVE_MEDIA.format('abc_1-Z'), 'Bearer tk', 'GET')]
    assert seen[0][0] == 'https://www.googleapis.com/drive/v3/files/abc_1-Z?alt=media'
    with pytest.raises(BrokerError):
        next(drive_fetch('../x?y', 'tk'))  # id에 경로·쿼리 글자가 섞이면 열지 않는다

    def unauthorized(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 401, 'x', {}, None)

    monkeypatch.setattr(errors._OPENER, 'open', unauthorized)
    with pytest.raises(BrokerError) as exc:
        next(drive_fetch('abc', 'tk'))
    assert exc.value.kind == 'auth' and 'tk' not in repr(exc.value)


# ---------- 컨트롤러·서버 ----------
@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setattr(ctl, 'RST_DIR', str(tmp_path / 'no-rst'))
    monkeypatch.setattr(ctl, 'find_romio', lambda: None)
    romio = tmp_path / 'romio'
    (romio / 'DB').mkdir(parents=True)
    (romio / 'DB' / 'etc.db').write_bytes(b'db')
    (romio / 'Link').mkdir()  # 37차: 링크가 있어야 올린다
    (romio / 'Link' / '20261101_a.link').write_bytes(b'link')
    (tmp_path / 'explorer').mkdir()
    state = tmp_path / 'state'
    state.mkdir()
    config.save(str(state), {'name': '배준호', 'token': 't', 'romio': str(romio),
                             'explorer_dir': str(tmp_path / 'explorer'), 'download_root': str(tmp_path / 'dl')})
    with FakeBroker(token='t') as fb:
        monkeypatch.setattr(ctl, 'drive_fetch', fb.fetch)
        c = Controller(str(state), lambda tok: Broker(fb.url, tok, dev=True), lambda: '20261101')
        yield None, c, fb, tmp_path
        c.close()
        _wait(lambda: not c.busy and not c.downloading)


def _wait(cond, seconds=5.0):
    end = time.monotonic() + seconds
    while not cond() and time.monotonic() < end:
        time.sleep(0.02)
    assert cond()


def test_b178_shp_download(app):
    """178차 [iWizard SHP 받기]: shp_list로 그날 SHP를 받는 폴더/{day}_SHP에, 없으면 폴더 안 만들고 안내만, 덜 끝났으면 안내."""
    from uploader.messages import DOWNLOAD_SHP_INCOMPLETE, DOWNLOAD_SHP_NONE
    _, c, fb, tmp = app
    root = tmp / 'dl'
    c.download(DAY, str(root), 'shp')
    _wait(lambda: not c.downloading)
    st = c.state()['download']
    assert (st['kind'], st['title']) == ('shp', DOWNLOAD_SHP_NONE) and not root.exists() and fb.download_lists == 0
    fb.downloads = {f'{DAY}_SHP/A/a.shp': b'shp', f'{DAY}_SHP/A/a.dbf': b'dbf', DB: b'survey'}
    fb.shp_incomplete = True
    c.download(DAY, str(root), 'shp')
    _wait(lambda: not c.downloading)
    assert sorted(p.name for p in (root / f'{DAY}_SHP' / 'A').iterdir()) == ['a.dbf', 'a.shp']
    assert not (root / '##조사데이터').exists() and c.state()['download']['message'] == DOWNLOAD_SHP_INCOMPLETE
    with pytest.raises(ValueError):
        c.download(DAY, str(root), 'etc')


def test_busy_while_uploading_409(app, monkeypatch):
    server, c, fb, _ = app
    release = threading.Event()
    monkeypatch.setattr(ctl, 'perform', lambda *a, **k: release.wait(5))
    assert _route(c, '/api/upload')[0] == 200
    assert _route(c, '/api/download', {'day': DAY}) == (409, {'error': 'busy'})
    assert fb.download_lists == 0
    release.set()
    _wait(lambda: not c.busy)

    # 반대 방향: 받는 중엔 올리기도 409
    fb.downloads = {DB: b'survey-db'}
    fb.fetch_delay = 0.5
    assert _route(c, '/api/download', {'day': DAY})[0] == 200
    assert _route(c, '/api/upload') == (409, {'error': 'busy', 'message': '내려받기가 끝나면 다시 눌러 주세요.'})
    assert _route(c, '/api/download', {'day': DAY}) == (409, {'error': 'busy'})
    with pytest.raises(Busy):
        c.skip()
    _wait(lambda: not c.downloading)


def test_result_summary_and_not_on_drive(app):
    server, c, fb, tmp_path = app
    fb.downloads = {DB: b'survey-db', ETC: b'etc-db-file'}
    fb.download_skipped_names = ['DB/Etc.db']
    fb.download_placeholders = 2
    target = tmp_path / 'dl' / 'ETC' / f'{DAY}_ETC' / f'{DAY}_배준호_etc.db'
    target.parent.mkdir(parents=True)
    target.write_bytes(b'admin merged')
    status, body = _route(c, '/api/download', {'day': DAY})
    assert status == 200 and body['download']['day'] == DAY
    _wait(lambda: not c.downloading)
    dl = c.state()['download']
    assert dl['phase'] == 'done' and dl['tone'] == 'wait' and dl['relogin'] is False
    assert dl['title'] == '받았습니다 · 다른 파일 1개는 그대로 둠'
    assert dl['summary'] == '1개 · 0.0 MB 받음 · 이미 있음 0 · 다른 파일이라 안 받음 1 · 실패 0'
    assert dl['conflicts'] == [ETC] and dl['failed'] == []
    assert dl['not_on_drive'] == 'Drive에서 안 받은 파일 3개'
    assert dl['not_on_drive_names'] == ['DB/Etc.db']
    assert target.read_bytes() == b'admin merged'
    assert 'drive-1' not in str(c.state())  # Drive 토큰은 화면 상태에 싣지 않는다


def test_non_admin_shows_admin_only(app):
    server, c, fb, tmp_path = app
    fb.download_admin = False
    assert _route(c, '/api/download', {'day': DAY})[0] == 200
    _wait(lambda: not c.downloading)
    dl = c.state()['download']
    assert dl['phase'] == 'error' and dl['message'] == '관리자만 내려받을 수 있습니다'
    assert dl['tone'] == 'err' and dl['title'] == '받지 못했습니다' and dl['relogin'] is False
    assert not (tmp_path / 'dl').exists()


@pytest.mark.parametrize('body', [{'day': '2026113'}, {'day': '20261332'}, {'day': 20261103}, {},
                                  {'day': DAY, 'root': 'relative\\dir'}])
def test_bad_day_or_root_400(app, body):
    server, c, fb, _ = app
    assert _route(c, '/api/download', body)[0] == 400
    assert not c.downloading and fb.download_lists == 0


def test_root_change_saved_default_not_created(app, tmp_path):
    server, c, fb, _ = app
    assert c.state()['download_root'] == str(tmp_path / 'dl')
    new_root = tmp_path / 'other'
    fb.downloads = {DB: b'survey-db'}
    assert _route(c, '/api/download', {'day': DAY, 'root': str(new_root)})[0] == 200
    _wait(lambda: not c.downloading)
    assert config.load(c.sd)['download_root'] == str(new_root)
    assert (new_root / '##조사데이터' / f'{DAY}_배준호(조사DB)' / 'DB' / 'etc.db').read_bytes() == b'survey-db'
    assert not (tmp_path / 'dl').exists()
    dl = c.state()['download']
    assert dl['title'] == '다 받았습니다' and dl['tone'] == 'ok'


def test_failed_file_never_reported_as_all_done(app):
    server, c, fb, tmp_path = app
    fb.downloads = {DB: b'survey-db', ETC: b'etc-db-file'}
    fb.download_broken = {DB}
    assert _route(c, '/api/download', {'day': DAY})[0] == 200
    _wait(lambda: not c.downloading)
    dl = c.state()['download']
    assert dl['title'] == '일부 받지 못했습니다' and dl['tone'] == 'err' and dl['failed'] == [DB]
    assert dl['summary'].endswith('실패 1')
    assert not (tmp_path / 'dl' / '##조사데이터' / f'{DAY}_배준호(조사DB)' / 'DB' / 'etc.db').exists()
    assert list((tmp_path / 'dl').rglob('*.part')) == []


def test_expired_login_offers_relogin(app):
    server, c, fb, _ = app
    fb.reject_token = True
    assert _route(c, '/api/download', {'day': DAY})[0] == 200
    _wait(lambda: not c.downloading)
    dl = c.state()['download']
    assert dl['phase'] == 'error' and dl['relogin'] is True and dl['tone'] == 'err'


def test_thread_start_failure_clears_downloading(app, monkeypatch):
    server, c, fb, _ = app

    class NoThread:
        def __init__(self, *a, **k):
            pass

        def start(self):
            raise RuntimeError('no thread')

    monkeypatch.setattr(ctl.threading, 'Thread', NoThread)
    with pytest.raises(RuntimeError):
        c.download(DAY)
    assert not c.downloading and c.state()['download'] is None
