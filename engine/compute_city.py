"""도시 하루 계산 — 종류(골목/메인)·등급별 링크 배정, 상태·날짜·완료 연장, "센 링크", 일일거리 (spec §6·§6-1).

- 배정 = 가져오기 연장 규칙(web/js/lib/linkmatch.js): 도형 있음 + 그 종류 등급(골목 = 4~9 − main_road_k,
  메인 = main_road_k) + 골목은 링크 길이의 2/3 이상이 폴리곤(ring 합집합) 안(47차), 메인은 처음·끝 점 둘 다 아무 ring 안.
  같은 종류 두 바운더리에 걸치면 bid 정렬상 첫 바운더리. 링크 모양 = _vertex.dat 점 전부(_link.dat nPoint·vertexStart).
  51차 보정 3(사용자 2026-11-09 "Link_k 기준에 넣을 필요 없어"): LINK_K는 기준이 아니다(rule v3) — 예전 LINK_K 4·5 제외는
  rule v2·v1(첫 실행 'migrate' 판단용 비교)에만 남는다.
- 63차: 메인 링크 묶음(link_idx 있음 — 링크 SHP 속성으로 나눈 메인도로, 폴리곤 없음) = 그 목록 그대로(도형·등급 판정 없음, 범위 밖·중복 뺌),
  여러 메인 바운더리에 걸치면 똑같이 bid 정렬상 첫 바운더리. 일일거리 구역은 목록 링크 bbox ± 15 m 상자들(_link_boxes).
- 판정은 그날 rst에 나온 배정 링크 + 어제까지 센 링크로 한다(폴리곤과 rst 범위가 조금 달라도 완료가 막히지 않게).
- 115차: rst는 파일 이름의 바운더리(ZD_160.txt.rst → ZD_160, 메인 묶음 M-1 → 1.txt.rst)의 링크만 판정·연장·실적으로 센다 —
  이웃 바운더리·바운더리 밖 링크, 이름이 바운더리 아닌 rst는 안 센다(경고).
- 누적 완료: 골목 RK4 아닌 링크도 처음 rst 2가 된 날 'rst'로 센다 → counted_prior가 그날보다 앞 날에 센 완료 링크 전체
  (counted_before = 그날 말고 다른 날 전부는 "다시 세지 않기"에만).
- 링크 길이 = DBF floor(LINK_LEN + 0.5)(= 웹 가져오기 Math.round). _link.dat 13비트 길이와 다르면(8191 m 미만) 도로망 버전
  불일치로 보고 계산하지 않는다(리야드 44만 링크 불일치 0).
- 완료된 바운더리 고정은 서버(compute_record)가 한다 — 여기서는 계산한 값을 그대로 낸다.
- 37차: 골목 RK4는 GPS로 세지 않고 바운더리가 완료되는 날(자동 완료·사람 완료)에만 아직 안 센 RK4 전부를 'done'으로 센다.
  'done' 몫 = 담당자(그날 안 올려도) → 없으면 그 바운더리 rst 링크가 가장 많은 조사자 → 없으면 누구 몫도 아님.
  일일 조사 연장은 도로 등급으로 나눈다: RK4(road_k 4) → rk4_m, 아니면 메인 바운더리 몫 → main_m, 나머지 → alley_m.
  114차(사용자 11-24 「현장 조사자들도 완료 되면 완료 처리해주고, 현장 완료도 체크 해줘」): 현장 조사자 바운더리(field)도 같은 규칙으로
  자동 완료한다([현장 완료]는 완료될 때 DB 트리거가 같이 체크). 완료 전에도 담당자가 그날 새로 연 rst를 올렸는데 앞 날부터
  진행 중인 그 사람 바운더리의 링크가 그날 rst에 하나도 없으면(다른 곳으로 넘어감) [현장 완료]를 자동으로 체크한다(field_checks —
  사람이 끈 것은 빼고).
  [현장 완료]는 영상 조사 현황으로 넘기는 것뿐 — 연장·상태·날짜 계산에는 안 쓴다.
  사람 완료(A3-3)는 그 바운더리 배정 링크 중 아직 안 센 것 전부를 그날 'done'으로 센다(rst 없어도) — done_m = 배정 연장 전부.
"""
from __future__ import annotations

import datetime as dt
import os
import re
from collections.abc import Callable
from dataclasses import dataclass, field

import numpy as np

from .boundary import Boundary, assign
from .daily import daily_distance_m
from .gpsmatch import driven_links, work_time
from .ksa_core.ksa_links import KsaNetwork
from .ksa_core.shp_lib import Pt
from .rst import RstLinks, link_lengths_m

DONE = 2
RK4 = 4
SURVEY_ROAD_K = frozenset(range(4, 10))  # 골목 등급 4~9(47차) — linkmatch.js SURVEY_ROAD_K
ALLEY_INSIDE_RATIO = 2 / 3  # 골목: 링크 길이 중 폴리곤 안 비율 ≥ 이 값 — linkmatch.js ALLEY_INSIDE_RATIO
# 148차(사용자 11-26 「새로 파일이 열려서 15개 이상 포인트가 꺼지면 이전 바운더리는 완료처리, 새로 연 파일은 진행중 … 파일만 새로 열었다고
# 이전 바운더리 완료치지 말고」): 골목 바운더리는 그 이름 rst에서 꺼진(2) 링크가 이만큼 이상이어야 진행중·완료(배정 링크가 이보다 적으면 전부).
# 위치 확인으로 열었다 몇 개 꺼진 것은 진행예정, 그 링크도 아직 세지 않는다(넘는 날 쌓인 것을 한꺼번에 센다). 판정에 GPS는 안 쓴다.
MIN_OFF = 15


def workday_on_or_before(d: str | None, off_day: Callable[[str], bool] | None) -> str | None:
    """178차: d가 휴무일이면 그 앞 가장 가까운 근무일(14일 안, 다 휴무면 d 그대로). off_day 없으면 d."""
    if not d or off_day is None:
        return d
    x = dt.date.fromisoformat(d)
    for _ in range(14):
        if not off_day(x.isoformat()):
            return x.isoformat()
        x -= dt.timedelta(days=1)
    return d


@dataclass
class BoundaryIn:
    bid: str
    kind: str  # 'alley' | 'main'
    rings: list  # [[(x, y), ...], ...] (GeoJSON 좌표 모양)
    length_m: float  # 현황 총 연장 — 읽지도 쓰지도 않음(spec §6)
    status_auto: str | None
    start_auto: str | None  # 'YYYY-MM-DD'
    end_auto: str | None
    manual_done: bool
    manual_day: str | None
    assignee: str | None = None  # 담당 조사자 — 그날 자료를 올렸으면 'done' 링크를 그 사람 몫으로
    done_m: float = 0.0  # 지금 저장된 완료 연장·그중 RK4 몫 — rst 없이 사람이 오늘 완료한 골목에서 RK4 아닌 몫을 그대로 두려고
    done_rk4_m: float = 0.0
    frozen: bool = False  # 서버가 동결하는 완료 바운더리(compute_targets.frozen) — 그날 새로 세지 않는다
    field: bool = False  # 37차: 담당자가 현장 조사자(compute_targets.field) — [현장 완료] 자동 체크용(114차: 자동 완료는 남들과 같음)
    field_done: bool = False  # [현장 완료] 체크됨
    field_off: bool = False  # 사람이 [현장 완료]를 끈 적 있음 — 다시 자동으로 체크하지 않는다
    link_idx: list[int] | None = None  # 63차: 메인 링크 묶음(링크 SHP 속성으로 나눔) — 배정 = 이 목록 그대로(폴리곤·등급 안 봄)
    link_stale: bool = False  # 63차 리뷰: 목록을 만든 뒤 도시 링크망이 바뀜(compute_targets link_stale) — 번호가 다른 링크를 가리킬 수 있어 계산에서 뺀다


@dataclass
class CityResult:
    rows: list[dict]
    counted: list[dict]
    daily_km: dict[str, float | None]
    daily_done: dict[str, dict]
    warnings: list[str]
    done_link_idx: dict[str, set[int]] = field(default_factory=dict)
    progress_link_idx: dict[str, set[int]] = field(default_factory=dict)
    field_checks: list[str] = field(default_factory=list)  # [현장 완료]를 자동으로 체크할 바운더리(compute_field_check)
    rk4_total: dict[str, float] = field(default_factory=dict)  # 49차: bid → 배정 RK4 링크 길이 합(골목만, 메인 0) — 모든 바운더리


