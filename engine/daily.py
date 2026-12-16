"""조사자 일일 주행거리 — 바운더리 안 GPS 궤적 길이, 같은 길 반복 주행도 중복 포함 (PRD §5-2 ④)."""
from __future__ import annotations

import os

import numpy as np

from .boundary import Boundary, assign
from .ksa_core.geo_utils import geo_length_m, m_per_deg
from .ksa_core.gps_to_shp import _parse_gps_file
from .ksa_core.points_to_line import _split_into_parts
from .ksa_core.shp_lib import Pt


# 163차(사용자 11-27 「바운더리에 버퍼를 주고 계산하자. gps 튀는 게 있을 수도 있으니까. 30m 정도」): 가장자리에서 이만큼 밖 점도 안으로 본다.
BUFFER_M = 30.0
_CHUNK = 2000  # 점 × 변 거리 행렬을 이만큼씩(메모리)


def _near(lon: np.ndarray, lat: np.ndarray, rings: list[Boundary], m: float) -> np.ndarray:
    """점마다 어느 바운더리 가장자리에서 m 미터 안인지(평면 근사 — 바운더리 크기에선 충분)."""
    out = np.zeros(len(lon), dtype=bool)
    for b in rings:
        x0, y0, x1, y1 = b.bbox
        kx, ky = m_per_deg((y0 + y1) / 2)
        cand = np.nonzero(~out & (lon >= x0 - m / kx) & (lon <= x1 + m / kx)
                          & (lat >= y0 - m / ky) & (lat <= y1 + m / ky))[0]
        segs = []
        for r in b.rings:
            xs, ys = np.array([p.x for p in r]) * kx, np.array([p.y for p in r]) * ky
            if len(xs) >= 2:
                segs.append((xs[:-1], ys[:-1], xs[1:] - xs[:-1], ys[1:] - ys[:-1]))
        for c in range(0, len(cand), _CHUNK):
            idx = cand[c:c + _CHUNK]
            px, py = (lon[idx] * kx)[:, None], (lat[idx] * ky)[:, None]
            best = np.full(len(idx), np.inf)
            for ax, ay, dx, dy in segs:
                l2 = np.where(dx * dx + dy * dy == 0, 1.0, dx * dx + dy * dy)
                t = np.clip(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1)
                best = np.minimum(best, ((px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2).min(axis=1))
            out[idx[best <= m * m]] = True
    return out


def daily_distance_m(gps_files: list[str], rings: list[Boundary], buffer_m: float = BUFFER_M) -> float:
    if not rings:
        return 0.0
    pts: list[Pt] = []
    records: list[dict] = []
    for path in sorted(gps_files):
        name = os.path.basename(path)
        gps = _parse_gps_file(path)
        if not gps:
            continue
        lon, lat = np.array([p.lon for p in gps]), np.array([p.lat for p in gps])
        inside = np.array([s is not None for s in assign(lon, lat, rings)])
        if buffer_m > 0 and not inside.all():
            out = np.nonzero(~inside)[0]
            inside[out[_near(lon[out], lat[out], rings, buffer_m)]] = True
        for p, ok in zip(gps, inside):
            if ok:
                pts.append(Pt(p.lon, p.lat))
                records.append({'SRC_FILE': name, 'LINENO': p.line_no})
    if len(pts) < 2:
        return 0.0
    # 바운더리 밖으로 나갔다 들어온 구간은 LINENO 간격으로 끊긴다 (points_to_line 규칙 그대로)
    return geo_length_m(_split_into_parts(pts, records))
