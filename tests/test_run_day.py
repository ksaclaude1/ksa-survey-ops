import json
import os
import shutil
import subprocess
import sys

from engine.rst import read_rst
from engine.run_day import run_day
from tests.conftest import GPS_SAMPLE_DIR, KSA_DIR, TXT_DIR, real_data
from tests.helpers import make_two_boundaries, square, write_boundary_shp
from uploader.hashing import md5_file

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def copy_rst(dst_dir, name):
    os.makedirs(dst_dir, exist_ok=True)
    shutil.copy(os.path.join(TXT_DIR, name), dst_dir)


def boundary_around_rst(folder, name, src_file):
    r = read_rst(os.path.join(TXT_DIR, name))
    pad = 0.01
    ring = square(r.lon.min() - pad, r.lat.min() - pad, r.lon.max() + pad, r.lat.max() + pad)
    return write_boundary_shp(folder, [(src_file, ring)])


@real_data
def test_run_day_korean_paths(tmp_path):
    inp = tmp_path / '조사DB' / '20261101'
    out = tmp_path / '결과'
    md5 = md5_file(os.path.join(KSA_DIR, '_link.dat'))
    copy_rst(inp / '배준호' / 'rst', '20260828_배준호.txt.rst')
    (inp / '배준호' / 'link_md5.txt').write_text(md5)
    copy_rst(inp / '맹수영' / 'rst', '20260831_배준호.txt.rst')
    (inp / '맹수영' / 'link_md5.txt').write_text('0' * 32)
    shp = boundary_around_rst(tmp_path, '20260828_배준호.txt.rst', 'RY_TEST')
    s = run_day(str(inp), KSA_DIR, shp, str(out), prev_done=set(), expected_md5=md5)
    assert s['boundaries']['RY_TEST']['total_km'] == 72.306 and s['boundaries']['RY_TEST']['status'] == '완료'
    assert '맹수영 _link.dat 버전 불일치 — rst 계산 제외' in s['warnings']
    assert (out / '완료링크.shp').exists() and json.loads((out / 'summary.json').read_text(encoding='utf-8'))
    assert len(s['done_idx_all']) == 800


def test_cli_refuses_out_inside_in(tmp_path):
    p = subprocess.run([sys.executable, '-m', 'engine.run_day', '--in', str(tmp_path), '--ksa', 'x',
                        '--boundaries', 'x', '--out', str(tmp_path / 'o')], capture_output=True, cwd=REPO)
    assert p.returncode == 2


def test_inside_ignores_case():
    """I4: 대소문자만 다른 경로도 --in 안으로 본다."""
    from engine.run_day import _inside
    assert _inside(r'D:\Data\X\o', r'd:\data\x')


@real_data
def test_gpslog_in_subfolder_counted(tmp_path):
    """ROMIO가 쓰는 GPSLog/{날짜}{계정}/GPS*.txt 하위 폴더 구조도 평면 배치(GPSLog/*.txt)와 같은 daily_km."""
    sv = '배준호'
    md5 = md5_file(os.path.join(KSA_DIR, '_link.dat'))
    world = write_boundary_shp(tmp_path, [('WORLD', square(-180, -90, 180, 90))])
    inp = tmp_path / 'in'
    copy_rst(inp / sv / 'rst', '20260828_배준호.txt.rst')
    (inp / sv / 'link_md5.txt').write_text(md5)
    gpslog = inp / sv / 'GPSLog'
    shutil.copytree(GPS_SAMPLE_DIR, gpslog)

    flat = run_day(str(inp), KSA_DIR, world, str(tmp_path / 'out_flat'), prev_done=set(), expected_md5=md5)

    nested = gpslog / '20260915bbaebae123'
    nested.mkdir()
    for f in gpslog.glob('*.txt'):
        f.rename(nested / f.name)

    sub = run_day(str(inp), KSA_DIR, world, str(tmp_path / 'out_sub'), prev_done=set(), expected_md5=md5)

    assert sub['daily_km'][sv] == flat['daily_km'][sv] > 0


@real_data
def test_md5_excluded_daily_is_none(tmp_path):
    """I2: 버전 불일치로 제외된 조사자의 일일거리는 0이 아니라 None + 경고."""
    inp = tmp_path / 'in'
    copy_rst(inp / '맹수영' / 'rst', '20260831_배준호.txt.rst')
    (inp / '맹수영' / 'link_md5.txt').write_text('0' * 32)
    shp = boundary_around_rst(tmp_path, '20260831_배준호.txt.rst', 'RY_TEST')
    s = run_day(str(inp), KSA_DIR, shp, str(tmp_path / 'out'), prev_done=set(),
                expected_md5=md5_file(os.path.join(KSA_DIR, '_link.dat')))
    assert s['daily_km']['맹수영'] is None
    assert '맹수영 일일거리 계산 불가 (rst 제외)' in s['warnings']


def test_cli_piped_stdout_is_utf8(tmp_path):
    """한국어 Windows(cp949)에서 stdout을 파이프로 받아도 경고의 '—' 때문에 죽지 않는다."""
    ksa = tmp_path / 'ksa'
    ksa.mkdir()
    for name in ('_link.dat', '_vertex.dat', '_linkBound.dat'):  # 링크 0개짜리 도로망
        (ksa / name).write_bytes(b'')
    (tmp_path / 'in' / '배준호').mkdir(parents=True)  # link_md5.txt 없음 → '—' 든 경고
    env = {k: v for k, v in os.environ.items() if k not in ('PYTHONIOENCODING', 'PYTHONUTF8')}
    p = subprocess.run([sys.executable, '-m', 'engine.run_day', '--in', str(tmp_path / 'in'), '--ksa', str(ksa),
                        '--boundaries', make_two_boundaries(tmp_path), '--out', str(tmp_path / 'out'),
                        '--expected-md5', '0' * 32], stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=REPO, env=env)
    assert p.returncode == 0, p.stderr.decode('utf-8', 'replace')
    assert '배준호 link_md5.txt 없음 — 버전 검사 생략' in p.stdout.decode('utf-8')
