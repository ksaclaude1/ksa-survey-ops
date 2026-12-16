"""링크 SHP DBF(mapdata\\LINK.dbf)에서 필요한 열만 읽기 — 행 번호 = _link.dat 레코드 번호.

shp_lib.read_dbf 는 삭제 표시 행을 건너뛰어(행 번호가 밀림) 모든 열을 파이썬으로 풀어 44만 행에 느리다 → numpy로 필요한 열만.
삭제 표시 행은 자리만 남고 ROAD_K 0(어떤 등급에도 안 듦)·길이 0 — 웹 linkmatch.js readLinkShp 와 같음.
"""
from __future__ import annotations

import struct

import numpy as np


def _float_col(raw: np.ndarray, start: int, length: int) -> np.ndarray:
    s = np.char.strip(raw[:, start:start + length].copy().view(f'S{length}').ravel())
    s = np.where(s == b'', b'0', s)
    try:
        return s.astype(np.float64)
    except ValueError as e:
        raise ValueError(f'링크 DBF 숫자 열을 읽을 수 없음: {e}') from None


def _num_col(raw: np.ndarray, start: int, length: int) -> np.ndarray:
    v = _float_col(raw, start, length)
    # 정수 1~255만 등급으로 본다 (3.5 같은 값은 0 — linkmatch.js 와 같음)
    return np.where((v == np.round(v)) & (v > 0) & (v < 256), v, 0).astype(np.int16)


def _read_cols(link_dbf_path: str, n_links: int, names: tuple[str, ...],
               floats: tuple[str, ...] = ()) -> tuple[dict[str, np.ndarray], np.ndarray]:
    """names = 1~255 정수 코드 열, floats = 그대로 읽는 실수 열. 없는 열은 결과에 없음."""
    with open(link_dbf_path, 'rb') as f:
        buf = f.read()
    n, header_len, rec_len = struct.unpack_from('<IHH', buf, 4)
    if n != n_links:
        raise ValueError('링크 SHP와 _link.dat 링크 수 다름')
    cols: dict[str, tuple[int, int]] = {}
    off, pos = 32, 1  # 레코드 첫 바이트 = 삭제 표시
    while off + 32 <= header_len and buf[off] != 0x0D:
        name = buf[off:off + 11].split(b'\0', 1)[0].decode('ascii', 'replace').strip().upper()
        cols[name] = (pos, buf[off + 16])
        pos += buf[off + 16]
        off += 32
    if header_len + n * rec_len > len(buf):
        raise ValueError('링크 DBF가 잘렸음')
    raw = np.frombuffer(buf, dtype=np.uint8, count=n * rec_len, offset=header_len).reshape(n, rec_len)
    got = {c: _num_col(raw, *cols[c]) for c in names if c in cols}
    got.update({c: _float_col(raw, *cols[c]) for c in floats if c in cols})
    return got, raw[:, 0] == 0x2A


def load_link_attrs(link_dbf_path: str, n_links: int) -> tuple[np.ndarray, np.ndarray]:
    got, deleted = _read_cols(link_dbf_path, n_links, ('ROAD_K', 'LINK_K'))
    if len(got) != 2:
        raise ValueError('링크 DBF에 ROAD_K, LINK_K 열이 있어야 합니다')
    road_k, link_k = got['ROAD_K'], got['LINK_K']
    road_k[deleted] = 0
    return road_k, link_k


def load_link_len(link_dbf_path: str, n_links: int) -> np.ndarray:
    """링크 길이 m = floor(LINK_LEN + 0.5) (웹 가져오기의 Math.round와 같음 — 파이썬 round()는 .5에서 다름). 삭제 행 0."""
    got, deleted = _read_cols(link_dbf_path, n_links, (), ('LINK_LEN',))
    if 'LINK_LEN' not in got:
        raise ValueError('링크 DBF에 LINK_LEN 열이 있어야 합니다')
    length = np.floor(got['LINK_LEN'] + 0.5)
    length[deleted] = 0
    return length


def load_link_oneway(link_dbf_path: str, n_links: int) -> np.ndarray:
    """K_CONTROL(KSA PoC 사양 v0.3) 4 = 일방통행 정(SNODE→ENODE = 점 순서) → 1, 5 = 역 → -1, 나머지 = 양방향 0.
    (DIRECTION 열은 방면정보 표지 여부라 통행 방향이 아니다.) K_CONTROL이 없는 DBF면 전부 0 = 방향 검사 안 함."""
    got, _ = _read_cols(link_dbf_path, n_links, ('K_CONTROL',))
    kc = got.get('K_CONTROL')
    if kc is None:
        return np.zeros(n_links, dtype=np.int8)
    return np.where(kc == 4, 1, np.where(kc == 5, -1, 0)).astype(np.int8)
