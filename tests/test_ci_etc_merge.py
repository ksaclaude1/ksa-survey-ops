"""30차 ci.etc_merge — 메모리 Drive·Supabase + 가짜 병합기. 실제 Drive/Supabase/조사 데이터 폴더는 절대 안 건드린다.
맨 끝의 통합 테스트만 진짜 ETC_Toolkit 스크립트(etc_merge/)로 임시 폴더의 작은 Access DB 둘을 합친다(Access ODBC 드라이버가 있을 때만)."""
from __future__ import annotations

import json
import logging
import os
import struct
import subprocess
import sys
import threading
import time

import pytest

from ci import etc_merge
from ci.etc_merge import merged_day_dir, merged_dir, run_all
from tests.fakes_ci import FakeDrive

PW = 'pw-for-tests-only'
ROOT = etc_merge.ROOT


class FakeEtcSupa:
    """20261106000400_etc_merges.sql 흉내 — seq가 같을 때만 끝 기록."""

    def __init__(self):
        self.rows: dict[str, dict] = {}
        self.on_start = None  # 테스트가 '병합 중에 새 요청'을 끼운다

    def rpc(self, name, p):
        return getattr(self, name)(**p)

    def request(self, day):  # etc_merge_queue(force) 흉내
        r = self.rows.setdefault(day, {'status': '대기', 'seq': 0})
        r.update(status='대기', seq=r['seq'] + 1)

    def etc_merge_queue(self, p_day, p_force):
        assert p_force is True
        self.request(p_day)
        return self.rows[p_day]['seq']

    def etc_merge_start(self, p_day):
        r = self.rows.setdefault(p_day, {'status': '병합 중', 'seq': 1})
        r['status'] = '병합 중'
        seq = r['seq']
        if self.on_start:
            self.on_start(p_day)
        return seq

    def etc_merge_finish(self, p_day, p_seq, p_status, p_files, p_size, p_file_name, p_error):
        assert p_status in ('완료', '실패', '없음')
        r = self.rows[p_day]
        if r['seq'] != p_seq:
            return False
        r.update(status=p_status, files=p_files, size=p_size, file_name=p_file_name, error=p_error)
        return True

    def etc_merge_pending(self):
        return sorted(d for d, r in self.rows.items() if r['status'] == '대기')

    def etc_merge_day_status(self, p_day):
        return self.rows.get(p_day, {}).get('status')

    def etc_merge_abort(self, p_day, p_error, p_pending):
        if p_day is not None:
            self.rows.setdefault(p_day, {'status': '대기', 'seq': 1})
        n = 0
        for d, r in self.rows.items():
            if r['status'] == '병합 중' or (d == p_day and r['status'] == '대기') or (p_pending and r['status'] == '대기'):
                r.update(status='실패', error=p_error)
                n += 1
        return n


class FakeRunner:
    """병합본 = 기준 바이트 + 병합할 파일 바이트(이름순 그대로)."""

    def __init__(self, fail: str | None = None):
        self.calls: list[tuple] = []
        self.bases: list[bytes] = []
        self.fail = fail

    def __call__(self, base, imports, out_db, report, password, echo):
        self.calls.append((os.path.basename(base), [os.path.basename(p) for p in imports]))
        with open(base, 'rb') as f:
            self.bases.append(f.read())  # 31차: 앞선 병합본은 다 etc.db라 이름 대신 내용으로 어느 기준인지 본다
        echo(f'연결 문자열 Pwd={password};')  # 실제 스크립트가 실수로 찍어도 로그엔 안 남아야 한다
        if self.fail:
            raise RuntimeError(f'{self.fail} Pwd={password}')
        data = b''
        for p in [base, *imports]:
            with open(p, 'rb') as f:
                data += f.read() + b'|'
        with open(out_db, 'wb') as f:
            f.write(data)
        with open(report, 'w', encoding='utf-8') as f:
            f.write('리포트')


def etc(drive, dday, name, data):
    drive.put([ROOT, 'ETC', f'{dday}_ETC', f'{dday}_{name}_etc.db'], data)


def merged(drive, dday):
    return drive.files.get((*merged_day_dir(dday), 'etc.db'))


def put_merged(drive, dday, data):
    drive.put([*merged_day_dir(dday), 'etc.db'], data)


@pytest.fixture(autouse=True)
def _no_etcinfo(monkeypatch):
    """90차: 공사정보 추출(export_db.ps1 — Windows Access ODBC)은 테스트에서 빈 표로."""
    monkeypatch.setattr(etc_merge, 'read_etcinfo', lambda db, pw, tmp: [])


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(etc_merge, 'riyadh_today', lambda: '2026-11-06')
    return FakeDrive(), FakeEtcSupa(), str(tmp_path / 'w')


def test_base_previous_day_merged(env):
    drive, supa, wd = env
    put_merged(drive, '20261101', b'M1')
    put_merged(drive, '20261102', b'M3')
    drive.put([*merged_day_dir('20261103'), '병합_리포트.txt'], b'r')  # etc.db 없는 날짜 폴더는 기준이 아니다
    drive.put([*merged_dir(), '20261103_ETC_병합.db'], b'old-style')  # 30차 옛 이름은 안 본다
    drive.put([*merged_dir(), '기준', 'start.db'], b'S')  # 앞선 병합본이 있으면 기준/은 안 씀
    etc(drive, '20261104', '나', b'B')
    etc(drive, '20261104', '가', b'A')
    drive.put([ROOT, 'ETC', '20261104_ETC', 'memo.txt'], b'x')  # ETC가 아닌 파일은 뺀다
    run = FakeRunner()
    [r] = run_all('2026-11-04', False, drive, supa, run, wd, PW)
    assert r == {'day': '2026-11-04', 'status': '완료', 'files': 2, 'error': None}
    assert run.calls == [('etc.db', ['20261104_가_etc.db', '20261104_나_etc.db'])] and run.bases == [b'M3']
    assert merged(drive, '20261104') == b'M3|A|B|'
    assert drive.files[(*merged_day_dir('20261104'), '병합_리포트.txt')] == '리포트'.encode()
    assert supa.rows['2026-11-04']['file_name'] == 'etc.db'
    assert supa.rows['2026-11-04']['size'] == len(b'M3|A|B|')


