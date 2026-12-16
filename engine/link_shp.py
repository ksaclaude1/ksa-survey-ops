"""100차 기준: 웹이 쓰는 링크 SHP(지도·가져오기 매칭) = KSA 도로망에서 만든 것(도형 = _vertex.dat, 순서 = _link.dat, 속성 = KSA LINK.dbf).
레코드 번호 = 엔진 링크 번호 = 조사자 rst 번호. 러너(ci.compute.sync_web_links)가 Drive 웹 링크 SHP를 이것으로 맞추고, 손으로는
scripts/ksa_link_shp.py."""
from __future__ import annotations

import os
import shutil

from .attrs import load_link_len
from .compute_city import _link_geom
from .ksa_core.ksa_links import KsaNetwork
from .ksa_core.shp_lib import Pt, ShpFeature, write_multipart_shp_shx, write_prj

POLYLINE = 3
NAMES = ('LINK.shp', 'LINK.shx', 'LINK.dbf', 'LINK.prj')


def build(ksa_dir: str, out_dir: str) -> int:
    net = KsaNetwork(ksa_dir)
    n = len(net.links)
    load_link_len(os.path.join(ksa_dir, 'LINK.dbf'), n)  # 레코드 수가 _link.dat과 다르면 여기서 멈춘다
    g = _link_geom(net)
    feats = []
    for i in range(n):
        if not g['has'][i]:
            feats.append(ShpFeature(empty=True))
            continue
        v = net.verts[int(g['start'][i]):int(g['start'][i]) + int(g['cnt'][i])]
        feats.append(ShpFeature(parts=[[Pt(float(x), float(y)) for x, y in v]]))
    os.makedirs(out_dir, exist_ok=True)
    write_multipart_shp_shx(os.path.join(out_dir, 'LINK.shp'), os.path.join(out_dir, 'LINK.shx'), POLYLINE, feats)
    shutil.copyfile(os.path.join(ksa_dir, 'LINK.dbf'), os.path.join(out_dir, 'LINK.dbf'))
    write_prj(os.path.join(out_dir, 'LINK.prj'))
    return n
