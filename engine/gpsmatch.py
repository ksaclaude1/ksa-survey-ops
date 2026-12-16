"""GPSLog 궤적 ↔ 링크 "달렸다" 매칭 (spec §6 — 골목 RK4·메인 gps 방식).

링크를 따라 SAMPLE_STEP_M 이하 간격 조각으로 나눠 조각 가운데 점을 찍고, 그 점에서 buffer_m 안에 GPS 점이 있으면 그 조각이
덮였다고 본다. 덮인 조각 길이 / 링크 길이 >= min_cover → 달림. GPS는 buffer_m 크기 격자에 넣어 3x3 칸만 본다.
일방통행 링크(attrs.load_link_oneway ±1)는 GPS 진행 방향(RMC course)이 그 조각의 통행 방향과 MAX_HEADING_DIFF_DEG 안인
GPS 점만 센다 — 분리 도로 반대 차로 링크가 잡히지 않게. 양방향 링크와 방향 모르는 점(정지·저속: u-blox가 course를 비움)은 방향 무시.
좌표는 GPS 평균 위도에서 평면 미터로 바꾼다(geo_utils.m_per_deg 와 같은 식 — 도시 하나 범위에서 충분).
"""
from __future__ import annotations

import numpy as np

from .ksa_core.geo_utils import m_per_deg
from .ksa_core.gps_to_shp import _parse_gps_file
from .ksa_core.ksa_links import KsaNetwork

# 리야드 실데이터 보정(Task 5 보고서 표) 후 확정
DRIVEN_BUFFER_M = 20.0
DRIVEN_MIN_COVER = 0.5
SAMPLE_STEP_M = 10.0
MAX_HEADING_DIFF_DEG = 45.0
DENSE_STEP_M = 5.0  # 궤적 선 위 채우는 점 간격(버퍼 20 m에서 오차 2.5 m 이하)
TRACK_GAP_M = 200.0  # 이보다 멀리 뛴 두 점은 잇지 않는다(1초 200 m = 시속 720 km — GPS 끊김)
MIN_HEADING_SPEED_KN = 1.0  # 이보다 느리면 course 없음(리야드 u-blox: 1 kn 이상이면 course 100 % 있음)


