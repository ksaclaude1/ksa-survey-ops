"""조사도우미(KSA Explorer) .txt.rst 읽기 + _link.dat 링크 길이.

rst = 헤더 없는 32B 레코드: u32 링크인덱스 · u32 무시 · f64 경도 · f64 위도 · u32 상태 · u32 무시.
상태 2 = 조사함 (세션을 넘어 누적, KSA Explorer V0.82 리버싱으로 확인 — PRD §5-2 ①).
링크인덱스 = _link.dat 28B 레코드 번호.
"""
from __future__ import annotations

import os
from dataclasses import dataclass

import numpy as np

from .ksa_core.ksa_links import KsaNetwork

_REC = np.dtype([('idx', '<u4'), ('p1', '<u4'), ('lon', '<f8'), ('lat', '<f8'), ('st', '<u4'), ('p2', '<u4')])


@dataclass
class RstLinks:
    idx: np.ndarray
    status: np.ndarray
    lon: np.ndarray
    lat: np.ndarray
    path: str


def read_rst(path: str) -> RstLinks:
    size = os.path.getsize(path)
    if size % _REC.itemsize:
        raise ValueError(f'rst 크기가 32의 배수가 아님 ({size}B): {path}')
    rec = np.fromfile(path, dtype=_REC)
    return RstLinks(rec['idx'].copy(), rec['st'].copy(), rec['lon'].copy(), rec['lat'].copy(), path)


def check_indices(rst: RstLinks, n_links: int) -> None:
    if len(rst.idx) and int(rst.idx.max()) >= n_links:
        raise ValueError(f'rst 링크인덱스 {int(rst.idx.max())} >= _link.dat 링크 수 {n_links} '
                         f'(도로망 버전 불일치?): {rst.path}')


def link_lengths_m(net: KsaNetwork) -> np.ndarray:
    return ((net.links[:, 3] >> 16) & 0x1FFF).astype(np.float64)

