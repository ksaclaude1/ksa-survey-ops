"""그날(day) 업로드 대상 파일 목록 수집. ROMIO 하위 구조는 그대로 rel에 반영한다.
중개 함수(validate.ts)와 같은 규칙(크기 1 ~ max_file_bytes, rel_patterns)에 맞지 않는 파일은 따로 돌려준다:
하나라도 섞이면 400/413으로 그날 업로드 전체가 실패로 끝나기 때문이다."""
from __future__ import annotations

import datetime
import glob
import os
import re
from typing import NamedTuple

from uploader.rules import KIND_ORDER


class Item(NamedTuple):
    src: str
    rel: str  # romio(또는 'rst') 기준 상대경로, '/' 구분


def _glob_path(base: str, pattern: str, day: str) -> str:
    return os.path.join(glob.escape(base), *pattern.format(day=day).split('/'))


def _rel(base: str, path: str) -> str:
    return os.path.relpath(path, base).replace(os.sep, '/')


def _collect_romio(day: str, romio: str, rules: dict) -> list[Item]:
    items = []
    for kind in KIND_ORDER:
        if kind == 'rst':
            continue
        spec = rules['kinds'][kind]
        allow = {e.lower() for e in spec['ext']}
        for pattern in spec['patterns']:
            for path in glob.glob(_glob_path(romio, pattern, day)):
                if os.path.isfile(path) and os.path.splitext(path)[1].lower() in allow:
                    items.append(Item(src=path, rel=_rel(romio, path)))
    return items


def _collect_rst(day: str, rst_dir: str | None, exts: list[str]) -> list[Item]:
    if not rst_dir or not os.path.isdir(rst_dir):
        return []
    allow = {e.lower() for e in exts}
    target = datetime.datetime.strptime(day, '%Y%m%d').date()
    items = []
    for rst_path in glob.glob(os.path.join(glob.escape(rst_dir), '*.rst')):
        if not os.path.isfile(rst_path) or datetime.date.fromtimestamp(os.path.getmtime(rst_path)) != target:
            continue
        for candidate in (rst_path, rst_path[:-len('.rst')]):
            if os.path.isfile(candidate) and os.path.splitext(candidate)[1].lower() in allow:
                items.append(Item(src=candidate, rel=f'rst/{os.path.basename(candidate)}'))
    return items


MAX_RST_BIDS = 500  # 중개 함수 bidsArg 상한


def rst_bids(rels: list[str]) -> list[str]:
    """113차: 이번에 올릴 rst 파일(rel 'rst/…')의 이름에서 바운더리 이름 후보. KSA Explorer는 바운더리 txt 이름 뒤에 .rst를 붙인다:
    'ZD_012.txt.rst' → 'ZD_012'(+ 'ZD_012.txt'), 'ZD_012.rst' → 'ZD_012', 'ZD_012.txt' → 'ZD_012'. 확장자는 대소문자 무시,
    이름은 그대로(서버가 저장된 bid와 똑같은 것만 고른다). 60자 넘는 것·빈 것은 버린다."""
    out: set[str] = set()
    for rel in rels:
        kind, _, name = rel.partition('/')
        if kind != 'rst' or not name:
            continue
        for ext in ('.rst', '.txt'):
            if name.lower().endswith(ext):
                name = name[:-len(ext)]
                if ext == '.rst':
                    out.add(name)
        out.add(name)
    return sorted(b for b in out if 0 < len(b) <= 60)[:MAX_RST_BIDS]


def _accepted(item: Item, day: str, rules: dict) -> bool:
    if not 0 < os.path.getsize(item.src) <= rules['max_file_bytes']:
        return False
    patterns = rules['kinds'][item.rel.split('/', 1)[0]]['rel_patterns']
    # JS RegExp 'iu'와 같게: 대소문자 무시, \d는 ASCII 숫자만
    return any(re.search(p.replace('{day}', re.escape(day)), item.rel, re.IGNORECASE | re.ASCII) for p in patterns)


def collect(day: str, romio: str, rst_dir: str | None, rules: dict) -> tuple[list[Item], list[Item]]:
    """(올릴 것, 중개 함수가 받지 않아 건너뛸 것)."""
    items = _collect_romio(day, romio, rules) + _collect_rst(day, rst_dir, rules['kinds']['rst']['ext'])
    order = {kind: i for i, kind in enumerate(KIND_ORDER)}
    items.sort(key=lambda it: (order[it.rel.split('/', 1)[0]], it.rel))
    kept, dropped = [], []
    for it in items:
        (kept if _accepted(it, day, rules) else dropped).append(it)
    return kept, dropped


def missing_kinds(items: list[Item]) -> list[str]:
    present = {it.rel.split('/', 1)[0] for it in items}
    return [kind for kind in KIND_ORDER if kind not in present]
