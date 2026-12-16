"""KSA 폴더(_link.dat·_vertex.dat·LINK.dbf) → 웹용 LINK.shp·shx·dbf·prj (engine/link_shp.py, 100차 기준).

    python scripts/ksa_link_shp.py <KSA 폴더> <내보낼 폴더>
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from engine.link_shp import build  # noqa: E402

if __name__ == '__main__':
    print(build(sys.argv[1], sys.argv[2]), 'links')
