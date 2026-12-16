"""178차: iWizard 같은 날·같은 이름 조사DB + 영상조사DB 합치기(실행기) · etc.db 합치기(러너)."""
import hashlib
import json

import pytest

from ci import iwizard_combine as C
from ci import iwizard_etc as E
from uploader.download import download_day

STAMP = '20261201'


def put(path, text='x'):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')


def make(work, top, name, files):
    base = C.folder(work, top, STAMP, name)
    for rel, text in files.items():
        put(base / rel, text)
    return base


def test_add_links_suffix(tmp_path):
    src, dst = tmp_path / 'v', tmp_path / 's'
    put(dst / '20261201_a.link', 's')
    put(dst / '20261201_A_1.link', 's1')
    put(src / '20261201_a.link', 'v1')
    put(src / '20261201_b.link', 'v2')
    assert C.add_links(src, dst) == ['20261201_a_2.link', '20261201_b.link']  # _1은 대소문자 무시로 이미 있음
    assert (dst / '20261201_a.link').read_text(encoding='utf-8') == 's'
    assert (dst / '20261201_a_2.link').read_text(encoding='utf-8') == 'v1'
    assert C.add_links(tmp_path / 'none', dst) == []


def test_combine_overlap(tmp_path):
    s = make(tmp_path, C.SURVEY, '가', {'DB/etc.db': 's-etc', 'Link/20261201_1.link': 's', 'GPSLog/20261201/GPS2026120109.txt': 'sg'})
    make(tmp_path, C.VIDEO, '가', {'DB/etc.db': 'v-etc', 'Link/20261201_1.link': 'v', 'GPSLog/20261201/GPS2026120110.txt': 'vg',
                                   'Log/20261201_x.gwl': 'vl'})
    make(tmp_path, C.SURVEY, '나', {'DB/etc.db': 'n'})
    v2 = make(tmp_path, C.VIDEO, '다', {'DB/etc.db': 'd'})
    assert C.need_etc_merge(tmp_path, STAMP, ['가', '나'], ['가', '다']) == ['가']
    merged = tmp_path / 'm.db'
    merged.write_text('merged', encoding='utf-8')
    paths = C.combine(tmp_path, STAMP, ['가', '나'], ['가', '다'], {'가': merged})
    assert paths == [s, C.folder(tmp_path, C.SURVEY, STAMP, '나'), v2]  # 겹치는 영상조사 폴더는 넣지 않는다
    assert (s / 'DB/etc.db').read_text(encoding='utf-8') == 'merged'
    assert sorted(p.name for p in (s / 'Link').iterdir()) == ['20261201_1.link', '20261201_1_1.link']
    assert sorted(p.name for p in (s / 'GPSLog/20261201').iterdir()) == ['GPS2026120109.txt']  # GPSLog·Log는 조사DB 것만
    assert not (s / 'Log').exists()


def test_place_moves_to_day_folder_and_keeps_old(tmp_path):
    work, dest = tmp_path / 'work', tmp_path / 'KSA_조사DB' / STAMP
    s = make(work, C.SURVEY, '가', {'Link/a.link': 's'})
    v = make(work, C.VIDEO, '다', {'Link/b.link': 'v'})  # 영상조사DB만 — 같은 자리·같은 이름 꼴로
    put(dest / f'{STAMP}_가(조사DB)' / 'old.txt', 'old')  # 같은 날 다시 요청
    paths = C.place([s, v], [dest, dest], 7)
    assert paths == [dest / f'{STAMP}_가(조사DB)', dest / f'{STAMP}_다(조사DB)']
    assert (paths[0] / 'Link/a.link').read_text(encoding='utf-8') == 's'
    assert (paths[1] / 'Link/b.link').read_text(encoding='utf-8') == 'v'
    assert not (paths[0] / 'old.txt').exists()
    assert (dest / '_이전_7' / f'{STAMP}_가(조사DB)' / 'old.txt').read_text(encoding='utf-8') == 'old'
    assert not s.exists() and not v.exists()


