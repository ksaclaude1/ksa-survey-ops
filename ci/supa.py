"""Supabase PostgREST — RPC 호출과 실행 기록 읽기 (서비스 키). 키는 로그·예외 메시지에 넣지 않는다."""
from __future__ import annotations

import gzip
import http.client
import json
import logging
import os
import time
import urllib.error
import urllib.request

log = logging.getLogger('ci.supa')

TIMEOUT = 120

# 12-17 점검: 잠깐 오류(429·5xx·시간 초과·연결 끊김)는 5·20·60초 뒤 다시(모두 4번). 읽기·같은 걸 다시 해도 같은 RPC만(RETRY_RPCS).
RETRY_DELAYS_S = (5, 20, 60)
# 12-17 run 486: Supabase 앞단(Cloudflare)이 521을 내 계산 결과도 실패 정리도 못 적고 'running'으로 남았다 — 5xx 전부(520~524 포함)
RETRY_CODES = frozenset({429, *range(500, 600)})
# 읽기 시간 초과는 URLError가 아니라 TimeoutError 그대로, 끊긴 응답은 http.client 예외 — 다 네트워크 오류로 본다
NET_ERRORS = (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException)
# 다시 불러도 결과가 같은 RPC — 읽기 + 상태 덮어쓰기(finish·abort)
RETRY_RPCS = frozenset({
    'compute_ok_days', 'compute_late_manual_days', 'compute_city_boundaries', 'compute_day_ok', 'compute_queued_runs',
    'compute_targets', 'sheet_only_city_ids', 'sheet_write_context', 'compute_alley_rule_done', 'compute_alley_rule_v3_done',
    'compute_holidays', 'compute_sheet_km', 'compute_run_finish', 'api_webhooks_for', 'compute_rebuild_bids', 'compute_rebuild_done',
    'etc_merge_day_status', 'etc_merge_pending', 'etc_merge_abort',
    'control_info_today', 'control_info_cities', 'control_info_last', 'control_info_par', 'control_info_abort',
})


def _sleep(s: float) -> None:  # 테스트가 바꿔 끼운다(tests/conftest.py)
    time.sleep(s)


def transient(e: BaseException) -> bool:
    """잠깐 오류인가 — 다시 하면 될 수 있는 것."""
    if isinstance(e, urllib.error.HTTPError):
        return e.code in RETRY_CODES
    return isinstance(e, NET_ERRORS) or bool(getattr(e, 'transient', False))


def with_retry(fn, what: str = ''):
    """fn()을 잠깐 오류면 RETRY_DELAYS_S 간격으로 다시. 마지막 오류는 그대로 던진다."""
    for wait in (*RETRY_DELAYS_S, None):
        try:
            return fn()
        except Exception as e:
            if wait is None or not transient(e):
                raise
            log.warning('%s 잠깐 오류(%s) — %s초 뒤 다시', what, type(e).__name__ if isinstance(e, NET_ERRORS) else e, wait)
            _sleep(wait)


class SupaError(RuntimeError):
    def __init__(self, msg: str, transient: bool = False):
        super().__init__(msg)
        self.transient = transient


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
            raise SupaError(f'supabase {what} {e.code} {msg}', e.code in RETRY_CODES) from None
        except NET_ERRORS:
            raise SupaError(f'supabase {what} 네트워크 오류', True) from None
        return json.loads(raw) if raw else None

    def rpc(self, name: str, params: dict):
        call = lambda: self._req('POST', f'/rest/v1/rpc/{name}', params, name)  # noqa: E731
        return with_retry(call, f'supabase {name}') if name in RETRY_RPCS else call()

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


def report(supa, place: str, message: str, detail: str = '') -> None:
    """12-17 점검: 사람이 손봐야 할 일 → app_error_report(서버가 30분 안 같은 것은 묶고 관리자에게 텔레그램). 절대 던지지 않는다.
    message = 무엇을 하면 되는지(한국어), detail = 오류 글(이미 비밀값을 가린 것만)."""
    try:
        who = f'{os.environ.get("GITHUB_WORKFLOW") or "ci"} #{os.environ.get("GITHUB_RUN_ID") or "-"}'
        supa.rpc('app_error_report', {'p_source': '러너', 'p_who': who, 'p_place': place, 'p_message': message[:500],
                                      'p_detail': (detail or '')[:2000]})
    except Exception as e:  # noqa: BLE001 — 알림이 실패해도 러너 일은 계속
        log.warning('오류 알림 못 보냄(%s): %s — %s', type(e).__name__, place, message)
