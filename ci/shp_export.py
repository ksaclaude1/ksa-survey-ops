# -*- coding: utf-8 -*-
"""
FW_ETCINFO 추출 결과(JSON)를 포인트 shapefile 로 내보낸다.

외부 라이브러리를 쓰지 않는다. PyInstaller 빌드에 의존성을 더하지 않기 위해
shapefile 포맷(.shp/.shx/.dbf)을 직접 기록한다. 포인트 전용이라 단순하다.

속성 인코딩:
  UTF-8 로 쓰고 .cpg 에도 UTF-8 이라고 적는다. DBF 필드 길이는 글자 수가 아니라
  바이트 수이고 한글이 3바이트를 먹으므로, 필드 폭은 원본 글자 수의 3배로 잡는다
  (다만 'C' 필드는 254바이트가 포맷 한계라 그 이상은 늘릴 수 없다).

좌표 변환:
  merge_tool 이 transform=crs_inavi.index_to_wgs84, epsg=4326 으로 호출한다.
  DB 의 X/Y 는 미터가 아니라 "INAVI Index" 격자다. 발주처 BOUNDCRS 정의대로
  Bessel 1841 경위도를 거쳐 Molodensky-Badekas 로 WGS84 까지 되돌린다.
  변환 내용은 crs_inavi.py 참고. PROJ 9.8.1 에 같은 BOUNDCRS 를 먹여
  대조했고 편차 0 이다.

  transform=None 이면 원본 인덱스 좌표를 그대로 쓴다. 이때는 epsg 도 주지
  않는다. .prj 는 epsg 가 주어졌을 때만 만드는데, 좌표계를 모르는 상태에서
  .prj 를 써 두면 GIS 가 좌표를 엉뚱하게 해석하기 때문이다.
"""
import json
import os
import struct
import datetime

# dBASE 필드 정의: (필드명, 타입, 바이트 길이, 소수 자릿수, 원본 키)
#
# 길이는 글자 수가 아니라 "바이트" 수다. 속성을 UTF-8 로 쓰므로 한글 한 글자가
# 3바이트를 먹는다(CP949 는 2바이트였다). 그래서 원본 컬럼이 N 글자면 3N 바이트를
# 잡아야 안 잘린다.
#
# 다만 DBF 의 'C' 필드 길이는 한 바이트에 적히므로 254 가 포맷상 한계다. 원본이
# 254 글자인 ETCINFO/COMMENT 는 전부를 담을 수 없어(3 x 254 = 762B), 한글로만 채운
# 긴 값은 약 84 글자에서 잘린다. 실제 데이터의 최대치는 24 글자(73B)라 현재는
# 여유가 있고, 잘리는 경우에는 아래 _enc 가 경고를 남긴다.
DBF_MAX_C = 254

_TEXT_FIELDS = [
    ("ETCCODE",    "C",  30, 0, "ETCCODE"),      # 원본 5자
    ("ETCINFO",    "C", 254, 0, "ETCINFO"),      # 원본 254자 — 포맷 상한까지
    ("KEYWORD",    "C", 254, 0, "KEYWORD"),      # 걸린 키워드를 이어 붙인 값
    ("EDITCODE",   "C",   5, 0, "EDITCODE"),
    ("EDITDATE",   "C",  19, 0, "EDITDATE"),
    ("EDITUSER",   "C",  50, 0, "EDITUSER"),     # 원본 10자
    ("RUNTIME_ID", "C",  60, 0, "RUNTIME_ID"),   # GUID, ASCII 36자
]

# 출력 종류별 속성 구성. 좌표 소수 자릿수가 변환 여부에 따라 달라지므로 함수로 둔다.
#
# "keywords" 는 키워드에 걸린 행을 조사자가 확인하려고 보는 것이라 원본 속성을 다
# 달고 나간다. "etc_rest"/"danger_rest" 는 납품용이라 요청받은 속성만 남기고,
# X/Y 도 속성에서 뺀다 — 위치는 포인트 도형이 이미 들고 있고, 속성 목록에 X/Y 가
# 남아 있으면 "그 외 속성은 제거" 라는 요구와 어긋난다.


def _keyword_fields(coord_dec):
    return [
        ("OBJECTID", "N", 10, 0, "OBJECTID"),
        ("X", "N", 20, coord_dec, None),
        ("Y", "N", 20, coord_dec, None),
    ] + _TEXT_FIELDS


def _etc_rest_fields(coord_dec):
    return [
        ("OBJECTID", "N",  10, 0, "OBJECTID"),
        ("ETCINFO",  "C", 254, 0, "ETCINFO"),    # 원본 254자 — 포맷 상한까지
    ]


