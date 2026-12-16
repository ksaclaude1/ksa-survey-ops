"""178차(사용자 12-02 「iwizard 업로드 할 때 같은 날에 현장조사, 영상 조사에 같은 이름이 있으면 그 etc랑 링크는 합쳐서 업로드」):
iWizard 작업에서 조사DB·영상조사DB에 둘 다 있는 이름의 etc.db를 하나로 — 기준 = 조사DB(현장조사), 들여옴 = 영상조사DB.
ETC 병합과 같은 툴킷(ci.etc_merge.run_toolkit). 결과 = Drive KSA_조사관리/조사DB/iwizard_etc/{job}/{nonce}/{이름}_etc.db + _result.json
({ok, merged, missing, error}). 실행기(ci/iwizard_agent.py)가 _result.json을 기다렸다 받는다. 한쪽에 etc.db가 없는 이름은 missing
(실행기가 있는 쪽을 그대로 쓴다).

  python -m ci.iwizard_etc --job 12 --day 2026-12-01 --nonce <uuid>   (이름은 환경 변수 IWIZARD_NAMES = JSON 배열)
"""
import argparse
import json
import os
import re
import sys
import tempfile

from ci.etc_merge import make_drive, password_problem, redact, run_toolkit
from ci.iwizard_combine import result_dir
from ci.iwizard_inputs import checked_name

ROOT = 'KSA_조사관리'
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')


def _etc(drive, path: list[str]) -> dict | None:
    fid = drive.find_path(path + ['DB'])
    f = drive.children(fid).get('etc.db') if fid else None
    return f if f and not f['folder'] else None


def merge_job(drive, day: str, names: list[str], out_id: str, workdir: str, password: str, runner=run_toolkit, echo=print) -> dict:
    stamp = day.replace('-', '')
    merged, missing = [], []
    for name in names:
        folder = f'{stamp}_{checked_name(name)}(조사DB)'
        s = _etc(drive, [ROOT, '조사DB', stamp, folder])
        v = _etc(drive, [ROOT, '영상조사DB', stamp, folder])
        if not s or not v:
            missing.append(name)
            continue
        d = tempfile.mkdtemp(dir=workdir)
        base, imp, out = (os.path.join(d, n) for n in ('조사_etc.db', '영상_etc.db', 'merged_etc.db'))
        drive.download(s, base)
        drive.download(v, imp)
        runner(base, [imp], out, os.path.join(d, 'report.txt'), password, echo)
        drive.upload(out_id, f'{name}_etc.db', out)
        merged.append(name)
    return {'ok': True, 'merged': merged, 'missing': missing}


def write_result(drive, out_id: str, result: dict, workdir: str) -> None:
    path = os.path.join(workdir, '_result.json')
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(result, f, ensure_ascii=False)
    drive.upload(out_id, '_result.json', path)


def _report(a, detail: str) -> None:
    """12-17 점검: 관리자 알림 — Supabase 비밀값이 없으면(옛 워크플로) 건너뜀. 던지지 않는다."""
    env = os.environ
    if env.get('SUPABASE_URL') and env.get('SUPABASE_SERVICE_KEY'):
        from ci.supa import Supa, report
        report(Supa(env['SUPABASE_URL'], env['SUPABASE_SERVICE_KEY']), 'iWizard ETC 합치기',
               f'iWizard 요청 {a.job}번({a.day}) ETC 합치기 실패 — 웹에서 iWizard 요청을 다시 보내 주세요', detail)


def main(argv: list[str] | None = None) -> int:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    ap = argparse.ArgumentParser(prog='python -m ci.iwizard_etc')
    ap.add_argument('--job', type=int, required=True)
    ap.add_argument('--day', required=True)
    ap.add_argument('--nonce', required=True)
    ap.add_argument('--abort', action='store_true', help='워크플로가 병합 전에 실패: _result.json에 실패만 적는다')
    a = ap.parse_args(argv)
    names = json.loads(os.environ.get('IWIZARD_NAMES') or '[]')
    if (a.job < 1 or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', a.day) or not UUID_RE.fullmatch(a.nonce)
            or not isinstance(names, list) or not names or not all(isinstance(n, str) for n in names)):
        print('잘못된 인자', file=sys.stderr)
        return 2
    env = os.environ
    drive = make_drive(env['GOOGLE_CLIENT_ID'], env['GOOGLE_CLIENT_SECRET'], env['GOOGLE_REFRESH_TOKEN'])
    out_id = drive.ensure_path(result_dir(a.job, a.nonce))
    password = env.get('ETC_DB_PASSWORD') or ''
    workdir = tempfile.mkdtemp(prefix='iwizard_etc_')
    if a.abort:
        write_result(drive, out_id, {'ok': False, 'error': '러너 준비 실패(Actions 로그 확인)'}, workdir)
        _report(a, '러너 준비 실패(Actions 로그 확인)')
        return 0
    try:
        problem = password_problem(password)
        if problem:
            raise RuntimeError(problem)
        result = merge_job(drive, a.day, names, out_id, workdir, password)
    except Exception as e:  # noqa: BLE001 — 실행기가 기다리지 않게 실패를 적고 끝낸다
        result = {'ok': False, 'error': redact(f'{type(e).__name__}: {e}', password)[:500]}
    write_result(drive, out_id, result, workdir)
    if not result['ok']:
        _report(a, result['error'])
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
