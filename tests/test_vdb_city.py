# 12-17 영상조사DB [도시]: 고른 도시가 video_complete에 실리고(없으면 안 실림), config에 기억된다.
from uploader import config
from uploader.video_db import VideoBroker


class _B:
    def __init__(self):
        self.sent = []

    def _post(self, body):
        self.sent.append(body)
        return {'missing': []}


def test_video_complete_carries_city():
    b = _B()
    VideoBroker(b, '말릭1', 7).complete('20261217', [], None, False)
    VideoBroker(b, '말릭1').complete('20261217', [], None, False)
    assert b.sent[0]['city_id'] == 7 and 'city_id' not in b.sent[1]


def test_vdb_city_is_saved_key():
    assert 'vdb_city' in config._ALLOWED_KEYS
