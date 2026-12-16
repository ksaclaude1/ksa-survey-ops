"""
Shared ESRI Shapefile read/write helpers, ported line-for-line from the
original shp-lib.js so every byte written matches the Node.js tool's output
(field widths, header layout, UTF-8-safe fixed-width padding, etc).
"""
from __future__ import annotations

import codecs
import struct
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP

WGS84_WKT = (
    'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,'
    '298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]'
)


# ---------- DBF ----------

@dataclass
class DbfField:
    name: str
    type: str  # 'C' or 'N'/'F'
    length: int
    decimals: int = 0


def dbf_encoding(dbf_path: str) -> str:
    """옆에 있는 .cpg가 알려주는 인코딩. 없으면 UTF-8.

    이게 없으면 한글 속성이 깨진다 — 국내 GIS가 내보내는 shp은 .cpg에 '949'
    (cp949)라고 적어두는 경우가 많은데, 예전에는 무조건 utf8로 디코딩해서
    도로명 같은 문자 필드가 전부 U+FFFD로 바뀐 채 출력까지 그대로 실려 나갔다.
    이 도구가 쓰는 mapdata\\LINK.cpg도 '949'다."""
    cpg_path = dbf_path[:-4] + '.cpg' if dbf_path.lower().endswith('.dbf') else dbf_path + '.cpg'
    try:
        with open(cpg_path, 'r', encoding='ascii', errors='ignore') as fh:
            raw = fh.read().strip()
    except OSError:
        return 'utf-8'
    if not raw:
        return 'utf-8'
    name = raw.replace('-', '').replace('_', '').upper()
    if name.isdigit():
        # 코드페이지 번호 표기: 65001은 UTF-8, 나머지는 cp<번호>
        name = 'utf-8' if name == '65001' else 'cp' + name
    else:
        name = raw
    try:
        codecs.lookup(name)
    except LookupError:
        return 'utf-8'
    return name


def read_dbf(dbf_path: str) -> tuple[list[DbfField], list[dict]]:
    encoding = dbf_encoding(dbf_path)
    with open(dbf_path, 'rb') as fh:
        buf = fh.read()

    record_count = struct.unpack_from('<I', buf, 4)[0]
    header_len = struct.unpack_from('<H', buf, 8)[0]

    fields: list[DbfField] = []
    off = 32
    while off + 32 <= header_len - 1:
        # 필드명도 값과 같은 인코딩으로 읽는다 — 한글 필드명(예: 현장사진제)이 깨지지 않게
        name = buf[off:off + 11].split(b'\0', 1)[0].decode(encoding, errors='replace').strip()
        if not name:
            break
        ftype = chr(buf[off + 11])
        length = buf[off + 16]
        decimals = buf[off + 17]
        fields.append(DbfField(name, ftype, length, decimals))
        off += 32

    records: list[dict] = []
    cursor = header_len
    for _ in range(record_count):
        if cursor >= len(buf):
            break
        deleted = buf[cursor] == 0x2A
        cursor += 1
        rec: dict = {}
        for f in fields:
            raw = buf[cursor:cursor + f.length].decode(encoding, errors='replace')
            cursor += f.length
            if f.type in ('N', 'F'):
                stripped = raw.strip()
                try:
                    n = float(stripped) if stripped else 0.0
                except ValueError:
                    n = 0.0
                rec[f.name] = n
            else:
                rec[f.name] = raw.rstrip()
        if not deleted:
            records.append(rec)
    return fields, records


def js_to_fixed(n: float, decimals: int) -> str:
    """Matches JS Number.prototype.toFixed(): on an exact tie (rare, only
    possible when the double's value lands exactly on a .5-at-that-decimal
    boundary, e.g. 21.125 at 2 decimals), JS always rounds the magnitude
    away from zero — Python's plain f'{n:.2f}' instead rounds ties to even
    (banker's rounding) and can land on the neighboring digit. Building the
    Decimal directly from the float preserves its exact binary value, so
    ROUND_HALF_UP reproduces JS's tie-breaking exactly (and both agree on
    every non-tie value, which is the overwhelming majority)."""
    if decimals <= 0:
        quant = Decimal('1')
    else:
        quant = Decimal('1').scaleb(-decimals)
    return str(Decimal(n).quantize(quant, rounding=ROUND_HALF_UP))


def _dbf_number_str(field_: DbfField, value) -> str:
    try:
        n = 0.0 if value is None or value == '' else float(value)
    except (TypeError, ValueError):
        n = 0.0
    if n != n or n in (float('inf'), float('-inf')):  # NaN/Inf
        n = 0.0
    s = js_to_fixed(n, field_.decimals)
    if len(s) > field_.length:
        return '*' * field_.length
    return s.rjust(field_.length, ' ')