def _ring_array(ring) -> np.ndarray:
    return np.array([(p.x, p.y) if isinstance(p, Pt) else (p[0], p[1]) for p in ring], dtype=np.float64)


def _in_ring(x: np.ndarray, y: np.ndarray, r: np.ndarray) -> np.ndarray:
    """shp_lib.point_in_ring 과 같은 식(짝홀 규칙)을 점 여러 개에."""
    inside = np.zeros(len(x), dtype=bool)
    xj, yj = r[-1]
    for xi, yi in r:
        c = (yi > y) != (yj > y)
        if c.any():
            xc = (xj - xi) * (y[c] - yi) / (yj - yi) + xi
            hit = np.zeros(len(x), dtype=bool)
            hit[c] = x[c] < xc
            inside ^= hit
        xj, yj = xi, yi
    return inside


def _in_any(x: np.ndarray, y: np.ndarray, rings: list[np.ndarray]) -> np.ndarray:
    out = np.zeros(len(x), dtype=bool)
    for r in rings:
        if not len(r):
            continue
        bb = (x >= r[:, 0].min()) & (x <= r[:, 0].max()) & (y >= r[:, 1].min()) & (y <= r[:, 1].max()) & ~out
        idx = np.nonzero(bb)[0]
        if len(idx):
            out[idx] = _in_ring(x[idx], y[idx], r)
    return out


def _endpoints(net: KsaNetwork) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n = ((net.links[:, 5] >> 4) & 0xFF).astype(np.int64)
    start = (net.links[:, 6] & 0xFFFFFF).astype(np.int64)
    has = (n > 0) & (start + n <= len(net.verts))
    first = net.verts[np.where(has, start, 0)]
    last = net.verts[np.where(has, start + n - 1, 0)]
    return first, last, has


R_WGS84 = 6371008.8  # 56차 보정 1: EPSG:4326 경위도 그대로 WGS84 평균 반지름 haversine — linkmatch.js R_WGS84·geoLen
_RAD = np.pi / 180


def geo_len(x1, y1, x2, y2):
    """선분 길이(m) — linkmatch.js geoLen과 같은 식·같은 순서(numpy 벡터)."""
    sy = np.sin((y2 - y1) * _RAD * 0.5)
    sx = np.sin((x2 - x1) * _RAD * 0.5)
    a = sy * sy + np.cos(y1 * _RAD) * np.cos(y2 * _RAD) * sx * sx
    return 2 * R_WGS84 * np.arcsin(np.sqrt(np.minimum(1.0, a)))

NPOINT_CAP = 255  # _link.dat nPoint 8비트 — 점 수를 vertexStart 간격으로 못 되찾은 링크는 이만큼이면 잘렸을 수 있다


def _point_counts(net: KsaNetwork) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """링크마다 (vertexStart, 점 수, 되찾음). nPoint는 8비트라 255개를 넘으면 감긴다(300 → 44) — 재리뷰 N3: _vertex.dat에서 링크 점은
    vertexStart 순으로 이어 있으니 다음 링크 시작까지 간격(마지막은 len(verts))이 nPoint와 256으로 나눈 나머지가 같으면 그 간격이 진짜 점 수.
    ponytail: 간격이 우연히 맞는 빈칸(256의 배수)은 못 가린다 — KSA 변환은 빈칸 없이 이어 쓴다."""
    cnt8 = ((net.links[:, 5] >> 4) & 0xFF).astype(np.int64)
    start = (net.links[:, 6] & 0xFFFFFF).astype(np.int64)
    order = np.argsort(start, kind='stable')
    s = start[order]
    span = np.empty_like(start)
    span[order] = np.append(s[1:], len(net.verts)) - s
    ok = (span >= cnt8) & (span % 256 == cnt8)
    return start, np.where(ok, span, cnt8), ok


