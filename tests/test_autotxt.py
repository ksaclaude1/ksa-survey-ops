"""88차: 바운더리 폴리곤 → [SelectedLinkOffsets] 링크 txt (engine/autotxt.py · KsaNetwork.select · ci auto_txts).

골든 = 데스크톱 GPS_TXT_to_SHP 변환기 core/ksa_links.py KsaNetwork.select 를 이 가짜 도로망에 돌린 결과(2026-11-11, 무작위 도로망
600번 대조도 같음 — .superpowers/sdd/b88_golden.py). 진짜 조사 데이터·Drive는 안 읽는다.
"""
import hashlib
import json
import os
import random

import numpy as np
import pytest

import ci.compute as cc
from engine.autotxt import auto_txt, f5, has_txt, largest_ring, outer_rings, txt_name
from engine.compute_city import BoundaryIn
from engine.ksa_core.ksa_links import KsaNetwork, _link_in_polygon, _links_in_polygon, _midpoint
from tests.fakes_ci import FakeDrive

R = 'KSA_조사관리'
LINKS = [  # (꼭짓점들(경도, 위도), ROAD_K, LINK_K, 길이 m, pass 비트) — 데스크톱 test _check_merge 0~7 + 경계 사례
    ([(46.002, 24.002), (46.008, 24.008)], 3, 1, 50, 3),   # 0 안
    ([(45.99, 24.005), (46.02, 24.005)], 3, 1, 50, 1),     # 1 양끝 밖, 가로지름
    ([(46.05, 24.05), (46.06, 24.06)], 3, 1, 50, 3),       # 2 밖
    ([(46.003, 24.003), (46.004, 24.004)], 3, 4, 50, 3),   # 3 램프(LINK_K 4)
    ([(46.003, 24.006), (46.004, 24.006)], 3, 1, 10, 3),   # 4 짧음(< 30 m)
    ([(46.005, 24.002), (46.005, 24.004)], 9, 1, 50, 3),   # 5 ROAD_K 9
    ([(46.006, 24.002), (46.006, 24.004)], 3, 1, 50, 0),   # 6 통행불가(id & 3 == 0)
    ([(46.102, 24.002), (46.108, 24.008)], 3, 1, 50, 3),   # 7 다른 곳
    ([(45.99, 24.005), (46.0, 24.005)], 3, 1, 50, 2),      # 8 밖에서 왼쪽 변에 닿음
    ([(46.0, 23.99), (46.0, 23.995)], 3, 1, 50, 3),        # 9 변 연장선 위(안 겹침)
    ([(46.0, 23.995), (46.0, 24.003)], 3, 1, 50, 3),       # 10 변과 일직선으로 겹침
    ([(45.99, 23.99), (46.0, 24.0)], 3, 1, 50, 3),         # 11 꼭짓점에 닿음
    ([(46.004, 24.004)], 3, 1, 50, 3),                     # 12 점 하나
    ([(46.001, 24.001), (46.001, 24.009), (46.009, 24.009)], 3, 2, 30, 3),  # 13 꺾인 선, 길이 30 = 경계(든다)
    ([(46.003, 24.007), (46.004, 24.007)], 3, 5, 50, 3),   # 14 램프(LINK_K 5)
    ([(46.003, 24.008), (46.004, 24.008)], 6, 1, 29, 3),   # 15 29 m
]
SQ = [(46.0, 24.0), (46.0, 24.01), (46.01, 24.01), (46.01, 24.0), (46.0, 24.0)]
TRI = [(46.0, 24.0), (46.01, 24.0), (46.0, 24.01), (46.0, 24.0)]
# 데스크톱 select 결과 {링크: (위도, 경도) 소수 5자리}
MID = {0: ('24.00500', '46.00500'), 1: ('24.00500', '46.00500'), 3: ('24.00350', '46.00350'), 5: ('24.00300', '46.00500'),
       8: ('24.00500', '45.99500'), 10: ('23.99900', '46.00000'), 11: ('23.99500', '45.99500'), 12: ('24.00400', '46.00400'),
       13: ('24.00900', '46.00100'), 14: ('24.00700', '46.00350')}
