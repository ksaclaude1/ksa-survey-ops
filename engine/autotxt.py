"""88차: 바운더리 폴리곤 → [SelectedLinkOffsets]까지 채운 KSA txt (Drive에 올린 txt가 없는 바운더리용).

- 링크 고르기 = KSA Explorer SelectLinksInPolygon(KsaNetwork.select — 데스크톱 변환기 이식): 꼭짓점이 안이거나 선분이 변과 만나는 링크,
  통행불가·LINK_LEN 30 m 미만(Previous.ini 는 Drive에 없어 KSA 기본값)·램프(LINK_K 3~5) 제외.
- 도로 종류 = 엔진 배정 규칙과 같은 등급(compute_city.assign_links): 골목 = ROAD_K 4~9 − 메인 등급, 메인 = 메인 등급.
- KSA 영역은 [Polygon] ring 하나 — 가장 넓은 ring(웹 mapgeo.js boundaryTxt와 같은 고르기)을 쓰고, 링크는 구멍이 아닌 ring 전부에서 고른다.
- [Polygon] 줄은 웹 ksatxt.js writeKsaTxt와 글자까지 같다(float32로 줄인 뒤 toFixed(5)) — 화면이 이 txt가 지금 폴리곤으로 만든 것인지
  앞부분이 같은지로 본다. 링크 줄은 데스크톱과 같게 'idx 위도 경도'(소수 5자리). 링크가 0개면 [SelectedLinkOffsets] 머리줄을 안 쓴다
  (KSA는 빈 머리줄을 '링크 0개'로 연다).
"""
from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal

import numpy as np

from .compute_city import SURVEY_ROAD_K
from .ksa_core.ksa_links import KsaNetwork
from .ksa_core.shp_lib import Pt, point_in_ring

HEADER = '# KSA Explorer drive area v2'
_Q = Decimal('0.00001')


def f5(v: float) -> str:
    """웹 ksatxt.js f5 = Math.fround(v).toFixed(5): float32 값의 정확한 십진수에서 반올림(같은 거리면 큰 쪽 — 절댓값 기준)."""
    d = Decimal(float(np.float32(v)) + 0.0).quantize(_Q, rounding=ROUND_HALF_UP)  # + 0.0: -0 → 0 (toFixed는 '0.00000')
    return format(d, 'f')


def ring_area(r) -> float:
    """mapgeo.js ringArea와 같은 순서로 더한다(넓이가 같은 ring 고르기까지 같게)."""
    a = 0.0
    j = len(r) - 1
    for i in range(len(r)):
        a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1])
        j = i
    return abs(a / 2)


def largest_ring(rings):
    """mapgeo.js boundaryTxt: 점 3개 넘는 ring 중 가장 넓은 것(같으면 앞 것). 없으면 None."""
    best = None
    for r in rings:
        if r and len(r) > 2 and (best is None or ring_area(r) > ring_area(best)):
            best = r
    return best


def outer_rings(rings) -> list:
    """구멍이 아닌 ring — 다른 ring 안에 홀수 번 들면 구멍(데스크톱 polygon_shp_to_txt와 같은 판단, 방향은 안 믿음)."""
    ok = [r for r in rings if r and len(r) > 2]
    pts = [[Pt(float(x), float(y)) for x, y in r] for r in ok]
    return [r for k, r in enumerate(ok)
            if sum(point_in_ring(pts[k][0].x, pts[k][0].y, o) for j, o in enumerate(pts) if j != k) % 2 == 0]


def road_types(kind: str, main_road_k) -> set[int]:
    return set(main_road_k) if kind == 'main' else set(SURVEY_ROAD_K) - set(main_road_k)


def polygon_lines(ring) -> list[str]:
    """웹 writeKsaTxt의 [Polygon]까지: 닫힌 ring, '위도 경도'."""
    pts = list(ring)
    if pts and (pts[0][0] != pts[-1][0] or pts[0][1] != pts[-1][1]):
        pts.append(pts[0])
    return [HEADER, '[Polygon]', *(f'{f5(y)} {f5(x)}' for x, y in pts)]


def auto_txt(net: KsaNetwork, kind: str, rings, main_road_k) -> tuple[str, int] | None:
    """→ (txt 글(CRLF), 링크 수), 쓸 ring이 없으면 None."""
    ring = largest_ring(rings)
    if ring is None:
        return None
    types = road_types(kind, main_road_k)
    links: dict[int, tuple[float, float]] = {}
    for r in outer_rings(rings):
        links.update(net.select(r, road_types=types, exclude_ramp=True))
    lines = polygon_lines(ring)
    if links:
        lines += ['[SelectedLinkOffsets]', *(f'{i} {lat:.5f} {lon:.5f}' for i, (lat, lon) in sorted(links.items()))]
    return '\r\n'.join(lines) + '\r\n', len(links)


def txt_name(bid: str, kind: str) -> str:
    """웹 txtfile.js txtName: 메인은 'M-'를 뗀다."""
    return f'{bid[2:] if kind == "main" and bid.startswith("M-") else bid}.txt'


def has_txt(bid: str, kind: str, names) -> bool:
    """웹 txtfile.js txtFor: 그 폴더 이름(확장자 앞) = bid(메인은 'M-' 붙여), 대소문자 무시."""
    want = bid.lower()
    for n in names:
        if not n.lower().endswith('.txt'):
            continue
        stem = n[:n.rfind('.')]
        if kind == 'main' and not stem.startswith('M-'):
            stem = f'M-{stem}'
        if stem.lower() == want:
            return True
    return False
