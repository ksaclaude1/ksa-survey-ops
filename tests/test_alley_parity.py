"""47차 골목길 배정 — 공유 골든(tests/fixtures/alley_parity.json, web/js/lib/linkmatch.test.js도 같은 파일)과 자르기 경계."""
import json
import os

import numpy as np
import pytest

from engine.compute_city import ALLEY_INSIDE_RATIO, SURVEY_ROAD_K, BoundaryIn, _Edges, _inside_lengths, _link_geom, assign_links, geo_len
from engine.ksa_core.ksa_links import KsaNetwork
from tests.helpers import write_ksa_net

FIX = os.path.join(os.path.dirname(__file__), 'fixtures', 'alley_parity.json')
with open(FIX, encoding='utf-8') as fh:
    G = json.load(fh)


def _net(tmp_path, lines, lengths=None):
    return KsaNetwork(write_ksa_net(tmp_path / 'ksa', lines, lengths or [100] * len(lines), degrees=True))


def _bnd(bid, rings, kind='alley'):
    return BoundaryIn(bid, kind, rings, 0.0, None, None, None, False, None)


@pytest.mark.parametrize('sc', G['scenarios'], ids=lambda s: 'main_' + ''.join(map(str, s['main_road_k'])))
def test_golden_same_as_js(tmp_path, sc):
    lines = [[(float(x), float(y)) for x, y in l['pts']] for l in G['links']]  # "NaN" → nan
    L = np.array([l['len'] for l in G['links']], dtype=np.float64)
    net = KsaNetwork(write_ksa_net(tmp_path / 'ksa', lines, [l['len'] for l in G['links']], degrees=True))
    road_k = np.array([l['road_k'] for l in G['links']], dtype=np.int16)
    link_k = np.array([l['link_k'] for l in G['links']], dtype=np.int16)
    got = assign_links(net, road_k, link_k, [_bnd(p['bid'], p['rings']) for p in G['polygons']], set(sc['main_road_k']), link_len=L)
    assert {bid: v.tolist() for bid, v in got.items()} == sc['expected']


def test_constants():
    assert SURVEY_ROAD_K == frozenset({4, 5, 6, 7, 8, 9})
    assert ALLEY_INSIDE_RATIO == 2 / 3


def test_inside_lengths_edges(tmp_path):
    sq = [np.array([(0.0, 0.0), (0.0, 1.0), (1.0, 1.0), (1.0, 0.0), (0.0, 0.0)])]
    net = _net(tmp_path, [
        [(0.2, 0.5), (0.8, 0.5)],              # 0 전부 안
        [(-1.0, 0.5), (2.0, 0.5)],             # 1 점 둘 다 밖, 가운데 1/3 안
        [(0.5, 0.5)],                          # 2 점 하나(안) → (1, 1)
        [(3.0, 3.0), (3.0, 3.0)],              # 3 같은 점 둘(밖) → (0, 0)
        [(0.5, -1.0), (0.5, 0.5), (2.0, 0.5)],  # 4 선분 두 개: 0.5 + 0.5 안 / 1.5 + 1.5
    ])
    inside, total = _inside_lengths(net, np.arange(5), _Edges(sq), _link_geom(net))
    d = geo_len(0.0, 0.5, 1.0, 0.5)  # 56차: m(haversine) — 적도 근처 경도 1° ≈ 111.2 km
    assert d == pytest.approx(111190.85, rel=1e-6)
    assert total == pytest.approx([0.6 * d, 3.0 * d, 1.0, 0.0, 1.5 * geo_len(0.5, -1.0, 0.5, 0.0) + 1.5 * d], rel=1e-3)
    assert inside == pytest.approx([0.6 * d, 1.0 * d, 1.0, 0.0, 0.5 * geo_len(0.5, -1.0, 0.5, 0.0) + 0.5 * d], rel=1e-3)


def test_main_keeps_endpoint_rule(tmp_path):
    """메인 바운더리는 예전 그대로 처음·끝 점 둘 다 안 — 길이 대부분이 밖이어도(U자) 포함."""
    u = [[(0.0, 0.0), (0.0, 1.0), (0.1, 1.0), (0.1, 0.1), (0.9, 0.1), (0.9, 1.0), (1.0, 1.0), (1.0, 0.0), (0.0, 0.0)]]
    net = _net(tmp_path, [[(0.05, 0.5), (0.95, 0.5)]])
    rk, lk = np.array([1], dtype=np.int16), np.array([1], dtype=np.int16)
    assert assign_links(net, rk, lk, [_bnd('M', u, 'main')], {1})['M'].tolist() == [0]
    assert assign_links(net, np.array([6], dtype=np.int16), lk, [_bnd('A', u)], {1})['A'].tolist() == []


