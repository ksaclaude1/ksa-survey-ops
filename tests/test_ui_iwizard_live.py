"""12-15 업로더 [iWizard 실시간 로그] 창 글(uploader.ui.view.iwizard_live)."""
from uploader.ui import view as V

NOW = '2026-12-15T18:00:00+00:00'


def test_alive_agent_and_running_job():
    a, tone, head, body = V.iwizard_live({
        'now': NOW, 'agent': {'seen_at': '2026-12-15T17:59:50+00:00', 'state': '요청 27번 작업 중', 'version': 14},
        'job': {'id': 27, 'day': '2026-12-15', 'names': ['배준호'], 'videos': ['김봉근'], 'status': 'claimed',
                'stage': 'uploading', 'log': '[INFO] 시작'}})
    assert tone == 'ok' and '10초 전' in a and 'v14' in a
    assert head == '요청 27번 · 2026-12-15 · 배준호, 김봉근(영상) · iWizard 업로드 중'
    assert body == '[INFO] 시작'


def test_dead_agent_pending_job():
    a, tone, head, _ = V.iwizard_live({
        'now': NOW, 'agent': {'seen_at': '2026-12-15T17:55:00+00:00', 'state': 'x', 'version': 14},
        'job': {'id': 26, 'day': '2026-12-15', 'names': ['a'], 'status': 'pending'}})
    assert tone == 'err' and '5분 전' in a
    assert '실행기가 아직 안 가져감' in head


def test_failed_job_shows_detail_and_no_agent():
    a, tone, _, body = V.iwizard_live({
        'now': NOW, 'agent': None,
        'job': {'id': 1, 'day': '2026-12-15', 'names': [], 'status': 'failed', 'error': 'download_mismatch', 'detail': '[오류 창]'}})
    assert tone == 'err' and '실행기 기록 없음' in a
    assert body.startswith('[오류] download_mismatch') and '[오류 창]' in body


def test_admin_day_rows_and_summary():
    v = V.admin_day({
        'people': [{'name': '갈립', 'state': None, 'no_plan': False},
                   {'name': '말릭1', 'state': None, 'no_plan': True},
                   {'name': '배준호', 'state': '완료', 'at': '2026-12-15T13:48:01+00:00', 'rst_files': 4,
                    'video_at': '2026-12-15T14:00:00+00:00'},
                   {'name': '이광수', 'state': '없음', 'at': '2026-12-15T10:00:00+00:00', 'rst_files': 0}],
        'compute': {'status': 'failed', 'finished_at': '2026-12-15T13:57:58+00:00', 'error': 'TimeoutError'},
        'etc': {'status': '완료', 'finished_at': '2026-12-15T15:43:00+00:00'},
        'iwizard': [{'id': 27, 'status': 'claimed', 'stage': 'uploading'}, {'id': 26, 'status': 'cancelled'}]})
    assert v['rows'] == [('갈립', '안 올림', '', '', ''), ('말릭1', '계획 없음', '', '', ''),
                         ('배준호', '✓ 완료', '16:48', '4', '✓ 17:00'), ('이광수', '오늘 안 함', '13:00', '', '')]
    assert v['compute'] == ('계산: 실패 16:57 — TimeoutError', 'err')
    assert v['etc'] == ('ETC 병합: 완료 18:43', 'ok')
    assert v['iwizard'] == ('iWizard: 요청 27번 iWizard 업로드 중 (이날 요청 2건)', 'busy')


def test_admin_day_empty():
    v = V.admin_day({'people': [], 'compute': None, 'etc': {'status': None, 'all_in': True}, 'iwizard': []})
    assert v['compute'][1] == 'muted' and '전원 제출' in v['etc'][0] and v['iwizard'] == ('iWizard: 요청 없음', 'muted')


def test_no_job():
    assert V.iwizard_live({'now': NOW, 'agent': None, 'job': None})[2:] == ('요청 없음', '')
