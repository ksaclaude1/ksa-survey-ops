"""그날 파일을 staging 폴더로 복사(스냅샷)하고 size·md5를 계산한다.
ROMIO가 그 파일을 계속 쓰는 중이어도, 복사된 시점의 사본 기준으로 md5를 매겨 무한 재시도를 막는다."""
from __future__ import annotations

import os
import shutil

from uploader.collect import Item
from uploader.hashing import md5_file
from uploader.job import FileEntry, Job
from uploader.store import save_job


def stage(day: str, items: list[Item], link_dat: str | None, state_dir: str, edit: bool = False,
          owner: str | None = None) -> Job:
    staging_dir = os.path.join(state_dir, 'staging', day)
    shutil.rmtree(staging_dir, ignore_errors=True)  # 재시작으로 다시 스테이징할 때 옛 사본이 섞이지 않게
    os.makedirs(staging_dir, exist_ok=True)

    files = []
    for item in items:
        dest = os.path.join(staging_dir, *item.rel.split('/'))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copy2(item.src, dest)
        files.append(FileEntry(rel=item.rel, path=dest, size=os.path.getsize(dest), md5=md5_file(dest)))

    link_md5 = md5_file(link_dat) if link_dat else None  # _link.dat 자체는 복사하지 않고 원본에서 바로 md5만 계산
    job = Job(day=day, files=files, link_md5=link_md5, edit=edit, owner=owner)
    save_job(job, state_dir)
    return job