def test_base_from_admin_start_folder(env):
    drive, supa, wd = env
    put_merged(drive, '20261105', b'later')  # 뒤 날짜는 기준이 아니다
    drive.put([*merged_dir(), '기준', 'b.db'], b'S2')
    drive.put([*merged_dir(), '기준', 'a.db'], b'S1')
    etc(drive, '20261104', '가', b'A')
    run = FakeRunner()
    results = run_all('2026-11-04', False, drive, supa, run, wd, PW)
    assert run.calls[0] == ('a.db', ['20261104_가_etc.db'])
    assert merged(drive, '20261104') == b'S1|A|'
    assert [r['day'] for r in results] == ['2026-11-04', '2026-11-05']  # 뒤 날짜 병합본도 다시(누적 사슬)


def test_base_first_file_when_nothing(env):
    drive, supa, wd = env
    etc(drive, '20261104', '나', b'B')
    etc(drive, '20261104', '가', b'A')
    run = FakeRunner()
    run_all('2026-11-04', False, drive, supa, run, wd, PW)
    assert run.calls == [('20261104_가_etc.db', ['20261104_나_etc.db'])]
    assert merged(drive, '20261104') == b'A|B|'


def test_rerun_replaces_only_that_day_and_replays_forward(env):
    drive, supa, wd = env
    put_merged(drive, '20261102', b'M2')
    put_merged(drive, '20261103', b'old3')
    put_merged(drive, '20261104', b'old4')
    etc(drive, '20261103', '가', b'A3')
    etc(drive, '20261103', '나', b'late')  # 늦게 올라온 파일
    etc(drive, '20261104', '가', b'A4')
    run = FakeRunner()
    results = run_all('2026-11-03', False, drive, supa, run, wd, PW)
    assert [(r['day'], r['status']) for r in results] == [('2026-11-03', '완료'), ('2026-11-04', '완료')]
    assert merged(drive, '20261102') == b'M2'  # 앞 날은 그대로
    assert merged(drive, '20261103') == b'M2|A3|late|'
    assert merged(drive, '20261104') == b'M2|A3|late||A4|'  # 새 11/3 위에 다시


def test_none_records_none(env):
    drive, supa, wd = env
    put_merged(drive, '20261103', b'M3')
    run = FakeRunner()
    [r] = run_all('2026-11-04', False, drive, supa, run, wd, PW)
    assert r['status'] == '없음' and r['files'] == 0
    assert run.calls == [] and drive.uploads == []
    assert supa.rows['2026-11-04']['status'] == '없음'


def test_failure_records_error_no_upload_no_password(env, caplog):
    drive, supa, wd = env
    etc(drive, '20261104', '가', b'A')
    etc(drive, '20261104', '나', b'B')
    put_merged(drive, '20261104', b'previous')
    caplog.set_level(logging.INFO, logger='ci.etc_merge')
    [r] = run_all('2026-11-04', False, drive, supa, FakeRunner(fail='merge core 실패'), wd, PW)
    assert r['status'] == '실패'
    assert 'merge core 실패' in r['error'] and PW not in r['error']
    assert supa.rows['2026-11-04']['error'] == r['error']
    assert drive.uploads == []  # 반쯤 올린 것 없음
    assert merged(drive, '20261104') == b'previous'
    assert PW not in caplog.text and '***' in caplog.text
    assert os.listdir(wd) == []  # 임시 폴더 정리


def test_superseded_then_pending_rerun(env):
    drive, supa, wd = env
    etc(drive, '20261104', '가', b'A')
    supa.request('2026-11-04')
    hits = []

    def once(day):  # 첫 병합 중에 다시 올림 → 새 seq
        if not hits:
            hits.append(day)
            etc(drive, '20261104', '나', b'B')
            supa.request(day)

    supa.on_start = once
    run = FakeRunner()
    results = run_all('2026-11-04', False, drive, supa, run, wd, PW)
    assert [r['status'] for r in results] == ['밀림', '완료']
    assert supa.rows['2026-11-04']['status'] == '완료'
    assert merged(drive, '20261104') == b'A|B|'


def test_if_not_done_skips_done_day_but_runs_pending(env):
    drive, supa, wd = env
    etc(drive, '20261104', '가', b'A')
    etc(drive, '20261103', '가', b'Z')
    supa.rows['2026-11-04'] = {'status': '완료', 'seq': 1}
    supa.request('2026-11-03')
    run = FakeRunner()
    results = run_all('2026-11-04', True, drive, supa, run, wd, PW)
    assert [r['day'] for r in results] == ['2026-11-03']


def test_layout_matches_edge_paths():
    from ci import compute
    here = os.path.dirname(__file__)
    with open(os.path.join(here, '..', 'supabase', 'functions', 'upload-session', 'paths.ts'), encoding='utf-8') as f:
        ts = f.read()
    assert etc_merge.ROOT == compute.ROOT
    assert "return [ROOT, 'ETC', 'ETC_병합'];" in ts
    assert "return [...etcMergedDir(), `${day}_ETC`];" in ts and f"ETC_MERGED_NAME = '{etc_merge.MERGED_NAME}'" in ts
    assert "return [ROOT, 'ETC', `${day}_ETC`];" in ts and 'return `${day}_${name}_etc.db`;' in ts


def _env(monkeypatch, supa, password=None):
    for k in ('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'):
        monkeypatch.setenv(k, 'x')
    if password is None:
        monkeypatch.delenv('ETC_DB_PASSWORD', raising=False)
    else:
        monkeypatch.setenv('ETC_DB_PASSWORD', password)
    monkeypatch.setattr(etc_merge, 'make_supa', lambda url, key: supa)
    monkeypatch.setattr(sys.stdout, 'reconfigure', lambda **k: None, raising=False)
    monkeypatch.setattr(sys.stderr, 'reconfigure', lambda **k: None, raising=False)


