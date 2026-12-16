"""web/js/lib 테스트용 작은 가짜 SHP·DBF·txt·_link.dat을 만들고, 엔진 코드로 계산한 expected.json을 쓴다.

실데이터 폴더는 읽지도 쓰지도 않는다. 출력은 web/js/lib/fixtures/ (커밋 대상).
expected.json은 JS와 다른 구현(엔진 + 여기의 Python 매칭 규칙)에서 나온 값이라 JS 결과를 대조할 수 있다.
    python scripts/make_web_fixtures.py
"""
from __future__ import annotations

import json
import re
import math
import os
import shutil
import struct
import sys
from types import SimpleNamespace

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, REPO)

import numpy as np  # noqa: E402

from engine.boundary import load_boundaries  # noqa: E402
from engine.ksa_core.shp_lib import (DbfField, Pt, ShpFeature, point_in_ring, read_dbf, read_shp,  # noqa: E402
                                     write_cpg, write_dbf, write_multipart_shp_shx)
from engine.rst import link_lengths_m  # noqa: E402

OUT = os.path.join(REPO, 'web', 'js', 'lib', 'fixtures')

# 바운더리 A: 정사각형 하나. B: 떨어진 ring 두 개(여러 ring 폴리곤).
RING_A = [(39.00, 21.00), (39.00, 21.10), (39.10, 21.10), (39.10, 21.00), (39.00, 21.00)]
RING_B1 = [(39.20, 21.00), (39.20, 21.05), (39.25, 21.05), (39.25, 21.00), (39.20, 21.00)]
RING_B2 = [(39.30, 21.00), (39.30, 21.05), (39.35, 21.05), (39.35, 21.00), (39.30, 21.00)]

# 링크 모양은 LINK_LEN과 같은 길이로(47차 리뷰 I5 — 모양 길이와 LINK_LEN이 max(5 m, 5 %)보다 다르면 끝점 규칙, 1 %를 넘으면 멈춤).
_R = math.pi / 180 * 6378137  # 모양 점 만들기용(경도·위도 m 환산) — 56차부터 길이 판정은 _geo(haversine)


def _walk(x, y, *legs):
    """(x, y)에서 다리(동쪽 m, 북쪽 m)를 차례로 — 경도는 처음 점 위도의 cos로(linkmatch.js 모양 길이와 같은 식)."""
    k = math.cos(y * math.pi / 180)
    pts = [(x, y)]
    for e, n in legs:
        x, y = x + e / (_R * k), y + n / _R
        pts.append((x, y))
    return pts


_D = 1 / math.sqrt(2)
# 링크 10개: (점들, ROAD_K, LINK_K, LINK_LEN). .5 경계 값은 넣지 않는다(Python round·JS Math.round 차이 회피).
LINKS = [
    (_walk(39.01, 21.01, (60, 0), (0, 63.4)), 3, 1, 123.4),                   # 0 A 안(점 3개), ROAD_K 3 → 골목 아님(47차)
    (_walk(39.03, 21.03, (56.7821 * _D, 56.7821 * _D)), 7, 2, 56.7821),       # 1 A 안 → 매칭 (Jeddah 두 칸이 겹친 곳)
    (_walk(39.10 - 499.745 / (_R * math.cos(21.05 * math.pi / 180)), 21.05, (999.49, 0)), 5, 1, 999.49),  # 2 A 경계에 반반 → 빠짐(메시 Jeddah 칸엔 다 듦)
    (_walk(39.02, 21.06, (12.6, 0)), 2, 1, 12.6),                             # 3 ROAD_K 2 → 빠짐
    (_walk(39.06, 21.02, (300.0001 * _D, 300.0001 * _D)), 8, 1, 300.0001),    # 4 A 안, ROAD_K 8 → 매칭(골목 4~9)
    (_walk(39.08, 21.08, (45.45, 0)), 4, 4, 45.45),                           # 5 LINK_K 4 → 51차부터 셈
    (_walk(39.01, 21.08, (78.9, 0)), 4, 5, 78.9),                             # 6 LINK_K 5 → 51차부터 셈
    (_walk(39.21, 21.01, (1500.2 * _D, 1500.2 * _D)), 6, 1, 1500.2),          # 7 B ring1 안 → 매칭
    (_walk(39.305, 21.005, (4000, 0), (0, 4000.7)), 3, 3, 8000.7),            # 8 B ring2 안(점 3개), ROAD_K 3 → 골목 아님
    (_walk(39.27, 21.02, (0.3, 0)), 5, 1, 0.3),                               # 9 B ring 사이(밖) → 빠짐
]
DELETED_ROW = 3  # link_deleted.dbf 에서 삭제 표시(*)하는 행

