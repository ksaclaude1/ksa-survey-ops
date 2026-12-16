"""Plan 4 T8: .github/workflows/compute.yml — yaml 파서 없이 문자열 검사(PyYAML을 새 의존성으로 안 들이려고)."""
import os
import re

HERE = os.path.dirname(__file__)
ROOT = os.path.join(HERE, '..')


def _read(path: str) -> str:
    with open(os.path.join(ROOT, path), encoding='utf-8') as f:
        return f.read()


def _run_blocks(y: str) -> list[str]:
    """각 step의 run: 본문(블록 스칼라 | 든 한 줄이든) 텍스트만 뽑는다 — 인젝션 검사용."""
    lines = y.splitlines()
    blocks, i = [], 0
    while i < len(lines):
        m = re.match(r'^(\s*)(?:- )?run:\s*(.*)$', lines[i])
        if not m:
            i += 1
            continue
        indent, rest = m.groups()
        if rest in ('|', '>', '|-', '>-', ''):
            body, i = [], i + 1
            while i < len(lines) and (lines[i].strip() == '' or lines[i].startswith(indent + ' ')):
                body.append(lines[i])
                i += 1
            blocks.append('\n'.join(body))
        else:
            blocks.append(rest)
            i += 1
    return blocks


def test_requirements_ci_is_just_numpy():
    assert _read('requirements-ci.txt').strip() == 'numpy>=2.0'


def test_two_event_triggers_and_cron():
    y = _read('.github/workflows/compute.yml')
    assert 'repository_dispatch:' in y and 'types: [compute]' in y
    assert 'schedule:' in y and "cron: '0 14 * * *'" in y  # 리야드(UTC+3) 17:00
    assert 'workflow_dispatch:' in y and 'day:' in y  # 수동 실행용 입력


def test_concurrency_one_at_a_time():
    y = _read('.github/workflows/compute.yml')
    assert 'concurrency:' in y
    assert 'group: compute' in y
    assert 'cancel-in-progress: false' in y


def test_secret_names_present():
    y = _read('.github/workflows/compute.yml')
    for name in ('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
                 'GOOGLE_REFRESH_TOKEN', 'SHEET_ID'):
        assert f'secrets.{name}' in y, name


def test_steps_in_order():
    y = _read('.github/workflows/compute.yml')
    order = ['actions/checkout@', 'actions/setup-python@', 'pip install -r requirements-ci.txt',
              'actions/cache@', 'python -m ci.compute']
    pos = [y.index(s) for s in order]
    assert pos == sorted(pos)
    assert "python-version: '3.12'" in y
    assert '.cache/ksa' in y


def test_timeout_set():
    assert 'timeout-minutes: 60' in _read('.github/workflows/compute.yml')


def test_no_context_interpolation_inside_run_blocks():
    """리뷰 Critical: run: 본문에 ${{ }}를 직접 넣으면 GitHub Actions 스크립트 인젝션 — env:로만 건네고 "$VAR"로 쓴다."""
    y = _read('.github/workflows/compute.yml')
    blocks = _run_blocks(y)
    assert len(blocks) >= 3  # pip install + 날짜·이유 정하기 + 계산 실행, 모두 run:을 쓴다 — 추출 자체가 빠진 게 아닌지 확인
    for block in blocks:
        assert '${{' not in block, block


def test_run_blocks_validate_untrusted_values():
    y = _read('.github/workflows/compute.yml')
    assert re.search(r'\^\[0-9\]\{4\}-\[0-9\]\{2\}-\[0-9\]\{2\}\$', y)  # day 모양 검사
    assert y.count('all_done|manual|late|late_manual|deadline') == 2  # reason 허용값 검사(args·run 두 곳)
    assert re.search(r'\^\[0-9\]\*\$', y)  # run_id 모양 검사
    assert 'exit 1' in y


def test_cache_path_is_network_subfolder_only():
    """리뷰 I1: days/·out/은 실행마다 지우고 다시 만드니 캐시는 network md5 서브폴더(cache/)만."""
    y = _read('.github/workflows/compute.yml')
    assert 'path: .cache/ksa/cache' in y
    assert 'path: .cache/ksa\n' not in y


