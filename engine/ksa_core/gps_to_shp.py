"""
GPS NMEA txt 파서. convert-gps-to-shp.js 에서 옮긴 것 중 엔진이 쓰는 부분(파싱)만 남겼다.
"""
from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass
class GpsPoint:
    lat: float
    lon: float
    alt: float
    time: str
    date: str
    speed: float
    course: float
    fix_quality: int
    num_sat: int
    hdop: float
    line_no: int


def _nmea_to_decimal(raw: str | None, hemi: str | None) -> float | None:
    if not raw:
        return None
    dot = raw.find('.')
    if dot < 0:
        return None
    deg_len = dot - 2  # lat: 2-digit deg, lon: 3-digit deg
    try:
        deg = float(raw[:deg_len])
        minute = float(raw[deg_len:])
    except ValueError:
        return None
    dec = deg + minute / 60
    if hemi in ('S', 'W'):
        dec = -dec
    return dec


def _parse_float(s: str | None, default: float = 0.0) -> float:
    try:
        return float(s)
    except (TypeError, ValueError):
        return default


def _parse_int(s: str | None, default: int = 0) -> int:
    try:
        return int(s)
    except (TypeError, ValueError):
        return default


def _parse_gps_file(file_path: str) -> list[GpsPoint]:
    # utf-8-sig strips a leading BOM at decode time (JS's .trim() treats
    # U+FEFF as whitespace; Python's str.strip() does not).
    with open(file_path, 'r', encoding='utf-8-sig', errors='replace') as fh:
        text = fh.read()
    lines = re.split(r'\r?\n', text)
    points: list[GpsPoint] = []
    last_rmc: dict | None = None

    for i, raw_line in enumerate(lines):
        line = raw_line.strip()
        if not line.startswith('$'):
            continue
        star = line.find('*')
        body = line[1:star] if star != -1 else line[1:]
        f = body.split(',')
        sentence = f[0] if f else ''
        sentence_type = sentence[-3:]

        if sentence_type == 'RMC':
            status = f[2] if len(f) > 2 else None
            if status == 'A':
                last_rmc = {
                    'time': f[1] if len(f) > 1 else '',
                    'date': f[9] if len(f) > 9 else '',
                    'speed': f[7] if len(f) > 7 else '',
                    'course': f[8] if len(f) > 8 else '',
                }
            else:
                last_rmc = None
        elif sentence_type == 'GGA':
            time = f[1] if len(f) > 1 else ''
            lat_raw = f[2] if len(f) > 2 else ''
            lat_hemi = f[3] if len(f) > 3 else ''
            lon_raw = f[4] if len(f) > 4 else ''
            lon_hemi = f[5] if len(f) > 5 else ''
            fix_quality = _parse_int(f[6] if len(f) > 6 else None, 0)
            num_sat = _parse_int(f[7] if len(f) > 7 else None, 0)
            hdop = _parse_float(f[8] if len(f) > 8 else None, 0.0)
            alt = _parse_float(f[9] if len(f) > 9 else None, 0.0)

            if fix_quality > 0 and lat_raw and lon_raw:
                lat = _nmea_to_decimal(lat_raw, lat_hemi)
                lon = _nmea_to_decimal(lon_raw, lon_hemi)
                if lat is not None and lon is not None:
                    date, speed, course = '', 0.0, 0.0
                    if last_rmc and last_rmc['time'] == time:
                        date = last_rmc['date'] or ''
                        speed = _parse_float(last_rmc['speed'], 0.0)
                        course = _parse_float(last_rmc['course'], 0.0)
                    points.append(GpsPoint(
                        lat=lat, lon=lon, alt=alt, time=time or '', date=date,
                        speed=speed, course=course, fix_quality=fix_quality,
                        num_sat=num_sat, hdop=hdop, line_no=i + 1,
                    ))
    return points