def _compute(net, road_k, link_k, bs, link_len, **kw):
    from engine.compute_city import compute_city
    n = len(road_k)
    return compute_city(net, road_k, link_k, bs, {1, 2, 3}, 'rst', {}, {}, {}, '2026-11-08',
                        oneway=np.zeros(n, dtype=np.int8), link_len=np.asarray(link_len, dtype=np.float64), **kw)


def _len_m(pts):
    return round(sum(float(geo_len(a[0], a[1], b[0], b[1])) for a, b in zip(pts, pts[1:])))


def test_shape_vs_link_len_trust_and_stop(tmp_path):
    """I5: 모양 길이가 LINK_LEN과 max(5 m, 5 %)보다 다른 링크가 1 %를 넘으면 계산을 멈추고, 1 % 이하면 경고만(그 링크는 끝점 규칙)."""
    lines = [[(46.7 + i * 1e-4, 24.7), (46.7 + i * 1e-4, 24.7009)] for i in range(200)]  # 약 100 m
    good = [_len_m(p) for p in lines]
    rk, lk = np.full(200, 6, dtype=np.int16), np.ones(200, dtype=np.int16)
    assert _compute(_net(tmp_path / 'a', lines, good), rk, lk, [], good).warnings == []
    two = list(good)
    two[0] = two[1] = 500  # 2/200 = 1 % → 경고만
    assert _compute(_net(tmp_path / 'b', lines, two), rk, lk, [], two).warnings == [
        '모양 점이 LINK 길이와 맞지 않아 끝점 규칙으로 판정한 링크 2개']
    three = list(two)
    three[2] = 500  # 3/200 > 1 % → 멈춤
    with pytest.raises(ValueError, match='도로망 모양 점이 LINK 길이와 맞지 않습니다 — 도로망 파일 확인 필요'):
        _compute(_net(tmp_path / 'c', lines, three), rk, lk, [], three)
    near = list(good)
    near[0] += 5  # 5 m(<5 %)까지는 믿는다
    assert _compute(_net(tmp_path / 'd', lines, near), rk, lk, [], near).warnings == []


def test_links_without_shape_warned(tmp_path):
    lines = [[(46.7, 24.7), (46.71, 24.7)], [(46.7, 24.71), (46.71, 24.71)]]
    ln = [_len_m(p) for p in lines]
    net = _net(tmp_path, lines, ln)
    net.links[1, 5] = 0  # 점 0개
    rk, lk = np.array([6, 6], dtype=np.int16), np.ones(2, dtype=np.int16)
    assert _compute(net, rk, lk, [], ln).warnings == ['모양 점(_vertex.dat)이 없거나 이상한 조사 대상 링크 1개 — 배정에서 빠짐']


def test_first_run_new_rule_marks_migrate_no_daily_spike(tmp_path):
    """리뷰 I4: 새 규칙 첫 실행 — 예전 끝점 규칙엔 없던(처음 점이 밖), 새 규칙으로 얻은 이미 rst 2 링크는 'migrate'(이름 없음):
    done_m엔 들고 그날 실적(alley_m)엔 안 든다. 다음 실행(migrate 아님)에 새로 2가 된 같은 모양 링크는 보통대로 그 사람 몫."""
    from engine.compute_city import compute_city
    from engine.rst import RstLinks
    from tests.helpers import m2deg
    lines_m = [[(10, 10), (110, 10)],     # 0 안
               [(-40, 50), (110, 50)],    # 1 처음 점 밖, 길이 0.73 안 — v1엔 없음, v2엔 있음
               [(-40, 100), (110, 100)]]  # 2 같은 모양(2일째에 2)
    lens = [100, 150, 150]
    net = KsaNetwork(write_ksa_net(tmp_path / 'ksa', lines_m, lens))
    sq = [[m2deg(x, y) for x, y in [(0, 0), (0, 300), (300, 300), (300, 0), (0, 0)]]]
    rk, lk, L = np.full(3, 6, dtype=np.int16), np.ones(3, dtype=np.int16), np.array(lens, dtype=np.float64)

    def rst(**st):
        idx = [int(k[1:]) for k in st]
        pts = [m2deg(*lines_m[i][0]) for i in idx]
        return [RstLinks(np.array(idx, dtype='<u4'), np.array(list(st.values()), dtype='<u4'),
                         np.array([p[0] for p in pts]), np.array([p[1] for p in pts]), 'A.txt.rst')]

    def run(day, st, before, migrate):
        return compute_city(net, rk, lk, [_bnd('A', sq)], {1, 2, 3}, 'rst', {'S': rst(**st)}, {'S': []}, before, day,
                            oneway=np.zeros(3, dtype=np.int8), link_len=L, counted_prior=dict(before) and {k: 'rst' for k in before},
                            migrate=migrate)

    r1 = run('2026-11-09', {'l0': 2, 'l1': 2}, {}, True)
    assert {(c['link_idx'], c['name'], c['reason']) for c in r1.counted} == {(0, 'S', 'rst'), (1, None, 'migrate')}
    assert r1.daily_done['S']['alley_m'] == 100.0          # 튀지 않음(링크 1의 150 m는 빠짐)
    assert next(r['done_m'] for r in r1.rows if r['bid'] == 'A') == 250.0  # 완료 연장엔 듦
    assert any('새로 배정된, 이미 끝난(rst 2) 링크 1개' in w for w in r1.warnings)
    # 재리뷰 N1: 같은 날 다시 계산(그날 센 행은 compute_targets counted에 안 옴 — first_day <> day) — 러너는 첫 날까지 migrate를 켠다
    r1b = run('2026-11-09', {'l0': 2, 'l1': 2}, {}, True)
    assert (r1b.counted, r1b.daily_done, r1b.rows) == (r1.counted, r1.daily_done, r1.rows)

    before = {('alley', 0): 'A', ('alley', 1): 'A'}
    r2 = run('2026-11-10', {'l0': 2, 'l1': 2, 'l2': 2}, before, False)
    assert {(c['link_idx'], c['name'], c['reason']) for c in r2.counted} == {(2, 'S', 'rst')}
    assert r2.daily_done['S']['alley_m'] == 150.0
    assert not any('새로 배정된' in w for w in r2.warnings)