def test_main_missing_password_records_failure(monkeypatch, capsys):
    """리뷰 I2: Supabase는 되는데 비밀번호만 없으면 그날·대기를 '실패'로 — 화면이 '대기 중'에 머물지 않게."""
    supa = FakeEtcSupa()
    supa.request('2026-11-03')
    _env(monkeypatch, supa)
    monkeypatch.setattr(etc_merge, 'make_drive', lambda *a: pytest.fail('Drive를 부르면 안 됨'))
    assert etc_merge.main(['--day', '2026-11-04']) == 2
    assert 'ETC_DB_PASSWORD' in capsys.readouterr().err
    assert {d: (r['status'], r['error']) for d, r in supa.rows.items()} == {
        '2026-11-03': ('실패', 'ETC_DB_PASSWORD 없음'), '2026-11-04': ('실패', 'ETC_DB_PASSWORD 없음')}


@pytest.mark.parametrize('bad', ['-secretish', 'has"quote'])
def test_main_rejects_unusable_password_without_echo(monkeypatch, capsys, bad):
    """리뷰 m10: '-'로 시작하거나 '"'를 담은 값은 PowerShell을 부르기 전에 거절 — 값은 어디에도 안 찍는다."""
    supa = FakeEtcSupa()
    _env(monkeypatch, supa, bad)
    monkeypatch.setattr(etc_merge, 'make_drive', lambda *a: pytest.fail('Drive를 부르면 안 됨'))
    monkeypatch.setattr(etc_merge, 'run_toolkit', lambda *a: pytest.fail('PowerShell을 부르면 안 됨'))
    assert etc_merge.main(['--day', '2026-11-04']) == 2
    out = capsys.readouterr()
    assert bad not in out.out + out.err and bad.lstrip('-') not in out.out + out.err
    assert supa.rows['2026-11-04']['status'] == '실패' and '형식 오류' in supa.rows['2026-11-04']['error']
    assert bad not in supa.rows['2026-11-04']['error']


def test_password_problem_accepts_normal():
    assert etc_merge.password_problem('abc123!@#') is None
    assert etc_merge.password_problem('') == etc_merge.NO_PASSWORD


def test_main_abort_marks_running_failed(monkeypatch, capsys):
    """리뷰 I2: 워크플로 failure()·cancelled() 단계 — Supabase env만 있으면 된다."""
    supa = FakeEtcSupa()
    supa.rows['2026-11-03'] = {'status': '병합 중', 'seq': 1}
    supa.rows['2026-11-04'] = {'status': '대기', 'seq': 1}
    supa.rows['2026-11-02'] = {'status': '완료', 'seq': 1}
    for k in ('GOOGLE_CLIENT_ID', 'ETC_DB_PASSWORD'):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv('SUPABASE_URL', 'x')
    monkeypatch.setenv('SUPABASE_SERVICE_KEY', 'x')
    monkeypatch.setattr(etc_merge, 'make_supa', lambda url, key: supa)
    monkeypatch.setattr(sys.stdout, 'reconfigure', lambda **k: None, raising=False)
    monkeypatch.setattr(sys.stderr, 'reconfigure', lambda **k: None, raising=False)
    assert etc_merge.main(['--abort', '--day', '2026-11-04']) == 0
    assert {d: r['status'] for d, r in supa.rows.items()} == {'2026-11-03': '실패', '2026-11-04': '실패', '2026-11-02': '완료'}
    assert supa.rows['2026-11-03']['error'] == etc_merge.ABORT_ERROR


def test_check_gates_windows_and_records_none(env, tmp_path, monkeypatch):
    """리뷰 m1·m3: 오늘 완료·어제 완료면 run=false. 파일 없는 날은 ubuntu에서 바로 '없음'. 어제(한 번도 안 돈 날)에 파일이 있으면 run=true."""
    drive, supa, wd = env
    supa.rows['2026-11-06'] = {'status': '완료', 'seq': 1}
    supa.rows['2026-11-05'] = {'status': '완료', 'seq': 1}
    assert etc_merge.check('2026-11-06', drive, supa, wd) is False
    del supa.rows['2026-11-05']
    assert etc_merge.check('2026-11-06', drive, supa, wd) is False  # 어제 파일 없음 → 없음으로 적고 끝
    assert supa.rows['2026-11-05']['status'] == '없음'
    del supa.rows['2026-11-05']
    etc(drive, '20261105', '가', b'A')
    assert etc_merge.check('2026-11-06', drive, supa, wd) is True
    supa.rows['2026-11-05'] = {'status': '완료', 'seq': 1}
    supa.request('2026-11-01')
    assert etc_merge.check('2026-11-06', drive, supa, wd) is True  # 대기가 있으면


def test_cron_also_merges_missed_yesterday(env):
    """리뷰 m3: dispatch·cron을 둘 다 놓친 어제(행 없음)를 오늘 cron이 집는다."""
    drive, supa, wd = env
    etc(drive, '20261105', '가', b'Y')
    supa.rows['2026-11-06'] = {'status': '완료', 'seq': 1}
    results = run_all('2026-11-06', True, drive, supa, FakeRunner(), wd, PW)
    assert [(r['day'], r['status']) for r in results][:1] == [('2026-11-05', '완료')]


def test_replay_continues_past_none_no_cap(env):
    """리뷰 m9 → 32차 리뷰 I1: 뒤 날짜가 '없음'이어도 계속, 7일 상한 없음 — [다시 병합] 한 번으로 사슬 전체(시간 상자 안에서)."""
    drive, supa, wd = env
    for d in ('20261102', '20261103', '20261104', '20261105'):
        put_merged(drive, d, b'old')
    etc(drive, '20261101', '가', b'A1')
    etc(drive, '20261103', '가', b'A3')  # 11-02는 파일이 없다(지워짐) → 없음, 그래도 11-03은 다시
    etc(drive, '20261104', '가', b'A4')
    etc(drive, '20261105', '가', b'A5')
    run = FakeRunner()
    results = run_all('2026-11-01', False, drive, supa, run, wd, PW)
    assert run.bases[1] == b'A1|'  # 재리뷰 n1: 11-03 기준 = 20261101 병합본('없음'인 11-02의 옛 것 아님)
    assert [(r['day'], r['status']) for r in results] == [
        ('2026-11-01', '완료'), ('2026-11-02', '없음'), ('2026-11-03', '완료'), ('2026-11-04', '완료'), ('2026-11-05', '완료')]


