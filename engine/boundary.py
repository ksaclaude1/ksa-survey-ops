"""바운더리 폴리곤 SHP(DBF 필드 SRC_FILE) 읽기 + 좌표 → SRC_FILE 배정."""
from __future__ import annotations

import os
from dataclasses import dataclass

import numpy as np

from .ksa_core.shp_lib import Pt, point_in_ring, read_dbf, read_shp


@dataclass
class Boundary:
    src_file: str
    rings: list[list[Pt]]
    bbox: tuple[float, float, float, float]  # minx, miny, maxx, maxy


def load_boundaries(shp_path: str) -> list[Boundary]:
    _, features = read_shp(shp_path)
    fields, records = read_dbf(os.path.splitext(shp_path)[0] + '.dbf')
    if 'SRC_FILE' not in {f.name for f in fields}:
        raise ValueError(f'SRC_FILE 필드 없음: {shp_path}')
    if len(features) != len(records):  # read_dbf 는 삭제 표시 행을 건너뛴다 → zip 이 밀려 붙음
        raise ValueError(f'SHP/DBF 레코드 수 불일치 ({len(features)} vs {len(records)}): {shp_path}')
    out = []
    for feat, rec in zip(features, records):
        if feat.empty or not feat.parts:
            continue
        pts = [p for ring in feat.parts for p in ring]
        bbox = (min(p.x for p in pts), min(p.y for p in pts), max(p.x for p in pts), max(p.y for p in pts))
        out.append(Boundary(str(rec['SRC_FILE']).strip(), feat.parts, bbox))
    return out


def assign(lon: np.ndarray, lat: np.ndarray, boundaries: list[Boundary]) -> list[str | None]:
    """점마다 처음 들어가는 바운더리의 SRC_FILE (구멍 무시 — 한 ring이라도 안이면 포함)."""
    out: list[str | None] = [None] * len(lon)
    for b in boundaries:
        x0, y0, x1, y1 = b.bbox
        cand = np.nonzero((lon >= x0) & (lon <= x1) & (lat >= y0) & (lat <= y1))[0]
        for i in cand:
            if out[i] is None and any(point_in_ring(float(lon[i]), float(lat[i]), r) for r in b.rings):
                out[i] = b.src_file
    return out
