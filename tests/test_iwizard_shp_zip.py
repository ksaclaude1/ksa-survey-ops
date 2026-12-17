"""12-17 사용자 「shp 올릴 때 20261217_survey_Data.zip 이 포맷으로 업로드」: 실행기 publish = zip 하나로 올리고 확인 뒤 임시 폴더 지움."""
import hashlib
import zipfile

import pytest

from ci.iwizard_shp import publish, zip_name


class FakeDrive:
    def __init__(self, broken=False):
        self.files, self.paths, self.broken = {}, [], broken

    def ensure_path(self, names):
        self.paths.append(list(names))
        return '/'.join(names)

    def children(self, remote):
        return {n: {'md5': 'x' if self.broken else hashlib.md5(b).hexdigest()} for (r, n), b in self.files.items() if r == remote}

    def upload(self, remote, name, path):
        with open(path, 'rb') as f:
            self.files[(remote, name)] = f.read()


def _extract(tmp_path):
    folder = tmp_path / 'KSA_iWizard' / '20261217' / '32'
    (folder / '현장조사').mkdir(parents=True)
    for ext in ('shp', 'shx', 'dbf', 'prj'):
        (folder / '현장조사' / f'link.{ext}').write_bytes(ext.encode())
    return folder


def test_publish_zip(tmp_path):
    folder = _extract(tmp_path)
    drive = FakeDrive()
    publish(drive, folder, ['KSA_조사관리', '조사DB', 'shp', '20261217'])
    assert zip_name('20261217') == '20261217_survey_Data.zip'
    remote = 'KSA_조사관리/조사DB/shp/20261217'
    assert list(drive.files) == [(remote, '20261217_survey_Data.zip')]
    out = tmp_path / 'got.zip'
    out.write_bytes(drive.files[(remote, '20261217_survey_Data.zip')])
    with zipfile.ZipFile(out) as zf:
        assert sorted(zf.namelist()) == [f'현장조사/link.{e}' for e in ('dbf', 'prj', 'shp', 'shx')]
        assert zf.read('현장조사/link.shp') == b'shp'
    assert not folder.exists() and not (folder.parent / '20261217_survey_Data.zip').exists()


def test_publish_keeps_temp_when_drive_check_fails(tmp_path):
    folder = _extract(tmp_path)
    with pytest.raises(RuntimeError):
        publish(FakeDrive(broken=True), folder, ['KSA_조사관리', '조사DB', 'shp', '20261217'])
    assert folder.exists()


def test_publish_needs_shp_pairs(tmp_path):
    folder = _extract(tmp_path)
    (folder / '현장조사' / 'link.dbf').unlink()
    with pytest.raises(ValueError):
        publish(FakeDrive(), folder, ['x', '20261217'])
