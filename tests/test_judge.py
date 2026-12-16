import numpy as np
import pytest

from engine.boundary import load_boundaries
from engine.judge import judge
from engine.rst import RstLinks
from tests.helpers import make_two_boundaries

L = np.full(10, 100.0)


@pytest.fixture
def bs(tmp_path):
    return load_boundaries(make_two_boundaries(tmp_path))


def rst(idx, status, at):
    n = len(idx)
    return RstLinks(np.array(idx, dtype='<u4'), np.array(status, dtype='<u4'),
                    np.full(n, at[0]), np.full(n, at[1]), 'test.rst')


def test_complete_and_in_progress(bs):
    a = rst([1, 2, 3], [2, 2, 2], at=(46.05, 24.05))
    b = rst([4, 5], [2, 0], at=(46.15, 24.05))
    r = judge({'배준호': [a], '맹수영': [b]}, bs, L, prev_done=set())
    assert r.boundaries['RY_02_000'].status == '완료' and r.boundaries['RY_02_000'].total_m == 300
    assert r.boundaries['RY_02_001'].status == '진행중'
    assert (r.boundaries['RY_02_001'].done_m, r.boundaries['RY_02_001'].todo_idx) == (100, {5})
    assert r.surveyor_boundaries == {'배준호': {'RY_02_000'}, '맹수영': {'RY_02_001'}}


def test_duplicate_link_counted_once(bs):
    old = rst([1, 2], [2, 0], at=(46.05, 24.05))
    new = rst([2, 3], [2, 2], at=(46.05, 24.05))
    r = judge({'배준호': [old, new]}, bs, L, prev_done=set())
    br = r.boundaries['RY_02_000']
    assert (br.n_links, br.total_m, br.status) == (3, 300, '완료')


def test_new_done_is_diff_from_prev(bs):
    r = judge({'배준호': [rst([1, 2, 3], [2, 2, 0], at=(46.05, 24.05))]}, bs, L, prev_done={1})
    assert r.new_done_idx == {2}


def test_unassigned_links_reported(bs):
    r = judge({'배준호': [rst([1, 2], [2, 2], at=(50.0, 30.0))]}, bs, L, prev_done=set())
    assert r.unassigned == 2 and r.boundaries == {}


def test_done_all_keeps_prev_when_surveyor_absent(bs):
    """C1: 1일차 a·b 완료 → 2일차 b만 → 3일차 a 복귀 시 a의 링크를 '오늘 신규'로 다시 세지 않는다."""
    a = rst([1], [2], at=(46.05, 24.05))
    b = rst([3], [2], at=(46.05, 24.05))
    d1 = judge({'a': [a], 'b': [b]}, bs, L, prev_done=set())
    d2 = judge({'b': [b]}, bs, L, prev_done=d1.done_idx_all, prev_links=d1.link_boundary)
    d3 = judge({'a': [a], 'b': [b]}, bs, L, prev_done=d2.done_idx_all, prev_links=d2.link_boundary)
    assert d3.new_done_idx == set()


def test_absent_surveyor_links_still_count(bs):
    """I1: a(링크1 미조사)가 안 올린 날에도 바운더리는 진행중·300m 그대로."""
    a = rst([1], [0], at=(46.05, 24.05))
    b = rst([2, 3], [2, 2], at=(46.05, 24.05))
    d1 = judge({'a': [a], 'b': [b]}, bs, L, prev_done=set())
    d2 = judge({'b': [b]}, bs, L, prev_done=d1.done_idx_all, prev_links=d1.link_boundary)
    br = d2.boundaries['RY_02_000']
    assert (br.status, br.total_m) == ('진행중', 300)


def test_prev_summary_with_deleted_bid_does_not_crash(bs):
    """16차: 옛 CLI(run_day --prev-summary)의 어제 summary.json이 지운 바운더리 이름을 들고 있어도 멈추지 않는다 —
    그 이름은 결과에 그대로 남는다(운영 계산 ci/compute.py는 summary.json을 다시 읽지 않는다)."""
    r = judge({'배준호': [rst([1], [2], at=(46.05, 24.05))]}, bs, L, prev_done={7}, prev_links={7: 'GONE'})
    assert r.boundaries['RY_02_000'].status == '완료'
    assert r.boundaries['GONE'].status == '완료' and r.link_boundary[7] == 'GONE'
