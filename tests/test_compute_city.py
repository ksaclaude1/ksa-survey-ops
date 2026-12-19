import numpy as np
import pytest

from engine.compute_city import BoundaryIn, assign_links, compute_city
from engine.ksa_core.ksa_links import KsaNetwork
from engine.rst import RstLinks
from tests.conftest import KSA_DIR, real_data
from tests.helpers import m2deg, write_gps, write_ksa_net

DAY = '2026-11-05'
# 링크(미터 좌표, 길이 100 m)        ROAD_K LINK_K
LINKS = [((10, 10), (110, 10)),    # 0  6  1  골목
         ((10, 50), (110, 50)),    # 1  6  1  골목
         ((10, 100), (110, 100)),  # 2  4  1  골목 RK4
         ((10, 150), (110, 150)),  # 3  4  1  골목 RK4
         ((10, 200), (110, 200)),  # 4  3  1  메인(main_road_k={3})
         ((10, 250), (110, 250)),  # 5  6  4  LINK_K 4 → 51차부터 셈(LINK_K는 기준 아님)
         ((250, 10), (350, 10)),   # 6  6  1  끝점이 밖(길이 반만 안)
         ((10, 235), (110, 235))]  # 7  3  1  메인 (링크 4와 35 m — GPS 버퍼 밖)
ROAD_K = np.array([6, 6, 4, 4, 3, 6, 6, 3], dtype=np.int16)
LINK_K = np.array([1, 1, 1, 1, 1, 4, 1, 1], dtype=np.int16)


def _square():
    return [[m2deg(x, y) for x, y in [(0, 0), (0, 300), (300, 300), (300, 0), (0, 0)]]]


def _b(bid, kind='alley', **kw):
    d = dict(status_auto=None, start_auto=None, end_auto=None, manual_done=False, manual_day=None)
    d.update(kw)
    return BoundaryIn(bid, kind, _square(), 12345.0, **d)


@pytest.fixture
def net(tmp_path):
    return KsaNetwork(write_ksa_net(tmp_path / 'ksa', [list(p) for p in LINKS], [100] * len(LINKS)))


def _rst(fn='A.txt.rst', **st):
    """_rst(l0=2, l1=0) → 링크 0 상태 2, 링크 1 상태 0. fn = rst 파일 이름(기본 = 바운더리 A 이름)."""
    idx = [int(k[1:]) for k in st]
    pts = [m2deg(*LINKS[i][0]) for i in idx]
    return [RstLinks(np.array(idx, dtype='<u4'), np.array(list(st.values()), dtype='<u4'),
                     np.array([p[0] for p in pts]), np.array([p[1] for p in pts]), fn)]


def _gps_on(tmp_path, link, name='GPS1.txt'):
    (x0, y), (x1, _) = LINKS[link]
    return [write_gps(tmp_path / name, [(x0 + k, y) for k in range(int(x1 - x0) + 1)])]


LEN = np.full(len(LINKS), 100.0)
NO_DIR = np.zeros(len(LINKS), dtype=np.int8)


def _run(net, boundaries, rst, gps=None, counted=None, main_road_k=frozenset({3}), main_calc='rst', link_len=LEN,
         prior=None, **kw):
    return compute_city(net, ROAD_K, LINK_K, boundaries, set(main_road_k), main_calc, {'배준호': rst},
                        {'배준호': gps or []}, counted or {}, DAY, oneway=NO_DIR, link_len=link_len,
                        counted_prior=prior, **kw)


def _row(res, bid):
    return next(r for r in res.rows if r['bid'] == bid)


def _counted(res):
    return {(c['kind'], c['link_idx'], c['bid'], c['reason']) for c in res.counted}


def test_assign_by_kind_and_grade(net):
    a = assign_links(net, ROAD_K, LINK_K, [_b('B'), _b('A'), _b('M', 'main')], {3})
    assert a['A'].tolist() == [0, 1, 2, 3, 5]  # 골목 등급(51차: LINK_K 4인 5도), 끝점 밖(6) 제외
    assert assign_links(net, ROAD_K, LINK_K, [_b('A')], {3}, rule='v2')['A'].tolist() == [0, 1, 2, 3]  # 예전 규칙 = LINK_K 4·5 제외
    assert a['B'].tolist() == []             # 같은 종류 두 바운더리 → bid 정렬상 첫(A)
    assert a['M'].tolist() == [4, 7]         # 메인 등급만


def test_alley_status_ignores_rk4(net):
    r = _run(net, [_b('A')], _rst('A.txt.rst', l0=2, l1=0, l2=2, l3=2))
    assert _row(r, 'A')['status'] == '진행중'
    assert _row(r, 'A')['done_m'] == 100 and _row(r, 'A')['done_rk4_m'] == 0  # RK4 rst 2는 세지 않는다
    assert _counted(r) == {('alley', 0, 'A', 'rst')}  # RK4 아닌 링크만 누적 완료로
    r = _run(net, [_b('A')], _rst('A.txt.rst', l0=2, l1=2, l2=0, l3=0))
    assert _row(r, 'A')['status'] == '완료'
    # 147차(사용자 11-26 「rst 새로 생겼다고 바로 진행중으로 바꾸지 말고, 포인트가 하나라도 꺼지면」): 판정 대상(RK4 아닌 것)이 rst에 없고
    # RK4만 있으면 — 그 RK4가 2(꺼짐)일 때만 진행중, 위치 확인으로 열기만 한 rst(전부 0)는 진행예정
    assert _row(_run(net, [_b('A')], _rst('A.txt.rst', l2=2)), 'A')['status'] == '진행중'
    assert _row(_run(net, [_b('A')], _rst('A.txt.rst', l2=0)), 'A')['status'] == '진행예정'


def test_rst_links_outside_network_dropped_rest_counted(net):
    """12-08: 링크 번호가 도로망보다 큰 rst 하나가 도시 계산 전체를 멈췄다 — 없는 링크만 빼고 그 rst 나머지는 센다."""
    r = _run(net, [_b('A')], [RstLinks(np.array([0, 999, 1], dtype='<u4'), np.array([2, 2, 0], dtype='<u4'),
                                       np.zeros(3), np.zeros(3), 'x/A.txt.rst')])
    assert _row(r, 'A')['status'] == '진행중' and _row(r, 'A')['done_m'] == 100  # 링크 0(2)·1(0)은 그대로 판정
    assert any('A.txt.rst' in w and '없는 링크 1개' in w for w in r.warnings)


def test_b147_opened_only_rst_stays_planned(net):
    """147차: 열어 보고 닫기만 한 rst(포인트 하나도 안 꺼짐 — 전부 0)는 진행중·시작일을 만들지 않는다. 하나라도 꺼지면 진행중."""
    r = _run(net, [_b('A')], _rst('A.txt.rst', l0=0, l1=0, l2=0, l3=0))
    assert (_row(r, 'A')['status'], _row(r, 'A')['start']) == ('진행예정', None)
    r = _run(net, [_b('A')], _rst('A.txt.rst', l0=0, l1=0, l2=2, l3=0))  # RK4 하나만 꺼짐
    assert (_row(r, 'A')['status'], _row(r, 'A')['start']) == ('진행중', DAY)


def test_rk4_not_counted_by_gps(net, tmp_path):
    """37차 R1: 골목 RK4는 GPS로 달려도 세지 않는다 — 완료 전 done_m은 RK4 아닌 링크만."""
    gps = _gps_on(tmp_path, 2)
    r = _run(net, [_b('A')], _rst(l0=2, l1=0, l2=0, l3=0), gps)
    assert _counted(r) == {('alley', 0, 'A', 'rst')}
    assert _row(r, 'A')['done_m'] == 100 and _row(r, 'A')['done_rk4_m'] == 0
    assert r.daily_done['배준호'] == {'done_m': 100.0, 'main_m': 0.0, 'rk4_m': 0.0, 'alley_m': 100.0,
                                     'done_boundaries': 0}
    # 옛 날에 GPS로 센 RK4(배포 전 기록)는 완료 연장에 남고 다시 안 센다
    r2 = _run(net, [_b('A', start_auto=DAY)], _rst(l0=2, l1=0, l2=0, l3=0), gps, counted={('alley', 0): 'A', ('alley', 2): 'A'})
    assert r2.counted == []
    assert _row(r2, 'A')['done_m'] == 200 and _row(r2, 'A')['done_rk4_m'] == 100