BOUNDARIES = [  # (SRC_FILE, Worker, SUM_LEN km, rings)
    ('ZD_001', '배준호', 45.9, [RING_A]),
    ('ZD_002', '김철수', 3.25, [RING_B1, RING_B2]),
]

# 3x3 메시 칸: 두 Jeddah 칸이 겹친다(겹친 곳의 링크는 한 번만). Riyadh 칸은 B ring2 쪽.
MESH = [
    ('Jeddah', [(39.00, 21.00), (39.00, 21.10), (39.07, 21.10), (39.07, 21.00), (39.00, 21.00)]),
    ('Jeddah', [(39.02, 21.00), (39.02, 21.10), (39.12, 21.10), (39.12, 21.00), (39.02, 21.00)]),
    ('Riyadh', [(39.28, 20.98), (39.28, 21.08), (39.38, 21.08), (39.38, 20.98), (39.28, 20.98)]),
]

# 메인도로 칸: 맞닿은 3x3 메시 칸 3개. 실제 메시처럼 id(C, "(x, y, lv)")·mesh(N) + 연장 숫자 열(SUM_LEN — id가 아님).
# Other 칸은 id가 비어 mesh 숫자로 대신한다. Jeddah 2칸 + Other 1칸.
def _cell(x0):
    return [(x0, 22.0), (x0, 22.1), (x0 + 0.1, 22.1), (x0 + 0.1, 22.0), (x0, 22.0)]


MAIN_MESH = [  # (local, id, mesh, ring)
    ('Jeddah', '(9978, 7170, 14)', 997807170, _cell(40.0)),
    ('Jeddah', '(9979, 7170, 14)', 997907170, _cell(40.1)),
    ('Other', '', 998007170, _cell(40.2)),
]
MAIN_ROAD_K = (1, 2, 3)
# 메인 링크: (점들, ROAD_K, LINK_K, LINK_LEN) — 모양 길이 = LINK_LEN
def _east_across(x_edge, y, length):
    """x_edge(칸 경계)를 가운데로 동쪽 length m."""
    return _walk(x_edge - length / 2 / (_R * math.cos(y * math.pi / 180)), y, (length, 0))


MAIN_LINKS = [
    (_walk(40.01, 22.01, (100.2 * _D, 100.2 * _D)), 1, 1, 100.2),  # 0 칸0 메인
    (_walk(40.02, 22.02, (0, 50.4)), 3, 2, 50.4),                  # 1 칸0 메인
    (_walk(40.04, 22.04, (70 * _D, 70 * _D)), 5, 1, 70.0),         # 2 칸0 골목 등급
    (_east_across(40.1, 22.05, 30.6), 2, 1, 30.6),                 # 3 칸0→칸1 경계 넘음 → crossing
    (_walk(40.11, 22.01, (44, 0)), 1, 4, 44.0),                    # 4 LINK_K 4 → 51차부터 셈
    (_walk(40.13, 22.03, (200 * _D, 200 * _D)), 3, 1, 200.0),      # 5 칸1 메인
    (_walk(40.21, 22.01, (400 * _D, 400 * _D)), 1, 1, 400.0),      # 6 Other 칸 (안 고름)
    (_east_across(40.2, 22.05, 25.0), 1, 1, 25.0),                 # 7 칸1→Other — 고른 구역 밖으로 나감
]

TXTS = {
    'ZD_001': ('# KSA Explorer drive area v2\n[Polygon]\n21.00000 39.00000\n21.10000 39.00000\n'
               '21.10000 39.10000\n21.00000 39.00000\n[SelectedLinkOffsets]\n'
               '0 21.01000 39.01000\n1 21.03000 39.03000\n0 21.01000 39.01000\n3\n'),
    'ZD_002': ('# KSA Explorer drive area v2\r\n[Polygon]\r\n21.00000 39.20000\r\n21.05000 39.25000\r\n'
               '21.00000 39.35000\r\n[SelectedLinkOffsets]\r\n7 21.01000 39.21000\r\n8 21.01000 39.31000\r\n'),
}


def _pts(coords):
    return [Pt(x, y) for x, y in coords]


def _round_half_up(x: float) -> int:
    return int(math.floor(x + 0.5))