def test_fold_days_into_latest_folder(tmp_path):
    """12-09 여러 날: 앞선 날 폴더를 최근 날 폴더로 — DB 밖은 같은 자리(겹치면 _1), etc.db는 최근 날 것, 최근 날에 없는 사람은 통째로."""
    old = '20261130'
    make(tmp_path, C.SURVEY, '가', {'DB/etc.db': 'new-etc', 'Link/a.link': 'n', 'GPSLog/20261201/g1.txt': 'ng'})
    for rel, text in {'DB/etc.db': 'old-etc', 'Link/a.link': 'o', 'GPSLog/20261130/g0.txt': 'og', 'Log/x.gwl': 'ol'}.items():
        put(C.folder(tmp_path, C.SURVEY, old, '가') / rel, text)
    for rel, text in {'DB/etc.db': 'na-old', 'Link/b.link': 'nb'}.items():
        put(C.folder(tmp_path, C.SURVEY, old, '나') / rel, text)
    names, videos = C.fold_days(tmp_path, STAMP, [{'day': '2026-11-30', 'names': ['가', '나'], 'videos': []}])
    assert (names, videos) == (['가', '나'], [])
    g = C.folder(tmp_path, C.SURVEY, STAMP, '가')
    assert (g / 'DB/etc.db').read_text(encoding='utf-8') == 'new-etc'  # etc는 최근 날 것
    assert sorted(p.name for p in (g / 'Link').iterdir()) == ['a.link', 'a_1.link']
    assert (g / 'Link/a_1.link').read_text(encoding='utf-8') == 'o'
    assert (g / 'GPSLog/20261130/g0.txt').is_file() and (g / 'Log/x.gwl').is_file()
    n = C.folder(tmp_path, C.SURVEY, STAMP, '나')  # 최근 날에 없던 사람 — 그 사람 앞선 날 폴더 그대로
    assert (n / 'DB/etc.db').read_text(encoding='utf-8') == 'na-old' and (n / 'Link/b.link').is_file()
    with pytest.raises(RuntimeError, match='missing_day_folder'):
        C.fold_days(tmp_path, STAMP, [{'day': '2026-11-29', 'names': ['다'], 'videos': []}])


def test_combine_refuses_one_side_or_missing_merge(tmp_path):
    """178차 v3: 겹친 사람은 병합본이 있어야 한다 — etc.db가 한쪽에만 있거나 병합본이 없으면 멈추고 폴더는 안 건드린다."""
    s = make(tmp_path, C.SURVEY, '가', {'Link/20261201_1.link': 's'})
    make(tmp_path, C.VIDEO, '가', {'DB/etc.db': 'v-etc', 'Link/20261201_1.link': 'v'})
    assert C.need_etc_merge(tmp_path, STAMP, ['가'], ['가']) == []
    with pytest.raises(RuntimeError, match='etc_one_side'):
        C.combine(tmp_path, STAMP, ['가'], ['가'], {})
    assert not (s / 'DB/etc.db').exists() and [p.name for p in (s / 'Link').iterdir()] == ['20261201_1.link']
    put(s / 'DB/etc.db', 's-etc')
    with pytest.raises(RuntimeError, match='etc_merge_missing'):
        C.combine(tmp_path, STAMP, ['가'], ['가'], {})
    assert (s / 'DB/etc.db').read_text(encoding='utf-8') == 's-etc'


