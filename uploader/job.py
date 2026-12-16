"""업로드 job 모델. job.json으로 저장/복원된다(store.py).
from_dict는 필드를 알려진 것만 골라 생성자에 넘겨, 나중에 필드가 추가되거나 모르는 키가 섞여 있어도
옛/새 job.json을 그대로 읽을 수 있게 한다."""
from __future__ import annotations

import re
from dataclasses import asdict, dataclass, fields

DAY_RE = re.compile(r'\d{8}', re.ASCII)


def _from_dict(cls, d: dict):
    names = {f.name for f in fields(cls)}
    return cls(**{k: v for k, v in d.items() if k in names})


@dataclass
class FileEntry:
    rel: str
    path: str
    size: int
    md5: str
    done: bool = False

    def to_dict(self) -> dict:
        return asdict(self)

    @staticmethod
    def from_dict(d: dict) -> 'FileEntry':
        entry = _from_dict(FileEntry, d)
        if entry.rel.startswith(('/', '\\')) or '..' in re.split(r'[/\\]', entry.rel):
            raise ValueError('rel')
        return entry


@dataclass
class Job:
    day: str
    files: list[FileEntry]
    link_md5: str | None
    skipped: bool = False
    state: str = 'pending'
    edit: bool = False  # [조사DB 수정]: 이미 끝낸 날을 다시 올림 → 중개 함수에 edit:true (지난날 교체 허용)
    edit_limit: bool = False  # 수정이 하루 상한·교체 횟수(429)에 걸려 멈춤 → 실패 행에 그 이유
    unskipped: bool = False  # 48차: 이 job이 그날 '없음'을 지운 뒤(day_unskip) 실패 → 실패 행에 "그날은 미제출로 바뀌었다"
    waiting_since: float | None = None  # 12-17 점검: offline·server_wait로 처음 멈춘 때(time.time) — 오래면 화면에 할 일·관리자 알림
    owner: str | None = None  # 110차: 이 job을 만든 조사자 이름 — 이어 올리기는 이 사람 토큰으로만. None = 옛 job(지금 고른 사람)

    def to_dict(self) -> dict:
        return asdict(self)

    @staticmethod
    def from_dict(d: dict) -> 'Job':
        if not DAY_RE.fullmatch(d['day']):
            raise ValueError('day')
        d = {**d, 'files': [FileEntry.from_dict(f) for f in d['files']]}
        return _from_dict(Job, d)