def write_fixtures(out: str = OUT) -> None:
    os.makedirs(out, exist_ok=True)
    # 링크 SHP/DBF
    link_fields = [DbfField('MESH', 'C', 10), DbfField('ROAD_K', 'N', 5), DbfField('LINK_K', 'N', 5),
                   DbfField('LINK_LEN', 'N', 10, 4)]
    link_recs = [{'MESH': '996707', 'ROAD_K': rk, 'LINK_K': lk, 'LINK_LEN': ln} for _, rk, lk, ln in LINKS]
    write_multipart_shp_shx(os.path.join(out, 'link.shp'), os.path.join(out, 'link.shx'), 3,
                            [ShpFeature(parts=[_pts(c)]) for c, _, _, _ in LINKS])
    write_dbf(os.path.join(out, 'link.dbf'), link_fields, link_recs)
    write_cpg(os.path.join(out, 'link.cpg'))
    # 같은 DBF에서 한 행만 삭제 표시
    with open(os.path.join(out, 'link.dbf'), 'rb') as fh:
        buf = bytearray(fh.read())
    header_len, rec_len = struct.unpack_from('<HH', buf, 8)
    buf[header_len + DELETED_ROW * rec_len] = 0x2A
    with open(os.path.join(out, 'link_deleted.dbf'), 'wb') as fh:
        fh.write(bytes(buf))
    # LINK_LEN 없는 DBF
    write_dbf(os.path.join(out, 'nolen.dbf'), link_fields[:3], link_recs)
    # 가짜 _link.dat: 28B 레코드, A 워드(바이트 12) 상위 비트 16~28 = 반올림 길이(m)
    rows = np.zeros((len(LINKS), 7), dtype='<u4')
    for i, (_, _, _, ln) in enumerate(LINKS):
        rows[i, 0] = i
        rows[i, 3] = (_round_half_up(ln) << 16) | 0xABCD  # 하위 16비트엔 아무 값 — 식이 걸러내야 함
    rows.tofile(os.path.join(out, '_link.dat'))

    # 바운더리 SHP/DBF (.cpg UTF-8)
    bnd_fields = [DbfField('Worker', 'C', 10), DbfField('SUM_LEN', 'N', 8, 3), DbfField('SRC_FILE', 'C', 10)]
    write_multipart_shp_shx(os.path.join(out, 'bnd.shp'), os.path.join(out, 'bnd.shx'), 5,
                            [ShpFeature(parts=[_pts(r) for r in rings]) for *_, rings in BOUNDARIES])
    write_dbf(os.path.join(out, 'bnd.dbf'), bnd_fields,
              [{'Worker': w, 'SUM_LEN': s, 'SRC_FILE': sid} for sid, w, s, _ in BOUNDARIES])
    write_cpg(os.path.join(out, 'bnd.cpg'))

    # 가운데 도형이 빈 바운더리 SHP (엔진은 건너뜀 — JS는 skipped로 알려야 함)
    write_multipart_shp_shx(os.path.join(out, 'bnd_empty.shp'), os.path.join(out, 'bnd_empty.shx'), 5,
                            [ShpFeature(parts=[_pts(RING_A)]), ShpFeature(parts=[]), ShpFeature(parts=[_pts(RING_B1)])])
    write_dbf(os.path.join(out, 'bnd_empty.dbf'), bnd_fields,
              [{'Worker': '', 'SUM_LEN': 1, 'SRC_FILE': sid} for sid in ('ZD_010', 'ZD_011', 'ZD_012')])
    write_cpg(os.path.join(out, 'bnd_empty.cpg'))

    # 메시
    write_multipart_shp_shx(os.path.join(out, 'mesh.shp'), os.path.join(out, 'mesh.shx'), 5,
                            [ShpFeature(parts=[_pts(r)]) for _, r in MESH])
    write_dbf(os.path.join(out, 'mesh.dbf'), [DbfField('local', 'C', 20)], [{'local': loc} for loc, _ in MESH])
    write_cpg(os.path.join(out, 'mesh.cpg'))

    # 메인도로용 메시·링크
    write_multipart_shp_shx(os.path.join(out, 'mainmesh.shp'), os.path.join(out, 'mainmesh.shx'), 5,
                            [ShpFeature(parts=[_pts(r)]) for *_, r in MAIN_MESH])
    write_dbf(os.path.join(out, 'mainmesh.dbf'),
              [DbfField('id', 'C', 24), DbfField('mesh', 'N', 12), DbfField('SUM_LEN', 'N', 10, 3), DbfField('local', 'C', 20)],
              [{'id': mid, 'mesh': m, 'SUM_LEN': 12.5, 'local': loc} for loc, mid, m, _ in MAIN_MESH])
    write_cpg(os.path.join(out, 'mainmesh.cpg'))
    write_multipart_shp_shx(os.path.join(out, 'mainlink.shp'), os.path.join(out, 'mainlink.shx'), 3,
                            [ShpFeature(parts=[_pts(c)]) for c, _, _, _ in MAIN_LINKS])
    write_dbf(os.path.join(out, 'mainlink.dbf'), link_fields,
              [{'MESH': '997817', 'ROAD_K': rk, 'LINK_K': lk, 'LINK_LEN': ln} for _, rk, lk, ln in MAIN_LINKS])
    write_cpg(os.path.join(out, 'mainlink.cpg'))

    for sid, text in TXTS.items():
        with open(os.path.join(out, sid + '.txt'), 'w', encoding='utf-8', newline='') as fh:
            fh.write(text)