def test_rk4_full_length_on_auto_completion_split(net, tmp_path):
    """37차 R1·R3: 자동 완료 날 RK4 전부 'done', 일일 조사 연장은 골목/RK4로 나뉜다(RK4는 골목에 안 들어감)."""
    r = _run(net, [_b('A')], _rst(l0=2, l1=2), _gps_on(tmp_path, 2))
    assert _counted(r) == {('alley', 0, 'A', 'rst'), ('alley', 1, 'A', 'rst'),
                           ('alley', 2, 'A', 'done'), ('alley', 3, 'A', 'done')}
    assert _row(r, 'A')['done_rk4_m'] == 200
    # 담당자 없음 → 그 바운더리 rst 링크가 가장 많은 조사자(배준호) 몫
    assert r.daily_done['배준호'] == {'done_m': 400.0, 'main_m': 0.0, 'rk4_m': 200.0, 'alley_m': 200.0,
                                     'done_boundaries': 1}


def test_done_credit_to_assignee_without_upload(net):
    """37차 R2: 'done' 몫 = 담당자(그날 안 올렸어도 줄이 생김, 주행 없음)."""
    r = _run(net, [_b('A', assignee='맹수영')], _rst(l0=2, l1=2))
    assert {c['name'] for c in r.counted if c['reason'] == 'done'} == {'맹수영'}
    assert r.daily_done['맹수영'] == {'done_m': 200.0, 'main_m': 0.0, 'rk4_m': 200.0, 'alley_m': 0.0,
                                     'done_boundaries': 1}
    assert '맹수영' not in r.daily_km
    assert r.daily_done['배준호']['rk4_m'] == 0 and r.daily_done['배준호']['alley_m'] == 200


def test_done_credit_most_rst_links_then_none(net):
    rst = {'배준호': _rst(l0=2), '맹수영': _rst(l0=2, l1=2)}
    r = compute_city(net, ROAD_K, LINK_K, [_b('A')], {3}, 'rst', rst, {}, {}, DAY, oneway=NO_DIR, link_len=LEN)
    assert {c['name'] for c in r.counted if c['reason'] == 'done'} == {'맹수영'}
    # 사람 완료인데 담당자도 rst도 없음 → 누구 몫도 아님(바운더리에는 들어감)
    r = _run(net, [_b('A', manual_done=True, manual_day=DAY, done_m=200.0)], [])
    assert {c['name'] for c in r.counted} == {None} and _row(r, 'A')['done_rk4_m'] == 200
    assert r.daily_done['배준호']['rk4_m'] == 0  # 빈 rst를 올린 사람은 몫 없음


def _field_run(net, rst, fresh, **kw):
    """현장 조사자 '배준호'가 담당, 앞 날(11-01)부터 진행 중. fresh = 그날 새로 연 rst 링크(None = rst 전부 새것)."""
    d = dict(assignee='배준호', field=True, status_auto='진행중', start_auto='2026-11-01')
    d.update(kw)
    return compute_city(net, ROAD_K, LINK_K, [_b('A', **d)], {3}, 'rst', {'배준호': rst}, {}, {}, DAY,
                        oneway=NO_DIR, link_len=LEN, fresh_links=fresh)


def test_b114_field_auto_completes_like_others(net):
    """114차(사용자 「현장 조사자들도 완료 되면 완료 처리해주고」): 현장 조사자 바운더리도 링크가 전부 2면 자동 완료 — 행·센 링크(RK4 'done')·
    일일 연장이 일반 조사자 바운더리와 똑같다([현장 완료] 체크는 DB 트리거). 진행예정·진행중·시작일도 그대로."""
    for kw in ({}, {'field_done': True}):
        r = _field_run(net, _rst(l0=2, l1=2), None, **kw)
        plain = _field_run(net, _rst(l0=2, l1=2), None, **{**kw, 'field': False})
        row = _row(r, 'A')
        assert (row['status'], row['start'], row['end']) == ('완료', '2026-11-01', DAY)
        assert ('alley', 2, 'A', 'done') in _counted(r) and r.daily_done['배준호']['rk4_m'] > 0
        assert (r.rows, r.counted, r.daily_done) == (plain.rows, plain.counted, plain.daily_done)
    row = _row(_field_run(net, _rst(l0=0), None, status_auto=None, start_auto=None), 'A')
    assert (row['status'], row['start']) == ('진행예정', None)
    row = _row(_field_run(net, _rst('A.txt.rst', l0=2, l1=0), None, status_auto=None, start_auto=None), 'A')
    assert (row['status'], row['start']) == ('진행중', DAY)


def test_field_auto_check_when_moved_elsewhere(net):
    """37차 A6: 담당자가 그날 새로 연 rst를 올렸는데 앞 날부터 진행 중인 그 사람 바운더리 링크가 그날 rst에 하나도 없으면(다른 곳으로
    넘어감) [현장 완료] 자동 체크 — 그날 행도 없음(연장·상태 무관)."""
    r = _field_run(net, _rst(l6=2), {'배준호': {6}})  # 링크 6 = 바운더리 밖
    assert r.field_checks == ['A'] and r.rows == []
    # 앞 날 센 링크만 있어도(자동 시작일 없음) 진행 중이었던 것
    r = compute_city(net, ROAD_K, LINK_K, [_b('A', assignee='배준호', field=True)], {3}, 'rst',
                     {'배준호': _rst(l6=0)}, {}, {('alley', 0): 'A'}, DAY, oneway=NO_DIR, link_len=LEN,
                     counted_prior={('alley', 0): 'rst'}, fresh_links={'배준호': {6}})
    assert r.field_checks == ['A']


def test_field_no_auto_check(net):
    """그날 rst에 그 바운더리 링크가 있음(아직 하는 중 — 옛 rst 파일 것이어도)·옛 rst(같은 내용·옛 수정일)만·남의 rst·앞 날 진행예정·
    이미 체크됨·사람이 끈 적 있음 → 자동 체크 안 함."""
    r = _field_run(net, _rst(l0=2, l1=0), {'배준호': {0, 1}})
    assert r.field_checks == [] and _row(r, 'A')['status'] == '진행중'
    assert _field_run(net, _rst(l0=2, l6=0), {'배준호': {6}}).field_checks == []  # 새 파일은 밖이지만 옛 파일에 바운더리 링크
    for fresh in ({}, {'배준호': set()}, {'맹수영': {6}}):
        assert _field_run(net, _rst(l6=2), fresh).field_checks == [], fresh
    assert _field_run(net, _rst(l6=2), {'배준호': {6}}, status_auto=None, start_auto=None).field_checks == []
    assert _field_run(net, _rst(l6=2), {'배준호': {6}}, field_done=True).field_checks == []
    assert _field_run(net, _rst(l6=2), {'배준호': {6}}, field_off=True).field_checks == []
    assert _field_run(net, _rst(l6=2), {'배준호': {6}}, field=False).field_checks == []  # 현장 조사자 바운더리 아님


def test_field_done_never_changes_counting(net):
    """37차 A5-1: [현장 완료] 체크는 영상 조사 현황으로 넘기는 것뿐 — 행·센 링크·일일 연장이 체크 안 됐을 때와 똑같다."""
    for rst in (_rst(l0=2, l1=0), _rst(l0=2, l1=2), []):
        a = _field_run(net, rst, {})
        b = _field_run(net, rst, {}, field_done=True)
        assert (a.rows, a.counted, a.daily_done) == (b.rows, b.counted, b.daily_done)


def test_field_manual_done_counts_whole_boundary(net):
    r = _run(net, [_b('A', assignee='말릭1', field=True, manual_done=True, manual_day=DAY)], _rst(l0=2, l1=2))
    assert {('alley', 2, 'A', 'done'), ('alley', 3, 'A', 'done')} <= _counted(r)
    assert r.daily_done['말릭1']['rk4_m'] == 200 and r.daily_done['말릭1']['done_boundaries'] == 1
    assert r.daily_done['배준호']['alley_m'] == 200  # rst 2로 센 것은 그 사람 몫


def test_main_split_with_rk4_in_main_road_k(net):
    """37차 R3: main_road_k에 4가 있으면 RK4 링크는 메인 바운더리 것이어도 rk4_m(메인도로에 안 들어감)."""
    r = _run(net, [_b('M', 'main')], _rst('M.txt.rst', l2=2, l3=2, l4=2, l7=2), main_road_k={3, 4})
    d = r.daily_done['배준호']
    assert (d['main_m'], d['rk4_m'], d['alley_m'], d['done_m']) == (200.0, 200.0, 0.0, 400.0)


