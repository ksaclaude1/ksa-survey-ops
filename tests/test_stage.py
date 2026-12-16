import os

from uploader.collect import Item
from uploader.hashing import md5_file
from uploader.stage import stage


def test_stage_snapshot_independent_of_source(tmp_path):
    src = tmp_path / 'src' / 'DB' / 'etc.db'
    src.parent.mkdir(parents=True)
    src.write_bytes(b'v1')
    state_dir = str(tmp_path / 'state')

    job = stage('20261031', [Item(src=str(src), rel='DB/etc.db')], None, state_dir)

    src.write_bytes(b'v2-changed-after-staging')  # ROMIO가 계속 쓰는 중이라고 가정

    entry = job.files[0]
    assert entry.path == os.path.join(state_dir, 'staging', '20261031', 'DB', 'etc.db')
    with open(entry.path, 'rb') as f:
        assert f.read() == b'v1'
    assert entry.size == 2
    assert entry.md5 == md5_file(entry.path)  # 사본 기준, 소스가 그 후 바뀌어도 영향 없음


def test_stage_link_md5_without_copy(tmp_path):
    link = tmp_path / '_link.dat'
    link.write_bytes(b'link-content')
    state_dir = str(tmp_path / 'state')

    job = stage('20261031', [], str(link), state_dir)

    assert job.link_md5 == md5_file(str(link))
    staging_dir = os.path.join(state_dir, 'staging', '20261031')
    assert os.path.isdir(staging_dir)
    assert not os.path.exists(os.path.join(staging_dir, '_link.dat'))


def test_stage_no_link_dat_gives_none(tmp_path):
    job = stage('20261031', [], None, str(tmp_path / 'state'))
    assert job.link_md5 is None