# ---------- 기대값 (엔진 + 독립 Python 구현) ----------

def _txt_offsets(text: str) -> list[int]:
    out, sec = [], None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith('['):
            sec = line
        elif line and sec == '[SelectedLinkOffsets]':
            o = int(line.split()[0])
            if o not in out:
                out.append(o)
    return out


def _in_any(p: Pt, rings) -> bool:
    return any(point_in_ring(p.x, p.y, r) for r in rings)


def _in_poly(x: float, y: float, rings) -> bool:
    """폴리곤 하나: ring 전부에 짝홀(안쪽 ring = 구멍)."""
    return sum(point_in_ring(x, y, r) for r in rings) % 2 == 1


def _geo(x1, y1, x2, y2) -> float:
    """56차: 선분 길이(m) — WGS84 평균 반지름 haversine(linkmatch.js geoLen·엔진 geo_len과 같은 식, 독립 구현)."""
    r = math.pi / 180
    a = math.sin((y2 - y1) * r / 2) ** 2 + math.cos(y1 * r) * math.cos(y2 * r) * math.sin((x2 - x1) * r / 2) ** 2
    return 2 * 6371008.8 * math.asin(math.sqrt(min(1.0, a)))


def _alley_in(pts, polys, length_m) -> bool:
    """골목 규칙(47차) — 독립 구현(엔진·JS와 대조용, 작은 fixture라 전부 훑기): 폴리곤 합집합(폴리곤마다 짝홀) 안 길이 ≥ 2/3,
    모양 길이가 length_m과 max(5 m, 5 %)보다 다르면 처음·끝 점 둘 다 안."""
    inside = lambda x, y: any(_in_poly(x, y, rs) for rs in polys)  # noqa: E731
    total = ins = 0.0
    edges = [(r[j - 1], r[j]) for rs in polys for r in rs for j in range(len(r))]
    for (px, py), (qx, qy) in zip(pts, pts[1:]):
        dx, dy = qx - px, qy - py
        seg = _geo(px, py, qx, qy)  # 56차: m(EPSG:4326 haversine)
        total += seg
        ts = [0.0, 1.0]
        for a, b in edges:
            ex, ey = b.x - a.x, b.y - a.y
            den = dx * ey - dy * ex
            if den == 0:
                continue
            wx, wy = a.x - px, a.y - py
            t, u = (wx * ey - wy * ex) / den, (wx * dy - wy * dx) / den
            if 0 < t < 1 and 0 <= u <= 1:
                ts.append(t)
        ts.sort()
        for ta, tb in zip(ts, ts[1:]):
            h = (ta + tb) * 0.5
            if inside(px + dx * h, py + dy * h):
                ins += (tb - ta) * seg
    if abs(total - length_m) > max(5.0, 0.05 * length_m):
        return inside(*pts[0]) and inside(*pts[-1])
    if total == 0:
        return inside(*pts[0])
    return ins >= 2 / 3 * total - 1e-9 * total


