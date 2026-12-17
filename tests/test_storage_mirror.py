"""12-17 Drive → 저장소 이전 1단계(ci/storage_mirror.py): 새 것·바뀐 것만 복사, 같은 것은 건너뜀, Drive에서 지워진 것은 지움,
한 차례 상한, 실패는 다음 차례·관리자 알림, 목록을 못 읽으면 아무것도 안 지움."""
import os

import pytest

from ci import storage_mirror as sm


class FakeSupa:
    def __init__(self, state=None):
        self.state = {r['path']: r for r in (state or [])}
        self.reports = []

    def rpc(self, name, params):
        if name == 'storage_mirror_state':
            return list(self.state.values())
        if name == 'storage_mirror_put':
            for r in params['p_rows']:
                self.state[r['path']] = r
            return len(params['p_rows'])
        if name == 'storage_mirror_drop':
            for p in params['p_paths']:
                self.state.pop(p, None)
            return len(params['p_paths'])
        if name == 'app_error_report':
            self.reports.append(params)
            return 1
        raise AssertionError(name)


class FakeStore:
    def __init__(self, fail=()):
        self.objects, self.deleted, self.fail = {}, [], set(fail)

    def upload(self, key, path):
        if key in self.fail:
            raise sm.StoreError('storage 413 too big', 413)
        with open(path, 'rb') as f:
            self.objects[key] = f.read()

    def size(self, key):
        return len(self.objects[key])

    def delete(self, keys):
        self.deleted += keys


def files(**kw):
    return {f'KSA_조사관리/{p}': {'id': f'id-{p}', 'md5': md5, 'size': len(md5), 'name': p.split('/')[-1]} for p, md5 in kw.items()}


def download(f, dest):
    with open(dest, 'wb') as out:
        out.write(f['md5'].encode())  # 크기 = len(md5)


def test_key_is_ascii_and_stable():
    k = sm.key_for('KSA_조사관리/조사DB/20261216/20261216_배준호(조사DB)/DB/etc.db')
    assert k == sm.key_for('KSA_조사관리/조사DB/20261216/20261216_배준호(조사DB)/DB/etc.db')
    assert k.isascii() and k.startswith('f/') and k.endswith('.db')
    assert sm.key_for('KSA_조사관리/a/파일').startswith('f/') and '.' not in sm.key_for('KSA_조사관리/a/파일')


def test_copies_new_and_changed_skips_same_removes_gone(tmp_path):
    drive = files(**{'조사DB/20261216/a.db': 'aaaa', '조사DB/20261215/b.db': 'bbbb', 'ETC/c.db': 'cccc'})
    same = {'path': 'KSA_조사관리/ETC/c.db', 'md5': 'cccc', 'key': sm.key_for('KSA_조사관리/ETC/c.db'), 'size': 4}
    changed = {'path': 'KSA_조사관리/조사DB/20261215/b.db', 'md5': 'old', 'key': sm.key_for('KSA_조사관리/조사DB/20261215/b.db'), 'size': 3}
    gone = {'path': 'KSA_조사관리/조사DB/20261201/old.db', 'md5': 'zz', 'key': 'f/old', 'size': 2}
    supa, store = FakeSupa([same, changed, gone]), FakeStore()
    out = sm.run(lambda: drive, download, store, supa, str(tmp_path))
    assert out == {'drive_files': 3, 'copied': 2, 'bytes': 8, 'failed': 0, 'removed': 1, 'left': 0}
    assert set(supa.state) == set(drive)
    assert supa.state['KSA_조사관리/조사DB/20261215/b.db']['md5'] == 'bbbb'
    assert store.deleted == ['f/old'] and supa.reports == []
    assert os.listdir(tmp_path) == []  # 받은 임시 파일을 남기지 않는다


def test_budget_recent_first_and_failures_report(tmp_path):
    drive = files(**{'조사DB/20261214/x.db': 'xxxx', '조사DB/20261215/y.db': 'yyyy', '조사DB/20261216/z.db': 'zzzz'})
    supa = FakeSupa()
    out = sm.run(lambda: drive, download, FakeStore(), supa, str(tmp_path), max_bytes=5)
    assert out['copied'] == 1 and out['left'] == 2
    assert list(supa.state) == ['KSA_조사관리/조사DB/20261216/z.db']  # 최근 날짜부터

    big = sm.key_for('KSA_조사관리/조사DB/20261215/y.db')
    out = sm.run(lambda: drive, download, FakeStore(fail={big}), supa, str(tmp_path))
    assert out['failed'] == 1 and out['copied'] == 1
    assert len(supa.reports) == 1 and '크기 상한' in supa.reports[0]['p_message']


def test_listing_failure_deletes_nothing(tmp_path):
    supa, store = FakeSupa([{'path': 'KSA_조사관리/a', 'md5': 'm', 'key': 'f/a', 'size': 1}]), FakeStore()

    def broken():
        raise RuntimeError('drive 503')
    with pytest.raises(RuntimeError):
        sm.run(broken, download, store, supa, str(tmp_path))
    assert store.deleted == [] and 'KSA_조사관리/a' in supa.state


def test_drive_listing_walks_tree_first_name_wins_skips_docs():
    tree = {
        'root': [{'id': 'R', 'name': 'KSA_조사관리', 'mimeType': sm.FOLDER_MIME}],
        'R': [{'id': 'D', 'name': '조사DB', 'mimeType': sm.FOLDER_MIME}, {'id': 'G', 'name': '문서', 'mimeType': 'application/vnd.google-apps.document'}],
        'D': [{'id': 'f1', 'name': 'a.db', 'md5Checksum': 'm1', 'size': '10'}, {'id': 'f2', 'name': 'a.db', 'md5Checksum': 'm2', 'size': '20'}],
    }

    class G:
        def json(self, method, url):
            fid = url.split('%27')[1]
            return {'files': tree.get(fid, [])}
    assert sm.drive_listing(G()) == {'KSA_조사관리/조사DB/a.db': {'id': 'f1', 'md5': 'm1', 'size': 10, 'name': 'a.db'}}