class FakeDrive:
    def __init__(self, files=None):
        self.files = files or {}  # '/'.join(path) → {name: text}
        self.uploads = []

    def _key(self, names):
        return '/'.join(names)

    def find_path(self, names):
        k = self._key(names)
        return k if any(f == k or f.startswith(k + '/') for f in self.files) else None

    def ensure_path(self, names):
        self.files.setdefault(self._key(names), {})
        return self._key(names)

    def children(self, fid):
        return {n: {'id': f'{fid}/{n}', 'name': n, 'md5': '', 'folder': False} for n in self.files.get(fid, {})}

    def get_text(self, f):
        d, n = f['id'].rsplit('/', 1)
        return self.files[d][n]

    def download(self, f, dest):
        with open(dest, 'w', encoding='utf-8') as out:
            out.write(self.get_text(f))

    def upload(self, parent, name, path):
        with open(path, encoding='utf-8') as f:
            self.files.setdefault(parent, {})[name] = f.read()
        self.uploads.append(name)


class FakeBroker:
    def __init__(self):
        self.posts = []

    def _post(self, body):
        self.posts.append(body)
        return {}


JOB = {'id': 7, 'claim_token': 'tok'}


def test_fetch_merged_etc_waits_then_downloads(tmp_path):
    drive, broker = FakeDrive(), FakeBroker()
    sleeps = []

    def sleep(_):  # 두 번째 확인 때 러너 결과가 생긴다
        sleeps.append(1)
        nonce = broker.posts[0]['nonce']
        d = '/'.join(C.result_dir(7, nonce))
        drive.files[d] = {'가_etc.db': 'merged', '_result.json': json.dumps({'ok': True, 'merged': ['가'], 'missing': []})}
    out = C.fetch_merged_etc(broker, drive, JOB, ['가'], tmp_path / 'm', lambda: None, sleep=sleep)
    assert broker.posts[0]['action'] == 'iwizard_etc_merge' and broker.posts[0]['id'] == 7 and broker.posts[0]['claim_token'] == 'tok'
    assert len(sleeps) == 1 and out['가'].read_text(encoding='utf-8') == 'merged'


def test_fetch_merged_etc_failures(tmp_path):
    for result, err in (({'ok': False, 'error': 'boom'}, 'etc_merge_failed'), ({'ok': True, 'merged': [], 'missing': ['가']}, 'etc_merge_incomplete')):
        drive, broker = FakeDrive(), FakeBroker()

        def sleep(_, drive=drive, broker=broker, result=result):
            drive.files['/'.join(C.result_dir(7, broker.posts[0]['nonce']))] = {'_result.json': json.dumps(result)}
        with pytest.raises(RuntimeError, match=err):
            C.fetch_merged_etc(broker, drive, JOB, ['가'], tmp_path / 'm', lambda: None, sleep=sleep)
    with pytest.raises(RuntimeError, match='etc_merge_timeout'):
        C.fetch_merged_etc(FakeBroker(), FakeDrive(), JOB, ['가'], tmp_path / 'm', lambda: None, wait_s=0, sleep=lambda _: None)


FO = f'{C.SURVEY}/{STAMP}_가(조사DB)'


def cloud_listing(contents, excluded=()):
    """contents = {PC 경로: bytes} → download_list 모양."""
    files = [{'id': p, 'path': p, 'size': len(b), 'md5': hashlib.md5(b).hexdigest()} for p, b in contents.items()]
    return {'files': files, 'excluded': list(excluded), 'access_token': 't'}


def run_checked(tmp_path, listings, cloud, sleeps):
    """listings = 차례로 돌려줄 목록들(마지막 것은 계속). cloud = id → 실제로 내려오는 bytes."""
    calls = []

    def fetch_list():
        calls.append(1)
        return listings[min(len(calls), len(listings)) - 1]
    dl = lambda listing, root, relist, progress: download_day(listing, root, lambda fid, tok: iter([cloud[fid]]), relist, progress)  # noqa: E731
    return C.fetch_checked(fetch_list, [FO], tmp_path, dl, lambda: None, wait_s=10, sleep=sleeps.append), calls


