"""테스트용 바운더리 SHP 만들기."""
import os

from engine.ksa_core.shp_lib import DbfField, Pt, ShpFeature, write_cpg, write_dbf, write_multipart_shp_shx


def square(x0: float, y0: float, x1: float, y1: float) -> list[Pt]:
    return [Pt(x0, y0), Pt(x0, y1), Pt(x1, y1), Pt(x1, y0), Pt(x0, y0)]


def write_boundary_shp(folder, items: list[tuple[str, list[Pt]]], field: str = 'SRC_FILE') -> str:
    base = os.path.join(str(folder), '바운더리')
    write_multipart_shp_shx(base + '.shp', base + '.shx', 5, [ShpFeature(parts=[ring]) for _, ring in items])
    write_dbf(base + '.dbf', [DbfField(field, 'C', 30)], [{field: name} for name, _ in items])
    write_cpg(base + '.cpg')
    return base + '.shp'


def make_two_boundaries(folder, field: str = 'SRC_FILE') -> str:
    return write_boundary_shp(folder, [('RY_02_000', square(46.0, 24.0, 46.1, 24.1)),
                                       ('RY_02_001', square(46.1, 24.0, 46.2, 24.1))], field)


# ---- 합성 KSA 도로망·GPSLog (Plan 4 T5) — 리야드 근처 평면 미터 좌표 → 경위도 ----
LON0, LAT0 = 46.6, 24.7


def m2deg(x_m: float, y_m: float) -> tuple[float, float]:
    from engine.ksa_core.geo_utils import m_per_deg
    kx, ky = m_per_deg(LAT0)
    return LON0 + x_m / kx, LAT0 + y_m / ky


def write_ksa_net(folder, lines_m: list[list[tuple[float, float]]], lengths: list[int], degrees: bool = False) -> str:
    """lines_m = 링크마다 미터 좌표 점 목록(degrees=True면 경위도 그대로). _link.dat(LINK_LEN·nPoint·vertexStart)·_vertex.dat·_linkBound.dat."""
    import numpy as np
    links = np.zeros((len(lines_m), 7), dtype='<u4')
    verts, bounds = [], []
    for i, (pts, ln) in enumerate(zip(lines_m, lengths)):
        deg = [tuple(p) for p in pts] if degrees else [m2deg(x, y) for x, y in pts]
        links[i, 0] = i
        links[i, 3] = (ln & 0x1FFF) << 16
        links[i, 5] = (len(deg) & 0xFF) << 4
        links[i, 6] = len(verts)
        verts += deg
        xs, ys = [p[0] for p in deg], [p[1] for p in deg]
        bounds.append((min(xs), min(ys), max(xs), max(ys)))
    os.makedirs(str(folder), exist_ok=True)
    links.tofile(os.path.join(str(folder), '_link.dat'))
    np.array(verts, dtype='<f8').tofile(os.path.join(str(folder), '_vertex.dat'))
    np.array(bounds, dtype='<f4').tofile(os.path.join(str(folder), '_linkBound.dat'))
    return str(folder)


def _nmea(v: float, deg_digits: int) -> str:
    d = int(v)
    return f'{d:0{deg_digits}d}{(v - d) * 60:010.7f}'


def write_gps(path, pts_m: list[tuple[float, float]], course: float | None = None, speed_kn: float = 10.0) -> str:
    """GGA 줄(fix 1) — course를 주면 같은 시각 RMC(속도·진행 방향)도. 점 = 미터 좌표."""
    lines = []
    for n, (x, y) in enumerate(pts_m):
        lon, lat = m2deg(x, y)
        t = f'{10 + n // 3600:02d}{n // 60 % 60:02d}{n % 60:02d}.00'
        if course is not None:
            lines.append(f'$GNRMC,{t},A,{_nmea(lat, 2)},N,{_nmea(lon, 3)},E,{speed_kn:.3f},'
                         f'{"" if speed_kn < 1 else f"{course:.2f}"},051126,,,A*00')
        lines.append(f'$GPGGA,{t},{_nmea(lat, 2)},N,{_nmea(lon, 3)},E,1,08,1.0,600.0,M,0.0,M,,*00')
    with open(str(path), 'w', encoding='ascii') as f:
        f.write('\n'.join(lines) + '\n')
    return str(path)
