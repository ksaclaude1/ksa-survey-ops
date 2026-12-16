"""
KSA Explorer 도로망(_link.dat/_vertex.dat/_linkBound.dat) 읽기.

레코드 배치 (모두 little-endian, 헤더 없음):
  _link.dat      28B: id, snode, enode, A(b16-28 LINK_LEN m), B, C(b4-11 nPoint), D(b0-23 vertexStart)
  _vertex.dat    16B: double lon, lat
  _linkBound.dat 16B: float minX, minY, maxX, maxY
"""
from __future__ import annotations

import os

import numpy as np

MIN_LINK_LEN = 30  # 88차: KSA 도 Previous.ini 에 값이 없으면 30 을 쓴다


class KsaNetwork:
    def __init__(self, ksa_dir: str):
        def path(name: str) -> str:
            p = os.path.join(ksa_dir, name)
            if not os.path.isfile(p):
                raise RuntimeError(f'KSA Explorer 폴더에 {name} 이 없습니다: {ksa_dir}\n'
                                   '         KSA Explorer 에서 [Convert] 를 한 번 한 폴더를 고르세요.')
            return p

        self.links = np.fromfile(path('_link.dat'), dtype='<u4').reshape(-1, 7)
        self.verts = np.fromfile(path('_vertex.dat'), dtype='<f8').reshape(-1, 2)
        self.bounds = np.fromfile(path('_linkBound.dat'), dtype='<f4').reshape(-1, 4)
        if len(self.bounds) != len(self.links):
            raise RuntimeError('_link.dat 과 _linkBound.dat 의 링크 수가 다릅니다 (변환이 덜 끝난 폴더?)')

    def link_points(self, idx: int) -> np.ndarray:
        n = (int(self.links[idx, 5]) >> 4) & 0xFF
        start = int(self.links[idx, 6]) & 0xFFFFFF
        return self.verts[start:start + n]

    def select(self, ring, road_types: set[int] | None = None, exclude_ramp: bool = False,
               min_link_len: int = MIN_LINK_LEN) -> dict[int, tuple[float, float]]:
        """88차: KSA Explorer SelectLinksInPolygon — 데스크톱 GPS_TXT_to_SHP 변환기 core/ksa_links.py KsaNetwork.select 이식.
        ring = [(경도, 위도), …] 안 링크 {링크 인덱스: (위도, 경도) 중간점}. road_types = 포함할 ROAD_K(_link.dat A b4-7 + 1, None = 전부).
        min_link_len = Previous.ini [IGNORE] LINK_LENGTH(Drive에 없어 KSA 기본 30 m).
        후보 거르기는 데스크톱 그대로, 안/변 판정만 numpy로 한꺼번에(_links_in_polygon — 스칼라 _link_in_polygon과 같은 식·같은 결과,
        tests/test_autotxt.py가 대조)."""
        poly = [(float(x), float(y)) for x, y in ring]
        if len(poly) > 1 and poly[0] == poly[-1]:
            poly.pop()
        if len(poly) < 3:
            return {}
        xs, ys = [p[0] for p in poly], [p[1] for p in poly]
        b = self.bounds
        cand = np.nonzero((b[:, 0] <= max(xs)) & (b[:, 2] >= min(xs))
                          & (b[:, 1] <= max(ys)) & (b[:, 3] >= min(ys)))[0]
        a = self.links[cand, 3]
        keep = (self.links[cand, 0] & 3) != 0
        keep &= ((a >> 16) & 0x1FFF) >= min_link_len
        if road_types is not None:
            keep &= np.isin(((a >> 4) & 0xF) + 1, list(road_types))
        if exclude_ramp:
            keep &= ~np.isin(self.links[cand, 4] & 0xF, [3, 4, 5])
        idx = cand[keep]
        hit = _links_in_polygon(self, idx, poly)
        out: dict[int, tuple[float, float]] = {}
        for i in idx[hit]:
            lon, lat = _midpoint(self.link_points(int(i)))
            out[int(i)] = (lat, lon)
        return out


# ---- 88차: 데스크톱 core/ksa_links.py 그대로(스칼라 — 이식 기준·대조용) ----
def _inside(x: float, y: float, poly: list[tuple[float, float]]) -> bool:
    inside = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def _cross(o, a, b) -> float:
    return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])


def _segments_meet(p1, p2, q1, q2) -> bool:
    d1, d2 = _cross(q1, q2, p1), _cross(q1, q2, p2)
    d3, d4 = _cross(p1, p2, q1), _cross(p1, p2, q2)
    if ((d1 > 0) != (d2 > 0)) and ((d3 > 0) != (d4 > 0)) and d1 and d2 and d3 and d4:
        return True

    def on(a, b, c) -> bool:  # c 가 a-b 위 (일직선일 때만 부름)
        return min(a[0], b[0]) <= c[0] <= max(a[0], b[0]) and min(a[1], b[1]) <= c[1] <= max(a[1], b[1])
    return ((d1 == 0 and on(q1, q2, p1)) or (d2 == 0 and on(q1, q2, p2))
            or (d3 == 0 and on(p1, p2, q1)) or (d4 == 0 and on(p1, p2, q2)))


