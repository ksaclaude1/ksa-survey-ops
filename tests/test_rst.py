import glob
import os

import numpy as np
import pytest

from engine.ksa_core.ksa_links import KsaNetwork
from engine.rst import RstLinks, check_indices, link_lengths_m, read_rst
from tests.conftest import CSV_DIR, KSA_DIR, TXT_DIR, real_data

REC = [('idx', '<u4'), ('p1', '<u4'), ('lon', '<f8'), ('lat', '<f8'), ('st', '<u4'), ('p2', '<u4')]


def test_read_rst_synthetic(tmp_path):
    rec = np.zeros(2, dtype=REC)
    rec['idx'] = [413145, 7]
    rec['lon'] = [46.63, 46.7]
    rec['lat'] = [24.79, 24.8]
    rec['st'] = [2, 0]
    p = tmp_path / '20260828_배준호.txt.rst'
    rec.tofile(p)
    r = read_rst(str(p))
    assert r.idx.tolist() == [413145, 7] and r.status.tolist() == [2, 0]
    assert r.lon[0] == 46.63 and r.lat[1] == 24.8


def test_read_rst_bad_size(tmp_path):
    p = tmp_path / 'x.rst'
    p.write_bytes(b'\0' * 33)
    with pytest.raises(ValueError, match='x.rst'):
        read_rst(str(p))


def test_index_out_of_range_raises():
    r = RstLinks(idx=np.array([5, 10], dtype='<u4'), status=np.array([2, 2], dtype='<u4'),
                 lon=np.zeros(2), lat=np.zeros(2), path='a.rst')
    check_indices(r, 11)
    with pytest.raises(ValueError, match='a.rst'):
        check_indices(r, 10)


@real_data
def test_total_length_matches_ksa_csv():
    """rst 전체 링크 길이 합 == KSA csv Target_Distance (PRD §5-2 ① 검증, 2026-11-01 20/20 일치)."""
    net = KsaNetwork(KSA_DIR)
    L = link_lengths_m(net)
    checked = 0
    for rst_path in glob.glob(os.path.join(TXT_DIR, '*.txt.rst')):
        base = os.path.basename(rst_path)[:-len('.txt.rst')]
        csvs = sorted(glob.glob(os.path.join(CSV_DIR, glob.escape(base) + '.*.csv')))
        if not csvs:
            continue
        # 이름 칸에 따옴표 없는 쉼표가 있을 수 있어 뒤에서 센다 (…, Target_Distance, Link_Driven ×2, Distance, Time, Polygon)
        with open(csvs[-1], encoding='cp949', errors='replace') as f:
            target_km = float(f.read().splitlines()[1].split(',')[-6])
        r = read_rst(rst_path)
        assert round(L[r.idx].sum() / 1000, 3) == target_km, base
        checked += 1
    assert checked >= 20