def test_compute_abort_step_12_17():
    """12-17 점검: 503·시간 초과·취소로 끝나도 run이 'running'에 머물지 않게 — 맨 끝 실패·취소 단계가 --abort(Supabase 키만)."""
    y = _read('.github/workflows/compute.yml')
    abort = y[y.index('name: 실패·취소 기록'):]
    assert 'if: failure() || cancelled()' in abort and 'args=(--abort)' in abort
    assert 'ARG_RUN_ID: ${{ steps.args.outputs.run_id }}' in abort and '[[ "$ARG_RUN_ID" =~ ^[0-9]+$ ]]' in abort
    assert 'SUPABASE_SERVICE_KEY' in abort and 'GOOGLE_' not in abort and 'SHEET_ID' not in abort
    assert y.index('name: 계산 실행') < y.index('name: 실패·취소 기록')


def test_iwizard_etc_reports_via_supabase_12_17():
    y = _read('.github/workflows/iwizard-etc.yml')
    assert y.count('SUPABASE_SERVICE_KEY: ${{ secrets.SUPABASE_SERVICE_KEY }}') == 2  # 합치기·실패 기록 둘 다(알림용)
    for block in _run_blocks(y):
        assert '${{' not in block, block


def test_permissions_read_only():
    """리뷰 Important #3: GITHUB_TOKEN이 저장소 기본값(쓰기일 수 있음)을 물려받지 않게 명시적으로 좁힌다."""
    y = _read('.github/workflows/compute.yml')
    assert re.search(r'^permissions:\s*$', y, re.MULTILINE)
    assert 'contents: read' in y


# ---- 30차 .github/workflows/etc-merge.yml ----

def test_etc_merge_triggers_windows_and_hardening():
    y = _read('.github/workflows/etc-merge.yml')
    assert 'types: [etc_merge]' in y and "cron: '0 15 * * *'" in y and 'workflow_dispatch:' in y  # 계산(UTC 14:00) 뒤
    assert 'runs-on: windows-latest' in y and 'timeout-minutes: 60' in y
    assert 'group: etc-merge' in y and 'cancel-in-progress: false' in y
    assert re.search(r'^permissions:\s*$', y, re.MULTILINE) and 'contents: read' in y
    assert y.count(r'^[0-9]{4}-[0-9]{2}-[0-9]{2}$') == 7  # 날짜 모양 검사(정하기 day·from·to, 실행 day·from·to, 실패 기록)
    assert 'python -m ci.etc_merge' in y and 'accessdatabaseengine_X64.exe' in y and 'actions/cache@' in y


def test_etc_merge_review_fixes():
    y = _read('.github/workflows/etc-merge.yml')
    # m1: ubuntu 사전 검사가 Windows job을 거른다(cron만 --check)
    assert 'runs-on: ubuntu-latest' in y and 'python -m ci.etc_merge --check' in y
    assert 'needs: check' in y
    # 재리뷰 n5: check는 cron에서만, Windows는 dispatch·수동이면 늘(check가 건너뛰어져도 always())
    assert "    if: github.event_name == 'schedule'\n    runs-on: ubuntu-latest" in y
    # 12-17 점검: 사전 검사가 실패해도 Windows가 조용히 건너뛰어지지 않게
    assert ("if: always() && (github.event_name != 'schedule' || needs.check.outputs.need == 'true'"
            " || needs.check.result == 'failure')") in y
    # m2: 설치 파일 SHA-256 고정 + Authenticode(Microsoft) 검사, 캐시 키에 해시 앞자리
    assert '04E96C9F1A1F7D251A88AECECF1DC10FF65950392787427C00814A43308003DE' in y and 'key: ace-x64-2016-04e96c9f' in y
    assert 'Get-AuthenticodeSignature' in y and 'O=Microsoft Corporation' in y
    assert y.index('Get-AuthenticodeSignature') < y.index('Start-Process -FilePath $exe')
    # I2: 실패·취소면 --abort(Supabase 키만), 날짜는 설치 전에 정한다
    assert 'if: failure() || cancelled()' in y and 'args=(--abort)' in y
    assert y.index('name: 날짜 정하기') < y.index('name: Access Database Engine 설치')
    abort = y[y.index('name: 실패·취소 기록'):]
    assert 'ETC_DB_PASSWORD' not in abort and 'GOOGLE_' not in abort
    # 재리뷰 n2: --day는 병합 단계가 안 돌았을 때만
    assert 'id: merge' in y and 'MERGE_OUTCOME: ${{ steps.merge.outcome }}' in abort and '[ "$MERGE_OUTCOME" = skipped ]' in abort