def _write_c_field(buf: bytearray, off: int, length: int, value) -> None:
    """Byte-safe fixed-width UTF-8 write: never splits a multi-byte char."""
    raw = '' if value is None else str(value)
    for i in range(length):
        buf[off + i] = 0x20
    encoded = raw.encode('utf8')
    if len(encoded) <= length:
        buf[off:off + len(encoded)] = encoded
        return
    # truncate to at most `length` bytes without cutting a multi-byte char
    truncated = encoded[:length]
    while truncated:
        try:
            truncated.decode('utf8')
            break
        except UnicodeDecodeError:
            truncated = truncated[:-1]
    buf[off:off + len(truncated)] = truncated


def write_dbf(dbf_path: str, fields: list[DbfField], records: list[dict]) -> None:
    header_len = 32 + len(fields) * 32 + 1
    record_len = 1 + sum(f.length for f in fields)
    now = datetime.now()

    header = bytearray(32)
    header[0] = 0x03
    header[1] = max(0, now.year - 1900) & 0xFF
    header[2] = now.month
    header[3] = now.day
    struct.pack_into('<I', header, 4, len(records))
    struct.pack_into('<H', header, 8, header_len)
    struct.pack_into('<H', header, 10, record_len)

    field_descs = bytearray(len(fields) * 32)
    for idx, f in enumerate(fields):
        off = idx * 32
        name_bytes = f.name[:10].encode('latin1')
        field_descs[off:off + len(name_bytes)] = name_bytes
        field_descs[off + 11] = ord(f.type[0])
        field_descs[off + 16] = f.length
        field_descs[off + 17] = f.decimals or 0

    terminator = b'\x0d'
    record_bufs: list[bytes] = []
    for rec in records:
        buf = bytearray(record_len)
        buf[0] = ord(' ')
        off = 1
        for f in fields:
            if f.type == 'C':
                _write_c_field(buf, off, f.length, rec.get(f.name))
            else:
                s = _dbf_number_str(f, rec.get(f.name))
                encoded = s.encode('ascii')
                buf[off:off + len(encoded)] = encoded
            off += f.length
        record_bufs.append(bytes(buf))

    eof = b'\x1a'
    with open(dbf_path, 'wb') as fh:
        fh.write(bytes(header))
        fh.write(bytes(field_descs))
        fh.write(terminator)
        for rb in record_bufs:
            fh.write(rb)
        fh.write(eof)


def write_prj(prj_path: str, wkt: str | None = None) -> None:
    with open(prj_path, 'w', encoding='ascii') as fh:
        fh.write(wkt or WGS84_WKT)


def write_cpg(cpg_path: str) -> None:
    with open(cpg_path, 'w', encoding='ascii') as fh:
        fh.write('UTF-8')


# ---------- SHP read (Point=1, PolyLine=3, Polygon=5) ----------

@dataclass
class Pt:
    x: float
    y: float


@dataclass
class ShpFeature:
    empty: bool = False
    x: float = 0.0
    y: float = 0.0
    parts: list[list[Pt]] = field(default_factory=list)


def read_shp(shp_path: str) -> tuple[int, list[ShpFeature]]:
    with open(shp_path, 'rb') as fh:
        buf = fh.read()

    shape_type = struct.unpack_from('<i', buf, 32)[0]
    features: list[ShpFeature] = []
    cursor = 100
    n = len(buf)
    while cursor + 8 <= n:
        content_words = struct.unpack_from('>i', buf, cursor + 4)[0]
        content_bytes = content_words * 2
        content_start = cursor + 8
        rec_shape_type = struct.unpack_from('<i', buf, content_start)[0] if content_bytes >= 4 else 0

        if rec_shape_type == 0 or content_bytes < 4:
            features.append(ShpFeature(empty=True))
        elif rec_shape_type == 1:
            x = struct.unpack_from('<d', buf, content_start + 4)[0]
            y = struct.unpack_from('<d', buf, content_start + 12)[0]
            features.append(ShpFeature(x=x, y=y))
        # Z(13/15)·M(23/25) 형은 XY 배치가 같고 Z/M 배열이 뒤에 붙을 뿐이라 XY 만 읽는다.
        elif rec_shape_type in (3, 5, 13, 15, 23, 25):
            num_parts = struct.unpack_from('<i', buf, content_start + 36)[0]
            num_points = struct.unpack_from('<i', buf, content_start + 40)[0]
            parts_start = content_start + 44
            part_idx = [
                struct.unpack_from('<i', buf, parts_start + i * 4)[0]
                for i in range(num_parts)
            ]
            pts_start = parts_start + num_parts * 4
            all_pts: list[Pt] = []
            for i in range(num_points):
                px = struct.unpack_from('<d', buf, pts_start + i * 16)[0]
                py = struct.unpack_from('<d', buf, pts_start + i * 16 + 8)[0]
                all_pts.append(Pt(px, py))
            parts: list[list[Pt]] = []
            for i, start in enumerate(part_idx):
                end = part_idx[i + 1] if i + 1 < len(part_idx) else num_points
                parts.append(all_pts[start:end])
            features.append(ShpFeature(parts=parts))
        else:
            features.append(ShpFeature(empty=True))

        cursor = content_start + content_bytes
    return shape_type, features