def test_frozen_today_split(net):
    r = compute_city(net, ROAD_K, LINK_K, [_b('A', frozen=True)], {3}, 'rst', {'배준호': _rst(l0=2)}, {}, {}, DAY,
                     oneway=NO_DIR, link_len=LEN,
                     frozen_today={('alley', 0): '배준호', ('alley', 2): '배준호', ('main', 4): '배준호'})
    d = r.daily_done['배준호']
    assert (d['main_m'], d['rk4_m'], d['alley_m'], d['done_m']) == (100.0, 100.0, 100.0, 300.0)


def test_completed_boundary_counts_undriven_rk4_as_done(net):
    r = _run(net, [_b('A')], _rst(l0=2, l1=2, l2=0, l3=0))
    assert _counted(r) == {('alley', 0, 'A', 'rst'), ('alley', 1, 'A', 'rst'),
                           ('alley', 2, 'A', 'done'), ('alley', 3, 'A', 'done')}
    row = _row(r, 'A')
    assert (row['status'], row['done_m'], row['done_rk4_m'], row['start'], row['end']) == ('완료', 400, 200, DAY, DAY)
    assert r.done_link_idx == {'A': {0, 1, 2, 3}} and r.progress_link_idx == {}
    assert r.daily_done['배준호']['done_boundaries'] == 1


def test_manual_done_today_counts_rk4(net):
    rst = _rst(l0=2, l1=0, l2=0, l3=0)
    r = _run(net, [_b('A', manual_done=True, manual_day=DAY)], rst)
    # 37차 A3-3: 사람 완료 = 아직 안 센 배정 링크 전부(RK4 아닌 링크 1도) 'done'
    assert _counted(r) == {('alley', 0, 'A', 'rst'), ('alley', 1, 'A', 'done'), ('alley', 2, 'A', 'done'),
                           ('alley', 3, 'A', 'done'), ('alley', 5, 'A', 'done')}
    assert _row(r, 'A')['done_m'] == 500
    r = _run(net, [_b('A', manual_done=True, manual_day='2026-11-04')], rst)
    assert _counted(r) == {('alley', 0, 'A', 'rst')}


def test_main_calc_rst_vs_gps(net, tmp_path):
    rst = _rst('M.txt.rst', l4=2, l7=0)
    r = _run(net, [_b('M', 'main')], rst, _gps_on(tmp_path, 7), main_calc='rst')
    assert _counted(r) == {('main', 4, 'M', 'rst')}
    assert _row(r, 'M')['status'] == '진행중' and _row(r, 'M')['done_m'] == 100
    assert _row(r, 'M')['done_rk4_m'] == 0
    r = _run(net, [_b('M', 'main')], rst, _gps_on(tmp_path, 7), main_calc='gps')
    # 98차: GPS 방식도 rst 2(4)는 판정에 든다 — 7을 달려 다 끝남 = 완료, 4는 'done'
    assert _counted(r) == {('main', 7, 'M', 'gps'), ('main', 4, 'M', 'done')}
    assert _row(r, 'M')['status'] == '완료' and _row(r, 'M')['done_m'] == 200
    # 메인 칸이 완료되면 두 방식 모두 아직 안 센 링크를 'done'
    r = _run(net, [_b('M', 'main')], _rst('M.txt.rst', l4=2, l7=2), _gps_on(tmp_path, 4), main_calc='gps')
    assert _counted(r) == {('main', 4, 'M', 'gps'), ('main', 7, 'M', 'done')}
    assert _row(r, 'M')['done_m'] == 200
    # 100차: GPS 방식은 그날 담당자 GPS가 안 달린 묶음을 판정하지 않는다 — 골목 조사자 rst에 메인 링크가 걸쳐도(완료여도) 행 없음
    r = _run(net, [_b('M', 'main')], _rst(l4=2, l7=2), main_calc='gps')
    assert not r.rows and not r.counted


def test_main_road_k_with_4_uses_main_rule(net):
    bs = [_b('A'), _b('M', 'main')]
    assert assign_links(net, ROAD_K, LINK_K, bs, {3, 4})['M'].tolist() == [2, 3, 4, 7]
    r = _run(net, bs, _rst(l0=2, l1=2, l2=2, l3=0, l4=0), main_road_k={3, 4})
    assert _row(r, 'A')['status'] == '완료' and _row(r, 'A')['done_m'] == 200  # RK4 없음 → 골목 RK4 규칙 없음
    # 115차: A.txt.rst에 든 메인 묶음 M 링크(2)는 안 센다 — 파일 이름 바운더리(A) 링크만
    assert _counted(r) == {('alley', 0, 'A', 'rst'), ('alley', 1, 'A', 'rst')} and 'M' not in {x['bid'] for x in r.rows}


def test_length_m_untouched(net):
    r = _run(net, [_b('A'), _b('M', 'main')], _rst(l0=2, l4=2))
    assert r.rows and all(set(row) == {'bid', 'status', 'done_m', 'done_rk4_m', 'start', 'end'} for row in r.rows)


def test_daily_km_inside_touched_boundaries(net, tmp_path):
    r = _run(net, [_b('A')], _rst(l0=2), _gps_on(tmp_path, 0))
    assert r.daily_km['배준호'] == pytest.approx(0.1, abs=0.002)
    assert _run(net, [_b('A')], [], _gps_on(tmp_path, 0)).daily_km['배준호'] == 0.0


def test_b163_rst_name_with_extra_text_counts_as_boundary(net, tmp_path):
    """163차(김봉근 11-27 '25일_진행중_ZD_023.txt.rst' → 일일거리 0): 이름에 바운더리 ID가 하나만 들면 그 바운더리로 센다."""
    from engine.compute_city import _bid_in_name
    ids = {'ZD_02': 'ZD_02', 'ZD_023': 'ZD_023', 'ZD_100': 'ZD_100'}
    assert _bid_in_name('25일_진행중_ZD_023', ids) == 'ZD_023'
    assert _bid_in_name('zd_023 (2)', ids) == 'ZD_023'
    assert _bid_in_name('ZD_023.1', ids) is None and _bid_in_name('ZD_0234', ids) is None and _bid_in_name('ZD_023_ZD_100', ids) is None  # 없거나 둘이면 안 셈
    r = _run(net, [_b('A')], _rst(fn='25일_진행중_A.txt.rst', l0=2), _gps_on(tmp_path, 0))
    assert r.daily_km['배준호'] == pytest.approx(0.1, abs=0.002)
    assert not any('rst' in w for w in r.warnings)  # 164차: 말없이


def test_load_link_attrs_rows_aligned(tmp_path):
    from engine.attrs import load_link_attrs, load_link_oneway
    from engine.ksa_core.shp_lib import DbfField, write_dbf
    p = str(tmp_path / 'LINK.dbf')
    write_dbf(p, [DbfField('ROAD_K', 'N', 5), DbfField('LINK_K', 'N', 5), DbfField('LINK_LEN', 'N', 10, 4),
                  DbfField('K_CONTROL', 'N', 5)],
              [{'ROAD_K': 6, 'LINK_K': 1, 'LINK_LEN': 1.5, 'K_CONTROL': 4},
               {'ROAD_K': 4, 'LINK_K': 4, 'LINK_LEN': 2, 'K_CONTROL': 5},
               {'ROAD_K': 7, 'LINK_K': 2, 'LINK_LEN': 3, 'K_CONTROL': 1}])
    with open(p, 'r+b') as f:  # 3번째 행 삭제 표시 → 자리는 남고 ROAD_K 0
        hl, rl = np.frombuffer(f.read(12)[8:12], dtype='<u2')
        f.seek(int(hl) + 2 * int(rl))
        f.write(b'*')
    rk, lk = load_link_attrs(p, 3)
    assert rk.tolist() == [6, 4, 0] and lk.tolist() == [1, 4, 2]
    assert load_link_oneway(p, 3).tolist() == [1, -1, 0]  # K_CONTROL 4 정·5 역·나머지 양방향
    with pytest.raises(ValueError, match='링크 SHP와 _link.dat 링크 수 다름'):
        load_link_attrs(p, 4)


def test_cumulative_done_before_today(net):
    """어제까지 센 링크(counted_before) = 누적 완료 — 오늘 rst에 없어도 판정·완료 연장에 들어가고, 일일 완료는 새로 센 것만."""
    before = {('alley', 0): 'A'}
    r = _run(net, [_b('A', start_auto='2026-11-04', assignee='배준호')], _rst(l1=2), counted=before)
    row = _row(r, 'A')
    assert (row['status'], row['start'], row['end']) == ('완료', '2026-11-04', DAY)
    assert _counted(r) == {('alley', 1, 'A', 'rst'), ('alley', 2, 'A', 'done'), ('alley', 3, 'A', 'done')}
    assert row['done_m'] == 400
    assert r.daily_done['배준호'] == {'done_m': 300.0, 'main_m': 0.0, 'rk4_m': 200.0, 'alley_m': 100.0, 'done_boundaries': 1}  # 링크 0(어제)은 빠짐, 'done' 2개는 담당자 몫
    # 어제 2였던 링크가 오늘 rst에 다시 2로 나와도 다시 세지 않는다
    r = _run(net, [_b('A')], _rst('A.txt.rst', l0=2, l1=0), counted=before)
    assert _counted(r) == set() and r.daily_done['배준호']['done_m'] == 0.0
    assert _row(r, 'A')['status'] == '진행중' and _row(r, 'A')['done_m'] == 100