def test_etc_merge_no_context_interpolation_and_secrets_via_env():
    y = _read('.github/workflows/etc-merge.yml')
    blocks = _run_blocks(y)
    assert len(blocks) >= 3
    for block in blocks:
        assert '${{' not in block, block
        assert 'ETC_DB_PASSWORD' not in block  # 비밀번호는 env로만(python이 읽는다)
    for name in ('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN',
                 'ETC_DB_PASSWORD'):
        assert f'{name}: ${{{{ secrets.{name} }}}}' in y, name


def test_etc_merge_range_mode_32():
    """32차: 범위(from·to) — dispatch payload·수동 입력 둘 다, 모양·짝·순서 검사, Python에 --from/--to, 이어 보내기용 actions: write는
    Windows job에만, 병합 전에 끝나면 --abort --pending."""
    y = _read('.github/workflows/etc-merge.yml')
    assert 'PAYLOAD_FROM: ${{ github.event.client_payload.from }}' in y and 'INPUT_TO: ${{ github.event.inputs.to }}' in y
    assert "      from:\n        description:" in y and "      to:\n        description:" in y
    assert '[[ "$from" > "$to" ]]' in y and '[ -n "$day$from" ]' in y
    assert 'args+=(--from "$ARG_FROM" --to "$ARG_TO")' in y and 'args+=(--pending)' in y
    job = y[y.index('  etc-merge:'):]
    assert '    permissions:\n      contents: read\n      actions: write\n' in job
    assert 'actions: write' not in y[:y.index('  etc-merge:')]  # 워크플로 기본·check job은 읽기만
    run = y[y.index('name: ETC 병합 실행'):y.index('name: 실패·취소 기록')]
    assert 'GITHUB_TOKEN: ${{ github.token }}' in run
    assert 'GITHUB_TOKEN' not in y[y.index('name: 실패·취소 기록'):]


def test_etc_merge_review_32_m1_m2():
    """32차 리뷰 m1: Windows job checkout은 자격 증명을 남기지 않는다. m2: budget_s 입력(숫자만) → ETC_RANGE_BUDGET_S."""
    y = _read('.github/workflows/etc-merge.yml')
    job = y[y.index('  etc-merge:'):]
    assert '      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n' in job
    assert '      budget_s:\n' in y and 'INPUT_BUDGET: ${{ github.event.inputs.budget_s }}' in y
    assert '"$budget" =~ ^[0-9]{1,4}$' in y and 'ETC_RANGE_BUDGET_S: ${{ steps.args.outputs.budget }}' in y


# ---- 34차 .github/workflows/digging.yml ----

def test_digging_triggers_and_hardening():
    y = _read('.github/workflows/digging.yml')
    # 12-16(사용자 「1번도 하고」 — Actions 사용량 줄이기, OCI 원본 경로 사라짐): 자동(schedule·digging_cron)은 멈춤 — [지금 받기]·손으로만.
    # 되살리면(주석의 두 줄) 아래 두 줄도 예전 것(cron 다섯 개·digging_cron)으로.
    assert '    types: [digging]\n' in y and 'workflow_dispatch:' in y
    assert not re.search(r'^\s*schedule:', y, re.MULTILINE) and not re.search(r"^\s*- cron:", y, re.MULTILINE)
    assert '[ "$EVENT_ACTION" = digging_cron ]' in y and 'EVENT_ACTION: ${{ github.event.action }}' in y
    assert '--if-not-done' in y and 'EVENT_NAME: ${{ github.event_name }}' in y and '[ "$EVENT_NAME" = schedule ]' in y
    assert 'runs-on: ubuntu-latest' in y and 'timeout-minutes: 45' in y
    assert 'group: digging' in y and 'cancel-in-progress: false' in y
    assert re.search(r'^permissions:\s*$', y, re.MULTILINE) and 'contents: read' in y and 'write' not in y
    assert 'persist-credentials: false' in y
    # 입력값(client_payload·inputs)을 하나도 안 쓴다 — 이벤트 이름과 types 목록으로 정해진 action만(인젝션 자리 없음)
    assert 'github.event.' not in y.replace('github.event.action', '')
    for block in _run_blocks(y):
        assert '${{' not in block, block
    order = ['actions/checkout@', 'pip install -r requirements-digging.txt', 'python -m ci.digging --if-not-done', 'python -m ci.digging --abort']
    pos = [y.index(s) for s in order]
    assert pos == sorted(pos)
    assert 'if: failure() || cancelled()' in y
    for name in ('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'):
        assert f'secrets.{name}' in y, name


def test_requirements_digging_pinned_like_ripc():
    assert _read('requirements-digging.txt').split() == ['geopandas==1.1.4', 'shapely==2.1.2', 'pyogrio==0.13.0']
