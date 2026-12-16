from engine.gpsmatch import DRIVEN_BUFFER_M as B, driven_links
from engine.ksa_core.ksa_links import KsaNetwork
from tests.conftest import GPS_ROOT, KSA_DIR, TXT_DIR, real_gps
from tests.helpers import write_gps, write_ksa_net


def _net(tmp_path):
    # 링크 0: (0,0)→(100,0) 직선 100 m → 10 m 조각 10개(가운데 점 5, 15, …, 95 m)
    return KsaNetwork(write_ksa_net(tmp_path / 'ksa', [[(0, 0), (100, 0)]], [100]))


def _gps_along(tmp_path, x0, x1, y=0.0, name='GPS1.txt'):
    return [write_gps(tmp_path / name, [(x0 + k * 0.5, y) for k in range(int((x1 - x0) / 0.5) + 1)])]


def test_driven_link_full_cover(tmp_path):
    assert driven_links(_net(tmp_path), [0], _gps_along(tmp_path, 0, 100)) == {0}


def test_driven_link_half_cover_boundary(tmp_path):
    net = _net(tmp_path)
    # GPS 0~(50−B) m → B m 안 조각 가운데 점 5~45 (5개) = 정확히 50 % → 달림 (55는 B+5 m)
    assert driven_links(net, [0], _gps_along(tmp_path, 0, 50 - B, name='a.txt')) == {0}
    # GPS 0~(40−B) m → 5~35 (4개) = 40 % → 아님
    assert driven_links(net, [0], _gps_along(tmp_path, 0, 40 - B, name='b.txt')) == set()


def test_driven_link_far_gps_not_driven(tmp_path):
    net = _net(tmp_path)
    assert B == 20  # 기본값(보고서 보정표) — 25 m 떨어진 평행 궤적은 아님
    assert driven_links(net, [0], _gps_along(tmp_path, 0, 100, y=25)) == set()
    assert driven_links(net, [0], _gps_along(tmp_path, 0, 100, y=15, name='near.txt')) == {0}
    assert driven_links(net, [0], _gps_along(tmp_path, 0, 100, y=25, name='w.txt'), buffer_m=30) == {0}


def test_no_gps_or_no_candidates(tmp_path):
    net = _net(tmp_path)
    assert driven_links(net, [0], []) == set()
    assert driven_links(net, [], _gps_along(tmp_path, 0, 100)) == set()



def test_oneway_heading_check(tmp_path):
    """일방통행 링크는 GPS 진행 방향이 통행 방향과 45° 안일 때만 — 분리 도로 반대 차로가 잡히지 않게."""
    import numpy as np
    net = _net(tmp_path)  # 링크 0 = 서→동(방위 90°)
    fwd, rev, both = np.array([1], np.int8), np.array([-1], np.int8), np.array([0], np.int8)

    def gps(course, speed=10.0, name='g.txt'):
        return [write_gps(tmp_path / name, [(k * 0.5, 0.0) for k in range(201)], course=course, speed_kn=speed)]
    west = gps(270, name='w.txt')
    assert driven_links(net, [0], west, oneway=fwd) == set()
    assert driven_links(net, [0], west, oneway=rev) == {0}
    assert driven_links(net, [0], west, oneway=both) == {0}
    assert driven_links(net, [0], west) == {0}  # oneway 안 주면 검사 안 함
    assert driven_links(net, [0], gps(90 + 40, name='e.txt'), oneway=fwd) == {0}   # 40° 차이
    assert driven_links(net, [0], gps(90 + 50, name='f.txt'), oneway=fwd) == set()  # 50° 차이
    assert driven_links(net, [0], gps(270, speed=0.3, name='s.txt'), oneway=fwd) == {0}  # 저속 = 방향 모름 → 받음


@real_gps
def test_real_riyadh_rk4_same_day_gps():
    """리야드 RY_02_338_3(10/29 저장) rst 상태 2 RK4 14개 중 그날 GPSLog로 13개, 방향 검사하면 12개(보정 때 실측)."""
    import glob
    import os

    import numpy as np

    from engine.attrs import load_link_attrs, load_link_oneway
    from engine.rst import read_rst
    net = KsaNetwork(KSA_DIR)
    rk, lk = load_link_attrs(os.path.join(KSA_DIR, 'mapdata', 'LINK.dbf'), len(net.links))
    assert int((rk == 4).sum()) == 24511
    r = read_rst(os.path.join(TXT_DIR, 'RY_02_338_3_배준호.txt.rst'))
    cand = np.array(sorted({i for i, s in zip(r.idx.tolist(), r.status.tolist())
                            if s == 2 and rk[i] == 4 and lk[i] not in (4, 5)}))
    gps = glob.glob(os.path.join(GPS_ROOT, '20261029_배준호(조사DB)', '**', 'GPS*.txt'), recursive=True)
    assert len(cand) == 14 and len(driven_links(net, cand, gps)) == 13
    ow = load_link_oneway(os.path.join(KSA_DIR, 'mapdata', 'LINK.dbf'), len(net.links))
    assert len(driven_links(net, cand, gps, oneway=ow)) == 12


def test_sparse_points_use_track_line(tmp_path):
    """100차(사용자 「궤적 선 방식」): 빠른 메인도로처럼 점이 60 m 간격이어도 점을 이은 선 기준이라 달림. 링크와 18 m 떨어진 평행 궤적도.
    200 m 넘게 뛴 두 점은 잇지 않는다(끊김) — 그 사이 링크는 안 달림."""
    net = _net(tmp_path)
    assert driven_links(net, [0], [write_gps(tmp_path / 's.txt', [(-10, 18), (50, 18), (110, 18)])]) == {0}
    assert driven_links(net, [0], [write_gps(tmp_path / 'g.txt', [(-150, 0), (250, 0)])]) == set()