def _danger_rest_fields(coord_dec):
    # DB 스키마의 글자 수에 UTF-8 3배를 곱해 잡되, 254 를 넘지 않는다.
    #   LMT_VAL   원본 20자  -> 60B  (CP949 시절 20B 로 잡혀 있어 한글이 들어오면 잘렸다)
    #   BOTHSIDES 원본 1자, '0'/'1' 만 들어오므로 1B 로 충분
    #   COMMENT   원본 254자 -> 상한 254B
    #   DNG_TYP   표시명 여러 개가 쉼표로 붙을 수 있어 상한까지
    return [
        ("OBJECTID",  "N",  10, 0, "OBJECTID"),
        ("ANGLE",     "N",  10, 0, "ANGLE"),
        ("BOTHSIDES", "C",   1, 0, "BOTHSIDES"),
        ("LMT_VAL",   "C",  60, 0, "LMT_VAL"),
        ("COMMENT",   "C", 254, 0, "COMMENT"),
        ("DNG_TYP",   "C", 254, 0, "DNG_TYP"),
    ]


FIELD_SETS = {
    "keywords":    _keyword_fields,
    "etc_rest":    _etc_rest_fields,
    "danger_rest": _danger_rest_fields,
}

# 한글 속성 인코딩. .cpg 에 같은 값을 적어야 GIS 가 제대로 읽는다.
# CP949 였는데 UTF-8 로 바꿨다 — 요즘 GIS 는 UTF-8 이 기본이고, CP949 로 표현할 수
# 없는 글자가 '?' 로 깨져 나가던 문제도 없어진다.
DBF_ENCODING = "utf-8"
CPG_NAME = "UTF-8"

# 길이 초과로 잘린 값을 모아 둔다. 조용히 잘리면 나중에 알 방법이 없으므로
# write_points 가 호출자에게 알린다.
_truncated = []


def _enc(value, width):
    """UTF-8 로 인코딩하고 width 바이트에 맞춘다. 문자 수가 아니라 바이트 기준."""
    if value is None:
        raw = b""
    else:
        raw = str(value).replace("\r", " ").replace("\n", " ").encode(DBF_ENCODING, "replace")
    if len(raw) > width:
        # 멀티바이트 문자가 중간에서 잘리지 않게 뒤에서부터 줄인다
        raw = raw[:width]
        while raw:
            try:
                raw.decode(DBF_ENCODING)
                break
            except UnicodeDecodeError:
                raw = raw[:-1]
        _truncated.append((width, str(value)))
    return raw + b" " * (width - len(raw))


def _num(value, width, dec):
    if value is None or value == "":
        return b" " * width
    try:
        s = ("%.*f" % (dec, float(value))) if dec > 0 else ("%d" % int(round(float(value))))
    except (TypeError, ValueError):
        return b" " * width
    raw = s.encode("ascii", "replace")
    if len(raw) > width:
        raw = b"*" * width          # 자리수 초과는 dBASE 관례대로 * 로 채운다
    return b" " * (width - len(raw)) + raw


def write_points(rows, out_base, transform=None, epsg=None, field_set="keywords",
                 on_warn=None):
    """
    rows      : dict 리스트. OBJECTID/X/Y/... 키를 갖는다.
    out_base  : 확장자 없는 출력 경로. .shp/.shx/.dbf/.cpg(/.prj) 가 만들어진다.
    transform : (x, y) -> (x2, y2). None 이면 원본 좌표 그대로.
                좌표를 변환하면 X/Y 필드는 소수점 8 자리로 기록된다.
    epsg      : 좌표계를 아는 경우에만 지정. 4326 이면 .prj 를 만든다.
                None 이면 .prj 를 만들지 않는다.
    field_set : FIELD_SETS 의 키. 출력할 속성 구성을 고른다.
    on_warn   : 경고 문자열을 받는 콜백. 필드 길이를 넘겨 잘린 값이 있으면 알린다.
    반환      : 기록한 행 수
    """
    if field_set not in FIELD_SETS:
        raise ValueError("알 수 없는 field_set: %s" % field_set)
    del _truncated[:]
    pts = []
    for r in rows:
        x, y = r.get("X"), r.get("Y")
        if x is None or y is None:
            continue
        x, y = float(x), float(y)
        if transform is not None:
            x, y = transform(x, y)
        pts.append((x, y, r))

    if not pts:
        raise ValueError("좌표가 있는 행이 없습니다.")

    coord_dec = 0 if transform is None else 8
    fields = FIELD_SETS[field_set](coord_dec)

    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    bbox = (min(xs), min(ys), max(xs), max(ys))

    _write_shp(out_base + ".shp", pts, bbox)
    _write_shx(out_base + ".shx", pts, bbox)
    _write_dbf(out_base + ".dbf", pts, fields)

    with open(out_base + ".cpg", "wb") as f:
        f.write(CPG_NAME.encode("ascii"))

    prj = _prj_text(epsg)
    if prj:
        with open(out_base + ".prj", "wb") as f:
            f.write(prj.encode("ascii"))

    if _truncated and on_warn is not None:
        on_warn("[경고] %s: 필드 길이를 넘겨 잘린 값이 %d 건 있습니다 "
                "(DBF 문자 필드는 %d 바이트가 한계, 한글 1자 = 3바이트).\n"
                % (os.path.basename(out_base), len(_truncated), DBF_MAX_C))
        for width, value in _truncated[:5]:
            on_warn("         폭 %dB <- %d자: %s\n" % (width, len(value), value[:60]))

    return len(pts)


