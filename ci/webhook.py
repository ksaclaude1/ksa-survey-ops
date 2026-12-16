"""10차 웹훅 보내기(러너 쪽) — supabase/functions/upload-session/webhook.ts와 같은 서명 규칙(test vector로 대조).

X-KSA-Timestamp: 유닉스 초, X-KSA-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + 본문)>.
러너는 계산이 먼저다(리뷰 C1): run()은 compute.finished를 줄에 넣기만 하고(queue_compute_finished), main() 맨 끝에
flush()가 프로세스 전체 시간 예산(기본 120초) 안에서 웹훅마다 병렬로 보낸다. 실패(네트워크·시간 초과·408·429·5xx)면
10초·30초 뒤 다시 — 그 대기가 예산을 넘으면 건너뛴다. 다른 4xx는 다시 안 보낸다. 시도가 실패할 때마다 결과를 기록한다.
놓친 알림은 조회 API(updated_since)로 맞춘다. 비밀값·URL·응답 본문은 로그에 남기지 않는다.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import json
import logging
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

log = logging.getLogger('ci.webhook')

RETRY_DELAYS_S = (10, 30)
TIMEOUT = 10
BUDGET_S = 120

_pending: list[tuple[int, list[str], str]] = []  # (run_id, 기록한 도시, since) — main()이 flush


def signature(secret: str, timestamp: int, body: bytes) -> str:
    return 'sha256=' + hmac.new(secret.encode(), f'{timestamp}.'.encode() + body, hashlib.sha256).hexdigest()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **kw):  # 다른 주소로 넘기면 따라가지 않는다(본문·서명을 엉뚱한 곳에 안 보내게)
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def deliver(hook: dict, event: str, delivery_id: str, body: bytes, *, urlopen=_opener.open, sleep=time.sleep,
            now=time.time, clock=time.monotonic, deadline: float | None = None, delays=RETRY_DELAYS_S,
            on_fail=lambda status, err: None) -> tuple[int | None, str | None]:
    """(받는 쪽 HTTP 상태 또는 None, 오류 글 또는 None). deadline = clock() 기준 끝 시각(없으면 제한 없음)."""
    last: tuple[int | None, str | None] = (None, 'budget')
    for attempt in range(len(delays) + 1):
        if attempt:
            wait = delays[attempt - 1]
            if deadline is not None and clock() + wait >= deadline:
                break
            sleep(wait)
        left = TIMEOUT if deadline is None else min(TIMEOUT, deadline - clock())
        if left <= 0:
            break
        ts = int(now())
        req = urllib.request.Request(hook['url'], data=body, method='POST', headers={
            'Content-Type': 'application/json; charset=utf-8', 'User-Agent': 'ksa-survey-ops-webhook',
            'X-KSA-Event': event, 'X-KSA-Delivery': delivery_id, 'X-KSA-Timestamp': str(ts),
            'X-KSA-Signature': signature(hook['secret'], ts, body)})
        try:
            with urlopen(req, timeout=left) as r:
                status = r.status
        except urllib.error.HTTPError as e:
            status = e.code
        except TimeoutError:
            last = (None, 'timeout')
            on_fail(*last)
            continue
        except Exception:  # URLError·OSError·http.client 예외·잘못된 주소 — 이 웹훅만 실패(리뷰 M1)
            last = (None, 'network')
            on_fail(*last)
            continue
        if 200 <= status < 300:
            return status, None
        last = (status, f'HTTP {status}')
        on_fail(*last)
        if status < 500 and status not in (408, 429):
            return last
    return last


def envelope(event: str, data: dict) -> tuple[str, bytes]:
    did = str(uuid.uuid4())
    sent_at = dt.datetime.now(dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    body = {'event': event, 'delivery_id': did, 'sent_at': sent_at, **data}
    return did, json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode()


def _record(supa, hook_id: int, event: str, status, err) -> None:
    try:
        supa.rpc('api_webhook_result', {'p_id': hook_id, 'p_event': event, 'p_status': status, 'p_error': err})
    except Exception:
        pass


def queue_compute_finished(run_id: int, cities: list[str], since: str) -> None:
    """run() 끝에서 — 보내기는 flush()가(계산을 웹훅 대기로 막지 않게)."""
    _pending.append((run_id, cities, since))


def flush(supa, *, budget: float = BUDGET_S, clock=time.monotonic, **kw) -> int:
    """줄에 쌓인 compute.finished를 예산 안에서 보낸다. 웹훅끼리는 병렬, 한 웹훅의 여러 run은 차례로. 절대 던지지 않는다.
    12-17 점검: 끝내 못 보낸 건수(본문을 못 만든 것·DB 오류 포함)를 돌려준다 — main()이 관리자 알림으로."""
    items, _pending[:] = list(_pending), []
    if not items:
        return 0
    deadline = clock() + budget
    dropped = 0
    try:
        hooks = supa.rpc('api_webhooks_for', {'p_event': 'compute.finished'}) or []
        if not hooks:
            return 0
        bodies = []
        for run_id, cities, since in items:
            try:
                bodies.append(envelope('compute.finished', supa.rpc(
                    'api_compute_finished', {'p_run': run_id, 'p_cities': cities, 'p_since': since})))
            except Exception as e:
                dropped += len(hooks)
                log.warning('compute.finished 본문 만들기 실패(run %s): %s', run_id, type(e).__name__)
    except Exception as e:
        log.warning('웹훅 compute.finished 보내기 실패: %s', type(e).__name__)
        return len(items)
    failed: list[int] = []  # list.append는 스레드 사이에서 안전

    def one(h: dict) -> None:
        for did, body in bodies:
            fail = lambda status, err: _record(supa, h['id'], 'compute.finished', status, err)  # noqa: E731
            status, err = deliver(h, 'compute.finished', did, body, clock=clock, deadline=deadline, on_fail=fail, **kw)
            if err:
                failed.append(h['id'])
                log.warning('웹훅 compute.finished #%s 실패: %s', h['id'], err)
            if err is None or err == 'budget':  # 103차 Codex: 실패 시도는 on_fail이 이미 기록 — 같은 시도를 두 번 안 남긴다
                _record(supa, h['id'], 'compute.finished', status, err)

    with ThreadPoolExecutor(max_workers=min(8, len(hooks))) as ex:
        list(ex.map(one, hooks))
    return dropped + len(failed)