def read_gps(gps_files: list[str]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(경도, 위도, 진행 방향°) — 저속 점은 NaN(u-blox는 1 kn 아래에서 course를 비우고, 1 kn 이상이면 늘 채움 — 0 = 정북)."""
    lon: list[np.ndarray] = []
    lat: list[np.ndarray] = []
    course: list[np.ndarray] = []
    for path in sorted(gps_files):
        pts = _parse_gps_file(path)
        if not pts:
            continue
        x = np.array([p.lon for p in pts], dtype=np.float64)
        y = np.array([p.lat for p in pts], dtype=np.float64)
        c = np.array([p.course if p.speed >= MIN_HEADING_SPEED_KN else np.nan for p in pts], dtype=np.float64)
        # 100차(사용자 11-15 「궤적 선 방식으로」): 점과 점을 이은 선으로 본다 — 선 위에 DENSE_STEP_M 간격 점을 채운다(빠른 메인도로에서
        # 1초 점 간격이 20 m 버퍼보다 커서 달린 링크가 빠지던 것). TRACK_GAP_M 넘게 뛴 곳(끊김)과 파일 사이는 잇지 않는다.
        kx, ky = m_per_deg(float(y.mean()))
        d = np.hypot(np.diff(x) * kx, np.diff(y) * ky)
        k = np.where(d <= TRACK_GAP_M, np.maximum(1, np.ceil(d / DENSE_STEP_M)), 1).astype(np.int64)
        seg = np.repeat(np.arange(len(d)), k)
        t = (np.arange(int(k.sum())) - np.repeat(np.cumsum(k) - k, k)) / np.repeat(k, k)
        lon.append(np.append(x[seg] + (x[seg + 1] - x[seg]) * t, x[-1]))
        lat.append(np.append(y[seg] + (y[seg + 1] - y[seg]) * t, y[-1]))
        course.append(np.append(c[seg], c[-1]))  # 채운 점은 앞 점의 진행 방향
    if not lon:
        return np.zeros(0), np.zeros(0), np.zeros(0)
    return np.concatenate(lon), np.concatenate(lat), np.concatenate(course)


def _key(cx: np.ndarray, cy: np.ndarray) -> np.ndarray:
    return (cx.astype(np.int64) << 32) + cy.astype(np.int64)


def link_cover(net: KsaNetwork, candidate_idx, lon: np.ndarray, lat: np.ndarray, buffer_m: float,
               course: np.ndarray | None = None, oneway: np.ndarray | None = None) -> np.ndarray:
    """후보 링크마다 GPS buffer_m 안에 든 길이 비율(0~1). candidate_idx 순서 그대로.
    course·oneway(전체 링크 배열)를 주면 일방통행 링크는 방향 맞는 GPS 점만 센다."""
    cand = np.asarray(candidate_idx, dtype=np.int64)
    cover = np.zeros(len(cand))
    if not len(cand) or not len(lon):
        return cover
    kx, ky = m_per_deg(float(lat.mean()))
    gx, gy = lon * kx, lat * ky
    gcx, gcy = np.floor(gx / buffer_m).astype(np.int64), np.floor(gy / buffer_m).astype(np.int64)
    gk = _key(gcx, gcy)
    order = np.argsort(gk, kind='stable')
    gk, gx, gy = gk[order], gx[order], gy[order]
    check_dir = course is not None and oneway is not None
    gc = course[order] if check_dir else None
    ukeys, ustart, ucount = np.unique(gk, return_index=True, return_counts=True)
    cells = {int(k): (int(s), int(s + c)) for k, s, c in zip(ukeys, ustart, ucount)}

    # 링크별 조각 가운데 점·조각 길이
    sx: list[np.ndarray] = []
    sy: list[np.ndarray] = []
    sw: list[np.ndarray] = []
    owner: list[np.ndarray] = []
    head: list[np.ndarray] = []  # 조각의 통행 방향°(일방통행만), 양방향·모름 = NaN
    for j, i in enumerate(cand.tolist()):
        p = net.link_points(i)
        if not len(p):
            continue
        x, y = p[:, 0] * kx, p[:, 1] * ky
        if len(p) == 1 or not np.any(np.hypot(np.diff(x), np.diff(y)) > 0):
            sx.append(x[:1]), sy.append(y[:1]), sw.append(np.ones(1)), owner.append(np.full(1, j))
            head.append(np.full(1, np.nan))
            continue
        d = np.hypot(np.diff(x), np.diff(y))
        k = np.maximum(1, np.ceil(d / SAMPLE_STEP_M)).astype(np.int64)
        seg = np.repeat(np.arange(len(d)), k)
        t = (np.arange(int(k.sum())) - np.repeat(np.cumsum(k) - k, k) + 0.5) / np.repeat(k, k)
        sx.append(x[seg] + (x[seg + 1] - x[seg]) * t)
        sy.append(y[seg] + (y[seg + 1] - y[seg]) * t)
        sw.append(np.repeat(d / k, k))
        owner.append(np.full(len(seg), j))
        d1 = int(oneway[i]) if check_dir else 0
        if d1:
            bearing = np.degrees(np.arctan2(np.diff(x), np.diff(y)))[seg]  # 진북 기준 시계방향 = 점 순서 방향
            head.append((bearing + (180.0 if d1 < 0 else 0.0)) % 360)
        else:
            head.append(np.full(len(seg), np.nan))
    if not sx:
        return cover
    sx_a, sy_a, sw_a, own, hd = (np.concatenate(a) for a in (sx, sy, sw, owner, head))
    scx, scy = np.floor(sx_a / buffer_m).astype(np.int64), np.floor(sy_a / buffer_m).astype(np.int64)
    sk = _key(scx, scy)

    # 주변 3x3에 GPS 칸이 하나도 없는 표본은 바로 제외
    near = np.unique(np.concatenate([_key(gcx + dx, gcy + dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1)]))
    hit = np.zeros(len(sk), dtype=bool)
    r2 = buffer_m * buffer_m
    todo = np.nonzero(np.isin(sk, near))[0]
    if len(todo):
        s_order = todo[np.argsort(sk[todo], kind='stable')]
        sks, first = np.unique(sk[s_order], return_index=True)
        bounds = np.append(first, len(s_order))
        for n in range(len(sks)):
            idx = s_order[bounds[n]:bounds[n + 1]]
            cx, cy = int(scx[idx[0]]), int(scy[idx[0]])
            parts = [cells[kk] for kk in (((cx + dx) << 32) + cy + dy for dx in (-1, 0, 1) for dy in (-1, 0, 1))
                     if kk in cells]
            px = np.concatenate([gx[a:b] for a, b in parts])
            py = np.concatenate([gy[a:b] for a, b in parts])
            ok = (sx_a[idx, None] - px[None, :]) ** 2 + (sy_a[idx, None] - py[None, :]) ** 2 <= r2
            if check_dir and not np.isnan(hd[idx]).all():
                pc = np.concatenate([gc[a:b] for a, b in parts])
                diff = np.abs((pc[None, :] - hd[idx, None] + 180.0) % 360.0 - 180.0)
                ok &= np.isnan(hd[idx, None]) | np.isnan(pc[None, :]) | (diff <= MAX_HEADING_DIFF_DEG)
            hit[idx] = ok.any(axis=1)

    total = np.bincount(own, weights=sw_a, minlength=len(cand))
    got = np.bincount(own, weights=sw_a * hit, minlength=len(cand))
    np.divide(got, total, out=cover, where=total > 0)
    return cover


def _sec(hhmmss: str) -> float | None:
    try:
        return int(hhmmss[0:2]) * 3600 + int(hhmmss[2:4]) * 60 + float(hhmmss[4:])
    except (ValueError, IndexError):
        return None


def work_time(net: KsaNetwork, link_idx, gps_files: list[str], buffer_m: float = DRIVEN_BUFFER_M) -> float | None:
    """151차: 이 링크들 근처 GPS 점 시각(UTC 초)의 중앙값 — 그 링크를 조사한 때. 근처 점이 없으면 None.
    ponytail: 근처 = 링크 표본점 칸(buffer_m 격자)과 그 둘레 3x3 칸 — 20~40 m. 시각 비교용이라 정확한 거리는 안 잰다."""
    idx = [int(i) for i in link_idx]
    pts = [p for path in sorted(gps_files) for p in _parse_gps_file(path)]
    if not idx or not pts:
        return None
    kx, ky = m_per_deg(float(np.mean([p.lat for p in pts])))
    cells: set[tuple[int, int]] = set()
    for i in idx:
        p = net.link_points(i)
        if not len(p):
            continue
        x, y = p[:, 0] * kx, p[:, 1] * ky
        k = np.maximum(1, np.ceil(np.hypot(np.diff(x), np.diff(y)) / SAMPLE_STEP_M)).astype(np.int64) if len(p) > 1 else []
        xs = [x[:1]] + [np.linspace(x[j], x[j + 1], int(n) + 1)[1:] for j, n in enumerate(k)]
        ys = [y[:1]] + [np.linspace(y[j], y[j + 1], int(n) + 1)[1:] for j, n in enumerate(k)]
        for cx, cy in zip(np.floor(np.concatenate(xs) / buffer_m).astype(int), np.floor(np.concatenate(ys) / buffer_m).astype(int)):
            cells.update((int(cx) + dx, int(cy) + dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1))
    ts = [t for p in pts
          if (int(np.floor(p.lon * kx / buffer_m)), int(np.floor(p.lat * ky / buffer_m))) in cells
          and (t := _sec(p.time)) is not None]
    return float(np.median(ts)) if ts else None


def driven_links(net: KsaNetwork, candidate_idx, gps_files: list[str],
                 buffer_m: float = DRIVEN_BUFFER_M, min_cover: float = DRIVEN_MIN_COVER,
                 oneway: np.ndarray | None = None) -> set[int]:
    cand = np.asarray(candidate_idx, dtype=np.int64)
    if not len(cand):
        return set()
    lon, lat, course = read_gps(gps_files)
    cover = link_cover(net, cand, lon, lat, buffer_m, course, oneway)
    # 조각 길이 합의 부동소수점 오차로 정확히 50 %가 49.999…%가 되지 않게
    return {int(i) for i in cand[cover >= min_cover - 1e-9]}

