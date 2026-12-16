"""113차 [바운더리 완료]: 이번에 올릴 rst에서 알아본 바운더리만 — 이름 풀기, 고르기, 알아본 것 없음 안내, 요청 수."""
import os
import time

from uploader.collect import rst_bids
from uploader.messages import BD_NO_MATCH, BD_NO_RST
from tests.fake_broker import FakeBroker
from tests.test_webui_controller import DAY, env  # noqa: F401 — env는 pytest fixture


def test_rst_bids_names():
    rels = ['rst/ZD_012.txt.rst', 'rst/ZD_012.txt', 'rst/zd_013.TXT.RST', 'rst/B-1.rst', 'rst/odd.name.txt.rst',
            'DB/etc.db', 'rst/.rst', 'rst/' + 'x' * 61 + '.rst']
    assert rst_bids(rels) == sorted(['B-1', 'ZD_012', 'ZD_012.txt', 'odd.name', 'odd.name.txt', 'zd_013', 'zd_013.TXT'])
    assert rst_bids([]) == [] and rst_bids(['Link/a.link']) == []


def _rst(tmp_path, *names):
    d = tmp_path / 'rst'
    d.mkdir(exist_ok=True)
    t = time.mktime(time.strptime(DAY, '%Y%m%d')) + 12 * 3600  # 그날 만든 파일만 모은다
    for n in names:
        (d / n).write_bytes(b'r')
        os.utime(d / n, (t, t))
    return str(d)


def test_no_rst_note_without_request(env):
    make, _, _ = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb)
        c.state()
        assert c.boundaries() == {'boundaries': {'boundaries': [], 'note': BD_NO_RST}}
        assert fb.bd_calls == []  # 알아본 rst가 없으면 중개 함수를 안 부른다


def test_only_recognized_bids_one_request(env):
    make, _, tmp_path = env
    with FakeBroker(token='t') as fb:
        fb.bd_list['cities'] = [{'id': 1, 'name': '리야드'}, {'id': 2, 'name': '제다'}]
        row = {'kind': 'alley', 'assignee': '배준호', 'status': '진행중', 'field': False, 'field_done': False, 'video_done': False}
        fb.bd_list['boundaries'] = [{**row, 'bid': 'ZD_012', 'city_id': 2}, {**row, 'bid': 'RY_001', 'city_id': 1},
                                    {**row, 'bid': 'ZD_099', 'city_id': 2}]
        c = make(fb=fb, rst_dir=_rst(tmp_path, 'ZD_012.txt.rst', 'ZD_012.txt', 'RY_001.rst'))
        c.state()
        got = c.boundaries()['boundaries']
        assert [(b['city'], b['bid']) for b in got['boundaries']] == [('제다', 'ZD_012'), ('리야드', 'RY_001')]
        assert got['note'] is None
        assert len(fb.bd_calls) == 1 and fb.bd_calls[0]['bids'] == ['RY_001', 'ZD_012', 'ZD_012.txt']


def test_rst_without_matching_boundary_note(env):
    make, _, tmp_path = env
    with FakeBroker(token='t') as fb:
        c = make(fb=fb, rst_dir=_rst(tmp_path, 'NOPE.txt.rst'))
        c.state()
        assert c.boundaries()['boundaries']['note'] == BD_NO_MATCH