GOLDEN = [
    (SQ, {}, [0, 1, 3, 5, 8, 10, 11, 12, 13, 14]),
    (SQ, {'road_types': {3}, 'exclude_ramp': True}, [0, 1, 8, 10, 11, 12, 13]),
    (SQ, {'road_types': {3, 6}, 'exclude_ramp': True}, [0, 1, 8, 10, 11, 12, 13]),  # 15(ROAD_K 6)는 29 m라 빠짐
    (TRI, {}, [0, 1, 3, 5, 8, 10, 11, 12, 13]),  # 14는 빗변 위(경계 — 짝홀 판정에서 밖)
    (TRI, {'road_types': {3}, 'exclude_ramp': True}, [0, 1, 8, 10, 11, 12, 13]),
]


def write_net(d, links) -> str:
    """데스크톱 test _check_merge 와 같은 레코드 배치."""
    os.makedirs(d, exist_ok=True)
    rec, verts, bounds = [], [], []
    for i, (pts, road_k, link_k, length, pss) in enumerate(links):
        a = ((road_k - 1) << 4) | (length << 16)
        rec.append([(i << 2) | pss, 0, 0, a, link_k, len(pts) << 4, len(verts)])
        verts += pts
        xs, ys = [q[0] for q in pts], [q[1] for q in pts]
        bounds.append([min(xs), min(ys), max(xs), max(ys)])
    np.array(rec, '<u4').tofile(os.path.join(d, '_link.dat'))
    np.array(verts, '<f8').reshape(-1, 2).tofile(os.path.join(d, '_vertex.dat'))
    np.array(bounds, '<f4').tofile(os.path.join(d, '_linkBound.dat'))
    return str(d)


@pytest.fixture
def net(tmp_path):
    return KsaNetwork(write_net(tmp_path / 'ksa', LINKS))


@pytest.mark.parametrize('ring,kw,want', GOLDEN)
def test_select_golden_desktop(net, ring, kw, want):
    got = net.select(ring, **kw)
    assert sorted(got) == want
    assert {k: (f'{la:.5f}', f'{lo:.5f}') for k, (la, lo) in got.items()} == {k: MID[k] for k in want}


def test_midpoint_along_length():
    assert _midpoint(np.array([[0.0, 0.0], [0.0, 2.0], [2.0, 2.0]])) == (0.0, 2.0)
    assert _midpoint(np.array([[0.0, 0.0], [4.0, 0.0]])) == (2.0, 0.0)
    assert _midpoint(np.array([[1.0, 1.0]])) == (1.0, 1.0)
    assert _midpoint(np.array([[1.0, 1.0], [1.0, 1.0]])) == (1.0, 1.0)  # 길이 0


def test_vectorized_equals_desktop_scalar(tmp_path):
    """_links_in_polygon(한꺼번에) == 데스크톱 _link_in_polygon(하나씩) — 격자 좌표라 일직선·닿음이 잦다."""
    rnd = random.Random(88)
    for t in range(60):
        g = lambda: 46.0 + rnd.randint(0, 12) * 0.001  # noqa: E731
        h = lambda: 24.0 + rnd.randint(0, 12) * 0.001  # noqa: E731
        links = [([(g(), h()) for _ in range(rnd.randint(1, 4))], 3, 1, 50, 3) for _ in range(30)]
        n = KsaNetwork(write_net(tmp_path / f'r{t}', links))
        poly = [(g(), h()) for _ in range(rnd.randint(3, 7))]
        idx = np.arange(len(links))
        want = [_link_in_polygon(n.link_points(i), poly) for i in idx]
        assert _links_in_polygon(n, idx, poly).tolist() == want, t


def test_f5_matches_web_tofixed():
    # 웹 Math.fround(v).toFixed(5): 정확히 반(1/64 배수)이면 큰 쪽, 음수는 절댓값 기준, -0은 '0.00000'
    assert f5(24.015625) == '24.01563'
    assert f5(-24.015625) == '-24.01563'
    assert f5(45.999) == '45.99900'
    assert f5(-0.0) == '0.00000'
    assert f5(46.63089) == '46.63089'


