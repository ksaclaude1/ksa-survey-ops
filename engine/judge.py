"""바운더리 판정 · 연장 · 오늘 새로 조사한 링크 (PRD §5-2 ①②)."""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .boundary import Boundary, assign
from .rst import RstLinks

DONE = 2


@dataclass
class BoundaryResult:
    src_file: str
    status: str  # '완료' | '진행중' | '진행예정'
    total_m: float = 0.0
    done_m: float = 0.0
    n_links: int = 0
    n_done: int = 0
    done_idx: set[int] = field(default_factory=set)
    todo_idx: set[int] = field(default_factory=set)


@dataclass
class JudgeResult:
    boundaries: dict[str, BoundaryResult]
    unassigned: int
    new_done_idx: set[int]
    surveyor_boundaries: dict[str, set[str]]
    done_idx_all: set[int]  # 누적 (어제까지 + 오늘) → 다음 날 prev_done
    link_boundary: dict[int, str]  # 누적 링크 → SRC_FILE → 다음 날 prev_links


def judge(rst_by_surveyor: dict[str, list[RstLinks]], boundaries: list[Boundary],
          L: np.ndarray, prev_done: set[int], prev_links: dict[int, str] | None = None) -> JudgeResult:
    """prev_done·prev_links = 어제 결과. 오늘 안 올린 조사자의 링크도 바운더리 판정·연장에 남는다."""
    # 링크별: 상태(2가 이김), 첫 좌표, 그 링크를 가진 조사자들
    done: dict[int, bool] = {}
    coord: dict[int, tuple[float, float]] = {}
    owners: dict[int, set[str]] = {}
    for name, rsts in rst_by_surveyor.items():
        for r in rsts:
            for i, st, x, y in zip(r.idx.tolist(), r.status.tolist(), r.lon.tolist(), r.lat.tolist()):
                done[i] = done.get(i, False) or st == DONE
                coord.setdefault(i, (x, y))
                owners.setdefault(i, set()).add(name)

    links = list(coord)
    where = assign(np.array([coord[i][0] for i in links]), np.array([coord[i][1] for i in links]), boundaries)
    today_done = {i for i, d in done.items() if d}
    for i in done:
        done[i] = done[i] or i in prev_done
    # 오늘 rst에 없는 어제까지의 링크 (안 올린 조사자·md5 제외 조사자 몫)
    for i, src in (prev_links or {}).items():
        if i not in coord:
            links.append(i)
            where.append(src)
            done[i] = i in prev_done
            owners[i] = set()

    results: dict[str, BoundaryResult] = {}
    surveyor_boundaries: dict[str, set[str]] = {name: set() for name in rst_by_surveyor}
    unassigned = 0
    link_boundary: dict[int, str] = {}
    for i, src in zip(links, where):
        if src is None:
            unassigned += 1
            continue
        link_boundary[i] = src
        br = results.setdefault(src, BoundaryResult(src, '진행예정'))
        br.n_links += 1
        br.total_m += float(L[i])
        if done[i]:
            br.n_done += 1
            br.done_m += float(L[i])
            br.done_idx.add(i)
        else:
            br.todo_idx.add(i)
        for name in owners[i]:
            surveyor_boundaries[name].add(src)

    for br in results.values():
        br.status = '완료' if br.n_done == br.n_links else ('진행중' if br.n_done else '진행예정')

    return JudgeResult(results, unassigned, today_done - prev_done, surveyor_boundaries,
                       today_done | prev_done, link_boundary)