def test_oneway_and_link_len_required(net):
    with pytest.raises(TypeError):
        compute_city(net, ROAD_K, LINK_K, [_b('A')], {3}, 'rst', {}, {}, {}, DAY)  # noqa — 빠뜨리면 바로 오류


def test_link_len_from_dbf_and_version_guard(net):
    bad = LEN.copy()
    bad[0] = 101  # _link.dat 100 m와 다름 → 다른 도로망
    with pytest.raises(ValueError, match='도로망 _link.dat과 LINK.dbf 길이 불일치'):
        _run(net, [_b('A')], _rst(l0=2), link_len=bad)
    long = LEN.copy()
    long[0] = 9000  # 13비트 칸(8191 m)을 넘는 길이는 _link.dat과 비교하지 않는다 — 대신 모양(100 m)과 너무 달라 47차 I5에 걸린다
    with pytest.raises(ValueError, match='도로망 모양 점이 LINK 길이와 맞지 않습니다'):
        _run(net, [_b('A')], _rst(l0=2), link_len=long)


def test_untouched_boundary_has_no_row(net):
    far = BoundaryIn('Z', 'alley', [[m2deg(x, y) for x, y in [(500, 500), (500, 600), (600, 600), (600, 500), (500, 500)]]],
                     0.0, '진행중', '2026-11-01', None, False, None)
    r = _run(net, [_b('A'), far, _b('M', 'main')], _rst(l0=2))
    assert [row['bid'] for row in r.rows] == ['A']  # 손대지 않은 바운더리는 done_m 0으로 덮이지 않게 줄을 안 낸다


def test_outside_rst_links_named_by_surveyor(net):
    r = _run(net, [_b('A')], _rst(l0=0, l4=2, l7=0))  # 메인 묶음 없음 → 메인 등급 4·7은 어디에도 배정 안 됨
    assert not any('배정 안 된 rst 링크' in w for w in r.warnings)  # 164차: 안 띄운다


def test_manual_done_today_without_rst(net):
    alley = _b('A', manual_done=True, manual_day=DAY, assignee='배준호', done_m=350.0, done_rk4_m=100.0)
    main = _b('M', 'main', manual_done=True, manual_day=DAY, status_auto='진행중', assignee='맹수영')
    r = _run(net, [alley, main], [])
    # 37차 A3-3: rst 없어도 배정 링크 전부를 센다 → done_m = 배정 연장 전부, 날짜는 서버가 동결(None), 경고 없음
    assert r.rows == [{'bid': 'A', 'status': '진행예정', 'done_m': 500.0, 'done_rk4_m': 200.0, 'start': None, 'end': None},
                      {'bid': 'M', 'status': '진행중', 'done_m': 200.0, 'done_rk4_m': 0.0, 'start': None, 'end': None}]
    assert r.warnings == []
    names = {(c['bid'], c['link_idx']): c['name'] for c in r.counted if c['link_idx'] in (2, 3, 4, 7)}
    # 37차 R2: 'done' = 담당자 몫 — 그날 자료를 안 올렸어도(맹수영) 그 사람 몫, 주행 줄은 없음
    assert names == {('A', 2): '배준호', ('A', 3): '배준호', ('M', 4): '맹수영', ('M', 7): '맹수영'}
    assert r.daily_done['배준호']['done_m'] == 500 and r.daily_done['배준호']['rk4_m'] == 200
    assert r.daily_done['맹수영'] == {'done_m': 200.0, 'main_m': 200.0, 'rk4_m': 0.0, 'alley_m': 0.0,
                                     'done_boundaries': 1}
    assert '맹수영' not in r.daily_km


def test_two_surveyors_overlapping_boundaries(net, tmp_path):
    rst = {'배준호': _rst(l0=2, l1=2), '맹수영': _rst(l0=2, l1=0)}
    gps = {'배준호': _gps_on(tmp_path, 2, 'a.txt'), '맹수영': _gps_on(tmp_path, 2, 'b.txt')}
    r = compute_city(net, ROAD_K, LINK_K, [_b('B'), _b('A')], {3}, 'rst', rst, gps, {}, DAY,
                     oneway=NO_DIR, link_len=LEN)
    got = sorted((c['link_idx'], c['bid'], c['name'], c['reason']) for c in r.counted)
    # 한 링크 한 번, 같은 일이면 이름순 첫 사람. RK4는 GPS로 안 세고 완료 날 'done' — 담당자 없음 → rst 링크 수 같으면 이름순 첫 사람
    assert got == [(0, 'A', '맹수영', 'rst'), (1, 'A', '배준호', 'rst'), (2, 'A', '맹수영', 'done'),
                   (3, 'A', '맹수영', 'done')]
    assert [row['bid'] for row in r.rows] == ['A']
    assert r.daily_done == {
        '맹수영': {'done_m': 300.0, 'main_m': 0.0, 'rk4_m': 200.0, 'alley_m': 100.0, 'done_boundaries': 1},
        '배준호': {'done_m': 100.0, 'main_m': 0.0, 'rk4_m': 0.0, 'alley_m': 100.0, 'done_boundaries': 1}}


def test_main_gps_counted_yesterday_counts_for_status(net, tmp_path):
    """98차: 메인 GPS 방식은 어제 GPS로 센 링크도 판정에 든다(메인도로 조사자는 rst가 없다) — 어제 GPS 4 + 오늘 rst 2인 7 = 완료.
    100차: 판정은 그날 GPS가 그 묶음을 달렸을 때만(여기선 4를 다시 달림 — 이미 센 링크라 다시 안 셈)."""
    r = _run(net, [_b('M', 'main')], _rst('M.txt.rst', l4=0, l7=2), _gps_on(tmp_path, 4), counted={('main', 4): 'M'}, main_calc='gps',
             prior={('main', 4): 'gps'})
    row = _row(r, 'M')
    assert row['status'] == '완료' and row['done_m'] == 200 and row['end'] == DAY
    assert _counted(r) == {('main', 7, 'M', 'done')}
    # rst로 센 앞 날 링크는 판정에 들어간다
    r = _run(net, [_b('M', 'main')], _rst('M.txt.rst', l4=0, l7=2), counted={('main', 4): 'M'}, prior={('main', 4): 'rst'})
    assert _row(r, 'M')['status'] == '완료'


def test_backfilled_past_day_ignores_later_counted_for_judgement(net):
    """리뷰 M1: 지난 날 D를 다시 계산할 때 D+1에 센 링크(first_day > D)는 다시 세지 않지만 D의 판정·완료 연장·시작일엔
    안 들어간다 — D+1 링크가 있어야 완료였다면 D는 진행중, 시작일은 D+1 계산이 찍은 값보다 앞선 D."""
    later = {('alley', 0): 'A'}  # D+1에 센 링크
    r = _run(net, [_b('A', start_auto='2026-11-06')], _rst('A.txt.rst', l0=0, l1=2), counted=later, prior={})
    row = _row(r, 'A')
    assert (row['status'], row['start'], row['end'], row['done_m']) == ('진행중', DAY, None, 100)
    assert _counted(r) == {('alley', 1, 'A', 'rst')}  # 링크 0은 이미 센 것 — 다시 넣지 않음
    # 같은 링크가 앞 날(D−1)에 센 것이면 예전처럼 완료
    r = _run(net, [_b('A')], _rst(l0=0, l1=2), counted=later, prior={('alley', 0): 'rst'})
    assert _row(r, 'A')['status'] == '완료' and _row(r, 'A')['done_m'] == 400


def test_end_only_when_done(net):
    r = _run(net, [_b('A', start_auto='2026-11-01', end_auto='2026-11-03')], _rst(l0=2, l1=0))
    assert (_row(r, 'A')['status'], _row(r, 'A')['start'], _row(r, 'A')['end']) == ('진행중', '2026-11-01', None)
    assert _row(_run(net, [_b('A', start_auto='2026-11-01')], _rst(l0=0)), 'A')['start'] is None  # 진행예정


