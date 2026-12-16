import hashlib
import os

import pytest

from uploader.hashing import md5_file
from uploader.job import FileEntry, Job
from uploader.store import clear_job, load_job, save_job


def test_md5_matches_hashlib(tmp_path):
    path = tmp_path / 'a.txt'
    path.write_bytes(b'x' * (1024 * 1024 + 100))  # 1MB 경계를 넘는 크기
    assert md5_file(str(path)) == hashlib.md5(path.read_bytes()).hexdigest()


def test_job_roundtrip():
    job = Job(day='20261031', files=[FileEntry(rel='DB/etc.db', path='C:/x/etc.db', size=10, md5='a' * 32)],
              link_md5='b' * 32, state='pending')
    assert Job.from_dict(job.to_dict()) == job


def test_job_from_dict_ignores_unknown_keys():
    d = {
        'day': '20261031',
        'files': [{'rel': 'DB/etc.db', 'path': 'C:/x', 'size': 1, 'md5': 'a' * 32, 'extra': 1}],
        'link_md5': None,
        'future_field': 'x',
    }
    job = Job.from_dict(d)
    assert job.day == '20261031'
    assert job.files == [FileEntry(rel='DB/etc.db', path='C:/x', size=1, md5='a' * 32)]


def test_save_leaves_no_tmp(tmp_path):
    save_job(Job(day='20261031', files=[], link_md5=None), str(tmp_path))
    assert os.listdir(tmp_path) == ['job.json']


def test_load_broken_json_quarantined(tmp_path):
    (tmp_path / 'job.json').write_text('{broken', encoding='utf-8')

    assert load_job(str(tmp_path)) is None

    assert not os.path.isfile(tmp_path / 'job.json')
    assert os.path.isfile(tmp_path / 'job.json.broken')


def test_load_wrong_shape_quarantined(tmp_path):
    (tmp_path / 'job.json').write_text(
        '{"day": "20261031", "files": ["not-a-dict"], "link_md5": null}', encoding='utf-8')

    assert load_job(str(tmp_path)) is None
    assert not os.path.isfile(tmp_path / 'job.json')
    assert os.path.isfile(tmp_path / 'job.json.broken')

    os.remove(tmp_path / 'job.json.broken')
    (tmp_path / 'job.json').write_text('["not", "a", "job"]', encoding='utf-8')  # 최상위가 dict가 아님

    assert load_job(str(tmp_path)) is None
    assert not os.path.isfile(tmp_path / 'job.json')
    assert os.path.isfile(tmp_path / 'job.json.broken')


def test_clear_removes_staging(tmp_path):
    staging = tmp_path / 'staging' / '20261031'
    staging.mkdir(parents=True)
    (staging / 'f.txt').write_text('x')
    save_job(Job(day='20261031', files=[], link_md5=None), str(tmp_path))

    clear_job(str(tmp_path), '20261031')

    assert not os.path.isfile(tmp_path / 'job.json')
    assert not staging.exists()


def _write_job(state_dir, day='20261031', rel='DB/etc.db', path=None):
    path = path or os.path.join(state_dir, 'staging', day, 'DB', 'etc.db')
    save_job(Job(day=day, files=[FileEntry(rel=rel, path=path, size=1, md5='a' * 32)], link_md5=None), state_dir)


def test_load_valid_staged_job(tmp_path):
    _write_job(str(tmp_path))
    assert load_job(str(tmp_path)).day == '20261031'


@pytest.mark.parametrize('kw', [
    {'day': '2026103'}, {'day': '../../x'}, {'day': '20261031/..'},
    {'path': r'C:\Windows\System32\drivers\etc\hosts'},
    {'rel': 'DB/../../etc.db'}, {'rel': '/DB/etc.db'}, {'rel': r'\DB\etc.db'}, {'rel': r'DB\..\x'},
])
def test_load_tampered_job_quarantined(tmp_path, kw):
    # job.json은 사용자 폴더에 있어 누구든 고칠 수 있다 — 엉뚱한 파일을 올리거나 staging 밖을 지우지 않게
    state_dir = str(tmp_path)
    if 'path' not in kw and 'day' in kw:
        kw = {**kw, 'path': os.path.join(state_dir, 'staging', '20261031', 'DB', 'etc.db')}
    _write_job(state_dir, **kw)

    assert load_job(state_dir) is None
    assert not os.path.isfile(tmp_path / 'job.json')
    assert os.path.isfile(tmp_path / 'job.json.broken')


def test_load_path_in_other_day_staging_quarantined(tmp_path):
    _write_job(str(tmp_path), path=os.path.join(str(tmp_path), 'staging', '20261030', 'etc.db'))
    assert load_job(str(tmp_path)) is None
    assert os.path.isfile(tmp_path / 'job.json.broken')