def test_remerge_one_day_rebuilds_long_chain_with_time_box(env, monkeypatch):
    """32차 리뷰 I1: 앞 날 [다시 병합](하루 dispatch) — 뒤 날짜를 상한 없이, 시간을 넘기면 남은 날 '대기' + 이어 보내기(범위)."""
    drive, supa, wd = env
    monkeypatch.setattr(etc_merge, 'riyadh_today', lambda: '2026-11-30')
    etc(drive, '20261101', '가', b'A')
    for d in range(2, 13):
        put_merged(drive, f'202611{d:02}', b'old')
        etc(drive, f'202611{d:02}', '가', b'x')
    results = run_all('2026-11-01', False, drive, supa, FakeRunner(), wd, PW, cont=lambda *a: pytest.fail('시간 안'))
    assert [r['status'] for r in results] == ['완료'] * 12
    clock = iter([0, 0, 0, 999] + [999] * 20)
    monkeypatch.setattr(etc_merge.time, 'monotonic', lambda: next(clock))
    sent = []
    results = run_all('2026-11-01', False, drive, supa, FakeRunner(), wd, PW, deadline=10, cont=lambda a, b: sent.append((a, b)))
    assert [r['status'] for r in results][:4] == ['완료', '완료', '완료', '완료'] and results[4]['status'] == '대기'
    assert sent == [('2026-11-05', '2026-11-12')]
    assert supa.rows['2026-11-12']['status'] == '대기'


def test_first_day_failure_does_not_touch_later_days(env):
    """하루 dispatch의 그날이 실패하면 뒤 날짜는 그대로(예전 merge_forward와 같게) — 범위의 사슬 실패 표시는 뒤 날짜를 다시 만들 때만."""
    drive, supa, wd = env
    put_merged(drive, '20261102', b'old')
    etc(drive, '20261101', '가', b'A')
    supa.rows['2026-11-02'] = {'status': '완료', 'seq': 1}
    results = run_all('2026-11-01', False, drive, supa, FakeRunner(fail='x'), wd, PW)
    assert [(r['day'], r['status']) for r in results] == [('2026-11-01', '실패')]
    assert supa.rows['2026-11-02']['status'] == '완료'


def test_toolkit_subprocess_env_has_no_github_token(monkeypatch):
    """32차 리뷰 m1: 툴킷 PowerShell에는 GITHUB_TOKEN(actions: write)을 넘기지 않는다."""
    monkeypatch.setenv('GITHUB_TOKEN', 'tok-secret')
    seen = {}

    real = subprocess.Popen

    def fake_popen(cmd, **kw):
        seen.update(kw)
        return real([sys.executable, '-c', 'pass'], **kw)
    monkeypatch.setattr(etc_merge.subprocess, 'Popen', fake_popen)
    etc_merge._run(['x'], '추출', PW, lambda s: None)
    assert 'GITHUB_TOKEN' not in seen['env'] and seen['env'].get('PATH') == os.environ.get('PATH')


# ---- 118차: 실시간 로그 · 동시 내려받기 · 동시 추출 ----

def test_run_streams_lines_live_redacted_and_fails_loudly():
    """줄이 나오는 대로 echo(프로세스가 끝나기 전에), 비밀번호는 가림, exit≠0이면 꼬리 글과 함께 실패."""
    seen = []
    code = ("import sys,time; print('a', flush=True); time.sleep(1.5); "
            f"print('Pwd={PW}', file=sys.stderr, flush=True); sys.exit(3)")
    t0 = time.monotonic()
    with pytest.raises(etc_merge.EtcMergeError) as e:
        etc_merge._run([sys.executable, '-c', code], '추출', PW, lambda s: seen.append((s, time.monotonic() - t0)))
    assert [s for s, _ in seen] == ['a', 'Pwd=***'] and seen[0][1] < 1.0  # 첫 줄은 프로세스가 끝나기 전에 왔다
    assert 'exit 3' in str(e.value) and PW not in str(e.value)


def test_parallel_downloads_all_files_and_failure_fails_day(env, monkeypatch):
    drive, supa, wd = env
    for n in ('가', '나', '다', '라'):
        etc(drive, '20261106', n, n.encode())
    real, active, peak, lock = drive.download, [0], [0], threading.Lock()

    def slow(f, dest):
        with lock:
            active[0] += 1
            peak[0] = max(peak[0], active[0])
        time.sleep(0.2)
        try:
            return real(f, dest)
        finally:
            with lock:
                active[0] -= 1
    monkeypatch.setattr(drive, 'download', slow)
    run = FakeRunner()
    run_all('2026-11-06', False, drive, supa, run, wd, PW)
    assert supa.rows['2026-11-06']['status'] == '완료' and peak[0] > 1
    assert merged(drive, '20261106') == '가|나|다|라|'.encode()
    assert run.calls == [('20261106_가_etc.db', ['20261106_나_etc.db', '20261106_다_etc.db', '20261106_라_etc.db'])]

    def boom(f, dest):
        if '다' in f['name']:
            raise RuntimeError('drive 끊김')
        return real(f, dest)
    monkeypatch.setattr(drive, 'download', boom)
    run = FakeRunner()
    r = run_all('2026-11-06', False, drive, supa, run, wd, PW)
    assert r[0]['status'] == '실패' and 'drive 끊김' in r[0]['error'] and run.calls == []