@real_data
def test_real_riyadh_link_len_matches_link_dat():
    import os
    from engine.attrs import load_link_len
    from engine.rst import link_lengths_m
    net = KsaNetwork(KSA_DIR)
    L = load_link_len(os.path.join(KSA_DIR, 'mapdata', 'LINK.dbf'), len(net.links))
    assert len(L) == 445352 and int((link_lengths_m(net) != L).sum()) == 0


def test_counted_keeps_deleted_or_renamed_bid(net):
    """16차: 센 링크(compute_targets.counted)가 지운·옛 이름 bid로 남아 있어도(이름 바꾸기와 계산이 겹친 경우 등) 계산은 돈다 —
    엔진은 센 링크를 (종류, 링크)로만 보고, 행·새로 센 링크는 지금 바운더리(NEW) 이름으로 나온다."""
    counted = {('alley', 0): 'OLD', ('alley', 2): 'GONE'}
    r = _run(net, [_b('NEW')], _rst('NEW.txt.rst', l1=2), counted=counted, prior={('alley', 0): 'rst', ('alley', 2): 'rst'})
    assert [row['bid'] for row in r.rows] == ['NEW']
    assert _row(r, 'NEW')['status'] == '완료'
    assert _counted(r) == {('alley', 1, 'NEW', 'rst'), ('alley', 3, 'NEW', 'done')}  # 0·2는 다시 안 센다


@pytest.mark.parametrize('field', [False, True])
def test_manual_completion_without_rst_counts_whole_boundary(net, field):
    """37차 A2-1·A3-3: 사람 완료(어느 길이든)는 그날 rst가 없어도 아직 안 센 배정 링크 전부(RK4 → rk4_m, 그 밖 골목 → alley_m)를
    그날 실적으로 — 담당자 몫(안 올렸어도). 현장 조사자 바운더리도 같다."""
    b = _b('A', assignee='맹수영', field=field, manual_done=True, manual_day=DAY, status_auto='진행중', done_m=200.0)
    r = compute_city(net, ROAD_K, LINK_K, [b], {3}, 'rst', {}, {}, {}, DAY, oneway=NO_DIR, link_len=LEN)
    assert {(c['link_idx'], c['name'], c['reason']) for c in r.counted} == {(i, '맹수영', 'done') for i in (0, 1, 2, 3, 5)}
    assert r.daily_done == {'맹수영': {'done_m': 500.0, 'main_m': 0.0, 'rk4_m': 200.0, 'alley_m': 300.0, 'done_boundaries': 1}}
    assert _row(r, 'A')['done_rk4_m'] == 200 and _row(r, 'A')['done_m'] == 500


def test_manual_completion_counts_only_remainder_and_is_idempotent(net):
    """37차 A3-3: 앞 날에 rst로 센 링크는 다시 안 센다(나머지만 그날), 같은 날 다시 계산해도 같은 결과."""
    b = _b('A', assignee='맹수영', manual_done=True, manual_day=DAY, status_auto='진행중', start_auto='2026-11-03')
    before = {('alley', 0): 'A'}
    runs = [compute_city(net, ROAD_K, LINK_K, [b], {3}, 'rst', {}, {}, before, DAY, oneway=NO_DIR, link_len=LEN,
                         counted_prior={('alley', 0): 'rst'}) for _ in range(2)]
    for r in runs:
        assert {c['link_idx'] for c in r.counted} == {1, 2, 3, 5}
        assert r.daily_done['맹수영'] == {'done_m': 400.0, 'main_m': 0.0, 'rk4_m': 200.0, 'alley_m': 200.0, 'done_boundaries': 1}
        assert _row(r, 'A')['done_m'] == 500  # 배정 연장 전부
    assert runs[0].counted == runs[1].counted and runs[0].rows == runs[1].rows


def test_manual_completion_main_boundary_split(net):
    """메인 바운더리 사람 완료: RK4 아닌 → main_m, RK4 → rk4_m(main_road_k에 4)."""
    b = _b('M', 'main', assignee='맹수영', manual_done=True, manual_day=DAY)
    r = compute_city(net, ROAD_K, LINK_K, [b], {3, 4}, 'rst', {}, {}, {}, DAY, oneway=NO_DIR, link_len=LEN)
    d = r.daily_done['맹수영']
    assert (d['main_m'], d['rk4_m'], d['alley_m']) == (200.0, 200.0, 0.0)


def test_past_day_manual_completion_full_length_remainder_daily(net):
    """37차 리뷰 I1: D−1·D+1에 센 링크가 있는데 D에 사람 완료(지난 날 다시 계산) → 바운더리 done_m = 배정 연장 전부,
    D 실적 = 다른 날 안 센 나머지만, 다시 계산해도 같음."""
    b = _b('A', assignee='맹수영', manual_done=True, manual_day=DAY, status_auto='진행중', start_auto='2026-11-03')
    before = {('alley', 0): 'A', ('alley', 1): 'A'}  # 0 = D−1, 1 = D+1에 센 것
    runs = [compute_city(net, ROAD_K, LINK_K, [b], {3}, 'rst', {}, {}, before, DAY, oneway=NO_DIR, link_len=LEN,
                         counted_prior={('alley', 0): 'rst'}) for _ in range(2)]
    for r in runs:
        assert {c['link_idx'] for c in r.counted} == {2, 3, 5}
        assert r.daily_done['맹수영'] == {'done_m': 300.0, 'main_m': 0.0, 'rk4_m': 200.0, 'alley_m': 100.0, 'done_boundaries': 1}
        assert (_row(r, 'A')['done_m'], _row(r, 'A')['done_rk4_m']) == (500, 200)
    assert runs[0].rows == runs[1].rows and runs[0].counted == runs[1].counted


def test_rk4_total_every_boundary_every_run(net):
    """49차 D: 골목 바운더리마다 배정된 RK4 링크 길이 합(47차 배정) — rst가 없는 바운더리도 매 실행. 메인 = 0."""
    r = _run(net, [_b('A'), _b('B'), _b('M', 'main')], [])
    assert r.rows == []  # rst 없음 → 상태 행은 없어도
    assert r.rk4_total == {'A': 200.0, 'B': 0.0, 'M': 0.0}
    r2 = _run(net, [_b('A'), _b('M', 'main')], _rst(l2=2), main_road_k={3, 4})
    assert r2.rk4_total == {'A': 0.0, 'M': 0.0}  # 4가 메인 등급이면 골목에 RK4 없음


def test_main_gps_without_rst_matches_links(net, tmp_path):
    """98차(사용자 11-14): 메인도로 조사자는 rst가 없다 — 담당 메인 묶음 링크를 GPS로 바로 센다(바운더리 rst 없이)."""
    m = _b('M', 'main', assignee='배준호')
    r = _run(net, [m], [], _gps_on(tmp_path, 7), main_calc='gps')
    assert _counted(r) == {('main', 7, 'M', 'gps')}
    row = _row(r, 'M')
    assert row['status'] == '진행중' and row['done_m'] == 100 and row['start'] == DAY
    assert r.daily_done['배준호']['main_m'] == 100 and r.daily_km['배준호'] > 0
    # 남이 담당인 메인 묶음은 지나가도 안 센다(골목 조사자가 오가는 길)
    r = _run(net, [_b('M', 'main', assignee='맹수영')], [], _gps_on(tmp_path, 7), main_calc='gps')
    assert _counted(r) == set() and r.rows == []
    # 담당 없는 묶음은 센다 · 두 링크 다 달리면 완료
    gps = _gps_on(tmp_path, 7) + _gps_on(tmp_path, 4, 'GPS2.txt')
    r = _run(net, [_b('M', 'main')], [], gps, main_calc='gps')
    assert _counted(r) == {('main', 4, 'M', 'gps'), ('main', 7, 'M', 'gps')} and _row(r, 'M')['status'] == '완료'
    # rst 방식이면 예전대로 GPS를 안 본다
    r = _run(net, [m], [], _gps_on(tmp_path, 7), main_calc='rst')
    assert _counted(r) == set()


def test_main_gps_redriven_counts_distance_not_length(net, tmp_path):
    """98차 Codex 리뷰: 어제 센 메인 링크를 오늘 다시 달리면 연장은 다시 안 세고 일일거리는 잰다. 남의 묶음은 rst가 닿아도 안 센다."""
    m = _b('M', 'main', assignee='배준호')
    r = _run(net, [m], [], _gps_on(tmp_path, 7), counted={('main', 7): 'M'}, main_calc='gps', prior={('main', 7): 'gps'})
    assert _counted(r) == set() and r.daily_km['배준호'] > 0 and r.daily_done['배준호']['main_m'] == 0
    r = _run(net, [_b('M', 'main', assignee='맹수영')], _rst(l7=0), _gps_on(tmp_path, 7), main_calc='gps')
    assert _counted(r) == set()