def test_rings_largest_and_holes():
    big = [[0, 0], [0, 10], [10, 10], [10, 0]]
    hole = [[2, 2], [2, 4], [4, 4], [4, 2]]
    other = [[20, 0], [20, 1], [21, 1], [21, 0]]
    assert largest_ring([hole, big, other]) is big
    same = [[30, 0], [30, 10], [40, 10], [40, 0]]
    assert largest_ring([big, same]) is big  # 넓이가 같으면 앞 것(웹 reduce와 같게)
    assert largest_ring([[[0, 0], [1, 1]]]) is None
    assert outer_rings([big, hole, other]) == [big, other]


def test_auto_txt_text(net):
    text, n = auto_txt(net, 'alley', [SQ[:-1]], [9])  # 골목 = ROAD_K 4~9 − 메인(9) → 3·9 안 듦, 6(15)은 29 m
    assert n == 0
    assert '[SelectedLinkOffsets]' not in text  # 빈 머리줄은 KSA가 '링크 0개'로 연다
    text, n = auto_txt(net, 'main', [SQ[:-1]], [3])  # 메인 = 메인 등급(3), 램프 빼고
    lines = text.split('\r\n')
    assert text.endswith('\r\n') and '\n' not in text.replace('\r\n', '')
    assert lines[:3] == ['# KSA Explorer drive area v2', '[Polygon]', '24.00000 46.00000']
    assert lines[2:8] == ['24.00000 46.00000', '24.01000 46.00000', '24.01000 46.01000', '24.00000 46.01000', '24.00000 46.00000',
                          '[SelectedLinkOffsets]']  # ring을 닫는다
    assert n == 7 and lines[8:-1] == [f'{k} {MID[k][0]} {MID[k][1]}' for k in [0, 1, 8, 10, 11, 12, 13]]
    assert auto_txt(net, 'alley', [], [1]) is None


def test_auto_txt_holes_and_multi_ring(tmp_path):
    links = [([(46.005, 24.005), (46.0051, 24.0051)], 6, 1, 50, 3),  # 0 구멍 안 — 그래도 든다(KSA 영역 = 바깥 ring, 데스크톱도 구멍 ring만 뺌)
             ([(46.001, 24.001), (46.002, 24.001)], 6, 1, 50, 3),    # 1 큰 ring 안(구멍 밖)
             ([(46.101, 24.001), (46.102, 24.001)], 6, 1, 50, 3)]    # 2 작은 둘째 ring 안
    n = KsaNetwork(write_net(tmp_path / 'h', links))
    big = [[46.0, 24.0], [46.0, 24.01], [46.01, 24.01], [46.01, 24.0], [46.0, 24.0]]
    hole = [[46.004, 24.004], [46.004, 24.006], [46.006, 24.006], [46.006, 24.004], [46.004, 24.004]]
    small = [[46.1, 24.0], [46.1, 24.002], [46.103, 24.002], [46.103, 24.0], [46.1, 24.0]]
    text, cnt = auto_txt(n, 'alley', [small, big, hole], [1, 2, 3])
    assert cnt == 3 and text.split('[SelectedLinkOffsets]\r\n')[1].split('\r\n')[:3] == [
        '0 24.00505 46.00505', '1 24.00100 46.00150', '2 24.00100 46.10150']
    assert len(outer_rings([small, big, hole])) == 2
    assert text.split('\r\n')[2] == '24.00000 46.00000'  # [Polygon] = 가장 넓은 ring


def test_cross_language_fixture(net):
    """웹 mapgeo.test.js가 같은 폴리곤으로 이 파일 앞부분을 다시 만들어 본다(화면이 '지금 폴리곤으로 만든 txt'로 알아보는지)."""
    poly = [[45.999, 23.999], [45.999, 24.015625], [46.015625, 24.015625], [46.015625, 23.999]]
    text, n = auto_txt(net, 'main', [poly], [3])
    path = os.path.join(os.path.dirname(__file__), 'fixtures', 'b88_auto.txt')  # web/js/lib/fixtures 밖 — e2e 가져오기가 그 폴더 txt를 다 넣는다
    with open(path, 'rb') as f:
        assert f.read() == text.encode('ascii')
    assert n == 7


