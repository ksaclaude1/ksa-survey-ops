"""job.json 저장(jsonio.write_json_atomic)/복원. 깨진 job.json은 .broken으로 옮기고 없는 것으로 본다.
지난날 실패한 job은 job.{day}.failed.json으로 옮겨 오늘 것을 막지 않게 한다(사본 staging/{day}는 남긴다)."""
from __future__ import annotations

import glob
import json
import logging
import os
import shutil

from uploader.job import Job
from uploader.jsonio import write_json_atomic
from uploader.logsetup import LOGGER_NAME

JOB_FILENAME = 'job.json'


def save_job(job: Job, state_dir: str) -> None:
    write_json_atomic(os.path.join(state_dir, JOB_FILENAME), job.to_dict())


def _inside_staging(job: Job, state_dir: str) -> bool:
    root = os.path.realpath(os.path.join(state_dir, 'staging', job.day))
    return all(os.path.commonpath([root, os.path.realpath(f.path)]) == root for f in job.files)


def load_job(state_dir: str) -> Job | None:
    """job.json은 사용자 폴더에 있어 고쳐질 수 있다: 파일 경로가 그날 staging 밖이면(엉뚱한 파일을 올리게 됨)
    깨진 파일로 본다."""
    path = os.path.join(state_dir, JOB_FILENAME)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, encoding='utf-8') as f:
            data = json.load(f)
        job = Job.from_dict(data)
        if _inside_staging(job, state_dir):
            return job
    except (ValueError, KeyError, TypeError, AttributeError):  # ValueError: JSON·day·rel, 다른 드라이브(commonpath)
        pass
    os.replace(path, path + '.broken')
    return None


def set_aside_failed(job: Job, state_dir: str) -> None:
    """같은 날 보관본이 이미 있으면 덮어쓰지 않는다(먼저 실패한 것이 관리자가 볼 원본)."""
    log = logging.getLogger(LOGGER_NAME)
    dest = os.path.join(state_dir, f'job.{job.day}.failed.json')
    if os.path.exists(dest):
        log.warning('실패한 지난 작업 보관본이 이미 있어 옮기지 않음: %s', job.day)
        return
    os.replace(os.path.join(state_dir, JOB_FILENAME), dest)
    log.warning('실패한 지난 작업을 따로 보관: %s', job.day)


def failed_aside_days(state_dir: str) -> list[str]:
    """따로 옮겨 둔 실패 job의 날짜들, 오래된 것부터."""
    names = glob.glob(os.path.join(glob.escape(state_dir), 'job.????????.failed.json'))
    return sorted(os.path.basename(n)[len('job.'):-len('.failed.json')] for n in names)


def clear_job(state_dir: str, day: str) -> None:
    path = os.path.join(state_dir, JOB_FILENAME)
    if os.path.isfile(path):
        os.remove(path)
    shutil.rmtree(os.path.join(state_dir, 'staging', day), ignore_errors=True)