def _link_in_polygon(pts: np.ndarray, poly: list[tuple[float, float]]) -> bool:
    pl = [(float(x), float(y)) for x, y in pts]
    if any(_inside(x, y, poly) for x, y in pl):
        return True
    edges = list(zip(poly, poly[1:] + poly[:1]))
    return any(_segments_meet(a, b, e0, e1) for a, b in zip(pl, pl[1:]) for e0, e1 in edges)


def _midpoint(pts: np.ndarray) -> tuple[float, float]:
    """폴리라인 길이(도 단위 평면 거리)의 중간점 — KSA 와 같은 방식."""
    if len(pts) == 1:
        return float(pts[0, 0]), float(pts[0, 1])
    seg = np.hypot(*(pts[1:] - pts[:-1]).T)
    half = seg.sum() / 2
    if half <= 0:
        return float(pts[0, 0]), float(pts[0, 1])
    acc = 0.0
    for i, s in enumerate(seg):
        if acc + s >= half:
            t = (half - acc) / s if s > 0 else 0.0
            p = pts[i] + (pts[i + 1] - pts[i]) * t
            return float(p[0]), float(p[1])
        acc += s
    return float(pts[-1, 0]), float(pts[-1, 1])


# ---- 88차: 위 _link_in_polygon 을 링크 여러 개에 한꺼번에(같은 float 연산 순서 — 결과 비트까지 같다) ----
def _links_in_polygon(net: KsaNetwork, idx: np.ndarray, poly: list[tuple[float, float]]) -> np.ndarray:
    """idx 링크마다 _link_in_polygon(net.link_points(i), poly). 폴리곤 변마다 numpy 한 번(점·선분 전부에)."""
    hit = np.zeros(len(idx), dtype=bool)
    if not len(idx):
        return hit
    n = ((net.links[idx, 5] >> 4) & 0xFF).astype(np.int64)
    start = (net.links[idx, 6] & 0xFFFFFF).astype(np.int64)
    n = np.clip(np.minimum(n, len(net.verts) - start), 0, None)  # link_points 의 잘린 슬라이스와 같게
    owner = np.repeat(np.arange(len(idx)), n)
    first = np.repeat(np.cumsum(n) - n, n)
    pts = net.verts[np.repeat(start, n) + (np.arange(len(owner)) - first)]
    x, y = pts[:, 0], pts[:, 1]
    inside = np.zeros(len(pts), dtype=bool)
    with np.errstate(divide='ignore', invalid='ignore', over='ignore'):
        j = len(poly) - 1
        for i in range(len(poly)):
            xi, yi = poly[i]
            xj, yj = poly[j]
            inside ^= ((yi > y) != (yj > y)) & (x < (xj - xi) * (y - yi) / (yj - yi) + xi)
            j = i
    hit[owner[inside]] = True
    # 꼭짓점이 하나도 안 든 링크만 — 링크 선분(같은 링크의 이웃 점) × 폴리곤 변
    seg = np.nonzero((owner[:-1] == owner[1:]) & ~hit[owner[:-1]])[0]
    if not len(seg):
        return hit
    p1x, p1y, p2x, p2y = x[seg], y[seg], x[seg + 1], y[seg + 1]
    meet = np.zeros(len(seg), dtype=bool)
    lo_px, hi_px = np.minimum(p1x, p2x), np.maximum(p1x, p2x)
    lo_py, hi_py = np.minimum(p1y, p2y), np.maximum(p1y, p2y)
    for k in range(len(poly)):
        (q1x, q1y), (q2x, q2y) = poly[k], poly[(k + 1) % len(poly)]
        d1 = (q2x - q1x) * (p1y - q1y) - (q2y - q1y) * (p1x - q1x)
        d2 = (q2x - q1x) * (p2y - q1y) - (q2y - q1y) * (p2x - q1x)
        d3 = (p2x - p1x) * (q1y - p1y) - (p2y - p1y) * (q1x - p1x)
        d4 = (p2x - p1x) * (q2y - p1y) - (p2y - p1y) * (q2x - p1x)
        proper = (((d1 > 0) != (d2 > 0)) & ((d3 > 0) != (d4 > 0))
                  & (d1 != 0) & (d2 != 0) & (d3 != 0) & (d4 != 0))
        lo_qx, hi_qx, lo_qy, hi_qy = min(q1x, q2x), max(q1x, q2x), min(q1y, q2y), max(q1y, q2y)
        on_q = lambda cx, cy: (lo_qx <= cx) & (cx <= hi_qx) & (lo_qy <= cy) & (cy <= hi_qy)  # noqa: E731
        touch = (((d1 == 0) & on_q(p1x, p1y)) | ((d2 == 0) & on_q(p2x, p2y))
                 | ((d3 == 0) & (lo_px <= q1x) & (q1x <= hi_px) & (lo_py <= q1y) & (q1y <= hi_py))
                 | ((d4 == 0) & (lo_px <= q2x) & (q2x <= hi_px) & (lo_py <= q2y) & (q2y <= hi_py)))
        meet |= proper | touch
    hit[owner[seg[meet]]] = True
    return hit
