"""last_done 구조 검증. run_job/skip_day를 거치는 통합 경로는 tests/test_run.py에 있다."""
import json

from uploader.history import last_done, record_done
from uploader.job import Job


def test_record_then_last_done_roundtrip(tmp_path):
    state_dir = str(tmp_path)
    record_done(state_dir, Job(day='20261101', files=[], link_md5=None, skipped=False))

    assert last_done(state_dir, '20261101') == {'day': '20261101', 'files': 0, 'bytes': 0, 'skipped': False,
                                                 'drive_only': 0}


def test_last_done_wrong_day_is_none(tmp_path):
    state_dir = str(tmp_path)
    record_done(state_dir, Job(day='20261101', files=[], link_md5=None))

    assert last_done(state_dir, '20261102') is None


def test_last_done_missing_file_is_none(tmp_path):
    assert last_done(str(tmp_path), '20261101') is None


def test_last_done_incomplete_record_is_none(tmp_path):
    (tmp_path / 'last_done.json').write_text(json.dumps({'day': '20261101'}), encoding='utf-8')  # files/bytes/skipped 없음

    assert last_done(str(tmp_path), '20261101') is None


def test_last_done_corrupt_json_is_none(tmp_path):
    (tmp_path / 'last_done.json').write_text('not json', encoding='utf-8')

    assert last_done(str(tmp_path), '20261101') is None


def test_last_done_bool_files_is_none(tmp_path):
    # bool은 int의 서브클래스라 isinstance(x, int)만 쓰면 True가 files로 통과해 "파일 True개"가 나온다
    record = {'day': '20261101', 'files': True, 'bytes': 0, 'skipped': False}
    (tmp_path / 'last_done.json').write_text(json.dumps(record), encoding='utf-8')

    assert last_done(str(tmp_path), '20261101') is None


def test_last_done_negative_bytes_is_none(tmp_path):
    record = {'day': '20261101', 'files': 1, 'bytes': -1, 'skipped': False}
    (tmp_path / 'last_done.json').write_text(json.dumps(record), encoding='utf-8')

    assert last_done(str(tmp_path), '20261101') is None


# 43차: 날짜를 골라 지난 날을 올려도 오늘 기록이 사라지지 않게 — 날짜마다 기록(최근 MAX_DAYS개)
def test_records_per_day_keep_both(tmp_path):
    state_dir = str(tmp_path)
    record_done(state_dir, Job(day='20261108', files=[], link_md5=None, skipped=True))
    record_done(state_dir, Job(day='20261101', files=[], link_md5=None, skipped=False))
    assert last_done(state_dir, '20261108')['skipped'] is True
    assert last_done(state_dir, '20261101')['skipped'] is False
    record_done(state_dir, Job(day='20261108', files=[], link_md5=None, skipped=False))  # 같은 날 다시 = 바꿈
    assert last_done(state_dir, '20261108')['skipped'] is False


def test_old_single_record_file_still_read(tmp_path):
    record = {'day': '20261101', 'files': 1, 'bytes': 2, 'skipped': False}
    (tmp_path / 'last_done.json').write_text(json.dumps(record), encoding='utf-8')
    assert last_done(str(tmp_path), '20261101')['files'] == 1
    record_done(str(tmp_path), Job(day='20261102', files=[], link_md5=None))  # 옛 기록도 이어 둔다
    assert last_done(str(tmp_path), '20261101')['files'] == 1


def test_records_capped(tmp_path):
    from uploader.history import MAX_DAYS
    for d in range(1, MAX_DAYS + 3):
        record_done(str(tmp_path), Job(day=f'202611{d:02d}', files=[], link_md5=None))
    assert last_done(str(tmp_path), '20261101') is None and last_done(str(tmp_path), '20261102') is None
    assert last_done(str(tmp_path), f'202611{MAX_DAYS + 2:02d}') is not None


# 110차: 기록은 (조사자, 날짜)마다. 이름 없는 옛 기록 = legacy(업그레이드 전 이름)의 것
def test_last_done_per_name_and_legacy(tmp_path):
    sd = str(tmp_path)
    record = {'day': '20261101', 'files': 2, 'bytes': 9, 'skipped': False}  # 옛 기록(이름 없음)
    (tmp_path / 'last_done.json').write_text(json.dumps({'records': [record]}), encoding='utf-8')
    assert last_done(sd, '20261101', '배준호', legacy='배준호')['files'] == 2
    assert last_done(sd, '20261101', '김조사', legacy='배준호') is None  # 다른 사람에게 '끝남'을 안 보인다

    record_done(sd, Job(day='20261101', files=[], link_md5=None, skipped=True, owner='김조사'))
    assert last_done(sd, '20261101', '김조사', legacy='배준호')['skipped'] is True
    assert last_done(sd, '20261101', '배준호', legacy='배준호')['files'] == 2  # 같은 날 다른 사람 기록은 그대로