def _header(f, file_len_words, bbox):
    f.write(struct.pack(">i", 9994))
    f.write(b"\x00" * 20)
    f.write(struct.pack(">i", file_len_words))
    f.write(struct.pack("<i", 1000))
    f.write(struct.pack("<i", 1))                    # shape type 1 = Point
    f.write(struct.pack("<4d", bbox[0], bbox[1], bbox[2], bbox[3]))
    f.write(struct.pack("<4d", 0.0, 0.0, 0.0, 0.0))  # Z, M 범위 (미사용)


def _write_shp(path, pts, bbox):
    # 레코드 하나 = 헤더 8바이트 + 내용 20바이트
    file_len_words = (100 + len(pts) * 28) // 2
    with open(path, "wb") as f:
        _header(f, file_len_words, bbox)
        for i, (x, y, _) in enumerate(pts, start=1):
            f.write(struct.pack(">ii", i, 10))       # 레코드 번호, 내용 길이(워드)
            f.write(struct.pack("<i", 1))
            f.write(struct.pack("<2d", x, y))


def _write_shx(path, pts, bbox):
    file_len_words = (100 + len(pts) * 8) // 2
    with open(path, "wb") as f:
        _header(f, file_len_words, bbox)
        offset = 50                                   # 헤더 100바이트 = 50워드
        for _ in pts:
            f.write(struct.pack(">ii", offset, 10))
            offset += 14                              # 8바이트 헤더 + 20바이트 내용 = 14워드


def _write_dbf(path, pts, fields):
    today = datetime.date.today()
    header_len = 32 + 32 * len(fields) + 1
    record_len = 1 + sum(fl for (_, _, fl, _, _) in fields)

    with open(path, "wb") as f:
        f.write(struct.pack("<B3B", 0x03, today.year - 1900, today.month, today.day))
        f.write(struct.pack("<i", len(pts)))
        f.write(struct.pack("<hh", header_len, record_len))
        f.write(b"\x00" * 20)

        for (name, ftype, flen, fdec, _) in fields:
            f.write(name.encode("ascii")[:10].ljust(11, b"\x00"))
            f.write(ftype.encode("ascii"))
            f.write(b"\x00" * 4)
            f.write(struct.pack("<BB", flen, fdec))
            f.write(b"\x00" * 14)
        f.write(b"\x0d")

        for (x, y, r) in pts:
            f.write(b" ")                             # 삭제 표시 없음
            for (name, ftype, flen, fdec, key) in fields:
                if name == "X":
                    f.write(_num(x, flen, fdec))
                elif name == "Y":
                    f.write(_num(y, flen, fdec))
                elif ftype == "N":
                    f.write(_num(r.get(key), flen, fdec))
                else:
                    f.write(_enc(r.get(key), flen))
        f.write(b"\x1a")


def _prj_text(epsg):
    if epsg == 4326:
        return ('GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",'
                'SPHEROID["WGS_1984",6378137.0,298.257223563]],'
                'PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]')
    return None


def export_from_json(json_path, out_base, transform=None, epsg=None, field_set="keywords",
                     on_warn=None):
    with open(json_path, "rb") as f:
        raw = f.read()
    if raw[:3] == b"\xef\xbb\xbf":
        raw = raw[3:]
    rows = json.loads(raw.decode("utf-8")) if raw.strip() else []
    if not rows:
        raise ValueError("추출된 행이 없습니다.")
    out_dir = os.path.dirname(out_base)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    return write_points(rows, out_base, transform=transform, epsg=epsg,
                        field_set=field_set, on_warn=on_warn)
