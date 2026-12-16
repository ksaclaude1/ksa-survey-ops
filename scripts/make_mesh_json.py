"""168차: 3x3 메쉬 SHP → web/data/mesh3x3.json (지도 [보고서] 메인도로 탭 바탕).

    python scripts/make_mesh_json.py "<...>/grid_3x3_mesh_연장추가_260820_"   (확장자 없이)

칸마다 [mesh 번호, lon1, lat1, … lon4, lat4](닫는 점 뺀 네 꼭짓점, 소수 6자리). 도시 구분 없이 다 넣고
지도가 그 도시 바운더리 범위 안 칸만 그린다(local 이름이 도시 이름과 달라서 — 리야드 1차·2차 등).
"""
import json
import struct
import sys
from pathlib import Path


def cells(base: str):
    dbf = open(base + '.dbf', 'rb').read()
    n, hlen, rlen = struct.unpack('<IHH', dbf[4:12])
    fields = []
    for i in range(32, hlen - 1, 32):
        fields.append((dbf[i:i + 11].split(b'\0')[0].decode('cp949', 'replace'), dbf[i + 16]))
    mesh = []
    for r in range(n):
        off = hlen + r * rlen + 1
        row = {}
        for name, ln in fields:
            row[name] = dbf[off:off + ln].decode('utf-8', 'replace').strip()
            off += ln
        mesh.append(int(row['mesh']) if row.get('mesh', '').isdigit() else None)
    shp = open(base + '.shp', 'rb').read()
    pos, k, out, seen = 100, 0, [], set()
    while pos < len(shp):
        clen = struct.unpack('>i', shp[pos + 4:pos + 8])[0] * 2
        st = struct.unpack('<i', shp[pos + 8:pos + 12])[0]
        if st == 5:
            nparts, npts = struct.unpack('<ii', shp[pos + 44:pos + 52])
            p0 = pos + 52 + 4 * nparts
            pts = [struct.unpack('<dd', shp[p0 + 16 * j:p0 + 16 * j + 16]) for j in range(npts)]
            if len(pts) > 1 and pts[0] == pts[-1]:
                pts = pts[:-1]
            key = mesh[k] if mesh[k] is not None else tuple(pts)
            if key not in seen:  # 같은 칸이 두 지역(Riyadh·Riyadh_1st)에 겹치면 한 번만
                seen.add(key)
                out.append([mesh[k] or 0] + [round(v, 6) for xy in pts for v in xy])
        pos += 8 + clen
        k += 1
    return out


if __name__ == '__main__':
    data = cells(sys.argv[1])
    dst = Path(__file__).resolve().parents[1] / 'web' / 'data' / 'mesh3x3.json'
    dst.parent.mkdir(exist_ok=True)
    dst.write_text(json.dumps(data, separators=(',', ':')), encoding='utf-8')
    print(len(data), 'cells →', dst, dst.stat().st_size, 'bytes')