def _fake_exporter(monkeypatch, fail=None, delay=0.0):
    """export_db.ps1 대신 — DbPath 내용을 OutDir/FW_ETCINFO.json에 적는다. 앞쪽 DB일수록 늦게 끝나게 해 끝나는 순서가 섞여도
    결과 순서는 그대로인지 본다."""
    def fake_run(cmd, what, password, echo):
        db, out = cmd[cmd.index('-DbPath') + 1], cmd[cmd.index('-OutDir') + 1]
        if fail and fail in db:
            raise etc_merge.EtcMergeError(f'{what} 실패 (exit 1): 열 수 없음')
        with open(db, 'rb') as f:
            data = f.read()
        time.sleep(delay * (10 - len(data) // 4))
        os.makedirs(out, exist_ok=True)
        with open(os.path.join(out, 'FW_ETCINFO.json'), 'wb') as f:
            f.write(data)
        return ''
    monkeypatch.setattr(etc_merge, '_run', fake_run)


def _jobs(tmp_path, sub, n):
    jobs = []
    for i in range(n):
        db = tmp_path / f'db{i}.db'
        db.write_bytes(b'DB%d ' % i * (i + 1))
        jobs.append((str(db), str(tmp_path / sub / ('src_0_base' if i == 0 else f'src_{i}_import')), f'원래{i}.db'))
    return jobs


def _snapshot(dirs):
    out = []
    for d in dirs:
        files = {}
        for name in sorted(os.listdir(d)):
            with open(os.path.join(d, name), 'rb') as f:
                files[name] = f.read()
        out.append((os.path.basename(d), files))
    return out


def test_parallel_export_same_files_and_order_as_sequential(tmp_path, monkeypatch):
    _fake_exporter(monkeypatch, delay=0.02)
    par = _snapshot(etc_merge.export_all(_jobs(tmp_path, 'par', 7), PW, lambda s: None))
    seq = _snapshot([etc_merge._export(*j, PW, lambda s: None) for j in _jobs(tmp_path, 'seq', 7)])
    assert par == seq
    assert [n for n, _ in par] == ['src_0_base', *[f'src_{i}_import' for i in range(1, 7)]]
    assert par[3][1]['SOURCE.txt'] == '원래3.db'.encode()  # UTF-8, BOM 없음(run_merge_pipeline.ps1과 같음)


def test_parallel_export_one_failure_fails_run(tmp_path, monkeypatch):
    _fake_exporter(monkeypatch, fail='db4')
    with pytest.raises(etc_merge.EtcMergeError, match='원래4'):
        etc_merge.export_all(_jobs(tmp_path, 'w', 7), PW, lambda s: None)


def test_toolkit_export_failure_fails_day_and_cleans_workdir(env, monkeypatch, tmp_path):
    """run_toolkit 안에서 추출 하나가 실패하면 병합 SQL·반영으로 안 가고 그날 '실패'(올린 것 없음), JSON 작업 폴더는 지운다."""
    drive, supa, wd = env
    etc(drive, '20261106', '가', b'A')
    etc(drive, '20261106', '나', b'B')
    calls, made = [], []
    real_mkdtemp = etc_merge.tempfile.mkdtemp

    def mkdtemp(**kw):
        d = real_mkdtemp(**kw) if 'dir' in kw else real_mkdtemp(dir=str(tmp_path), **kw)
        made.append(d)
        return d
    monkeypatch.setattr(etc_merge.tempfile, 'mkdtemp', mkdtemp)

    def fake_run(cmd, what, password, echo):
        calls.append(os.path.basename(cmd[5]))
        if 'export_db' in cmd[5] and '나' in cmd[cmd.index('-DbPath') + 1]:
            raise etc_merge.EtcMergeError(f'{what} 실패 (exit 1)')
        if '-OutDir' in cmd:
            os.makedirs(cmd[cmd.index('-OutDir') + 1])
        return ''
    monkeypatch.setattr(etc_merge, '_run', fake_run)
    monkeypatch.setattr(etc_merge, '_merge_core', lambda: pytest.fail('추출 실패 뒤에 merge_core를 부르면 안 됨'))
    r = run_all('2026-11-06', False, drive, supa, etc_merge.run_toolkit, wd, PW)
    assert r[0]['status'] == '실패' and '추출' in r[0]['error']
    assert merged(drive, '20261106') is None
    assert calls.count('export_db.ps1') == 2 and 'execute_sql_script.ps1' not in calls
    work = [d for d in made if os.path.basename(d).startswith('etc_merge_')]
    assert work and not any(os.path.exists(d) for d in work)


def test_range_budget_env_override(monkeypatch):
    """32차 리뷰 m2: ETC_RANGE_BUDGET_S로 시간 예산을 덮어써 이어 보내기를 손으로 시험한다(0 = 하루씩)."""
    monkeypatch.delenv('ETC_RANGE_BUDGET_S', raising=False)
    assert etc_merge.range_budget() == etc_merge.RANGE_BUDGET_S
    monkeypatch.setenv('ETC_RANGE_BUDGET_S', '0')
    assert etc_merge.range_budget() == 0
    for bad in ('-1', 'x', '99999'):
        monkeypatch.setenv('ETC_RANGE_BUDGET_S', bad)
        assert etc_merge.range_budget() == etc_merge.RANGE_BUDGET_S


def test_base_skips_none_day_old_merged(env):
    """재리뷰 n1: 11-02가 '없음'(파일 지워짐)이면 그 옛 병합본 대신 11-01 병합본이 11-03 기준. '실패'인 날은 그대로 기준."""
    drive, supa, wd = env
    for d in ('20261101', '20261102'):
        put_merged(drive, d, d.encode())
    etc(drive, '20261103', '가', b'A3')
    supa.rows['2026-11-02'] = {'status': '없음', 'seq': 1}
    run = FakeRunner()
    run_all('2026-11-03', False, drive, supa, run, wd, PW)
    assert run.bases[0] == b'20261101'
    supa.rows['2026-11-02'] = {'status': '실패', 'seq': 1}
    run = FakeRunner()
    run_all('2026-11-03', False, drive, supa, run, wd, PW)
    assert run.bases[0] == b'20261102'


def test_cron_does_not_remerge_today_after_yesterday_replay(env):
    """재리뷰 n3: 어제 병합의 재생이 오늘을 이미 다시 만들었으면 오늘을 또 돌리지 않는다."""
    drive, supa, wd = env
    etc(drive, '20261105', '가', b'Y')
    etc(drive, '20261106', '가', b'T')
    put_merged(drive, '20261106', b'old6')
    supa.rows['2026-11-06'] = {'status': '대기', 'seq': 1}
    run = FakeRunner()
    results = run_all('2026-11-06', True, drive, supa, run, wd, PW)
    assert [(r['day'], r['status']) for r in results] == [('2026-11-05', '완료'), ('2026-11-06', '완료')]
    assert len(run.calls) == 2


def test_toolkit_copy_is_the_v1132_scripts():
    """러너가 쓰는 스크립트가 다 있고, 비밀번호를 글자로 박아 두지 않았다(인자로만)."""
    for name in ('run_merge_pipeline.ps1', 'finish_merge.ps1', 'alter_dng_typ.ps1', 'export_db.ps1', 'execute_sql_script.ps1',
                 'clear_dng_typ.ps1', 'compact_db.ps1', 'merge_core.py', 'README.md'):
        path = os.path.join(etc_merge.SCRIPTS, name)
        assert os.path.isfile(path), name
        with open(path, encoding='utf-8-sig') as f:
            text = f.read()
        for line in text.splitlines():
            assert 'Pwd=' not in line or 'Pwd=$Password' in line, (name, line)


# ---- 통합(선택): 진짜 스크립트로 임시 Access DB 둘을 병합 ----

ODBC = 'Microsoft Access Driver (*.mdb, *.accdb)'
BITS = struct.calcsize('P') * 8

FIXTURE_PS1 = r'''
param([string]$Path, [string]$Password, [string]$Extra)
$ErrorActionPreference = "Stop"
$conn = "Provider=Microsoft.ACE.OLEDB.12.0;Data Source=$Path;Jet OLEDB:Engine Type=5;Jet OLEDB:Database Password=$Password"
$cat = New-Object -ComObject ADOX.Catalog
$cat.Create($conn) | Out-Null
$cat.ActiveConnection.Close()
$c = New-Object -ComObject ADODB.Connection
$c.Open($conn)
$ddl = @(
 "CREATE TABLE FW_RUNTIME (RUNTIME_ID TEXT(50), GWVERSION TEXT(50), USERNAME TEXT(50), START_TIME DATETIME, END_TIME DATETIME, USERZONE TEXT(50), PURPOSE TEXT(255))",
 "CREATE TABLE FW_DANGER (OBJECTID LONG, X LONG, Y LONG, ANGLE LONG, BOTHSIDES TEXT(10), LMT_VAL TEXT(50), [COMMENT] TEXT(255), EDITCODE TEXT(1), EDITDATE DATETIME, EDITUSER TEXT(50), RUNTIME_ID TEXT(50), DNG_TYP TEXT(10))",
 "CREATE TABLE FW_DANGERTYPE (OBJECTID LONG, DNG_TYP TEXT(10))",
 "CREATE TABLE FW_LANEINFO (OBJECTID LONG, MESH_ID TEXT(20), NODENUM1 LONG, NODENUM2 LONG, CAT_R LONG, CAT_L LONG, X LONG, Y LONG, DIR TEXT(10), LANEINFO TEXT(255), [COMMENT] TEXT(255), EDITCODE TEXT(1), EDITDATE DATETIME, EDITUSER TEXT(50), RUNTIME_ID TEXT(50))",
 "CREATE TABLE FW_DIRINFO (OBJECTID LONG, MESH_ID TEXT(20), NODENUM1 LONG, NODENUM2 LONG, CAT_R LONG, CAT_L LONG, X LONG, Y LONG, DIR TEXT(10), DIRINFO TEXT(255), EDITCODE TEXT(1), EDITDATE DATETIME, EDITUSER TEXT(50), RUNTIME_ID TEXT(50), APPLY_CODE TEXT(10), APPLY_DATE DATETIME, APPLY_USER LONG)",
 "CREATE TABLE FW_ETCINFO (OBJECTID LONG, X LONG, Y LONG, ETCCODE TEXT(20), ETCINFO TEXT(255), EDITCODE TEXT(1), EDITDATE DATETIME, EDITUSER TEXT(50), RUNTIME_ID TEXT(50))",
 "INSERT INTO FW_RUNTIME VALUES ('r1', '1', 'kim', #2026-11-01 08:00:00#, #2026-11-01 09:00:00#, 'z', 'p')",
 "INSERT INTO FW_ETCINFO VALUES (1, 1000, 2000, 'C1', 'base', 'I', #2026-11-01 08:10:00#, 'kim', 'r1')"
)
if ($Extra -ne "") { $ddl += $Extra -split ';;' }
foreach ($s in $ddl) { $c.Execute($s) | Out-Null }
$c.Close()
'''

READ_PS1 = r'''
param([string]$Path, [string]$Password)
$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$conn = New-Object System.Data.Odbc.OdbcConnection("Driver={Microsoft Access Driver (*.mdb, *.accdb)};Dbq=$Path;Pwd=$Password;")
$conn.Open()
$cmd = $conn.CreateCommand()
$cmd.CommandText = "SELECT ETCINFO FROM FW_ETCINFO ORDER BY OBJECTID"
$r = $cmd.ExecuteReader()
while ($r.Read()) { Write-Output ("ROW=" + $r.GetValue(0)) }
$conn.Close()
'''


def _has_access_odbc() -> bool:
    if sys.platform != 'win32':
        return False
    try:
        out = subprocess.run(['powershell.exe', '-NoProfile', '-Command',
                              f"@(Get-OdbcDriver -Platform {BITS}-bit | Where-Object Name -eq '{ODBC}').Count"],
                             capture_output=True, text=True, timeout=60).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return False
    return out.isdigit() and int(out) > 0


def _ps_file(tmp_path, name, body, *args):
    p = tmp_path / name
    p.write_text(body, encoding='utf-8-sig')
    return subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(p), *args],
                          capture_output=True, timeout=300)


