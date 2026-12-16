"""63차 메인 링크 묶음 — 링크 SHP 속성으로 나눈 메인 바운더리는 폴리곤 없이 링크 목록(link_idx)만으로 배정한다.
공유 골든 tests/fixtures/main_link_parity.json(web/js/lib/linkmatch.test.js assignMainLists도 같은 파일)."""
import json
import os

import numpy as np

from engine.compute_city import BoundaryIn, assign_links, compute_city
from engine.ksa_core.ksa_links import KsaNetwork
from tests.helpers import write_ksa_net
from tests.test_compute_city import DAY, LEN, LINK_K, LINKS, NO_DIR, ROAD_K, _b, _gps_on, _row, _rst, net  # noqa: F401

FIX = os.path.join(os.path.dirname(__file__), 'fixtures', 'main_link_parity.json')
with open(FIX, encoding='utf-8') as fh:
    G = json.load(fh)


def _lb(bid, links, **kw):
    """폴리곤 없는 링크 묶음 메인 바운더리."""
    d = dict(status_auto=None, start_auto=None, end_auto=None, manual_done=False, manual_day=None)
    d.update(kw)
    return BoundaryIn(bid, 'main', [], 0.0, link_idx=links, **d)


def test_golden_same_as_js(tmp_path):
    n = G['n']
    lines = [[(46.7 + i * 1e-3, 24.7), (46.7 + i * 1e-3, 24.701)] for i in range(n)]
    net = KsaNetwork(write_ksa_net(tmp_path / 'ksa', lines, [100] * n, degrees=True))
    rk = np.full(n, 1, dtype=np.int16)
    got = assign_links(net, rk, np.ones(n, dtype=np.int16), [_lb(b['bid'], b['link_idx']) for b in G['boundaries']], {1})
    assert {bid: v.tolist() for bid, v in got.items()} == G['expected']


def test_list_ignores_geometry_and_grade(net):  # noqa: F811
    """목록 그대로 — 폴리곤 없음, 메인 등급(main_road_k) 밖 링크(0: RK6)도 목록에 있으면 든다(63차 A2: 파일이 메인도로를 정한다)."""
    a = assign_links(net, ROAD_K, LINK_K, [_lb('M-R1', [7, 0]), _b('M-1', 'main')], {3})
    assert a['M-1'].tolist() == [4, 7]       # 폴리곤 메인(bid 순 앞)이 먼저 가져감
    assert a['M-R1'].tolist() == [0]         # 7은 이미 M-1 것
    assert assign_links(net, ROAD_K, LINK_K, [_lb('M-R1', [7, 4])], {3})['M-R1'].tolist() == [4, 7]


def test_polygonless_counts_and_completes(net):  # noqa: F811
    r = compute_city(net, ROAD_K, LINK_K, [_lb('M-R1', [4, 7])], {3}, 'rst', {'배준호': _rst('M-R1.txt.rst', l4=2, l7=2)}, {'배준호': []},
                     {}, DAY, oneway=NO_DIR, link_len=LEN)
    row = _row(r, 'M-R1')
    assert (row['status'], row['done_m'], row['done_rk4_m']) == ('완료', 200.0, 0.0)
    assert {(c['kind'], c['link_idx'], c['reason']) for c in r.counted} == {('main', 4, 'rst'), ('main', 7, 'rst')}
    assert r.daily_done['배준호']['main_m'] == 200.0
    assert r.rk4_total['M-R1'] == 0.0
    half = compute_city(net, ROAD_K, LINK_K, [_lb('M-R1', [4, 7])], {3}, 'rst', {'배준호': _rst('M-R1.txt.rst', l4=2, l7=0)}, {'배준호': []},
                        {}, DAY, oneway=NO_DIR, link_len=LEN)
    assert _row(half, 'M-R1')['status'] == '진행중'


def test_polygonless_daily_km_uses_member_link_box(net, tmp_path):  # noqa: F811
    """폴리곤이 없으니 일일거리는 목록 링크 범위(bbox) 안 GPS 궤적으로 — 0이 되지 않게."""
    gps = _gps_on(tmp_path, 4)
    r = compute_city(net, ROAD_K, LINK_K, [_lb('M-R1', [4])], {3}, 'rst', {'배준호': _rst('M-R1.txt.rst', l4=0)}, {'배준호': gps},
                     {}, DAY, oneway=NO_DIR, link_len=LEN)
    assert r.daily_km['배준호'] > 0.05


def test_stale_group_skipped_matching_group_counted(net):  # noqa: F811
    """63차 리뷰: 링크망이 바뀐 뒤(link_stale) 옛 묶음은 행·센 링크 없이 빠지고 경고, 같은 판 묶음은 그대로 센다."""
    r = compute_city(net, ROAD_K, LINK_K, [_lb('M-OLD', [4], link_stale=True), _lb('M-NEW', [7])], {3}, 'rst',
                     {'배준호': _rst('M-NEW.txt.rst', l4=2, l7=2)}, {'배준호': []}, {}, DAY, oneway=NO_DIR, link_len=LEN)
    assert [row['bid'] for row in r.rows] == ['M-NEW'] and _row(r, 'M-NEW')['status'] == '완료'
    assert {(c['bid'], c['link_idx']) for c in r.counted} == {('M-NEW', 7)}
    assert 'M-OLD' not in r.rk4_total
    assert any(w.startswith('옛 링크 기준 메인도로 링크 묶음 1개는 계산에서 뺌') and 'M-OLD' in w for w in r.warnings)
    manual = compute_city(net, ROAD_K, LINK_K, [_lb('M-OLD', [4], link_stale=True, manual_done=True, manual_day=DAY)], {3}, 'rst',
                          {}, {}, {}, DAY, oneway=NO_DIR, link_len=LEN)
    assert (manual.rows, manual.counted) == ([], [])  # 사람 완료여도 옛 목록으로는 안 센다
