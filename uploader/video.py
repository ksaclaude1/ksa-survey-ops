"""127차 [영상 변환]: 영상 프로그램(MPF Studio) 설정에 GPS 기준 폴더·조사자 이름 대응만 미리 채우고 그 창을 띄운다.
복사·압축·변환은 영상 프로그램이 그대로 한다 — 업로더는 기다리지 않는다(별도 프로세스, 업로드와 무관).
설정 파일은 PS 5.1 Set-Content -Encoding UTF8(BOM)로 쓰이므로 utf-8-sig로 읽고 쓴다. 고치는 키: GpsBase·AutoGps·Mapping."""
from __future__ import annotations

import json
import os
import re
import subprocess

from uploader.messages import VIDEO_NO_GPS, VIDEO_NO_LAUNCHER, VIDEO_SETTINGS_BROKEN, VIDEO_START_FAILED

LAUNCHER = 'RUN_MPF_MINIMIZER_INTEGRATED.bat'
SETTINGS = 'minimizer_converter_settings.json'


class VideoError(Exception):
    pass


def find_gps_id(gps_base: str, day: str) -> str | None:
    """그날 GPS 폴더(yyyymmddID 또는 yyyymmdd+ID — 영상 프로그램 규칙)가 정확히 하나일 때만 그 ID."""
    try:
        names = os.listdir(gps_base)
    except OSError:
        return None
    pat = re.compile(re.escape(day) + r'\+?([^=\\/:*?"<>|]+)$')
    ids = [m.group(1) for n in names if (m := pat.match(n)) and os.path.isdir(os.path.join(gps_base, n))]
    return ids[0] if len(ids) == 1 else None


def merge_settings(cfg: dict, gps_base: str, gps_id: str | None, name: str) -> dict:
    out = {**cfg, 'GpsBase': gps_base, 'AutoGps': True}
    if gps_id is None:
        return out
    lines = [ln for ln in str(cfg.get('Mapping') or '').splitlines() if ln.strip()]
    line = f'{gps_id}={name}'
    hit = [i for i, ln in enumerate(lines) if ln.split('=', 1)[0].strip() == gps_id]
    if hit:
        lines[hit[0]] = line
    else:
        lines.append(line)
    out['Mapping'] = '\r\n'.join(lines)
    return out


def launch(video_dir: str, romio: str, day: str, name: str, popen=subprocess.Popen) -> str | None:
    """설정을 고치고 영상 프로그램을 띄운다. 돌려주는 것 = 덧붙일 안내(없으면 None). 설정이 JSON이 아니면 덮어쓰지 않는다."""
    bat = os.path.join(video_dir, LAUNCHER)
    if not os.path.isfile(bat):
        raise VideoError(VIDEO_NO_LAUNCHER)
    path = os.path.join(video_dir, SETTINGS)
    cfg = {}
    if os.path.isfile(path):
        try:
            with open(path, encoding='utf-8-sig') as f:
                cfg = json.load(f)
        except ValueError:
            cfg = None
        if not isinstance(cfg, dict):
            raise VideoError(VIDEO_SETTINGS_BROKEN)
    gps_base = os.path.join(romio, 'GPSLog')
    gps_id = find_gps_id(gps_base, day)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8-sig') as f:
        json.dump(merge_settings(cfg, gps_base, gps_id, name), f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)
    try:
        popen(['cmd.exe', '/c', bat], cwd=video_dir, creationflags=getattr(subprocess, 'CREATE_NEW_CONSOLE', 0))
    except OSError:
        raise VideoError(VIDEO_START_FAILED) from None
    return None if gps_id else VIDEO_NO_GPS