@pytest.mark.skipif(not _has_access_odbc(), reason='Access ODBC 드라이버 없음(Windows + Access Database Engine 필요)')
def test_real_toolkit_merges_two_access_fixtures(tmp_path):
    base, a, b = (str(tmp_path / n) for n in ('base.db', '20261104_가_etc.db', '20261104_나_etc.db'))
    for path, extra in [
        (base, ''),
        (a, "INSERT INTO FW_RUNTIME VALUES ('r2', '1', 'ga', #2026-11-04 08:00:00#, #2026-11-04 09:00:00#, 'z', 'p');;"
            "INSERT INTO FW_ETCINFO VALUES (2, 5000, 6000, 'C2', 'A추가', 'I', #2026-11-04 08:30:00#, 'ga', 'r2')"),
        (b, "INSERT INTO FW_RUNTIME VALUES ('r3', '1', 'na', #2026-11-04 08:00:00#, #2026-11-04 09:00:00#, 'z', 'p');;"
            "UPDATE FW_ETCINFO SET ETCINFO = 'B수정', EDITCODE = 'U', EDITDATE = #2026-11-04 08:40:00# WHERE OBJECTID = 1"),
    ]:
        p = _ps_file(tmp_path, 'mk.ps1', FIXTURE_PS1, '-Path', path, '-Password', PW, '-Extra', extra)
        if p.returncode != 0:
            pytest.skip('Access DB를 만들지 못함(ACE OLEDB 없음): ' + p.stderr.decode('utf-8', 'replace')[-200:])
    out_db, report = str(tmp_path / 'out.db'), str(tmp_path / 'report.txt')
    lines: list[str] = []
    etc_merge.run_toolkit(base, [a, b], out_db, report, PW, lines.append)
    assert PW not in '\n'.join(lines)
    p = _ps_file(tmp_path, 'read.ps1', READ_PS1, '-Path', out_db, '-Password', PW)
    assert p.returncode == 0, p.stderr.decode('utf-8', 'replace')
    rows = [ln[4:] for ln in p.stdout.decode('utf-8').splitlines() if ln.startswith('ROW=')]
    assert rows == ['B수정', 'A추가']
    assert os.path.isfile(report)


