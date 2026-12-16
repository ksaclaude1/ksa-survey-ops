"""Supabase PostgREST — RPC 호출과 실행 기록 읽기 (서비스 키). 키는 로그·예외 메시지에 넣지 않는다."""
from __future__ import annotations

import gzip
import json
import urllib.error
import urllib.request

TIMEOUT = 120


class SupaError(RuntimeError):
    pass


def dumps(obj) -> bytes:
    """numpy 정수·실수(.item())도 JSON 숫자로."""
    def default(o):
        if hasattr(o, 'item'):
            return o.item()
        raise TypeError(f'JSON으로 못 바꿈: {type(o).__name__}')
    return json.dumps(obj, ensure_ascii=False, default=default).encode()


class Supa:
    def __init__(self, url: str, key: str, urlopen=urllib.request.urlopen):
        self.url = url.rstrip('/')
        # 105차 전송량: gzip 요청 — compute_targets처럼 수십 MB JSON이 몇 MB로(urllib은 기본으로 안 보냄).
        self._hdr = {'apikey': key, 'Authorization': f'Bearer {key}', 'Content-Type': 'application/json',
                     'Accept-Encoding': 'gzip'}
        self._open = urlopen

    def _req(self, method: str, path: str, body=None, what: str = ''):
        req = urllib.request.Request(self.url + path, data=None if body is None else dumps(body),
                                     headers=self._hdr, method=method)
        try:
            with self._open(req, timeout=TIMEOUT) as r:
                raw = r.read()
                hdrs = getattr(r, 'headers', None)
                if hdrs is not None and (hdrs.get('Content-Encoding') or '').lower() == 'gzip':
                    raw = gzip.decompress(raw)
        except urllib.error.HTTPError as e:
            try:
                msg = str(json.loads(e.read()).get('message', '-'))[:200]
            except Exception:
                msg = '-'
            raise SupaError(f'supabase {what} {e.code} {msg}') from None
        except urllib.error.URLError:
            raise SupaError(f'supabase {what} 네트워크 오류') from None
        return json.loads(raw) if raw else None

    def rpc(self, name: str, params: dict):
        return self._req('POST', f'/rest/v1/rpc/{name}', params, name)

    def ok_days(self, after: str, until: str) -> list[str]:
        """after < day <= until 중 끝난 실행(ok·failed)이 있던 날, 오름차순 (RPC compute_ok_days)."""
        return list(self.rpc('compute_ok_days', {'p_after': after, 'p_until': until}) or [])

    def late_manual(self, after: str, until: str) -> list[dict]:
        """after <= day < until, 사람 완료일의 계산 기록이 아직 성공 안 한(manual_rk4_day가 다른) 바운더리 [{day, city_id, bid}] (RPC compute_late_manual_days, 6차 C)."""
        return list(self.rpc('compute_late_manual_days', {'p_after': after, 'p_until': until}) or [])

    def boundaries(self, city_id: int) -> list[dict]:
        """계산 기록 뒤 보이는 값(사람·자동 중 이긴 상태·날짜) — 시트 기록용 (RPC compute_city_boundaries)."""
        return list(self.rpc('compute_city_boundaries', {'p_city': city_id}) or [])

    def day_ok(self, day: str) -> bool:
        """그 날 이미 'ok' 실행이 있는지 — cron deadline이 compute_targets 전에 확인(--if-not-done, RPC compute_day_ok)."""
        return bool(self.rpc('compute_day_ok', {'p_day': day}))

    def queued_runs(self) -> list[dict]:
        """아직 아무 러너도 안 집은 run [{id, day, reason}], id 오름차순 (RPC compute_queued_runs, 리뷰 I1)."""
        return list(self.rpc('compute_queued_runs', {}) or [])