def test_outside_done_links_not_counted(net):
    """115차(사용자 11-24 「파일 이름 바운더리 링크만」): 어느 바운더리에도 안 든 골목 rst 2 링크(6)는 안 센다 — 99차 '바운더리 밖'
    실적 없앰. 배정 안 된 rst 링크 경고는 그대로."""
    r = compute_city(net, ROAD_K, LINK_K, [_b('A')], {3}, 'rst', {'배준호': _rst(l0=2, l1=0, l4=2, l6=2)}, {'배준호': []},
                     {}, '2026-11-14', oneway=NO_DIR, link_len=LEN)
    assert _counted(r) == {('alley', 0, 'A', 'rst')}
    assert r.daily_done['배준호']['alley_m'] == 100.0 and _row(r, 'A')['done_m'] == 100.0
    assert not any(w.startswith('어느 바운더리에도 배정 안 된 rst 링크') for w in r.warnings)  # 164차


def test_status_judged_only_by_own_named_rst(net):
    """100차(사용자 11-15 「txt 이름은 바운더리 ID 그대로」): A.txt.rst에 이웃 B의 가장자리 링크(5)가 완료로 들어 있어도 B는
    판정 안 함(행 없음). 115차: 링크 5도 안 센다, 바운더리 이름이 아닌 rst(x.rst)는 아무것도 안 센다(경고)."""
    def box(y0, y1):
        return [[m2deg(x, y) for x, y in [(0, y0), (0, y1), (300, y1), (300, y0), (0, y0)]]]
    kw = dict(status_auto=None, start_auto=None, end_auto=None, manual_done=False, manual_day=None)
    bs = [BoundaryIn('ZD_001', 'alley', box(0, 120), 1.0, **kw), BoundaryIn('ZD_002', 'alley', box(130, 300), 1.0, **kw)]

    def run(fn):
        r = _rst(l0=2, l1=2, l2=2, l5=2)[0]
        return compute_city(net, ROAD_K, LINK_K, bs, {3}, 'rst', {'배준호': [RstLinks(r.idx, r.status, r.lon, r.lat, fn)]},
                            {'배준호': []}, {}, DAY, oneway=NO_DIR, link_len=LEN)
    own = run('/tmp/zd_001.txt.rst')
    assert _row(own, 'ZD_001')['status'] == '완료'
    assert 'ZD_002' not in {r['bid'] for r in own.rows}
    assert {c[2] for c in _counted(own)} == {'ZD_001'}  # 115차: 이웃 링크 5는 안 센다
    assert not any(w.startswith('바운더리 이름이 아닌 rst') for w in own.warnings)
    loose = run('x.rst')
    assert (loose.rows, loose.counted) == ([], []) and loose.daily_done['배준호']['done_m'] == 0
    assert any(w.startswith('바운더리 이름이 아닌 rst 1개') and '배준호 x.rst' in w for w in loose.warnings)
    # Codex: 점 있는 이름은 끝의 .txt.rst만 뗀다 — ZD_001.1.txt.rst는 ZD_001 것이 아니다(이름 아닌 rst로 경고)
    assert any(w.startswith('바운더리 이름이 아닌 rst 1개') for w in run('ZD_001.1.txt.rst').warnings)
    assert _row(run('ZD_001.RST'), 'ZD_001')['status'] == '완료'
    # 메인 묶음 이름의 rst(M-1.txt.rst)는 골목 바운더리를 판정하지 않는다
    bs.append(BoundaryIn('M-1', 'main', box(0, 300), 1.0, **kw))
    m = run('M-1.txt.rst')
    assert not any(r['bid'].startswith('ZD') for r in m.rows) and not any(c[0] == 'alley' for c in _counted(m))


def test_main_gps_daily_km_is_driven_link_length(net, tmp_path):
    """100차(사용자 11-15 「메인도로는 링크랑 gpslog랑 매칭」): 메인 GPS 방식 일일거리 = 그날 달린 메인 링크 길이 합.
    메인 묶음 이름의 rst만 올린 날은 골목 바운더리 넓이로 재지 않는다."""
    bs = [_b('A'), _b('M', 'main', assignee='배준호')]
    gps = _gps_on(tmp_path, 7) + _gps_on(tmp_path, 0, 'GPS2.txt')  # 메인 7 + 골목 0
    assert _run(net, bs, [], gps, main_calc='gps').daily_km['배준호'] == pytest.approx(0.1)  # 7만(골목 구역 없음)
    r = _rst(l0=2)[0]
    m_rst = [RstLinks(r.idx, r.status, r.lon, r.lat, 'M.txt.rst')]
    assert _run(net, bs, m_rst, gps, main_calc='gps').daily_km['배준호'] == pytest.approx(0.1)
    a_rst = [RstLinks(r.idx, r.status, r.lon, r.lat, 'A.txt.rst')]
    assert _run(net, bs, a_rst, gps, main_calc='gps').daily_km['배준호'] == pytest.approx(0.2, abs=0.003)  # 7 + A 안 궤적
    # 메인 txt 이름은 'M-'를 뗀다(M → M.txt가 아니라 'M-1' → '1.txt'): '1.txt.rst'도 메인 묶음 M-1 것 — 골목 판정 안 함
    bs2 = [_b('A'), _b('M-1', 'main', assignee='배준호')]
    one = [RstLinks(r.idx, r.status, r.lon, r.lat, '1.txt.rst')]
    res = _run(net, bs2, one, gps, main_calc='gps')
    assert res.daily_km['배준호'] == pytest.approx(0.1) and 'A' not in {x['bid'] for x in res.rows}
    # 할당 안 된(담당 없는) 메인 묶음은 일일거리에 안 든다
    assert _run(net, [_b('A'), _b('M', 'main')], [], gps, main_calc='gps').daily_km['배준호'] == 0.0


def test_b115_only_file_named_boundary(net):
    """115차(사용자 11-24 「rst랑 조사db를 올리면 진행중이 아닌 바운더리도 진행중으로 바뀌는 게 있어」 → 「파일 이름 바운더리 링크만」 —
    최호진 ZD_160.txt.rst에 든 ZD_093 링크로 ZD_093이 진행중): 진행중·시작일·센 링크·연장·실적은 그 이름의 rst에서만."""
    def run(fn, **kw):
        return _run(net, [_b('A', **kw)], _rst(fn, l0=2, l1=0))
    for fn in ('x.rst', 'ZD_160.txt.rst', 'B.txt.rst', 'A.1.txt.rst'):  # 이름 아님·모르는 bid·다른 바운더리 이름
        r = run(fn)
        assert (r.rows, r.counted) == ([], []), fn
        assert r.daily_done['배준호']['done_m'] == 0 and r.daily_km['배준호'] == 0.0
        assert any(w.startswith('바운더리 이름이 아닌 rst 1개') and fn in w for w in r.warnings), fn
    for fn in ('A.txt.rst', '/tmp/a.TXT.RST', 'A.rst', 'A'):  # 대소문자 무시, .txt.rst·.rst·확장자 없음
        r = run(fn)
        row = _row(r, 'A')
        assert (row['status'], row['start'], row['done_m']) == ('진행중', DAY, 100), fn
        assert _counted(r) == {('alley', 0, 'A', 'rst')} and r.daily_done['배준호']['alley_m'] == 100.0
        assert not any(w.startswith('바운더리 이름이 아닌 rst') for w in r.warnings)
    # 이웃: A.txt.rst에 든 B 링크는 B를 진행중으로 안 만들고 어디에도 안 센다 — B.txt.rst가 오면 B
    def box(y0, y1):
        return [[m2deg(x, y) for x, y in [(0, y0), (0, y1), (300, y1), (300, y0), (0, y0)]]]
    kw = dict(status_auto=None, start_auto=None, end_auto=None, manual_done=False, manual_day=None)
    bs = [BoundaryIn('A', 'alley', box(0, 120), 1.0, **kw), BoundaryIn('B', 'alley', box(130, 300), 1.0, **kw)]
    links = _rst(l0=2, l1=0, l5=2)[0]
    a = [RstLinks(links.idx, links.status, links.lon, links.lat, 'A.txt.rst')]
    r = _run(net, bs, a)
    assert [x['bid'] for x in r.rows] == ['A'] and _counted(r) == {('alley', 0, 'A', 'rst')}
    r = _run(net, bs, a + [RstLinks(links.idx, links.status, links.lon, links.lat, 'B.txt.rst')])
    assert (_row(r, 'B')['status'], _row(r, 'B')['start']) == ('완료', DAY) and ('alley', 5, 'B', 'rst') in _counted(r)