def test_fetch_checked_retries_until_cloud_matches(tmp_path):
    """12-15: 처음엔 b.db가 클라우드에 내용 없음(올리는 중) → 다시 받아 맞으면 통과."""
    a, b = f'{FO}/DB/a.db', f'{FO}/Link/b.link'
    cloud = {a: b'AAAA', b: b'BB'}
    first = cloud_listing({a: cloud[a]}, excluded=[b])
    sleeps = []
    result, calls = run_checked(tmp_path, [first, cloud_listing(cloud)], cloud, sleeps)
    assert len(calls) == 2 and sleeps == [10]
    assert (tmp_path / a).read_bytes() == b'AAAA' and (tmp_path / b).read_bytes() == b'BB'
    assert result['got'] == 1 and result['skipped'] == 1


def test_fetch_checked_removes_stale_and_extra_then_matches(tmp_path):
    """받아 둔 파일이 클라우드와 다르거나(바뀜) 클라우드에 없는 파일이면 지우고 다시 받아 맞춘다."""
    a = f'{FO}/DB/a.db'
    put(tmp_path / a, 'old')
    put(tmp_path / FO / 'Log' / 'gone.gwl', 'x')
    cloud = {a: b'NEW!'}
    sleeps = []
    run_checked(tmp_path, [cloud_listing(cloud)], cloud, sleeps)
    assert (tmp_path / a).read_bytes() == b'NEW!' and not (tmp_path / FO / 'Log' / 'gone.gwl').exists()
    assert sleeps == [10]


def test_fetch_checked_gives_up_after_three_retries(tmp_path):
    a, b = f'{FO}/DB/a.db', f'{FO}/Link/b.link'
    cloud = {a: b'AAAA'}
    sleeps = []
    with pytest.raises(RuntimeError, match=r'download_mismatch\(3번.*b\.link: 클라우드에 내용이 없거나'):
        run_checked(tmp_path, [cloud_listing(cloud, excluded=[b])], cloud, sleeps)
    assert sleeps == [10, 10, 10]  # 처음 + 3번 다시, 사이에만 기다림


def test_fetch_checked_md5_mismatch_and_missing_folder(tmp_path):
    a = f'{FO}/DB/a.db'
    listing = cloud_listing({a: b'AAAA'})
    with pytest.raises(RuntimeError, match='a.db: 받기 실패'):  # 내려온 내용이 목록 md5와 다름
        C.fetch_checked(lambda: listing, [FO], tmp_path,
                        lambda l, r, rl, p: download_day(l, r, lambda fid, tok: iter([b'XXXX']), rl, p),
                        lambda: None, retries=1, sleep=lambda _: None)
    with pytest.raises(RuntimeError, match='클라우드에 파일 없음'):
        C.fetch_checked(lambda: cloud_listing({}), [FO], tmp_path, lambda l, r, rl, p: download_day(l, r, None, rl, p),
                        lambda: None, retries=0)


def test_runner_merge_job(tmp_path):
    drive = FakeDrive({
        f'KSA_조사관리/조사DB/{STAMP}/{STAMP}_가(조사DB)/DB': {'etc.db': 'S'},
        f'KSA_조사관리/영상조사DB/{STAMP}/{STAMP}_가(조사DB)/DB': {'etc.db': 'V'},
        f'KSA_조사관리/조사DB/{STAMP}/{STAMP}_나(조사DB)/DB': {'etc.db': 'S2'},
    })
    calls = []

    def runner(base, imports, out, report, password, echo):
        calls.append((open(base, encoding='utf-8').read(), [open(p, encoding='utf-8').read() for p in imports], password))
        with open(out, 'w', encoding='utf-8') as f:
            f.write('S+V')
    out_id = drive.ensure_path(C.result_dir(7, 'n'))
    r = E.merge_job(drive, '2026-12-01', ['가', '나'], out_id, str(tmp_path), 'pw', runner=runner, echo=lambda *_: None)
    assert r == {'ok': True, 'merged': ['가'], 'missing': ['나']}
    assert calls == [('S', ['V'], 'pw')]  # 기준 = 조사DB, 들여옴 = 영상조사DB
    assert drive.files[out_id]['가_etc.db'] == 'S+V'