def _match(polys, feats, recs, grades=range(4, 10), endpoints=False) -> tuple[float, list[int]]:
    """매칭 규칙: ROAD_K ∈ grades(기본 골목 4~9)(51차: LINK_K는 기준 아님) + 골목은 _alley_in(polys = 폴리곤 [ring 목록] 들의 합집합),
    endpoints=True(메인)는 처음·끝 점 둘 다 아무 ring 안 → round(LINK_LEN) 합."""
    idx = []
    for i, (f, r) in enumerate(zip(feats, recs)):
        if f.empty or not f.parts or r['ROAD_K'] not in grades:
            continue
        pts = [(p.x, p.y) for part in f.parts for p in part]
        if endpoints:
            rings = [ring for rs in polys for ring in rs]
            if _in_any(f.parts[0][0], rings) and _in_any(f.parts[-1][-1], rings):
                idx.append(i)
        elif _alley_in(pts, polys, _round_half_up(r['LINK_LEN'])):
            idx.append(i)
    return float(sum(_round_half_up(recs[i]['LINK_LEN']) for i in idx)), idx


def compute_expected(out: str = OUT) -> dict:
    links = np.fromfile(os.path.join(out, '_link.dat'), dtype='<u4').reshape(-1, 7)
    lengths = link_lengths_m(SimpleNamespace(links=links))
    _, link_feats = read_shp(os.path.join(out, 'link.shp'))
    _, link_recs = read_dbf(os.path.join(out, 'link.dbf'))

    boundaries = load_boundaries(os.path.join(out, 'bnd.shp'))
    polygons = [{'id': b.src_file, 'rings': [[[p.x, p.y] for p in r] for r in b.rings]} for b in boundaries]
    polygons_empty = [{'id': b.src_file, 'rings': [[[p.x, p.y] for p in r] for r in b.rings]}
                      for b in load_boundaries(os.path.join(out, 'bnd_empty.shp'))]

    txt = {}
    for sid in TXTS:
        with open(os.path.join(out, sid + '.txt'), encoding='utf-8') as fh:
            offs = _txt_offsets(fh.read())
        txt[sid] = {'offsets': offs, 'length_m': float(sum(lengths[o] for o in offs))}

    match = {}
    for b in boundaries:
        length, idx = _match([b.rings], link_feats, link_recs)
        match[b.src_file] = {'length_m': length, 'count': len(idx), 'links': idx}

    _, mesh_feats = read_shp(os.path.join(out, 'mesh.shp'))
    _, mesh_recs = read_dbf(os.path.join(out, 'mesh.dbf'))
    mesh = {}
    for loc in sorted({r['local'] for r in mesh_recs}):
        cells = [f.parts for f, r in zip(mesh_feats, mesh_recs) if r['local'] == loc]
        length, idx = _match(cells, link_feats, link_recs)
        mesh[loc] = {'length_m': length, 'cells': sum(r['local'] == loc for r in mesh_recs), 'links': idx}

    # 메인도로 칸: 고른 local = Jeddah, 칸마다 메인 등급 매칭 + 구역 합집합에서 어느 칸에도 안 든 링크
    _, ml_feats = read_shp(os.path.join(out, 'mainlink.shp'))
    _, ml_recs = read_dbf(os.path.join(out, 'mainlink.dbf'))
    _, mm_feats = read_shp(os.path.join(out, 'mainmesh.shp'))
    _, mm_recs = read_dbf(os.path.join(out, 'mainmesh.dbf'))
    chosen = [(f, r) for f, r in zip(mm_feats, mm_recs) if r['local'] == 'Jeddah']
    units, in_cell = [], set()
    for f, r in chosen:
        length, idx = _match([f.parts], ml_feats, ml_recs, MAIN_ROAD_K, endpoints=True)
        in_cell.update(idx)
        units.append({'bid': 'M-' + '-'.join(re.findall(r'-?\d+', r['id'])), 'length_m': length, 'link_count': len(idx)})
    _, union_idx = _match([f.parts for f, _ in chosen], ml_feats, ml_recs, MAIN_ROAD_K, endpoints=True)
    crossing = float(sum(_round_half_up(ml_recs[i]['LINK_LEN']) for i in union_idx if i not in in_cell))
    main = {'locals': ['Jeddah'], 'main_road_k': list(MAIN_ROAD_K), 'units': units, 'crossing_m': crossing}

    return {'main': main, 'link_lengths_m': [float(x) for x in lengths], 'polygons': polygons,
            'polygons_empty': polygons_empty, 'txt': txt,
            'match': match, 'mesh': mesh}


def main() -> None:
    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    write_fixtures(OUT)
    with open(os.path.join(OUT, 'expected.json'), 'w', encoding='utf-8', newline='\n') as fh:
        json.dump(compute_expected(OUT), fh, ensure_ascii=False, indent=1)
        fh.write('\n')
    print('fixtures written:', OUT)


if __name__ == '__main__':
    main()
