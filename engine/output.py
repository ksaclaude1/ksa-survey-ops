"""링크 SHP 쓰기 (KSA _link.dat 모양 그대로)."""
from __future__ import annotations

from .ksa_core.ksa_links import KsaNetwork
from .ksa_core.shp_lib import DbfField, Pt, ShpFeature, write_cpg, write_dbf, write_multipart_shp_shx, write_prj

FIELDS = [DbfField('LINK_IDX', 'N', 10), DbfField('SRC_FILE', 'C', 30),
          DbfField('STATUS', 'N', 2), DbfField('LEN_M', 'N', 10, 1)]


def write_link_shp(path_no_ext: str, net: KsaNetwork, rows: list[tuple[int, str, int, float]]) -> None:
    """rows = (링크인덱스, SRC_FILE, 상태, 길이m)."""
    feats = [ShpFeature(parts=[[Pt(float(x), float(y)) for x, y in net.link_points(i)]]) for i, *_ in rows]
    write_multipart_shp_shx(path_no_ext + '.shp', path_no_ext + '.shx', 3, feats)
    write_dbf(path_no_ext + '.dbf', FIELDS,
              [{'LINK_IDX': i, 'SRC_FILE': src, 'STATUS': st, 'LEN_M': m} for i, src, st, m in rows])
    write_prj(path_no_ext + '.prj')
    write_cpg(path_no_ext + '.cpg')