def _expand(n: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """항목마다 n개씩 → (항목 번호, 항목 안 0..n-1)."""
    n = np.asarray(n, dtype=np.int64)
    item = np.repeat(np.arange(len(n)), n)
    return item, np.arange(int(n.sum())) - np.repeat(np.cumsum(n) - n, n)


def _link_geom(net: KsaNetwork, link_len: np.ndarray | None = None) -> dict:
    """링크 모양 점(_vertex.dat)에서: has(점 범위 맞음·점 1개 이상·전부 유한), bbox, 처음·끝 점, 모양 길이(m, geo_len 합),
    trust(모양을 믿음: 모양 길이와 LINK_LEN 차이 ≤ max(5 m, 5 %), 점 수를 못 되찾은 링크는 점 255개 미만). link_len이 없으면 trust 전부 True.
    점 수 = _point_counts(255개 넘는 링크도 vertexStart 간격으로).
    linkmatch.js readLinkShp의 bb·shapeOk와 같은 식."""
    n_links = len(net.links)
    start, cnt, found = _point_counts(net)
    has = (cnt > 0) & (start + cnt <= len(net.verts))
    c = np.where(has, cnt, 0)
    owner, off = _expand(c)
    V = net.verts[np.repeat(start, c) + off]
    bad = np.bincount(owner, weights=(~np.isfinite(V).all(axis=1)).astype(np.float64), minlength=n_links) > 0
    has &= ~bad
    bbox = np.full((n_links, 4), np.nan)
    nz = np.nonzero(c > 0)[0]
    if len(nz):
        at = (np.cumsum(c) - c)[nz]
        bbox[nz, :2] = np.minimum.reduceat(V, at, axis=0)
        bbox[nz, 2:] = np.maximum.reduceat(V, at, axis=0)
    first = net.verts[np.where(has, start, 0)]
    last = net.verts[np.where(has, start + cnt - 1, 0)]
    same = owner[:-1] == owner[1:] if len(owner) > 1 else np.zeros(0, dtype=bool)
    so = owner[:-1][same]
    A, B = V[:-1][same], V[1:][same]
    length_m = np.bincount(so, weights=geo_len(A[:, 0], A[:, 1], B[:, 0], B[:, 1]), minlength=n_links)
    if link_len is None:
        trust = np.ones(n_links, dtype=bool)
    else:
        L = np.asarray(link_len, dtype=np.float64)
        with np.errstate(invalid='ignore'):
            trust = (np.abs(length_m - L) <= np.maximum(5.0, 0.05 * L)) & (found | (cnt < NPOINT_CAP))
    return {'has': has, 'bbox': bbox, 'first': first, 'last': last, 'length_m': length_m, 'trust': trust, 'start': start, 'cnt': cnt}


class _Edges:
    """한 바운더리 ring 전부의 변 색인(균일 격자) — linkmatch.js ringEdges와 같은 변(ring마다 앞 점 → 이 점, i = 0부터).
    inside = 짝홀 규칙을 ring 전부에(안쪽 ring = 구멍). 색인은 거르기만 해서 결과는 전부 훑기와 같다."""

    def __init__(self, rings: list[np.ndarray]):
        used = [r for r in rings if len(r)]
        A = np.concatenate([np.roll(r, 1, axis=0) for r in used])
        B = np.concatenate(used)
        self.ax, self.ay, self.bx, self.by = A[:, 0], A[:, 1], B[:, 0], B[:, 1]
        self.ex, self.ey = self.bx - self.ax, self.by - self.ay
        lo = np.minimum(A, B)
        hi = np.maximum(A, B)
        self.x0, self.y0 = lo.min(axis=0)
        x1, y1 = hi.max(axis=0)
        self.m = len(A)
        self.G = int(min(64, max(1, np.ceil(np.sqrt(self.m)))))
        self.cw = (x1 - self.x0) / self.G or 1.0
        self.ch = (y1 - self.y0) / self.G or 1.0
        c0, c1, r0, r1 = self._cx(lo[:, 0]), self._cx(hi[:, 0]), self._cy(lo[:, 1]), self._cy(hi[:, 1])
        self.cell_start, self.cell_items = self._bucket(c0, c1, r0, r1, self.G)
        zero = np.zeros(self.m, dtype=np.int64)
        self.row_start, self.row_items = self._bucket(zero, zero, r0, r1, 1)

    def _cx(self, v):
        return np.clip(np.floor((v - self.x0) / self.cw), 0, self.G - 1).astype(np.int64)

    def _cy(self, v):
        return np.clip(np.floor((v - self.y0) / self.ch), 0, self.G - 1).astype(np.int64)

    @staticmethod
    def _cells(c0, c1, r0, r1, width):
        nx, ny = c1 - c0 + 1, r1 - r0 + 1
        item, loc = _expand(nx * ny)
        return item, (r0[item] + loc // nx[item]) * width + c0[item] + loc % nx[item]

    def _bucket(self, c0, c1, r0, r1, width):
        item, cell = self._cells(c0, c1, r0, r1, width)
        size = self.G * width
        order = np.argsort(cell, kind='stable')
        return np.concatenate([[0], np.cumsum(np.bincount(cell, minlength=size))]), item[order]

    @staticmethod
    def _join(q, cell, start, items):
        k = start[cell + 1] - start[cell]
        rep, loc = _expand(k)
        return q[rep], items[start[cell][rep] + loc]

    def pairs(self, sx0, sy0, sx1, sy1) -> tuple[np.ndarray, np.ndarray]:
        """선분 bbox마다 같은 칸에 걸친 변 → (선분, 변) 짝(중복 없음, 선분·변 순)."""
        q, cell = self._cells(self._cx(sx0), self._cx(sx1), self._cy(sy0), self._cy(sy1), self.G)
        s, e = self._join(q, cell, self.cell_start, self.cell_items)
        key = np.unique(s * self.m + e)
        return key // self.m, key % self.m

    def inside(self, x: np.ndarray, y: np.ndarray) -> np.ndarray:
        """shp_lib.point_in_ring 식(짝홀)을 ring 전부의 변에 — 안쪽 ring은 구멍."""
        p, e = self._join(np.arange(len(x)), self._cy(y), self.row_start, self.row_items)
        xi, yi, xj, yj = self.bx[e], self.by[e], self.ax[e], self.ay[e]
        py = y[p]
        c = (yi > py) != (yj > py)
        with np.errstate(divide='ignore', invalid='ignore'):
            xc = (xj - xi) * (py - yi) / (yj - yi) + xi
        hit = c & (x[p] < xc)
        return (np.bincount(p[hit], minlength=len(x)) % 2) == 1


def _inside_lengths(net: KsaNetwork, cand: np.ndarray, edges: _Edges, geom: dict) -> tuple[np.ndarray, np.ndarray]:
    """링크 cand마다 폴리곤(짝홀, 구멍 뺌) 안 길이·전체 길이 — linkmatch.js insideLength와 같은 식·같은 더하기 순서(공유 골든).
    선분마다 변과 만나는 t(0<t<1)로 자르고 조각 가운데 점이 안이면 센다. 길이 = 선분마다 geo_len(m, 56차 — EPSG:4326 haversine), 조각은 선분 위 t 비율로.
    길이 0(점 하나·같은 점)이면 처음 점이 안일 때 (1, 1), 아니면 (0, 0)."""
    cnt = geom['cnt'][cand]
    start = geom['start'][cand]
    first = geom['first']
    nseg = np.maximum(cnt - 1, 0)
    seg_link, off = _expand(nseg)
    p_idx = np.repeat(start, nseg) + off
    P, Q = net.verts[p_idx], net.verts[p_idx + 1]
    px, py = P[:, 0], P[:, 1]
    dx, dy = Q[:, 0] - px, Q[:, 1] - py
    seglen = geo_len(px, py, Q[:, 0], Q[:, 1])
    total = np.bincount(seg_link, weights=seglen, minlength=len(cand))

    s, e = edges.pairs(np.minimum(px, Q[:, 0]), np.minimum(py, Q[:, 1]), np.maximum(px, Q[:, 0]), np.maximum(py, Q[:, 1]))
    with np.errstate(divide='ignore', invalid='ignore'):
        sdx, sdy = dx[s], dy[s]
        wx, wy = edges.ax[e] - px[s], edges.ay[e] - py[s]
        den = sdx * edges.ey[e] - sdy * edges.ex[e]
        t = (wx * edges.ey[e] - wy * edges.ex[e]) / den
        u = (wx * sdy - wy * sdx) / den
        v = (den != 0) & (t > 0) & (t < 1) & (u >= 0) & (u <= 1)
    nS = len(px)
    S = np.concatenate([np.arange(nS), np.arange(nS), s[v]])
    T = np.concatenate([np.zeros(nS), np.ones(nS), t[v]])
    o = np.lexsort((T, S))
    S, T = S[o], T[o]
    same = S[:-1] == S[1:]
    s, ta, tb = S[:-1][same], T[:-1][same], T[1:][same]
    h = (ta + tb) * 0.5
    ins = edges.inside(px[s] + dx[s] * h, py[s] + dy[s] * h)
    inside = np.bincount(seg_link[s][ins], weights=((tb - ta) * seglen[s])[ins], minlength=len(cand))

    zero = total == 0
    if zero.any():
        f = first[cand[zero]]
        pin = ((cnt[zero] > 0) & edges.inside(f[:, 0], f[:, 1])).astype(np.float64)
        inside[zero] = pin
        total[zero] = pin
    return inside, total


def _inside_enough(inside: np.ndarray, total: np.ndarray) -> np.ndarray:
    """inside ≥ 2/3·total (부동소수 꼬리 1e-9·total 허용) — linkmatch.js insideEnough와 같은 식."""
    return (total > 0) & (inside >= ALLEY_INSIDE_RATIO * total - 1e-9 * total)


def alley_decide(net: KsaNetwork, cand: np.ndarray, rings: list[np.ndarray], geom: dict) -> np.ndarray:
    """골목 규칙 판정(cand마다): 모양을 믿으면 길이 2/3 이상 안, 못 믿으면(trust False) 처음·끝 점 둘 다 안(짝홀)."""
    if not len(cand):
        return np.zeros(0, dtype=bool)
    edges = _Edges(rings)
    ok = _inside_enough(*_inside_lengths(net, cand, edges, geom))
    bad = ~geom['trust'][cand]
    if bad.any():
        f, la = geom['first'][cand[bad]], geom['last'][cand[bad]]
        ok[bad] = edges.inside(f[:, 0], f[:, 1]) & edges.inside(la[:, 0], la[:, 1])
    return ok


def assign_links(net: KsaNetwork, road_k: np.ndarray, link_k: np.ndarray, boundaries: list[BoundaryIn],
                 main_road_k: set[int], link_len: np.ndarray | None = None, rule: str = 'v3',
                 geom: dict | None = None) -> dict[str, np.ndarray]:
    """bid → 배정 링크 인덱스(정렬). 링크는 종류마다 한 바운더리에만(bid 정렬상 첫 바운더리).
    rule 'v3'(51차 보정 3): v2와 같되 LINK_K를 안 본다(도형 있는 링크 전부).
    rule 'v2'(47차): 골목 = ROAD_K 4~9 − 메인, LINK_K 4·5 아님, 링크 길이 2/3 이상이 폴리곤(짝홀) 안(모양을 못 믿는 링크는 처음·끝 점 둘 다 안).
    rule 'v1'(47차 전 — 첫 실행 'migrate' 판단용): 골목 = 3~9 − 메인, 처음·끝 점 둘 다 아무 ring 안. 메인은 둘 다 끝점 규칙 그대로."""
    geom = geom or _link_geom(net, link_len)
    first, last, has = geom['first'], geom['last'], geom['has']
    usable = has if rule == 'v3' else has & (link_k != 4) & (link_k != 5)
    alley_k = (frozenset(range(3, 10)) if rule == 'v1' else SURVEY_ROAD_K) - set(main_road_k)
    grade = {'alley': usable & np.isin(road_k, sorted(alley_k)),
             'main': usable & np.isin(road_k, sorted(main_road_k))}
    lx0, ly0, lx1, ly1 = (geom['bbox'][:, i] for i in range(4))
    taken = {k: np.zeros(len(road_k), dtype=bool) for k in grade}
    out: dict[str, np.ndarray] = {}
    for b in sorted(boundaries, key=lambda b: b.bid):
        if b.kind not in grade:
            raise ValueError(f'바운더리 종류가 이상함: {b.bid} {b.kind!r}')
        if b.kind == 'main' and b.link_idx is not None:  # 63차: 목록 그대로(범위 밖·중복 뺌), 앞 bid가 가져간 링크는 뺌
            ids = np.unique(np.asarray(b.link_idx, dtype=np.int64))
            ids = ids[(ids >= 0) & (ids < len(road_k))]
            out[b.bid] = ids[~taken['main'][ids]]
            taken['main'][out[b.bid]] = True
            continue
        rings = [_ring_array(r) for r in b.rings]
        pts = np.concatenate([r for r in rings if len(r)]) if any(len(r) for r in rings) else np.zeros((0, 2))
        if not len(pts):
            out[b.bid] = np.zeros(0, dtype=np.int64)
            continue
        x0, y0 = pts.min(axis=0)
        x1, y1 = pts.max(axis=0)
        m = grade[b.kind] & ~taken[b.kind]
        if b.kind == 'main' or rule == 'v1':
            for e in (first, last):
                m &= (e[:, 0] >= x0) & (e[:, 0] <= x1) & (e[:, 1] >= y0) & (e[:, 1] <= y1)
            cand = np.nonzero(m)[0]
            ok = _in_any(first[cand, 0], first[cand, 1], rings) & _in_any(last[cand, 0], last[cand, 1], rings)
        else:
            m &= (lx0 <= x1) & (lx1 >= x0) & (ly0 <= y1) & (ly1 >= y0)  # 링크 bbox(점에서 직접) ∩ 폴리곤 bbox
            cand = np.nonzero(m)[0]
            ok = alley_decide(net, cand, rings, geom)
        out[b.bid] = cand[ok]
        taken[b.kind][cand[ok]] = True
    return out


LINK_BOX_PAD_M = 15.0  # 63차: 폴리곤 없는 링크 묶음의 일일거리 구역 = 목록 링크마다 bbox를 이만큼 넓힌 상자(합집합)


def _link_boxes(bid: str, geom: dict, links: list[int]) -> list[Boundary]:
    """폴리곤 없는 메인 링크 묶음(63차)의 일일거리 구역 — 링크마다 bbox ± 15 m 상자 하나(Boundary 하나씩, assign이 bbox로 먼저 거른다).
    ponytail: 링크 버퍼가 아니라 상자 — 대각선 링크는 옆 15 m보다 넓게 잡는다. 정확히 하려면 선분 거리(gpsmatch 버퍼)로."""
    out = []
    for i in links:
        x0, y0, x1, y1 = (float(v) for v in geom['bbox'][i])
        if not np.isfinite([x0, y0, x1, y1]).all():
            continue
        dy = LINK_BOX_PAD_M / 111_320.0
        dx = dy / max(np.cos(np.radians((y0 + y1) / 2)), 1e-6)
        x0, y0, x1, y1 = x0 - dx, y0 - dy, x1 + dx, y1 + dy
        ring = [Pt(x0, y0), Pt(x0, y1), Pt(x1, y1), Pt(x1, y0), Pt(x0, y0)]
        out.append(Boundary(bid, [ring], (x0, y0, x1, y1)))
    return out


def _bid_in_name(stem: str, ids: dict[str, str]) -> str | None:
    """rst 이름(확장자 뗀 것)에 앞뒤가 영문·숫자·점이 아닌 자리로 든 바운더리 ID — 가장 긴 것이 하나뿐이면 그것(ZD_02는 ZD_023 안에서 안 잡힘)."""
    u = stem.upper()
    hits = [k for k in ids if k in u and re.search(rf'(?<![0-9A-Z.]){re.escape(k)}(?![0-9A-Z.])', u)]
    hits = [k for k in hits if not any(k != h and k in h for h in hits)]
    return ids[hits[0]] if len(hits) == 1 else None


def compute_city(net: KsaNetwork, road_k: np.ndarray, link_k: np.ndarray, boundaries: list[BoundaryIn],
                 main_road_k: set[int], main_calc: str, rst_by_surveyor: dict[str, list[RstLinks]],
                 gps_by_surveyor: dict[str, list[str]], counted_before: dict[tuple[str, int], str],
                 day: str, *, oneway: np.ndarray, link_len: np.ndarray,
                 counted_prior: dict[tuple[str, int], str] | None = None,
                 frozen_today: dict[tuple[str, int], str | None] | None = None,
                 fresh_links: dict[str, set[int]] | None = None, migrate: bool = False,
                 migrate_v3: bool = False, last_work: dict[str, str] | None = None,
                 off_day: Callable[[str], bool] | None = None, force: set[str] | None = None) -> CityResult:
    """counted_before = (종류, 링크) → bid, day가 아닌 다른 날(뒤 날짜 포함)에 센 것 전부(compute_targets.counted
    — first_day <> day) — "다시 세지 않기"에만 쓴다(지난 날을 다시 계산해도 뒤 날짜에 센 링크를 또 넣지 않게).
    counted_prior = (종류, 링크) → reason, day보다 앞 날(first_day < day)에 센 것 = 누적 완료. 판정·완료 연장·시작일은
    이것만 본다(뒤 날짜에 센 링크로 지난 날이 완료되지 않게, 리뷰 M1). 판정에는 'gps'로 센 것을 넣지 않는다 — 칸 상태는
    rst로만(spec §6-1). None이면 counted_before 전부를 rst로 센 앞 날 것으로 본다.
    oneway = attrs.load_link_oneway(LINK.dbf) (GPS 진행 방향 검사), link_len = attrs.load_link_len(LINK.dbf) — 둘 다 필수.
    frozen=True 바운더리(서버가 값을 무시하고 그날 센 링크를 남기는 완료 바운더리)는 새로 세지 않고 그날 완료 수에도 안 넣는다.
    frozen_today = (종류, 링크) → 조사자, 그 바운더리의 이 날 센 링크(compute_targets.frozen_counted) — 그날 조사 연장에만 더한다.
    fresh_links = 조사자 → 그날 "새로 연" rst(앞 날 rst와 내용이 다른 것)의 링크 — 현장 완료 자동 체크에만(37차).
    None이면 그날 rst 전부를 새것으로 본다.
    migrate = 이 도시의 47차 새 규칙 첫 실행(러너가 settings 'alley_rule_v2'로 판단) — 새로 얻은 rst 2 골목 링크는 'migrate'(I4).
    migrate_v3 = 51차 LINK_K 규칙(v3) 첫 실행(settings 'alley_rule_v3') — v2(LINK_K 4·5 제외)에 없던, 새로 얻은 rst 2 링크는
    골목·메인 모두 'migrate'(완료 연장엔 들지만 누구의 그날 실적도 아님).
    last_work = 바운더리 → 앞 날 중 그 바운더리 링크를 rst·GPS로 마지막으로 센 날(164차 — 늦은 자동 완료의 완료일).
    off_day = 휴무일인가(관리자 [설정] 휴무 — 178차): 자동 완료일이 휴무일이면 그 앞 근무일로(시작일보다 앞으로는 안 감).
    force = 다시 쌓을 바운더리(12-19 compute_rebuild — 조사DB 삭제로 자동 칸을 되돌린 것): 그날 증거(rst·GPS·사람 완료)가 없어도
    앞 날까지 센 링크로 줄을 낸다. 상태는 센 링크가 있으면 진행중·없으면 진행예정(완료 판정은 그날 증거가 있을 때만), 새로 세는 링크 없음."""
    shift = lambda d: workday_on_or_before(d, off_day)  # noqa: E731
    if main_calc not in ('rst', 'gps'):
        raise ValueError(f'메인도로 계산 방식이 이상함: {main_calc!r}')
    # 63차 리뷰(정확성): 옛 링크망 기준 메인 링크 묶음은 아예 안 다룬다 — 행·센 링크·완료 없음(서버 값 그대로), 경고만
    stale = sorted(b.bid for b in boundaries if b.link_stale)
    boundaries = [b for b in boundaries if not b.link_stale]
    stale_warn = ([f'옛 링크 기준 메인도로 링크 묶음 {len(stale)}개는 계산에서 뺌 — 메인도로 링크 파일을 [덮어쓰기]로 다시 올려야 함: '
                   + ', '.join(stale[:10]) + (f' 외 {len(stale) - 10}개' if len(stale) > 10 else '')] if stale else [])
    L = np.asarray(link_len, dtype=np.float64)
    n = len(net.links)
    if len(L) != n or len(oneway) != n or len(road_k) != n or len(link_k) != n:
        raise ValueError('링크 SHP와 _link.dat 링크 수 다름')
    # 도로망 버전 확인: _link.dat 길이 칸(13비트, 8191 m까지)과 DBF 길이가 다르면 다른 도로망 → 계산 안 함
    chk = (road_k > 0) & (L < 0x1FFF)
    if np.any(link_lengths_m(net)[chk] != L[chk]):
        raise ValueError('도로망 _link.dat과 LINK.dbf 길이 불일치')
    # 47차 R5·I5: 골목 배정은 모양 점 전부로 길이 2/3을 잰다. 모양 길이가 LINK_LEN과 max(5 m, 5 %)보다 다르거나 점이 255개(잘림)면
    # 그 링크는 끝점 규칙으로(linkmatch.js와 같게), 그런 링크가 1 %를 넘으면 도로망이 이상한 것 — 계산하지 않는다.
    geom = _link_geom(net, L)
    rk4_rule = RK4 not in main_road_k
    warnings: list[str] = list(stale_warn)
    real = road_k > 0
    checked = int(np.sum(real & geom['has']))
    untrusted = int(np.sum(real & geom['has'] & ~geom['trust']))
    if checked and untrusted > 0.01 * checked:
        raise ValueError(f'도로망 모양 점이 LINK 길이와 맞지 않습니다 — 도로망 파일 확인 필요 ({checked}개 중 {untrusted}개)')
    if untrusted:
        warnings.append(f'모양 점이 LINK 길이와 맞지 않아 끝점 규칙으로 판정한 링크 {untrusted}개')
    no_shape = int(np.sum(~geom['has'] & np.isin(road_k, sorted(SURVEY_ROAD_K | set(main_road_k)))))
    if no_shape:
        warnings.append(f'모양 점(_vertex.dat)이 없거나 이상한 조사 대상 링크 {no_shape}개 — 배정에서 빠짐')

    # rst: 링크별 2 여부(조사자 중 하나라도 2면 2), 조사자별 링크·2 링크
    sv_links: dict[str, set[int]] = {}
    sv_done: dict[str, set[int]] = {}
    # 100차(사용자 11-15 「txt 이름은 바운더리 ID 그대로」): 골목 바운더리 진행·완료는 그 이름의 rst(ZD_127.txt.rst)로만 판정한다 —
    # KSA는 구역에 조금 걸친 이웃 링크도 넣어서, 남의 rst의 가장자리 링크 몇 개로 이웃 바운더리가 진행중·완료가 됐다.
    # 115차(사용자 11-24 「rst랑 조사db를 올리면 진행중이 아닌 바운더리도 진행중으로 바뀌는 게 있어」 → 「rk4 카운터도 올린 파일 안에 있는 링크만」,
    # 고른 것 「파일 이름 바운더리 링크만」 — 최호진 ZD_160.txt.rst에 든 ZD_093 링크 24개로 ZD_093이 진행중): rst는 그 이름 바운더리
    # (골목·메인 묶음)의 링크만 판정·완료 연장·실적으로 센다. 이웃 바운더리 링크·어느 바운더리에도 없는 링크(99차 '바운더리 밖' 실적)·
    # 이름이 바운더리 아닌 rst(경고)는 아무 데도 안 센다. GPS('gps')·사람/자동 완료의 'done' 채우기는 그대로.
    # 이웃 바운더리 링크는 그 바운더리 이름 rst가 올라오는 날 센다(그날 rst에 2로 있어야 — 앞 날 남의 rst에서 2였던 것은 안 남는다).
    # 메인 묶음 이름의 rst(최호진 M-1.txt.rst — 11-12~14 실제)도 자기 것으로만 — 메인 묶음은 rst로 판정 안 하니 골목 판정엔 안 쓰인다
    alley_ids = {b.bid.upper(): b.bid for b in boundaries}
    own_rst: dict[str, set[int]] = {}
    loose_names: list[str] = []
    own_done: dict[str, set[int]] = {}  # 바운더리 → 그 이름 rst에서 2(완료)인 링크(그 바운더리 링크인지는 쓸 때 거른다)
    own_by: dict[tuple[str, int], str] = {}  # (바운더리, 링크) → 그 이름 rst에서 그 링크를 2로 낸 조사자(이름순 처음)
    sv_own: dict[str, set[str]] = {}  # 조사자 → 그날 올린 자기 이름 rst의 바운더리(일일거리 구역)
    for sv in sorted(rst_by_surveyor):
        a, d = sv_links.setdefault(sv, set()), sv_done.setdefault(sv, set())
        for r in rst_by_surveyor[sv]:
            # 12-08(우스만 ZD_127.txt.rst 링크 249154 ≥ 제다 249001 → 제다 전체 계산 실패, 사용자 「없는 링크만 계산에서 빼」):
            # 도시 도로망에 없는 링크 번호만 빼고 그 rst의 나머지는 센다 + 경고
            if len(r.idx) and int(r.idx.max()) >= len(net.links):
                ok = r.idx < len(net.links)
                warnings.append(f'{sv} {os.path.basename(r.path)}: 도시 도로망에 없는 링크 {int((~ok).sum())}개(최대 번호 {int(r.idx.max())} ≥ '
                                f'{len(net.links)}) — 그 링크만 빼고 계산, 조사자 PC 도로망 확인')
                r = RstLinks(r.idx[ok], r.status[ok], r.lon[ok], r.lat[ok], r.path)
            idx = r.idx.astype(np.int64)
            a.update(idx.tolist())
            d.update(idx[r.status == DONE].tolist())
            fn = os.path.basename(r.path)
            stem = fn[:-4] if fn.lower().endswith('.rst') else fn  # Codex: bid에 점이 있을 수 있다 — 끝의 .rst·.txt만 뗀다
            stem = stem[:-4] if stem.lower().endswith('.txt') else stem
            # Codex: 메인 txt는 'M-'를 떼고 내보낸다(autotxt.txt_name: M-1 → 1.txt) — 'M-'를 붙여서도 찾는다(골목 이름이 먼저)
            own = alley_ids.get(stem.upper()) or alley_ids.get('M-' + stem.upper())
            # 163차(김봉근 11-27 '25일_진행중_ZD_023.txt.rst' → 일일거리 0): 이름에 바운더리 ID가 하나만 들어 있으면 말없이 그 바운더리로
            own = own or _bid_in_name(stem, alley_ids)
            if own:
                own_rst.setdefault(own, set()).update(idx.tolist())
                done = idx[r.status == DONE].tolist()
                own_done.setdefault(own, set()).update(done)
                for i in done:
                    own_by.setdefault((own, i), sv)
                sv_own.setdefault(sv, set()).add(own)
            else:
                loose_names.append(f'{sv} {fn}')

    assigned = assign_links(net, road_k, link_k, boundaries, main_road_k, geom=geom)
    # 47차 I4: 새 규칙 첫 실행이면, 예전 규칙에선 그 바운더리에 없던(새로 얻은) 골목 링크 중 이미 rst 2인 것은 'migrate'로 —
    # 완료 연장엔 들지만 누구의 그날 실적도 아니다(예전부터 끝난 조사라 첫날만 튀지 않게).
    gained: dict[str, set[int]] = {}
    if migrate:
        old = assign_links(net, road_k, link_k, boundaries, main_road_k, rule='v1', geom=geom)
        gained = {b.bid: set(assigned[b.bid].tolist()) - set(old[b.bid].tolist()) for b in boundaries if b.kind == 'alley'}
    if migrate_v3:  # 51차: LINK_K 4·5를 이제 세면서 새로 얻은 링크(골목·메인)
        prev = assign_links(net, road_k, link_k, boundaries, main_road_k, rule='v2', geom=geom)
        for b in boundaries:
            gained.setdefault(b.bid, set()).update(set(assigned[b.bid].tolist()) - set(prev[b.bid].tolist()))
    # 164차(사용자 11-27 「경고는 그냥 띄우지 마」): 「어느 바운더리에도 배정 안 된 rst 링크」 경고 없앰 — 안 센다는 안내뿐
    if loose_names and alley_ids:
        warnings.append(f'바운더리 이름이 아닌 rst {len(loose_names)}개 — 세지 않음(파일 이름 = 바운더리 ID여야 함): '
                        + ', '.join(loose_names[:10]) + (f' 외 {len(loose_names) - 10}개' if len(loose_names) > 10 else ''))

    by_bid = {b.bid: b for b in boundaries}
    bids = sorted(by_bid)
    link_set = {bid: set(assigned[bid].tolist()) for bid in bids}

    def count_links(bid: str) -> set[int]:
        """"세는" 링크: 골목 = RK4(규칙 있을 때), 메인 = 전부."""
        if by_bid[bid].kind == 'main':
            return link_set[bid]
        return {i for i in link_set[bid] if rk4_rule and road_k[i] == RK4}

    # 어제까지 센 링크 = 누적 완료. done_any(모든 이유) = 완료 연장, done_judge('gps' 뺌) = 판정(spec §6-1 rst만)
    if counted_prior is None:
        counted_prior = {k: 'rst' for k in counted_before}
    done_any: dict[str, set[int]] = {b.kind: set() for b in boundaries}
    done_judge: dict[str, set[int]] = {b.kind: set() for b in boundaries}
    for (k, i), why in counted_prior.items():
        done_any.setdefault(k, set()).add(i)
        if why != 'gps':
            done_judge.setdefault(k, set()).add(i)
    counted: dict[tuple[str, int], dict] = {}

    def add(kind: str, i: int, bid: str, name: str | None, reason: str) -> None:
        # 동결 바운더리의 그날 링크(frozen_today)는 그 링크가 지금 다른 바운더리에 배정돼도 다시 세지 않는다(조사 연장 중복)
        if ((kind, i) not in counted_before and (kind, i) not in counted and not by_bid[bid].frozen
                and (kind, i) not in (frozen_today or {})):
            counted[(kind, i)] = {'kind': kind, 'link_idx': i, 'bid': bid, 'name': name, 'reason': reason}

    touched = {sv: set(own) for sv, own in sv_own.items()}  # 115차: 그 사람 rst 이름의 바운더리만(일일거리 구역·완료 바운더리 수)

    def mine_done(bid: str) -> set[int]:
        """115차: 그 바운더리 이름 rst에서 2인, 그 바운더리 링크."""
        return link_set[bid] & own_done.get(bid, set())

    def rst_status(bid: str) -> str | None:
        """rst로 판정하는 바운더리(골목·메인 rst 방식)의 그날 상태 — 그 이름 rst에 배정 링크가 없으면 None."""
        b = by_bid[bid]
        if not link_set[bid] & (seen := own_rst.get(bid, set())):
            return None
        prev_b = link_set[bid] & done_judge.get(b.kind, set())
        # 판정 대상 = 그날 판정용 rst(골목 = 자기 이름 rst)에 나왔거나 어제까지 완료된 배정 링크(골목은 RK4 빼고)
        judged = [i for i in (link_set[bid] & seen) | prev_b
                  if not (b.kind == 'alley' and rk4_rule and road_k[i] == RK4)]
        n_done = sum(1 for i in judged if i in mine_done(bid) or i in prev_b)
        # 147차(사용자 11-26 「위치 확인한다고 열어보고 바로 닫는데 진행중으로 바뀌어」): 진행중 = 포인트가 꺼짐(그 이름 rst에 2 — RK4 포함 —
        # 이거나 앞 날 완료 링크). 148차: 골목은 꺼진 게 MIN_OFF(15)개 이상이어야 진행중·완료 — rst에 링크 몇 개만 들어 전부 2여도
        # 완료가 아니다(작은 바운더리는 배정 링크 전부).
        need = min(MIN_OFF, len(link_set[bid])) if b.kind == 'alley' else 1
        if not prev_b and len(mine_done(bid)) < need:
            return '진행예정'
        return '완료' if judged and n_done == len(judged) else '진행중'

    # 1) rst 2 → 'rst': 골목 RK4 아닌 링크(누적 완료 링크로 기록), 메인 rst 방식의 메인 링크
    for bid in bids:
        kind = by_bid[bid].kind
        if kind == 'main' and main_calc != 'rst':
            continue
        if kind == 'alley' and rst_status(bid) == '진행예정':  # 148차: 예정(꺼진 게 적음)은 아직 안 센다
            continue
        rst_links = link_set[bid] if kind == 'main' else link_set[bid] - count_links(bid)
        for i in sorted(rst_links & mine_done(bid)):
            if i in gained.get(bid, ()):
                add(kind, i, bid, None, 'migrate')
            else:
                add(kind, i, bid, own_by[(bid, i)], 'rst')
    n_migrate = sum(1 for c in counted.values() if c['reason'] == 'migrate')
    if n_migrate:
        warnings.append(f'새 배정 규칙 첫 실행: 새로 배정된, 이미 끝난(rst 2) 링크 {n_migrate}개 — 완료 연장엔 넣고 그날 실적엔 안 넣음')

    # 2) GPS 달림 → 'gps' (메인 gps 방식만 — 37차: 골목 RK4는 완료 날에만).
    #    98차(사용자 11-14 「메인도로는 바운더리랑 매칭이 아니라 링크랑 매칭 … 메인도로 조사자들은 rst가 없어」): 후보 = rst와 상관없이 그 사람이
    #    담당인(또는 담당 없는) 메인 묶음의 링크 — 골목 조사자가 오가며 지난 메인도로가 남의 실적이 되지 않게 담당으로 묶는다.
    gps_main: dict[str, set[str]] = {}
    sv_driven: dict[str, set[int]] = {}  # 조사자 → 그날 GPS로 달린 메인 링크(일일거리, 100차)
    for sv in sorted(set(touched) | set(gps_by_surveyor)):
        files = gps_by_surveyor.get(sv, [])
        if main_calc != 'gps' or not files:
            continue
        # Codex 리뷰: 후보는 담당 묶음만(rst로 남의 메인 묶음을 건드려도 안 셈). 이미 센 링크도 달렸는지 보고 일일거리 구역엔 넣는다.
        cand: dict[int, str] = {}
        for bid in bids:
            if by_bid[bid].kind == 'main' and by_bid[bid].assignee in (sv, None):
                for i in count_links(bid):
                    cand.setdefault(i, bid)
        if cand:
            for i in sorted(driven_links(net, np.array(sorted(cand)), files, oneway=oneway)):
                if by_bid[cand[i]].assignee == sv:  # 일일거리 = 그 조사자가 할당받은 메인 묶음 링크만(사용자 11-15)
                    sv_driven.setdefault(sv, set()).add(i)
                gps_main.setdefault(cand[i], set()).add(sv)
                if ('main', i) not in counted_before and ('main', i) not in counted:
                    add('main', i, cand[i], sv, 'gps')
    for bid, names in gps_main.items():  # 일일거리 구역·'done' 몫에 그 묶음을 넣는다(rst가 없어도)
        for sv in names:
            touched.setdefault(sv, set()).add(bid)

    def credit(bid: str) -> str | None:
        """'done' 몫(37차 R2): 담당자 → 그 바운더리 그날 rst 링크가 가장 많은 조사자(같으면 이름순) → 없음."""
        if by_bid[bid].assignee:
            return by_bid[bid].assignee
        n = {sv: len(link_set[bid] & links) for sv, links in sv_links.items()}
        best = max(n.values(), default=0)
        return next(sv for sv in sorted(n) if n[sv] == best) if best else None

    fresh = sv_links if fresh_links is None else fresh_links

    def field_auto_check(b: BoundaryIn) -> bool:
        """37차 A3-2·A6: 현장 조사자 바운더리 [현장 완료] 자동 체크 — 아직 안 됐고 사람이 끈 적 없고(field_off), 담당자가 이 날 새로 연
        rst를 올렸는데 그날 그 사람 rst 전부에 이 바운더리 링크가 하나도 없고(다른 곳으로 넘어감 — 있으면 아직 하는 중이라 안 함),
        앞 날부터 진행 중이었음(자동 시작일이 앞 날이거나 앞 날에 센 링크가 있음). 체크는 영상 조사 현황으로 넘기는 것뿐 —
        연장·상태·날짜는 안 바뀐다(A5-1)."""
        who = b.assignee or ''
        if not b.field or b.field_done or b.field_off or b.frozen or not fresh.get(who) or link_set[b.bid] & sv_links.get(who, set()):
            return False
        return bool((b.start_auto and b.start_auto < day) or link_set[b.bid] & done_any.get(b.kind, set()))

    # 3) 상태 → 그날 완료면 아직 안 센 링크를 'done'. 자동 완료 = 세는 링크(골목 RK4·메인 전부), 사람 완료(A3-3) = 배정 링크 전부.
    #    114차: 현장 조사자 바운더리도 같은 규칙(예전 A3-2 「자동 완료 없음」 없앰).
    status: dict[str, str | None] = {}
    credited: dict[str, str] = {}  # 그날 완료로 'done' 몫을 받은 바운더리 → 사람
    for bid in bids:
        b = by_bid[bid]
        if b.kind == 'main' and main_calc == 'gps':
            # 98차: GPS 메인은 rst 2 + 센 링크(앞 날 GPS 포함 + 그날 GPS)로 판정 — 메인도로 조사자는 rst가 없다(예전 §6-1 「판정은 rst만」은
            # 메인 GPS 방식에선 안 씀). 그날 담당자 GPS가 그 묶음을 안 달렸으면 손대지 않는다 — 100차: 골목 조사자 rst에 메인 링크가 걸쳐도
            # 묶음이 진행중이 되지 않게(11-12~14 제다 M-2·M-5가 담당자 업로드 없이 진행중이 됨).
            if bid not in gps_main:
                status[bid] = None
            else:
                got = {i for i in count_links(bid) if i in mine_done(bid) or (b.kind, i) in counted_prior or (b.kind, i) in counted}
                status[bid] = '완료' if got and len(got) == len(count_links(bid)) else '진행중'
        else:
            status[bid] = rst_status(bid)
        manual_today = bool(b.manual_done) and b.manual_day == day
        if status[bid] == '완료' or manual_today:
            who = credit(bid)
            if who and not b.frozen:
                credited[bid] = who
            for i in sorted(link_set[bid] if manual_today else count_links(bid)):
                add(b.kind, i, bid, who, 'done')

    # 3-1) 148차(사용자 11-26 「새로 열린 파일이 있으면 직전 열었던 바운더리 완료처리 및 새로 연 파일 진행중」 → 「일반 조사자도 완료」):
    #      일반 조사자(현장 조사자 아님)의 골목 바운더리가 이 날 처음 진행중(또는 완료 — 둘 다 꺼진 링크 MIN_OFF개 이상)이 되면, 그 사람이 앞 날부터 하던 다른 골목 바운더리를
    #      이 날 완료로 — 사람 완료와 같게 배정 링크 전부를 센다.
    #      150차(사용자 11-26 「현장 조사도 자동 완료 처리 하고 현장 완료에도 체크」): 현장 조사자도 같게 + 그 바운더리 [현장 완료] 체크.
    def was_prog(b: BoundaryIn) -> bool:
        return bool((b.start_auto and b.start_auto < day) or link_set[b.bid] & done_any.get(b.kind, set()))

    starters = {by_bid[bid].assignee for bid in bids
                if by_bid[bid].kind == 'alley' and by_bid[bid].assignee
                and status[bid] in ('진행중', '완료') and not was_prog(by_bid[bid])
                and bid in sv_own.get(by_bid[bid].assignee, set())}
    auto_done: set[str] = set()
    late_end: dict[str, str] = {}

    def finish(bid: str) -> None:
        b = by_bid[bid]
        auto_done.add(bid)
        status[bid] = '완료'
        credited[bid] = b.assignee
        for i in sorted(link_set[bid]):
            add(b.kind, i, bid, b.assignee, 'done')

    # 12-01(사용자 「91이랑 105는 오늘까지 하고 끝난 건데」): 이 날 그 바운더리를 rst·GPS로 센 게 있으면 완료일 = 이 날
    # (= 그 이름 rst에 앞 날까지 안 센 꺼진 링크가 있음 — 같은 rst를 다시 올린 것만으로는 아님)
    worked_today = {bid for bid in bids if mine_done(bid) - done_any.get(by_bid[bid].kind, set())}
    for bid in bids:
        b = by_bid[bid]
        lw = (last_work or {}).get(bid)
        # 12-01: 이 날 늦은 완료일(lw)로 자동 완료된 것을 다시 계산할 때도 다시 끝낸다(안 그러면 연장이 rst 몫으로 돌아감 — ZD_091 18%)
        # 178차: 휴무일이라 앞 근무일로 당긴 완료일(shift)도 이 날 끝낸 것으로 알아본다
        today_ends = {day, shift(day)}
        redo = b.status_auto == '완료' and b.end_auto is not None and b.end_auto in {lw, shift(lw)} - {None}
        if (b.kind != 'alley' or b.frozen or b.manual_done or b.assignee not in starters
                or status[bid] == '완료' or not was_prog(b)
                or (not redo and ((b.end_auto and b.end_auto < day and b.end_auto not in today_ends)
                                  or (b.status_auto == '완료' and b.end_auto not in today_ends)))):
            continue
        finish(bid)
        # 164차(사용자 11-27 「당일에 바운더리가 끝나도 다음 바운더리를 열지 않을 수도」 → 「그렇게 만들어줘」): 새 바운더리를 연 날이 아니라
        # 마지막으로 실제 조사한 날을 완료일로. 남은 링크('done')·완료 수는 이 날 실적 그대로(어느 날 한 건지 모름).
        if lw and lw < day and bid not in worked_today:
            late_end[bid] = lw
    # 151차(사용자 11-26 말릭1 ZD_034·ZD_063 「무조건 하나 하고 다음으로 넘어가」·「gps로그가 없는 날은 없어」): 같은 날 새로 시작한
    # 골목 바운더리가 둘 이상이면, 그 이름 rst에서 꺼진 링크 근처 GPS 시각의 중앙값이 가장 늦은 것만 진행중 — 앞의 것은 자동 완료.
    # rst 링크는 그 파일을 열어 둔 때만 꺼지므로, 다른 바운더리를 하다 지나가기만 한 곳은 시각에 안 든다.
    new_today: dict[str, list[str]] = {}
    for bid in bids:
        b = by_bid[bid]
        if (b.kind == 'alley' and b.assignee and not b.frozen and not b.manual_done
                and status[bid] in ('진행중', '완료') and not was_prog(b) and bid in sv_own.get(b.assignee, set())):
            new_today.setdefault(b.assignee, []).append(bid)
    order_note: list[str] = []
    for who, xs in sorted(new_today.items()):
        if len(xs) < 2:
            continue
        t = {x: work_time(net, mine_done(x), gps_by_surveyor.get(who, [])) for x in xs}
        if any(v is None for v in t.values()):
            warnings.append(f'{who}: {"·".join(sorted(xs))} 같은 날 시작인데 GPS 시각을 못 구함 — 자동 완료 안 함')
            continue
        xs = sorted(xs, key=lambda x: t[x])
        order_note.append(f'{who} ' + ' → '.join(f'{x} {int(t[x]) // 3600:02d}:{int(t[x]) % 3600 // 60:02d}' for x in xs))
        for x in xs[:-1]:
            if status[x] != '완료':
                finish(x)
    if auto_done:
        warnings.append('새 바운더리 시작으로 하던 바운더리 자동 완료: ' + ', '.join(f'{by_bid[x].assignee} {x}' for x in sorted(auto_done))
                        + (f' (같은 날 GPS 순서 UTC: {"; ".join(order_note)})' if order_note else ''))

    # 4) 행·완료 연장
    counted_all = set(counted_prior) | set(counted)
    today_alley = {i for k, i in counted if k == 'alley'}
    frozen_owner: dict[str, dict[int, str]] = {}
    for (k, i), owner in counted_before.items():
        if owner in by_bid and by_bid[owner].frozen:
            frozen_owner.setdefault(k, {})[i] = owner
    rows: list[dict] = []
    done_link_idx: dict[str, set[int]] = {}
    progress_link_idx: dict[str, set[int]] = {}
    newly_done: set[str] = set()
    for bid in bids:
        b = by_bid[bid]
        manual_today = (bool(b.manual_done) and b.manual_day == day) or bid in auto_done  # 148차: 자동 완료도 사람 완료처럼 전부
        st = status[bid]
        no_rst = st is None
        if no_rst and not manual_today and bid in (force or ()) and not b.frozen:  # 12-19 다시 쌓기(docstring force)
            st, no_rst = ('진행중' if link_set[bid] & done_any.get(b.kind, set()) else '진행예정'), False
        if no_rst:
            if not manual_today:
                continue
            st = b.status_auto or '진행예정'  # 사람이 오늘 완료(rst 없음) — 상태·날짜는 서버가 동결(그대로 둠)
        # 리뷰 M3: 다른 동결(완료) 바운더리가 이미 센 링크는 그 바운더리 done_m에 남아 있다 — 여기서 또 넣지 않는다
        owned = frozen_owner.get(b.kind, {})
        mine_ok = lambda i: owned.get(i, bid) == bid  # noqa: E731
        cnt = {i for i in count_links(bid) if (b.kind, i) in counted_all and mine_ok(i)}
        # 골목 RK4 아닌 완료 링크 = 그날 rst 2 · 앞 날 센 것 · 그날 센 것(사람 완료의 'done' 포함)
        direct = set() if b.kind == 'main' else {i for i in (link_set[bid] - count_links(bid)) & (mine_done(bid) | done_any['alley'] | today_alley)
                                                 if mine_ok(i)}
        rk4_m = float(L[sorted(cnt)].sum()) if b.kind == 'alley' and cnt else 0.0
        done_m = float(L[sorted(direct)].sum()) + (rk4_m if b.kind == 'alley' else float(L[sorted(cnt)].sum()))
        if manual_today and not b.frozen:
            # 리뷰 I1: 사람 완료 날 = 바운더리 전부 끝남 — 연장은 배정 링크 전부(뒤 날짜에 센 링크도, 지난 날 완료를 다시 계산할 때).
            # 그날 실적(daily)은 위에서 센 'done'(아직 안 센 것)만이라 두 번 세지 않는다.
            cnt = count_links(bid)
            direct = set() if b.kind == 'main' else link_set[bid] - cnt
            rk4_m = float(L[sorted(cnt)].sum()) if b.kind == 'alley' and cnt else 0.0
            done_m = float(L[sorted(link_set[bid])].sum()) if link_set[bid] else 0.0
        # 뒤 날짜 계산이 찍은 자동 날짜보다 이 날이 앞서면 이 날(지난 날 다시 계산 — 리뷰 M1)
        start = min(b.start_auto or day, day) if st in ('진행중', '완료') and not no_rst else None
        end = day if st == '완료' and not no_rst else None
        if end and bid in auto_done:  # 12-01: 다시 계산 때 저장된 옛 완료일(늦은 날)이 남지 않게
            end = late_end.get(bid, day)
        elif end:
            # 178차(조사 ZD_095 — 예전 잘못 남은 11-27이 min(end_auto, day)로 붙잡힘): rst로 완료 판정한 것도 자동 완료와 같은 기준 —
            # 이 날 그 바운더리를 실제로 조사했으면 이 날, 아니면(같은 rst 다시 올림) 마지막으로 조사한 날. 저장된 옛 날짜는 안 본다.
            lw = (last_work or {}).get(bid)
            end = lw if lw and lw < day and bid not in worked_today else day
        if end:
            start = min(start or end, end)
        if end:  # 178차(사용자 「주말은 카운터 하면 안되고」 → 완료일): 휴무일이면 앞 근무일로, 시작일 앞으로는 안 감
            s = shift(end)
            end = s if not start or s >= start else end
        rows.append({'bid': bid, 'status': st, 'done_m': done_m, 'done_rk4_m': rk4_m, 'start': start, 'end': end})
        if st == '완료':
            done_link_idx[bid] = direct | cnt
        elif st == '진행중':
            progress_link_idx[bid] = direct | cnt
        if ((st == '완료' and (end == day or bid in late_end)) or manual_today) and not b.frozen:
            newly_done.add(bid)

    # 5) 조사자별: 일일거리(그날 rst를 가진 바운더리 안 GPS 궤적), 그날 조사 연장(도로 등급별), 그날 완료 바운더리 수.
    #    'done' 몫을 받은 사람은 그날 안 올렸어도 줄이 생긴다(daily_km은 올린 사람만).
    def bucket(kind: str, i: int) -> str:
        return 'rk4_m' if road_k[i] == RK4 else 'main_m' if kind == 'main' else 'alley_m'

    daily_km: dict[str, float | None] = {}
    daily_done: dict[str, dict] = {}
    # 리뷰 M1: 동결 바운더리의 그날 몫만 있는 사람(안 올림)도 줄 — 다시 계산할 때 그 사람 줄이 지워지지 않게
    frozen_names = {w for w in (frozen_today or {}).values() if w}
    for sv in sorted(set(sv_links) | set(gps_by_surveyor) | set(credited.values()) | frozen_names):
        mine = sorted(touched.get(sv, ()))
        own = [(c['kind'], c['link_idx']) for c in counted.values() if c['name'] == sv]  # 그날 새로 센 링크
        own += [k for k, who in (frozen_today or {}).items() if who == sv]  # + 동결 바운더리의 그날 것
        split = {'main_m': 0.0, 'rk4_m': 0.0, 'alley_m': 0.0}
        for kind, i in own:
            split[bucket(kind, i)] += float(L[i])
        done_bids = set(mine) | {bid for bid, who in credited.items() if who == sv}
        daily_done[sv] = {'done_m': split['main_m'] + split['rk4_m'] + split['alley_m'], **split,
                          'done_boundaries': sum(1 for bid in done_bids if bid in newly_done)}
        if sv not in sv_links and sv not in gps_by_surveyor:
            continue
        # 100차(사용자 11-15 「메인도로는 링크랑 gpslog랑 매칭해야 돼」): 메인 GPS 방식이면 메인 = 그날 달린 메인 링크 길이 합,
        # 골목 구역 = 그 조사자가 올린 자기 이름 rst의 바운더리(+ 이름 아닌 rst가 걸친 바운더리) — 남의 구역·메인 묶음 넓이로 안 잰다.
        zone = sv_own.get(sv, set()) if main_calc == 'gps' else set(mine)
        rings = []
        for bid in sorted(b for b in zone if not (main_calc == 'gps' and by_bid[b].kind == 'main')):
            rs = [[Pt(float(x), float(y)) for x, y in _ring_array(r)] for r in by_bid[bid].rings]
            pts = [p for r in rs for p in r]
            if pts:
                rings.append(Boundary(bid, rs, (min(p.x for p in pts), min(p.y for p in pts),
                                                max(p.x for p in pts), max(p.y for p in pts))))
            elif by_bid[bid].link_idx is not None:
                rings.extend(_link_boxes(bid, geom, sorted(link_set[bid])))
        drv = sorted(sv_driven.get(sv, ())) if main_calc == 'gps' else []
        # ponytail(Codex): 골목 구역에 반만 걸친 메인 링크는 가운데 점으로 통째 넣거나 뺀다 — 메인·골목을 한 사람이 같은 날 할 때만 생김.
        #   어긋나면 링크 안 길이(_inside_lengths)로 뺀다.
        if drv and rings:  # 골목 구역 안 메인 링크는 구역 궤적에 이미 들었다 — 두 번 안 잰다(가운데 점이 구역 안이면 뺌)
            mid = (geom['first'][drv] + geom['last'][drv]) / 2
            drv = [i for i, src in zip(drv, assign(mid[:, 0], mid[:, 1], rings)) if src is None]
        main_km = float(L[drv].sum()) / 1000 if drv else 0.0
        daily_km[sv] = round(daily_distance_m(gps_by_surveyor.get(sv, []), rings) / 1000 + main_km, 3)

    return CityResult(rows, sorted(counted.values(), key=lambda c: (c['kind'], c['link_idx'])), daily_km, daily_done,
                      warnings, done_link_idx, progress_link_idx,
                      [bid for bid in bids if field_auto_check(by_bid[bid])
                       or (bid in auto_done and by_bid[bid].field and not by_bid[bid].field_done)],
                      {bid: float(L[sorted(count_links(bid))].sum()) if by_bid[bid].kind == 'alley' else 0.0 for bid in bids})
