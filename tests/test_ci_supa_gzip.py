"""105차 전송량: Supa가 gzip을 요청하고, gzip 응답은 풀어서·평문 응답은 그대로 읽는다."""
import gzip
import json

from ci.supa import Supa


class _R:
    def __init__(self, raw, enc=None):
        self._raw, self.headers = raw, {'Content-Encoding': enc} if enc else {}

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_supa_asks_gzip_and_decodes():
    body = {'cities': [{'id': i, 'name': '제다'} for i in range(50)]}
    sent = []

    def op(req, timeout):
        sent.append(req)
        return _R(gzip.compress(json.dumps(body).encode()), 'gzip')

    assert Supa('https://x', 'k', urlopen=op).rpc('compute_targets', {}) == body
    assert sent[0].get_header('Accept-encoding') == 'gzip'


def test_supa_plain_response_still_works():
    assert Supa('https://x', 'k', urlopen=lambda r, timeout: _R(b'[1,2]')).rpc('x', {}) == [1, 2]
