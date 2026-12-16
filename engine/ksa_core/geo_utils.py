"""
Flat-earth meters conversion helpers that do NOT exist in shp_lib.py (which is
a line-for-line port of shp-lib.js and must stay that way).
"""
from __future__ import annotations

import math

from .shp_lib import Pt


# ---------- meters conversion ----------

def m_per_deg(lat_deg: float) -> tuple[float, float]:
    """(m_per_deg_lon, m_per_deg_lat) at the given latitude."""
    m_per_deg_lat = 111320.0
    m_per_deg_lon = 111320.0 * math.cos(lat_deg * math.pi / 180)
    return m_per_deg_lon, m_per_deg_lat


def dist_m(p1: Pt, p2: Pt) -> float:
    """Distance in meters, using m_per_deg at the mean latitude of the two
    points (symmetric: dist_m(a, b) == dist_m(b, a))."""
    m_per_deg_lon, m_per_deg_lat = m_per_deg((p1.y + p2.y) / 2)
    dx = (p2.x - p1.x) * m_per_deg_lon
    dy = (p2.y - p1.y) * m_per_deg_lat
    return math.hypot(dx, dy)


def geo_length_m(parts: list[list[Pt]]) -> float:
    total = 0.0
    for part in parts:
        for i in range(len(part) - 1):
            total += dist_m(part[i], part[i + 1])
    return total

