import glob
import os

import pytest

from engine.boundary import Boundary, load_boundaries
from engine.daily import daily_distance_m
from engine.ksa_core.shp_lib import Pt
from tests.conftest import GPS_SAMPLE_DIR, real_data
from tests.helpers import m2deg, make_two_boundaries, write_gps


@pytest.fixture
def bs(tmp_path):
    return load_boundaries(make_two_boundaries(tmp_path))


def test_empty_and_outside_gps_is_zero(tmp_path, bs):
    empty = tmp_path / 'GPS1.txt'
    empty.write_text('')
    broken = tmp_path / 'GPS2.txt'
    broken.write_text('$GPRMC,garbage*00\n')
    assert daily_distance_m([str(empty), str(broken)], bs) == 0.0
    assert daily_distance_m([str(empty)], []) == 0.0


def test_buffer_30m_counts_points_just_outside(tmp_path):
    """163차: 가장자리에서 30 m 안 밖 점(GPS 튐)은 안으로, 그보다 먼 점은 밖으로."""
    (x0, y0), (x1, y1) = m2deg(0, 0), m2deg(1000, 1000)
    sq = [Boundary('A', [[Pt(x0, y0), Pt(x0, y1), Pt(x1, y1), Pt(x1, y0), Pt(x0, y0)]], (x0, y0, x1, y1))]
    near = write_gps(tmp_path / 'GPS1.txt', [(k, -20) for k in range(0, 501)])  # 아래 변에서 20 m 밖, 500 m
    far = write_gps(tmp_path / 'GPS2.txt', [(k, -50) for k in range(0, 501)])  # 50 m 밖
    assert daily_distance_m([near], sq) == pytest.approx(500, abs=5)
    assert daily_distance_m([near], sq, buffer_m=0) == 0.0
    assert daily_distance_m([far], sq) == 0.0


@real_data
def test_real_gps_inside_whole_world_is_positive():
    files = sorted(glob.glob(os.path.join(GPS_SAMPLE_DIR, 'GPS*.txt')))
    world = [Boundary('ALL', [[Pt(-180, -90), Pt(180, -90), Pt(180, 90), Pt(-180, 90), Pt(-180, -90)]],
                      (-180, -90, 180, 90))]
    m = daily_distance_m(files, world)
    print(f'0915 실측 {m / 1000:.1f} km')
    assert 1_000 < m < 400_000