# ---- 32차 범위 병합(이전 ETC 들여오기) ----

def _iso(d):
    return f'{d[:4]}-{d[4:6]}-{d[6:]}'


def test_range_ascending_chain_from_first_file_and_rebuilds_later(env):
    """--from/--to: 범위 안 ETC 날짜 폴더를 오름차순, 첫날 기준 = 그날 첫 파일(31차), 다음 날 기준 = 앞날 병합본, 범위 뒤의 기존 병합본도
    다시(7일 상한 없음). 범위 밖 앞 날짜 폴더는 안 건드림."""
    drive, supa, wd = env
    etc(drive, '20261020', '가', b'X')  # 범위 앞 — 안 돎
    etc(drive, '20261101', '나', b'B1')
    etc(drive, '20261101', '가', b'A1')
    etc(drive, '20261102', '가', b'A2')
    etc(drive, '20261102', '나', b'B2')
    put_merged(drive, '20261104', b'old4')  # 들여오기 뒤 날짜의 옛 병합본 — 앞 날이 바뀌었으니 다시
    etc(drive, '20261104', '가', b'A4')
    supa.request('2026-11-01')
    supa.request('2026-11-02')
    run = FakeRunner()
    results = run_all('2026-11-06', False, drive, supa, run, wd, PW, span=('2026-11-01', '2026-11-02'), deadline=None,
                      cont=lambda *a: pytest.fail('이어 보내기 없음'))
    assert [(r['day'], r['status']) for r in results] == [('2026-11-01', '완료'), ('2026-11-02', '완료'), ('2026-11-04', '완료')]
    assert run.calls[0] == ('20261101_가_etc.db', ['20261101_나_etc.db'])  # 첫날: 그날 첫 파일이 기준
    assert run.bases == [b'A1', b'A1|B1|', b'A1|B1||A2|B2|']
    assert merged(drive, '20261104') == b'A1|B1||A2|B2||A4|'
    assert '2026-10-20' not in supa.rows and supa.etc_merge_pending() == []


def test_range_no_replay_cap(env, monkeypatch):
    drive, supa, wd = env
    monkeypatch.setattr(etc_merge, 'riyadh_today', lambda: '2026-11-30')
    etc(drive, '20261101', '가', b'A')
    for d in range(2, 12):
        put_merged(drive, f'202611{d:02}', b'old')
        etc(drive, f'202611{d:02}', '가', b'x')
    results = run_all('2026-11-30', False, drive, supa, FakeRunner(), wd, PW, span=('2026-11-01', '2026-11-01'))
    assert [r['status'] for r in results] == ['완료'] * 11


def test_range_time_box_requeues_and_dispatches_remainder(env, monkeypatch):
    """시간 예산을 넘기면 새 날을 시작하지 않고 남은 날 = '대기'(새 seq) + 남은 범위를 한 번 이어 보냄 — 대기 목록도 이번엔 안 돈다."""
    drive, supa, wd = env
    for d in ('20261101', '20261102', '20261103'):
        etc(drive, d, '가', d.encode())
        supa.request(_iso(d))
    clock = iter([100, 200])  # 둘째 날 시작 전 100(예산 안), 셋째 날 시작 전 200(넘음)
    monkeypatch.setattr(etc_merge.time, 'monotonic', lambda: next(clock))
    sent = []
    results = run_all('2026-11-06', False, drive, supa, FakeRunner(), wd, PW, span=('2026-11-01', '2026-11-03'), deadline=150,
                      cont=lambda a, b: sent.append((a, b)))
    assert [(r['day'], r['status']) for r in results] == [('2026-11-01', '완료'), ('2026-11-02', '완료'), ('2026-11-03', '대기')]
    assert sent == [('2026-11-03', '2026-11-03')]
    assert supa.rows['2026-11-03']['status'] == '대기' and supa.rows['2026-11-03']['seq'] == 2
    # 이어 받은 실행: 앞 날은 이미 완료 — 남은 날만, 기준 = 11-02 병합본
    run = FakeRunner()
    results = run_all('2026-11-06', False, drive, supa, run, wd, PW, span=sent[0])
    assert [(r['day'], r['status']) for r in results] == [('2026-11-03', '완료')]
    assert run.bases == [b'20261101||20261102|']