def _band(bid, y0, y1, **kw):
    """148차: 가로 띠 모양 골목 바운더리(띠 안 링크만 배정) — A·C처럼 링크가 안 겹치는 두 바운더리용."""
    d = dict(status_auto=None, start_auto=None, end_auto=None, manual_done=False, manual_day=None)
    d.update(kw)
    ring = [[m2deg(x, y) for x, y in [(0, y0), (0, y1), (300, y1), (300, y0), (0, y0)]]]
    return BoundaryIn(bid, 'alley', ring, 12345.0, **d)


def test_b148_few_points_stay_planned_and_uncounted(net, monkeypatch):
    """148차: 꺼진 링크가 MIN_OFF 미만이면 진행예정·시작일 없음·아직 안 셈. 넘는 날 진행중, 쌓인 것을 센다."""
    import engine.compute_city as cc
    monkeypatch.setattr(cc, 'MIN_OFF', 3)
    r = _run(net, [_b('A')], _rst('A.txt.rst', l0=2, l1=2, l5=0))
    assert (_row(r, 'A')['status'], _row(r, 'A')['start'], _row(r, 'A')['done_m']) == ('진행예정', None, 200.0)
    assert r.counted == []
    # rst에 링크 2개만 들어 전부 2여도 완료 아님(꺼진 게 기준 미만) — 직전 바운더리 자동 완료도 안 일어난다
    assert _row(_run(net, [_b('A')], _rst('A.txt.rst', l0=2, l1=2)), 'A')['status'] == '진행예정'
    r = _run(net, [_b('A')], _rst('A.txt.rst', l0=2, l1=2, l2=2, l5=0))  # RK4 하나 더 꺼져 3개
    assert (_row(r, 'A')['status'], _row(r, 'A')['start']) == ('진행중', DAY)
    assert _counted(r) == {('alley', 0, 'A', 'rst'), ('alley', 1, 'A', 'rst')}


def test_b148_new_boundary_completes_previous(net):
    """148차: 일반 조사자가 새 바운더리(C)를 이 날 시작하면 앞 날부터 하던 A를 이 날 완료 — 배정 링크 전부를 센다."""
    a = _band('A', 75, 175, assignee='배준호', status_auto='진행중', start_auto='2026-11-04')  # 링크 2·3(RK4)
    c = _band('C', 0, 75, assignee='배준호')  # 링크 0·1
    r = _run(net, [a, c], _rst('C.txt.rst', l0=2, l1=0))
    assert (_row(r, 'C')['status'], _row(r, 'C')['start']) == ('진행중', DAY)
    ra = _row(r, 'A')
    assert (ra['status'], ra['end'], ra['done_m']) == ('완료', DAY, 200.0)
    assert {('alley', 2, 'A', 'done'), ('alley', 3, 'A', 'done')} <= _counted(r)
    assert r.daily_done['배준호']['done_boundaries'] == 1
    assert any('자동 완료' in w and 'A' in w for w in r.warnings)


def test_b164_late_auto_complete_end_is_last_work_day(net):
    """164차: 끝낸 날 다음 바운더리를 안 열고 며칠 뒤 열면, 하던 A의 완료일 = 마지막으로 실제 조사한 날(last_work). 완료 수는 이 날."""
    a = _band('A', 75, 175, assignee='배준호', status_auto='진행중', start_auto='2026-11-03')
    c = _band('C', 0, 75, assignee='배준호')
    r = compute_city(net, ROAD_K, LINK_K, [a, c], {3}, 'rst', {'배준호': _rst('C.txt.rst', l0=2, l1=0)}, {'배준호': []}, {},
                     DAY, oneway=NO_DIR, link_len=LEN, last_work={'A': '2026-11-04'})
    ra = _row(r, 'A')
    assert (ra['status'], ra['start'], ra['end']) == ('완료', '2026-11-03', '2026-11-04')
    assert r.daily_done['배준호']['done_boundaries'] == 1
    # 같은 날(last_work = 이 날 이후) 이면 그대로 이 날
    r = compute_city(net, ROAD_K, LINK_K, [a, c], {3}, 'rst', {'배준호': _rst('C.txt.rst', l0=2, l1=0)}, {'배준호': []}, {},
                     DAY, oneway=NO_DIR, link_len=LEN, last_work={'A': DAY})
    assert _row(r, 'A')['end'] == DAY


def test_1201_auto_complete_worked_today_ends_today(net):
    """12-01(ZD_091·ZD_105): 하던 A를 이 날도 조사(A rst에 이 날 센 링크)하고 C를 열면 완료일 = 이 날(앞 날 last_work 아님).
    그 뒤 다시 계산(A가 이미 완료·완료일 = last_work로 저장됨)해도 다시 끝내 연장 전부·완료일 이 날."""
    a = _band('A', 75, 175, assignee='배준호', status_auto='진행중', start_auto='2026-11-03')
    c = _band('C', 0, 75, assignee='배준호')
    rst = {'배준호': _rst('A.txt.rst', l2=2, l3=0) + _rst('C.txt.rst', l0=2, l1=0)}
    run = lambda bs: compute_city(net, ROAD_K, LINK_K, bs, {3}, 'rst', rst, {'배준호': []}, {},  # noqa: E731
                                  DAY, oneway=NO_DIR, link_len=LEN, last_work={'A': '2026-11-04'})
    ra = _row(run([a, c]), 'A')
    assert (ra['status'], ra['end'], ra['done_m']) == ('완료', DAY, 200.0)
    stale = _band('A', 75, 175, assignee='배준호', status_auto='완료', start_auto='2026-11-03', end_auto='2026-11-04')
    ra = _row(run([stale, c]), 'A')
    assert (ra['status'], ra['end'], ra['done_m']) == ('완료', DAY, 200.0)


def test_b178_auto_end_skips_off_days(net):
    """178차(사용자 「주말은 카운터 하면 안되고」 → 완료일): 자동 완료일이 휴무일이면 앞 근무일로 — 시작일 앞으로는 안 감.
    다시 계산(저장된 완료일 = 당긴 날)해도 다시 끝내 연장 전부·같은 완료일(12-01 ZD_091 규칙 유지)."""
    from engine.compute_city import workday_on_or_before
    off = {'2026-11-05', '2026-11-04'}.__contains__  # 목(DAY)·수 휴무
    assert workday_on_or_before('2026-11-05', off) == '2026-11-03' and workday_on_or_before('2026-11-05', None) == '2026-11-05'
    assert workday_on_or_before('2026-11-03', off) == '2026-11-03'
    a = _band('A', 75, 175, assignee='배준호', status_auto='진행중', start_auto='2026-11-02')
    c = _band('C', 0, 75, assignee='배준호')
    rst = {'배준호': _rst('A.txt.rst', l2=2, l3=0) + _rst('C.txt.rst', l0=2, l1=0)}
    run = lambda bs, off=off: compute_city(net, ROAD_K, LINK_K, bs, {3}, 'rst', rst, {'배준호': []}, {},  # noqa: E731
                                           DAY, oneway=NO_DIR, link_len=LEN, last_work={'A': '2026-11-04'}, off_day=off)
    ra = _row(run([a, c]), 'A')
    assert (ra['status'], ra['end'], ra['done_m']) == ('완료', '2026-11-03', 200.0)
    stale = _band('A', 75, 175, assignee='배준호', status_auto='완료', start_auto='2026-11-02', end_auto='2026-11-03')
    ra = _row(run([stale, c]), 'A')
    assert (ra['status'], ra['end'], ra['done_m']) == ('완료', '2026-11-03', 200.0)
    # 시작일이 휴무일 사이면 시작일 앞으로 당기지 않는다
    late = _band('A', 75, 175, assignee='배준호', status_auto='진행중', start_auto='2026-11-04')
    assert _row(run([late, c]), 'A')['end'] == DAY


