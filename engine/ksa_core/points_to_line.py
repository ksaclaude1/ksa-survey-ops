"""
GPS 궤적 끊기. points-to-line.js 에서 옮긴 것 중 엔진이 쓰는 부분(_split_into_parts)만 남겼다 —
LINENO 점프나 거리 이상치가 있으면 궤적을 여러 선 조각으로 나눈다.
"""
from __future__ import annotations

import math

from .shp_lib import Pt

LINENO_GAP_THRESHOLD = 20
DISTANCE_GAP_FACTOR = 20
MIN_GAP_DEGREES = 0.001


def _split_into_parts(pts: list[Pt], records: list[dict]) -> list[list[Pt]]:
    if len(pts) < 2:
        return []

    has_records = len(records) == len(pts)
    has_src_file = has_records and all(r.get('SRC_FILE') for r in records)
    has_lineno = has_records and all(
        isinstance(r.get('LINENO'), (int, float)) and r.get('LINENO', 0) > 0 for r in records
    )

    dists = [math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) for i in range(1, len(pts))]
    sorted_dists = sorted(dists)
    median = sorted_dists[len(sorted_dists) // 2] if sorted_dists else 0.0
    threshold = max(median * DISTANCE_GAP_FACTOR, MIN_GAP_DEGREES)

    def distance_gap(i: int) -> bool:
        return dists[i - 1] > threshold

    def lineno_gap(i: int) -> bool:
        if not has_lineno:
            return False
        return abs(records[i]['LINENO'] - records[i - 1]['LINENO']) > LINENO_GAP_THRESHOLD

    def src_file_changed(i: int) -> bool:
        if not has_src_file:
            return False
        return records[i]['SRC_FILE'] != records[i - 1]['SRC_FILE']

    def gap_before(i: int) -> bool:
        return src_file_changed(i) or lineno_gap(i) or distance_gap(i)

    parts: list[list[Pt]] = [[pts[0]]]
    for i in range(1, len(pts)):
        if gap_before(i):
            parts.append([])
        parts[-1].append(pts[i])
    return [p for p in parts if len(p) >= 2]