def test_names():
    assert txt_name('M-9978-7170-14', 'main') == '9978-7170-14.txt'
    assert txt_name('ZD_002', 'alley') == 'ZD_002.txt'
    assert has_txt('ZD_002', 'alley', ['zd_002.TXT'])
    assert not has_txt('ZD_002', 'alley', ['ZD_0021.txt', 'ZD_002.shp'])
    assert has_txt('M-9978', 'main', ['9978.txt']) and has_txt('M-9978', 'main', ['M-9978.txt'])


# ---- ci auto_txts: txt_auto/에만, 올린 txt는 건너뜀, 바뀐 것만 올림 ----
def _b(bid, kind, rings, link_idx=None):
    return BoundaryIn(bid, kind, rings, 0.0, None, None, None, False, None, link_idx=link_idx)


def test_ci_auto_txts(tmp_path):
    with open(os.path.join(write_net(tmp_path / 'ksa', LINKS), '_link.dat'), 'rb') as f:
        md5 = hashlib.md5(f.read()).hexdigest()
    n = KsaNetwork(str(tmp_path / 'ksa'))
    drive = FakeDrive()
    base = [R, '조사구역_바운더리', 'A시']
    drive.put([*base, 'txt', 'B_UP.txt'], 'user')  # 사람이 올린 txt — 건너뛴다
    drive.put([*base, '메인도로', 'txt', 'keep.txt'], 'x')
    c = {'name': 'A시', 'main_road_k': [3, 9], 'network_md5': md5}
    bs = [_b('B_UP', 'alley', [SQ]), _b('M-1', 'main', [SQ]), _b('B_NONE', 'alley', [SQ]),
          _b('M-LG', 'main', [], link_idx=[0, 1]), _b('B_EMPTY', 'alley', [])]
    work = str(tmp_path / 'w')
    assert cc.auto_txts(drive, c, n, bs, work) == 1
    auto = (*base, '메인도로', 'txt_auto', '1.txt')
    assert set(drive.uploads) == {auto, (*base, 'txt_auto', '_keys.json')}
    assert drive.files[auto].decode().count('\r\n') == 2 + 5 + 1 + 8  # 메인 {3, 9}: 골든 7개 + 링크 5
    keys = json.loads(drive.files[(*base, 'txt_auto', '_keys.json')])
    assert set(keys) == {'M-1', 'B_NONE'} and keys['B_NONE'].endswith(':0')  # 골목 등급(4~8)엔 링크 없음 → 파일 안 만듦
    assert drive.files[(*base, 'txt', 'B_UP.txt')] == b'user'
    drive.uploads.clear()
    assert cc.auto_txts(drive, c, n, bs, work) == 0 and drive.uploads == []  # 그대로면 다시 안 고르고 안 올림
    bs[1] = _b('M-1', 'main', [TRI])  # 폴리곤이 바뀜 → 다시
    assert cc.auto_txts(drive, c, n, bs, work) == 1
    assert drive.files[auto].decode().split('\r\n')[2:6] == ['24.00000 46.00000', '24.00000 46.01000', '24.01000 46.00000', '24.00000 46.00000']
    drive.uploads.clear()
    # 메인 등급이 7로 바뀜 → M-1은 링크 0개(예전 파일은 폴리곤만으로 덮음), B_NONE은 골목 등급에 9가 들어 링크 5가 생김
    assert cc.auto_txts(drive, {**c, 'main_road_k': [7]}, n, bs, work) == 2
    assert '[SelectedLinkOffsets]' not in drive.files[auto].decode()
    assert drive.files[(*base, 'txt_auto', 'B_NONE.txt')].decode().endswith('[SelectedLinkOffsets]\r\n5 24.00300 46.00500\r\n')