def test_b178_rst_complete_end_ignores_stale_saved_date(net):
    """178차 조사(ZD_095): rst로 완료 판정한 날의 완료일 = 이 날 조사했으면 이 날 — 예전에 잘못 저장된 앞 날짜(end_auto)를 붙잡지 않는다.
    이 날 조사한 게 없으면(같은 rst 다시 올림) 마지막으로 조사한 날."""
    stale = _band('C', 0, 75, assignee='배준호', status_auto='완료', start_auto='2026-11-02', end_auto='2026-11-03')  # 링크 0·1
    run = lambda prior=None, lw=None: compute_city(  # noqa: E731
        net, ROAD_K, LINK_K, [stale], {3}, 'rst', {'배준호': _rst('C.txt.rst', l0=2, l1=2)}, {'배준호': []},
        dict.fromkeys(prior or {}, 'C'), DAY, oneway=NO_DIR, link_len=LEN, counted_prior=prior, last_work=lw)
    r0 = run()
    assert (_row(r0, 'C')['status'], _row(r0, 'C')['end']) == ('완료', DAY), r0.rows  # 옛 11-03 아님
    prior = {('alley', 0): 'rst', ('alley', 1): 'rst'}  # 다 앞 날 센 것 — 같은 rst를 다시 올림
    r = run(prior, {'C': '2026-11-04'})
    assert (_row(r, 'C')['status'], _row(r, 'C')['end']) == ('완료', '2026-11-04'), r.rows


def test_b178_off_day_from_settings():
    from ci.compute import off_day_from
    f = off_day_from({'weekly': [5, 6], 'dates': [{'day': '2026-12-03', 'note': 'x'}]})  # 금·토 + 지정일
    assert f('2026-12-04') and f('2026-12-05') and f('2026-12-03') and not f('2026-12-02')
    assert off_day_from(None) is None and off_day_from({'weekly': 'x', 'dates': []}) is None


def test_b151_two_new_same_day_gps_order(net, monkeypatch, tmp_path):
    """151차: 같은 날 둘 다 새로 시작 → 꺼진 링크 근처 GPS 시각이 이른 것 자동 완료, 늦은 것 진행중.
    A의 안 꺼진 링크 3을 먼저 지나간 것(다른 걸 하다 지나감)은 순서에 안 든다."""
    import engine.compute_city as cc
    monkeypatch.setattr(cc, 'MIN_OFF', 1)
    bands = [_band('A', 75, 175, assignee='배준호'), _band('C', 0, 75, assignee='배준호')]
    rst = _rst('A.txt.rst', l2=2, l3=0) + _rst('C.txt.rst', l0=2, l1=0)
    line = lambda y: [(x, y) for x in range(10, 111, 5)]
    gps = [write_gps(tmp_path / 'g1.txt', line(150) + line(10) + line(100))]  # A 지나감 → C 조사 → A 조사
    r = _run(net, bands, rst, gps=gps)
    assert _row(r, 'C')['status'] == '완료' and _row(r, 'A')['status'] == '진행중'
    assert any('배준호 C' in w and 'C 10:00 → A 10:00' in w for w in r.warnings), r.warnings
    gps = [write_gps(tmp_path / 'g2.txt', line(100) + line(10))]  # A 먼저 → C
    r = _run(net, bands, rst, gps=gps)
    assert _row(r, 'A')['status'] == '완료' and _row(r, 'C')['status'] == '진행중'
    r = _run(net, bands, rst)  # GPS 없음 → 둘 다 그대로 + 경고
    assert _row(r, 'A')['status'] == '진행중' and _row(r, 'C')['status'] == '진행중'
    assert any('GPS 시각을 못 구함' in w for w in r.warnings)


def test_b148_no_auto_complete_cases(net, monkeypatch):
    """148차: 새 것이 진행예정(꺼진 게 적음)·새 것이 아니라 하던 것을 이어서 함 → 하던 바운더리 그대로."""
    import engine.compute_city as cc
    prev = dict(assignee='배준호', status_auto='진행중', start_auto='2026-11-04')
    monkeypatch.setattr(cc, 'MIN_OFF', 2)
    r = _run(net, [_band('A', 75, 175, **prev), _band('C', 0, 75, assignee='배준호')], _rst('C.txt.rst', l0=2, l1=0))
    assert _row(r, 'C')['status'] == '진행예정' and not any(x['bid'] == 'A' for x in r.rows)
    monkeypatch.setattr(cc, 'MIN_OFF', 1)
    r = _run(net, [_band('A', 75, 175, field=True, **prev), _band('C', 0, 75, assignee='배준호', field=True)],
             _rst('C.txt.rst', l0=2, l1=0))
    assert _row(r, 'A')['status'] == '완료' and r.field_checks == ['A']  # 150차: 현장 조사자도 완료 + [현장 완료] 체크
    r = _run(net, [_band('A', 75, 175, field=True, field_done=True, **prev), _band('C', 0, 75, assignee='배준호', field=True)],
             _rst('C.txt.rst', l0=2, l1=0))
    assert _row(r, 'A')['status'] == '완료' and r.field_checks == []  # 이미 체크돼 있으면 그대로
    r = _run(net, [_band('A', 75, 175, **prev), _band('C', 0, 75, assignee='배준호', start_auto='2026-11-03')],
             _rst('C.txt.rst', l0=2, l1=0))
    assert not any(x['bid'] == 'A' for x in r.rows)  # C도 앞 날부터 하던 것 — 새로 연 게 아님


def test_1219_empty_force_set_changes_nothing(net, tmp_path):
    """12-19 다시 쌓기(compute_rebuild): 목록이 비었거나 그날 증거가 있는 바운더리만 들었으면 결과가 예전과 똑같다."""
    far = BoundaryIn('Z', 'alley', [[m2deg(x, y) for x, y in [(500, 500), (500, 600), (600, 600), (600, 500), (500, 500)]]],
                     0.0, '진행중', '2026-11-01', None, False, None)
    cases = [
        dict(boundaries=[_b('A', start_auto='2026-11-04', assignee='배준호'), far,
                         _b('M', 'main', manual_done=True, manual_day=DAY, status_auto='진행중', assignee='맹수영')],
             rst=_rst(l1=2), counted={('alley', 0): 'A'}),
        dict(boundaries=[_b('A'), far], rst=[], counted={('alley', 0): 'A'}, prior={('alley', 0): 'rst'}),
        dict(boundaries=[_b('M', 'main')], rst=_rst('M.txt.rst', l4=0, l7=2), gps=_gps_on(tmp_path, 4),
             counted={('main', 4): 'M'}, main_calc='gps', prior={('main', 4): 'gps'}),
    ]
    for c in cases:
        base = _run(net, **c)
        assert _run(net, **c, force=set()) == base
        assert _run(net, **c, force=None) == base
    assert _run(net, **cases[0], force={'A', 'M'}) == _run(net, **cases[0])  # 그날 증거가 있으면 원래 줄 그대로


def test_1219_forced_bid_without_rst_gets_row_from_counted_links(net):
    """12-19: 목록에 든 바운더리는 그날 rst·GPS가 없어도 앞 날까지 센 링크로 줄을 낸다(조사DB 삭제 뒤 다시 쌓기).
    새로 세는 링크는 없고(그날 실적 그대로), 완료 판정은 그날 증거가 있을 때만."""
    prior = {('alley', 0): 'rst'}
    a = _b('A', start_auto='2026-11-04', assignee='배준호')
    assert _run(net, [a], [], counted=prior, prior=prior).rows == []  # 목록 밖 = 예전 그대로(줄 없음)
    r = _run(net, [a], [], counted=prior, prior=prior, force={'A'})
    assert r.rows == [{'bid': 'A', 'status': '진행중', 'done_m': 100.0, 'done_rk4_m': 0.0, 'start': '2026-11-04', 'end': None}]
    assert r.counted == [] and r.progress_link_idx == {'A': {0}}
    # 앞 날 센 것도 없음 = 처음부터 안 한 것
    r = _run(net, [_b('A')], [], force={'A'})
    assert r.rows == [{'bid': 'A', 'status': '진행예정', 'done_m': 0.0, 'done_rk4_m': 0.0, 'start': None, 'end': None}]
    # 앞 날에 RK4 아닌 링크를 다 셌어도 그날 증거 없이 완료로 올리지 않는다
    every = {('alley', i): 'rst' for i in (0, 1, 5)}
    r = _run(net, [a], [], counted=every, prior=every, force={'A'})
    assert (r.rows[0]['status'], r.rows[0]['done_m'], r.rows[0]['end']) == ('진행중', 300.0, None)
    # 사람이 완료한(동결) 바운더리는 서버가 값을 무시하므로 줄을 안 낸다
    assert _run(net, [_b('A', frozen=True)], [], counted=prior, prior=prior, force={'A'}).rows == []
    # 메인 GPS 방식: 앞 날 GPS로 센 링크
    m = _b('M', 'main', start_auto='2026-11-03')
    r = _run(net, [m], [], counted={('main', 4): 'M'}, prior={('main', 4): 'gps'}, main_calc='gps', force={'M'})
    assert r.rows == [{'bid': 'M', 'status': '진행중', 'done_m': 100.0, 'done_rk4_m': 0.0, 'start': '2026-11-03', 'end': None}]
