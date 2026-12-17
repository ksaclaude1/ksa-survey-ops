"""12-17 run 486: Supabase 앞단(Cloudflare) 521에도 다시 해서 계산 결과를 적는다."""
import io
import json
import urllib.error

from ci.supa import Supa


class _Resp(io.BytesIO):
    headers = {}

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_cloudflare_5xx_is_retried_for_finish():
    calls = []

    def urlopen(req, timeout):
        calls.append(req.full_url)
        if len(calls) < 3:
            raise urllib.error.HTTPError(req.full_url, 521 if len(calls) == 1 else 520, 'x', {}, io.BytesIO(b'{}'))
        return _Resp(json.dumps(None).encode())

    Supa('https://p.supabase.test', 'k', urlopen=urlopen).rpc('compute_run_finish', {'p_run': 486})
    assert len(calls) == 3  # 521 → 520 → 성공