# ---------- SHP write: PolyLine (3) / Polygon (5) — shared multipart layout ----------

def _record_content_words(parts: list[list[Pt]]) -> int:
    num_points = sum(len(r) for r in parts)
    num_parts = len(parts)
    content_bytes = 4 + 32 + 4 + 4 + 4 * num_parts + 16 * num_points
    return content_bytes // 2


def write_multipart_shp_shx(shp_path: str, shx_path: str, shape_type: int, features: list[ShpFeature]) -> None:
    per_record_words = [_record_content_words(f.parts) for f in features]
    total_record_words = sum(4 + w for w in per_record_words)
    shp_len_words = 50 + total_record_words
    shx_len_words = 50 + len(features) * 4

    xmin = ymin = float('inf')
    xmax = ymax = float('-inf')
    for f in features:
        for r in f.parts:
            for p in r:
                if p.x < xmin: xmin = p.x
                if p.x > xmax: xmax = p.x
                if p.y < ymin: ymin = p.y
                if p.y > ymax: ymax = p.y
    if not features:
        xmin = ymin = xmax = ymax = 0.0

    shp_buf = bytearray(shp_len_words * 2)
    shx_buf = bytearray(shx_len_words * 2)

    def write_header(buf: bytearray, file_len_words: int) -> None:
        struct.pack_into('>i', buf, 0, 9994)
        struct.pack_into('>i', buf, 24, file_len_words)
        struct.pack_into('<i', buf, 28, 1000)
        struct.pack_into('<i', buf, 32, shape_type)
        struct.pack_into('<d', buf, 36, xmin)
        struct.pack_into('<d', buf, 44, ymin)
        struct.pack_into('<d', buf, 52, xmax)
        struct.pack_into('<d', buf, 60, ymax)

    write_header(shp_buf, shp_len_words)
    write_header(shx_buf, shx_len_words)

    shp_offset_words = 50
    shp_cursor = 100
    shx_cursor = 100

    for idx, f in enumerate(features):
        parts = f.parts
        content_words = per_record_words[idx]
        num_parts = len(parts)
        num_points = sum(len(r) for r in parts)

        rxmin = rymin = float('inf')
        rxmax = rymax = float('-inf')
        for r in parts:
            for p in r:
                if p.x < rxmin: rxmin = p.x
                if p.x > rxmax: rxmax = p.x
                if p.y < rymin: rymin = p.y
                if p.y > rymax: rymax = p.y

        struct.pack_into('>i', shp_buf, shp_cursor, idx + 1)
        struct.pack_into('>i', shp_buf, shp_cursor + 4, content_words)
        c = shp_cursor + 8
        struct.pack_into('<i', shp_buf, c, shape_type); c += 4
        struct.pack_into('<d', shp_buf, c, rxmin); c += 8
        struct.pack_into('<d', shp_buf, c, rymin); c += 8
        struct.pack_into('<d', shp_buf, c, rxmax); c += 8
        struct.pack_into('<d', shp_buf, c, rymax); c += 8
        struct.pack_into('<i', shp_buf, c, num_parts); c += 4
        struct.pack_into('<i', shp_buf, c, num_points); c += 4

        part_start = 0
        for r in parts:
            struct.pack_into('<i', shp_buf, c, part_start); c += 4
            part_start += len(r)
        for r in parts:
            for p in r:
                struct.pack_into('<d', shp_buf, c, p.x); c += 8
                struct.pack_into('<d', shp_buf, c, p.y); c += 8

        struct.pack_into('>i', shx_buf, shx_cursor, shp_offset_words)
        struct.pack_into('>i', shx_buf, shx_cursor + 4, content_words)

        shp_cursor += 8 + content_words * 2
        shx_cursor += 8
        shp_offset_words += 4 + content_words

    with open(shp_path, 'wb') as fh:
        fh.write(bytes(shp_buf))
    with open(shx_path, 'wb') as fh:
        fh.write(bytes(shx_buf))


# ---------- geometry ----------

def point_in_ring(x: float, y: float, ring: list[Pt]) -> bool:
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i].x, ring[i].y
        xj, yj = ring[j].x, ring[j].y
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi) + xi):
            inside = not inside
        j = i
    return inside
