"""176차 업로더 [통제정보 다운받기](사용자 11-30 「통제정보 다운받기도 만들어서 romeo 폴더에 shape 폴더에」·「압축 풀어서 덮어쓰기」):
내 도시 최신 통제정보 zip(서버 control_info_get, 조각으로)을 받아 ROMIO\\shape에 풀고 같은 이름은 덮어쓴다."""
from __future__ import annotations

import io
import os
import re
import zipfile

CHUNK = 8 * 1024 * 1024  # 서버 한 조각 상한(32 MB)보다 작게


def fetch_zip(broker, city_id: int, day: str, size: int) -> bytes:
    """zip 전체를 조각으로 받는다. 빈 조각이 오면(연결 문제) 멈춘다 — 끝없이 돌지 않게."""
    buf = bytearray()
    while len(buf) < size:
        part = broker.control_info_get(city_id, day, len(buf), min(CHUNK, size - len(buf)), size)
        if not part:
            raise ConnectionError('empty chunk')
        buf += part
    return bytes(buf[:size])


def extract_flat(data: bytes, dest: str) -> list[str]:
    """zip 안 파일을 dest에 이름만으로 푼다(폴더 구조·'..' 경로는 버림 — 밖으로 못 나간다). 같은 이름은 덮어쓴다.
    파일마다 임시 이름에 쓴 뒤 바꿔 끼운다 — 중간에 끊겨도 반쯤 쓴 shp가 남지 않는다. 푼 이름 목록."""
    os.makedirs(dest, exist_ok=True)
    names = []
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        for info in z.infolist():
            name = os.path.basename(info.filename.replace('\\', '/'))
            if info.is_dir() or not name:
                continue
            out = os.path.join(dest, name)
            tmp = out + '.part'
            with z.open(info) as src, open(tmp, 'wb') as f:
                f.write(src.read())
            os.replace(tmp, out)
            names.append(name)
    return names


_DATED = re.compile(r'_통제구간_(\d{8})\.')


def remove_older(dest: str, day: str) -> tuple[int, int]:
    """176차(사용자 12-01 「이전 날짜들 건 전부 삭제」): dest 바로 아래 '{도시}_통제구간_{YYYYMMDD}.*' 중 day('YYYY-MM-DD')보다
    이른 날짜 파일만 지운다. 다른 파일·하위 폴더는 안 건드림. 다른 프로그램이 잡고 있으면 남긴다. (지운 수, 못 지운 수)."""
    cut = day.replace('-', '')
    gone = stuck = 0
    for name in os.listdir(dest):
        m = _DATED.search(name)
        path = os.path.join(dest, name)
        if not m or m.group(1) >= cut or not os.path.isfile(path):
            continue
        try:
            os.remove(path)
            gone += 1
        except OSError:
            stuck += 1
    return gone, stuck
