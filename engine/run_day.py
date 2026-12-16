"""하루치 결과 계산 CLI.

python -m engine.run_day --in DIR --ksa DIR --boundaries SHP --out DIR [--prev-summary 어제summary.json] [--expected-md5 HEX]

입력 레이아웃 (= Drive 조사DB/{날짜}/):
  {in}/{조사자}/rst/*.rst   {in}/{조사자}/GPSLog/**/*.txt (ROMIO: GPSLog/{날짜}{계정}/GPS*.txt)   {in}/{조사자}/link_md5.txt
입력 폴더는 읽기만 한다. 출력은 --out 에만 쓴다.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sys

from .boundary import load_boundaries
from .daily import daily_distance_m
from .judge import DONE, judge
from .ksa_core.ksa_links import KsaNetwork
from .output import write_link_shp
from .rst import check_indices, link_lengths_m, read_rst


def run_day(in_dir: str, ksa_dir: str, boundary_shp: str, out_dir: str,
            prev_done: set[int], expected_md5: str | None, prev_links: dict[int, str] | None = None) -> dict:
    if _inside(out_dir, in_dir):
        raise ValueError(f'--out 은 --in 밖이어야 합니다 (입력 폴더 보호): {out_dir}')
    net = KsaNetwork(ksa_dir)
    L = link_lengths_m(net)
    boundaries = load_boundaries(boundary_shp)
    warnings: list[str] = []

    surveyors = sorted(d for d in os.listdir(in_dir) if os.path.isdir(os.path.join(in_dir, d)))
    rst_by_surveyor = {}
    excluded: set[str] = set()
    for sv in surveyors:
        base = os.path.join(in_dir, sv)
        if expected_md5:
            md5_path = os.path.join(base, 'link_md5.txt')
            if not os.path.isfile(md5_path):
                warnings.append(f'{sv} link_md5.txt 없음 — 버전 검사 생략')
            else:
                with open(md5_path, encoding='ascii', errors='replace') as f:
                    got = f.read().strip().lower()
                if got != expected_md5.lower():
                    warnings.append(f'{sv} _link.dat 버전 불일치 — rst 계산 제외')
                    warnings.append(f'{sv} 일일거리 계산 불가 (rst 제외)')
                    excluded.add(sv)
                    rst_by_surveyor[sv] = []
                    continue
        rsts = [read_rst(p) for p in sorted(glob.glob(os.path.join(base, 'rst', '*.rst')))]
        for r in rsts:
            check_indices(r, len(net.links))
        rst_by_surveyor[sv] = rsts

    j = judge(rst_by_surveyor, boundaries, L, prev_done, prev_links)
    if j.unassigned:
        warnings.append(f'바운더리 밖 링크 {j.unassigned}개')

    by_name = {b.src_file: b for b in boundaries}
    daily_km = {}
    for sv in surveyors:
        if sv in excluded:
            daily_km[sv] = None  # 0 km 로 시트에 들어가지 않게
            continue
        rings = [by_name[s] for s in sorted(j.surveyor_boundaries.get(sv, ()))]
        gps = glob.glob(os.path.join(in_dir, sv, 'GPSLog', '**', '*.txt'), recursive=True)
        daily_km[sv] = round(daily_distance_m(gps, rings) / 1000, 3)

    os.makedirs(out_dir, exist_ok=True)
    done_rows, prog_rows = [], []
    for br in j.boundaries.values():
        if br.status == '완료':
            done_rows += [(i, br.src_file, DONE, float(L[i])) for i in sorted(br.done_idx)]
        elif br.status == '진행중':
            prog_rows += [(i, br.src_file, DONE, float(L[i])) for i in sorted(br.done_idx)]
    write_link_shp(os.path.join(out_dir, '완료링크'), net, done_rows)
    write_link_shp(os.path.join(out_dir, '진행중링크'), net, prog_rows)

    summary = {
        'boundaries': {s: {'status': b.status, 'total_km': round(b.total_m / 1000, 3),
                           'done_km': round(b.done_m / 1000, 3), 'n_links': b.n_links, 'n_done': b.n_done}
                       for s, b in sorted(j.boundaries.items())},
        'daily_km': daily_km,
        'new_done_idx': sorted(j.new_done_idx),
        'done_idx_all': sorted(j.done_idx_all),
        'link_boundary': {str(i): src for i, src in sorted(j.link_boundary.items())},
        'warnings': warnings,
    }
    with open(os.path.join(out_dir, 'summary.json'), 'w', encoding='utf-8') as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    return summary


def _inside(child: str, parent: str) -> bool:
    child, parent = (os.path.normcase(os.path.realpath(p)) for p in (child, parent))
    try:
        return os.path.commonpath([child, parent]) == parent
    except ValueError:  # 다른 드라이브
        return False


def main(argv: list[str] | None = None) -> int:
    # 한국어 Windows에서 파이프로 받으면 기본 인코딩이 cp949라 경고의 '—'에서 UnicodeEncodeError가 난다
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    ap = argparse.ArgumentParser(prog='python -m engine.run_day')
    ap.add_argument('--in', dest='in_dir', required=True)
    ap.add_argument('--ksa', required=True)
    ap.add_argument('--boundaries', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--prev-summary', help='어제 summary.json (누적 완료 링크·링크→바운더리)')
    ap.add_argument('--expected-md5')
    a = ap.parse_args(argv)
    if _inside(a.out, a.in_dir):
        print('--out 은 --in 밖이어야 합니다 (입력 폴더 보호)', file=sys.stderr)
        return 2
    prev_done: set[int] = set()
    prev_links: dict[int, str] = {}
    if a.prev_summary:
        with open(a.prev_summary, encoding='utf-8') as f:
            p = json.load(f)
        prev_done = {int(i) for i in p.get('done_idx_all', [])}
        prev_links = {int(i): str(src) for i, src in p.get('link_boundary', {}).items()}
    s = run_day(a.in_dir, a.ksa, a.boundaries, a.out, prev_done, a.expected_md5, prev_links)
    print(json.dumps({k: s[k] for k in ('daily_km', 'warnings')}, ensure_ascii=False))
    print(f"바운더리 {len(s['boundaries'])}개, 오늘 신규 완료 링크 {len(s['new_done_idx'])}개")
    return 0


if __name__ == '__main__':
    sys.exit(main())