def test_range_failure_stops_chain_and_marks_later_failed(env):
    drive, supa, wd = env
    etc(drive, '20261101', '가', b'A')
    etc(drive, '20261102', '가', b'B')
    put_merged(drive, '20261103', b'old')
    etc(drive, '20261103', '가', b'C')
    run = FakeRunner(fail='merge core')
    results = run_all('2026-11-06', False, drive, supa, run, wd, PW, span=('2026-11-01', '2026-11-02'))
    assert [(r['day'], r['status']) for r in results] == [('2026-11-01', '실패'), ('2026-11-02', '실패'), ('2026-11-03', '실패')]
    assert len(run.calls) == 1  # 실패 뒤로는 병합기를 안 부른다
    assert '앞 날짜(2026-11-01)' in supa.rows['2026-11-02']['error'] and PW not in supa.rows['2026-11-01']['error']
    assert merged(drive, '20261103') == b'old' and merged(drive, '20261101') is None


def test_pending_days_run_as_one_range(env):
    """대기 목록 여러 날 = 범위 한 번(날마다 뒤 날짜를 다시 만들지 않는다)."""
    drive, supa, wd = env
    for d in ('20261101', '20261102'):
        etc(drive, d, '가', d.encode())
        supa.request(_iso(d))
    put_merged(drive, '20261103', b'old')
    etc(drive, '20261103', '가', b'C')
    supa.rows['2026-11-04'] = {'status': '완료', 'seq': 1}
    supa.rows['2026-11-03'] = {'status': '완료', 'seq': 1}
    results = run_all('2026-11-04', True, drive, supa, FakeRunner(), wd, PW)
    assert [r['day'] for r in results] == ['2026-11-01', '2026-11-02', '2026-11-03']


def test_main_range_args(monkeypatch):
    supa = FakeEtcSupa()
    _env(monkeypatch, supa, PW)
    for bad in (['--from', '2026-11-02'], ['--from', '2026-11-03', '--to', '2026-11-01'],
                ['--from', '2026-11-01', '--to', '2026-11-02', '--day', '2026-11-01'], ['--from', '2026-1-01', '--to', '2026-11-02']):
        with pytest.raises(SystemExit):
            etc_merge.main(bad)
    got = {}
    monkeypatch.setattr(etc_merge, 'make_drive', lambda *a: object())
    monkeypatch.setattr(etc_merge, 'run_all', lambda *a, **k: got.update(k) or [{'day': '2026-11-02', 'status': '대기'}])
    assert etc_merge.main(['--from', '2026-11-01', '--to', '2026-11-02']) == 0
    assert got['span'] == ('2026-11-01', '2026-11-02') and got['deadline'] > 0


def test_dispatch_continue_without_token_is_quiet(monkeypatch, caplog):
    monkeypatch.delenv('GITHUB_TOKEN', raising=False)
    with caplog.at_level(logging.WARNING):
        assert etc_merge.dispatch_continue('2026-11-01', '2026-11-02') is False
        monkeypatch.setenv('GITHUB_TOKEN', 'tok-secret')
        monkeypatch.setenv('GITHUB_REPOSITORY', 'bad repo')
        assert etc_merge.dispatch_continue('2026-11-01', '2026-11-02') is False
    assert 'tok-secret' not in caplog.text


def test_main_abort_pending_marks_imported_waiting_failed(monkeypatch):
    """32차: 범위 실행이 병합 전에 끝나면(설치 실패 등) 워크플로가 --abort --pending — 들여온 날의 '대기'도 실패로."""
    supa = FakeEtcSupa()
    supa.request('2026-11-01')
    supa.request('2026-11-02')
    _env(monkeypatch, supa)
    assert etc_merge.main(['--abort', '--pending']) == 0
    assert {d: r['status'] for d, r in supa.rows.items()} == {'2026-11-01': '실패', '2026-11-02': '실패'}


def test_dispatch_continue_carries_budget(monkeypatch):
    """리뷰 m2: 손 시험(budget_s)이 이어 실행에도 이어진다 — 그래야 3일 범위가 하루씩 세 번 돈다. 토큰은 헤더로만."""
    sent = {}

    class Res:
        status = 204

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake_open(req, timeout):
        sent.update(url=req.full_url, body=json.loads(req.data), auth=req.headers.get('Authorization'))
        return Res()
    monkeypatch.setattr(etc_merge.urllib.request, 'urlopen', fake_open)
    monkeypatch.setenv('GITHUB_TOKEN', 'tok-secret')
    monkeypatch.setenv('GITHUB_REPOSITORY', 'o/r')
    monkeypatch.setenv('GITHUB_REF_NAME', 'main')
    monkeypatch.setenv('ETC_RANGE_BUDGET_S', '0')
    assert etc_merge.dispatch_continue('2026-11-02', '2026-11-03') is True
    assert sent['url'].endswith('/repos/o/r/actions/workflows/etc-merge.yml/dispatches')
    assert sent['body'] == {'ref': 'main', 'inputs': {'from': '2026-11-02', 'to': '2026-11-03', 'budget_s': '0'}}
    monkeypatch.delenv('ETC_RANGE_BUDGET_S')
    etc_merge.dispatch_continue('2026-11-02', '2026-11-03')
    assert sent['body']['inputs'] == {'from': '2026-11-02', 'to': '2026-11-03'}
