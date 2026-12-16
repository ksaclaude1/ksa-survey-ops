"""오늘 업로드 완료 기록. run_job/skip_day는 성공하면 clear_job으로 job.json을 지우는데(진행 상태를 더 들고
있을 이유가 없어서), 그러면 재시작 후 화면이 '오늘 끝났다'와 '오늘 아직 안 했다'를 구분할 수 없다(R-a).
clear_job 직전에 이 기록을 남겨 화면이 last_done으로 그 구분을 할 수 있게 한다.
43차: 날짜를 골라 지난 날을 올리므로 날짜마다 하나씩(최근 MAX_DAYS개) — {'records': [...]}. 옛 파일(기록 하나)도 읽는다.
110차: 한 PC에서 조사자를 바꿔 가며 올리므로 기록은 (조사자, 날짜)마다 — 기록의 name = job.owner. name이 없는 옛 기록은
업그레이드 전 이름(config legacy_name)의 것으로 본다."""
from __future__ import annotations

import json
import os

from uploader.job import Job
from uploader.jsonio import write_json_atomic

LAST_DONE_FILENAME = 'last_done.json'
MAX_DAYS = 60  # 고를 수 있는 날(오늘−14 ~ 오늘) × 조사자 몇 명(110차)보다 넉넉히


def _records(state_dir: str) -> list:
    """파일의 기록들(옛 모양 = 기록 하나). 없음·손상은 []. 각 기록의 모양은 _valid가 본다."""
    path = os.path.join(state_dir, LAST_DONE_FILENAME)
    if not os.path.isfile(path):
        return []
    try:
        with open(path, encoding='utf-8') as f:
            data = json.load(f)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return []
    if isinstance(data, dict) and isinstance(data.get('records'), list):
        return [r for r in data['records'] if isinstance(r, dict)]
    return [data] if isinstance(data, dict) else []


def record_done(state_dir: str, job: Job, drive_only: int = 0) -> None:
    """drive_only = [조사DB 수정] 뒤 Drive에만 남은(새 폴더엔 없는) 파일 수. 지우지 않고 화면에 알리기만 한다.
    같은 (조사자, 날) 기록은 바꾸고, 다른 기록은 그대로 둔다(최근 MAX_DAYS개)."""
    record = {
        'day': job.day,
        'files': len(job.files),
        'bytes': sum(f.size for f in job.files),
        'skipped': job.skipped,
        'drive_only': drive_only,
        **({'name': job.owner} if job.owner else {}),
    }
    kept = [r for r in _records(state_dir) if (r.get('day'), r.get('name')) != (job.day, job.owner)]
    write_json_atomic(os.path.join(state_dir, LAST_DONE_FILENAME), {'records': (kept + [record])[-MAX_DAYS:]})


def _nonneg_int(x) -> bool:
    """bool은 int의 서브클래스라 isinstance(x, int)만 쓰면 True/False가 files·bytes로 통과해
    "파일 True개"가 나온다 — type(x) is int로 bool을 걸러내고, 음수도 막는다."""
    return type(x) is int and x >= 0


def _valid(record, day: str) -> bool:
    """messages.py가 바로 꽂아 쓰는 필드(day/files/bytes/skipped)가 전부 있고 타입이 맞는지.
    record가 dict가 아니면 뒤 .get() 호출까지 가지 않도록 그 확인을 맨 앞에 둔다(단락 평가)."""
    return (isinstance(record, dict)
            and record.get('day') == day and isinstance(record.get('day'), str)
            and _nonneg_int(record.get('files'))
            and _nonneg_int(record.get('bytes'))
            and isinstance(record.get('skipped'), bool)
            and _nonneg_int(record.get('drive_only', 0)))  # 옛 기록엔 없다


def last_done(state_dir: str, day: str, name: str | None = None, legacy: str | None = None) -> dict | None:
    """그 날짜(day)의 기록만 돌려준다. 그 날 기록 없음·손상·부재·필드 누락은 None.
    name이 오면 그 조사자 기록만(이름 없는 옛 기록 = legacy의 것). name=None은 이름을 가리지 않는다."""
    return next((r for r in reversed(_records(state_dir)) if _valid(r, day)
                 and (name is None or (r.get('name') or legacy) == name)), None)
