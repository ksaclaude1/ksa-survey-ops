import numpy as np
import pytest

from engine.boundary import assign, load_boundaries
from tests.helpers import make_two_boundaries


def test_load_and_assign(tmp_path):
    shp = make_two_boundaries(tmp_path)
    bs = load_boundaries(shp)
    assert [b.src_file for b in bs] == ['RY_02_000', 'RY_02_001']
    got = assign(np.array([46.05, 46.15, 47.0]), np.array([24.05, 24.05, 24.05]), bs)
    assert got == ['RY_02_000', 'RY_02_001', None]


def test_missing_src_file_field(tmp_path):
    shp = make_two_boundaries(tmp_path, field='NAME')
    with pytest.raises(ValueError, match='SRC_FILE'):
        load_boundaries(shp)


def test_shp_dbf_count_mismatch_raises(tmp_path):
    """I3: DBF 삭제 표시 행 때문에 SHP와 개수가 다르면 SRC_FILE이 밀려 붙는다 → 오류."""
    shp = make_two_boundaries(tmp_path)
    dbf = shp[:-4] + '.dbf'
    with open(dbf, 'rb') as f:
        buf = bytearray(f.read())
    hdr = int.from_bytes(buf[8:10], 'little')
    buf[hdr] = 0x2A  # 첫 레코드 삭제 표시
    with open(dbf, 'wb') as f:
        f.write(buf)
    with pytest.raises(ValueError, match='레코드 수'):
        load_boundaries(shp)