def test_first_run_link_k_rule_v3_marks_migrate_no_daily_spike(tmp_path):
    """51차 보정 3: LINK_K를 이제 기준으로 안 본다(rule v3). 첫 실행(migrate_v3)에 LINK_K 4·5라 예전(v2)엔 없던 링크를 새로 얻었는데
    이미 rst 2면 'migrate' — done_m엔 들고 누구의 그날 실적도 아님(골목·메인 둘 다). migrate_v3 없이는 보통대로 그 사람 몫."""
    from engine.compute_city import compute_city
    from engine.rst import RstLinks
    from tests.helpers import m2deg
    lines_m = [[(10, 10), (110, 10)],     # 0 골목 RK6, LINK_K 1
               [(10, 50), (110, 50)],     # 1 골목 RK6, LINK_K 5 — v2엔 없음, v3엔 있음
               [(10, 100), (110, 100)]]   # 2 메인 RK2, LINK_K 4 — 마찬가지
    lens = [100, 100, 100]  # 모양 길이 = LINK_LEN
    net = KsaNetwork(write_ksa_net(tmp_path / 'ksa', lines_m, lens))
    sq = [[m2deg(x, y) for x, y in [(0, 0), (0, 300), (300, 300), (300, 0), (0, 0)]]]
    rk = np.array([6, 6, 2], dtype=np.int16)
    lk = np.array([1, 5, 4], dtype=np.int16)
    L = np.array(lens, dtype=np.float64)
    idx = [0, 1, 2]
    pts = [m2deg(*lines_m[i][0]) for i in idx]
    rst = [RstLinks(np.array(idx, dtype='<u4'), np.array([2, 2, 2], dtype='<u4'),
                    np.array([p[0] for p in pts]), np.array([p[1] for p in pts]), fn)
           for fn in ('A.txt.rst', 'M-1.txt.rst')]  # 115차: 바운더리 이름 rst만 센다

    def run(migrate_v3):
        return compute_city(net, rk, lk, [_bnd('A', sq), _bnd('M-1', sq, 'main')], {1, 2, 3}, 'rst', {'S': rst}, {'S': []}, {},
                            '2026-11-09', oneway=np.zeros(3, dtype=np.int8), link_len=L, migrate_v3=migrate_v3)

    r = run(True)
    assert {(c['kind'], c['link_idx'], c['name'], c['reason']) for c in r.counted} == {
        ('alley', 0, 'S', 'rst'), ('alley', 1, None, 'migrate'), ('main', 2, None, 'migrate')}
    assert (r.daily_done['S']['alley_m'], r.daily_done['S']['main_m']) == (100.0, 0.0)  # 튀지 않음
    assert {row['bid']: row['done_m'] for row in r.rows} == {'A': 200.0, 'M-1': 100.0}  # 완료 연장엔 듦
    assert any('새로 배정된, 이미 끝난(rst 2) 링크 2개' in w for w in r.warnings)
    plain = run(False)
    assert {(c['link_idx'], c['name'], c['reason']) for c in plain.counted} == {(0, 'S', 'rst'), (1, 'S', 'rst'), (2, 'S', 'rst')}
