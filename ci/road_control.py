"""90차 공사정보(네이버 납품) — ETC 병합본의 FW_ETCINFO → N1_road_control GeoJSON.

사양: 김택한 그룹장 메일 「현장조사 정규화 및 공사정보 정기 납품의 건」(2026-11-10). 샘플 N1_road_control_v20261110_all.geojson과 같은 모양
(한 줄 JSON, UTF-8, BOM 없음). 원본 데스크톱판: 외장 F:\\공\\KSA_프로그램\\road_control\\road_control.py(같은 규칙).

- 6개 유형만: 공사중/{임시|중기|장기}/{도로폐쇄|차로폐쇄} (전각·띄어쓰기·구분자 정리). 삭제(D) 행은 뺀다.
- 중복 정제: 같은 좌표·같은 유형은 EDITDATE 최신 하나.
- 임시 = 그날 끝나는 공사 → 끝 시각 = 입력 날 23:59(91차부터 지난 임시도 넣는다).
- 96차 네이버 회신(김택한 그룹장 11-12 메일 「RE: 현장조사 정규화 …」, 첨부 공사중데이터 가공 규칙_261112.xlsx NEW 표):
  restriction = 도로폐쇄 1(임시 포함)·차로폐쇄 0 / checked_ticket = 도로폐쇄 중 link_mids 없는 건 0·있는 건 1, 차로폐쇄 1 /
  시각 = 리야드 현지, 초 없이 "YYYY-MM-DD HH:MM" / 납품 = 누적이 아니라 그날 새로 취득한 건만(raw_id는 회차가 바뀌어도 안 겹치게).
- 그래서 두 파일: 클라우드에 계속 쌓이는 누적본 road_control_master.geojson(중복·번호 판정, 91차 append) +
  납품 파일 N1_road_control_v{그날}_all.geojson(+ 같은 이름 .zip) = 누적본을 날짜(장부 day)로 거른 그날 건만. D(삭제)는 안 본다. 번호 장부
  road_control_ids.json = {OBJECTID: {raw_id, day, …}}. 자세한 규칙은 append().
- 좌표: DB X/Y(INAVI Index 격자) → WGS84. 변환식은 etc_merge 사본과 같은 ETC_Toolkit crs_inavi(아래 index_to_wgs84).
"""
from __future__ import annotations

import datetime as dt
import math
import re

ROAD_DIR = '공사정보'          # KSA_조사관리/ETC/공사정보/ — paths.ts roadControlDir와 같아야 한다
IDS_NAME = 'road_control_ids.json'
END_OPEN = '2199-12-31 23:59'
MASTER_NAME = 'road_control_master.geojson'  # 96차 안에서만 쓰는 누적본(납품 안 함)
ID_START = 300001

DESC = {  # 도로폐쇄 문구는 샘플과 같다. 차로폐쇄 문구는 사양에 없어 정함(바꾸려면 여기만)
    '도로폐쇄': ('Road closed due to construction', 'الطريق مغلق بسبب أعمال إنشاء'),
    '차로폐쇄': ('Lane closed due to construction', 'مسار مغلق بسبب أعمال إنشاء'),
}

_FW = str.maketrans('０１２３４５６７８９．／', '0123456789./')
TYPE_RE = re.compile(r'공사중/(임시|중기|장기)/(도로폐쇄|차로폐쇄)')
TYPO_RE = re.compile(r'(임시|중기|장기).*폐쇄|공사중\s*/\s*(임시|중기|장기)')


def file_name(dday: str) -> str:
    """dday = YYYYMMDD. 121차(사용자 11-24): N1_road_control_20261124.geojson 모양."""
    return f'N1_road_control_{dday}.geojson'


def old_file_name(dday: str) -> str:
    """121차 전 이름 — 그날 파일을 다시 만들 때 옛 이름으로 이미 나간 건도 이어 담는다."""
    return f'N1_road_control_v{dday}_all.geojson'


def parse_type(etcinfo) -> tuple[str, str] | None:
    s = re.sub(r'\s+', '', str(etcinfo or '').translate(_FW))
    s = re.sub(r'[\\|,·\-_>]+', '/', s)
    m = TYPE_RE.search(s)
    return (m.group(1), m.group(2)) if m else None


def parse_date(v) -> dt.datetime | None:
    """export_db.ps1 의 ISO("o", 소수 7자리) 또는 'YYYY-MM-DD HH:MM:SS'."""
    s = str(v or '').strip().replace('T', ' ').split('.')[0]
    for fmt in ('%Y-%m-%d %H:%M:%S', '%m/%d/%y %H:%M:%S', '%Y-%m-%d'):
        try:
            return dt.datetime.strptime(s, fmt)
        except ValueError:
            pass
    return None


# ---- INAVI Index → WGS84 (ETC_Toolkit crs_inavi.py 그대로 — PROJ BOUNDCRS와 편차 0) ----
_A0, _A2, _B0, _B1 = -10000000.0, 80000.0, -3970000.0, 120000.0
_BES = (6377397.155, 1.0 / 299.1528128)
_WGS = (6378137.0, 1.0 / 298.257223563)
_MB_D = (-145.907, 505.034, 685.756)
_MB_R = tuple(v * math.pi / (180.0 * 3600.0) for v in (-1.162, 2.347, 1.592))
_MB_S = 1.000006342
_MB_P = (-3159521.31, 4068151.32, 3748113.85)


def _ecef(lat_d, lon_d, a, f):
    lat, lon = math.radians(lat_d), math.radians(lon_d)
    e2 = f * (2 - f)
    n = a / math.sqrt(1 - e2 * math.sin(lat) ** 2)
    return n * math.cos(lat) * math.cos(lon), n * math.cos(lat) * math.sin(lon), n * (1 - e2) * math.sin(lat)


def _geod(x, y, z, a, f):
    e2 = f * (2 - f)
    lon, p = math.atan2(y, x), math.hypot(x, y)
    lat = math.atan2(z, p * (1 - e2))
    for _ in range(8):
        n = a / math.sqrt(1 - e2 * math.sin(lat) ** 2)
        h = p / math.cos(lat) - n
        lat = math.atan2(z, p * (1 - e2 * n / (n + h)))
    return math.degrees(lat), math.degrees(lon)


def index_to_wgs84(x: float, y: float) -> tuple[float, float]:
    xs, ys, zs = _ecef((y - _B0) / _B1, (x - _A0) / _A2, *_BES)
    (rx, ry, rz), (px, py, pz) = _MB_R, _MB_P
    dx, dy, dz = xs - px, ys - py, zs - pz
    xt = px + _MB_D[0] + _MB_S * (dx + rz * dy - ry * dz)
    yt = py + _MB_D[1] + _MB_S * (-rz * dx + dy + rx * dz)
    zt = pz + _MB_D[2] + _MB_S * (ry * dx - rx * dy + dz)
    lat, lon = _geod(xt, yt, zt, *_WGS)
    return lon, lat


# 장부의 OBJECTID가 처음 넣은 자리에서 이만큼(m) 넘게 떨어져 나타나면 다른 공사(번호 겹침). 91차엔 건너뛰고 로그만 했으나
# 158차(사용자 11-27 「납품을 건너 뛰면 안돼. 300m든 1m든 위치에 대한 중복은 감수해야」): 새 건으로 넣는다 — 장부 키 'OBJECTID~raw_id'.
# 병합 도구는 조사자끼리 겹친 새 행 번호를 한쪽만 바꾸는데, 지난 날을 다시 병합하면(늦은 업로드·영상조사DB) 어느 쪽이 원래 번호를
# 갖는지가 바뀔 수 있다 — 그래서 OBJECTID만으로는 같은 공사인지 못 믿는다.
REUSE_M = 300
MASTER_RE = re.compile(r'^N1_road_control_v\d{8}_all\.geojson$')
ZIP_SUFFIX = '.zip'  # 92차 내려받기 묶음 = 누적 이름.zip (json + SHP)


def candidates(rows: list[dict]) -> tuple[list[dict], list[str]]:
    """6개 유형만, 삭제(D) 빼고, 같은 자리·같은 유형은 EDITDATE 최신 하나 → (시간순 후보, 경고)."""
    warns: list[str] = []
    picked: dict[tuple, dict] = {}
    for r in rows:
        if str(r.get('EDITCODE') or '').strip().upper() == 'D':
            continue
        t = parse_type(r.get('ETCINFO'))
        if t is None:
            if TYPO_RE.search(str(r.get('ETCINFO') or '')):
                warns.append(f'6개 유형 아님(건너뜀): OBJECTID={r.get("OBJECTID")} ETCINFO={r.get("ETCINFO")!r}')
            continue
        when = parse_date(r.get('EDITDATE'))
        if when is None or r.get('X') in (None, '') or r.get('Y') in (None, ''):
            warns.append(f'날짜·좌표 없음(건너뜀): OBJECTID={r.get("OBJECTID")}')
            continue
        r = dict(r, _t=t, _when=when)
        k = (int(float(r['X'])), int(float(r['Y'])), t)
        if k in picked:
            warns.append(f'중복 정제: OBJECTID={r.get("OBJECTID")} / {picked[k].get("OBJECTID")} 같은 자리 {"/".join(t)}')
            if when <= picked[k]['_when']:
                continue
        picked[k] = r
    return sorted(picked.values(), key=lambda r: (r['_when'], int(float(r['OBJECTID'])))), warns


def feature(r: dict, raw_id: int) -> dict:
    term, kind = r['_t']
    temp = term == '임시'
    road = kind == '도로폐쇄'
    mids: list = []  # ponytail: 링크 매칭 없음(사양상 옵션) — 그래서 도로폐쇄 checked_ticket은 지금 늘 0. 매칭이 생기면 여기에
    lon, lat = index_to_wgs84(float(r['X']), float(r['Y']))
    lon, lat = round(lon, 6), round(lat, 6)
    en, ar = DESC[kind]
    return {
        'type': 'Feature',
        'geometry': {'type': 'Point', 'coordinates': [lon, lat]},
        'properties': {
            'cp_cd': 3,
            'raw_id': raw_id,
            'event_cd': 2,
            'restriction': 1 if road else 0,
            'checked_ticket': (1 if mids else 0) if road else 1,
            'start_time_expect': r['_when'].strftime('%Y-%m-%d %H:%M'),
            'end_time_expect': r['_when'].strftime('%Y-%m-%d 23:59') if temp else END_OPEN,
            'point': f'POINT({lon} {lat})',
            'description_en': en,
            'description_ar': ar,
            'link_mids': mids,
        },
    }


def same(p: dict) -> tuple:
    """중복 = 나가는 내용이 같음(번호·시각 빼고): 같은 좌표 + 같은 종류(설명) + 끝 미정 여부(임시 아님).
    96차: 통제 값은 종류(설명)에서 나오고 규칙이 바뀌었으니 키에서 뺀다 — 옛 규칙(초 있음·임시 0)으로 들어간 건과도 맞춰 본다."""
    return p['point'], p['description_en'], p['end_time_expect'].startswith('2199-')


def meters(a, b) -> float:
    kx = 111320 * math.cos(math.radians((a[1] + b[1]) / 2))
    return math.hypot((a[0] - b[0]) * kx, (a[1] - b[1]) * 110540)


def _entry(v) -> dict:
    """장부 한 칸 — 91차 {OBJECTID: raw_id}(정수)도 읽는다. 92차: {raw_id, etcinfo?, deleted?, dup?}."""
    return v if isinstance(v, dict) else {'raw_id': int(v)}


def _point(r: dict) -> list[float]:
    lon, lat = index_to_wgs84(float(r['X']), float(r['Y']))
    return [round(lon, 6), round(lat, 6)]


def append(feats: list[dict], ledger: dict, rows: list[dict], day: str | None = None) -> tuple[list[dict], list[str]]:
    """누적본(feats)에 그날 행의 새 건을 붙인다 → (새로 넣은 feature, 경고). ledger·feats는 제자리에서 바뀐다.

    91차(사장님 11-11 「첫 파일을 계속 유지하고 그 파일에 매일 계속 추가」·「절대 중복 없음」·「id는 마지막부터 이어서」):
    - 이미 들어간 건은 안 바꾼다. 새 번호 = 장부·파일의 가장 큰 raw_id + 1(처음 300001) — 회차가 바뀌어도 번호가 안 겹친다.
    - 키 = OBJECTID(조사 툴은 고칠 때 RUNTIME_ID만 바꾼다, 11-11 실측). 같은 좌표·같은 내용은 번호가 달라도 안 넣는다.
    - 병합 도구를 그대로 믿지 않는다: 장부의 번호가 처음 자리에서 REUSE_M 넘게 떨어져 나타나면 다른 공사 — 158차: 새 번호로 넣는다
      (장부 키 'OBJECTID~raw_id', 다음 실행엔 그 자리 근처면 같은 건). 같은 좌표·같은 내용이면 지금처럼 중복.
    96차(사장님 11-12 「d 코드는 무시하자 … 공사정보 파일에 반영하지마」): 삭제(D)는 보지 않는다(92차 지우기 없앰). 이미 지운 칸은 그대로 둔다.
    - day('YYYYMMDD')를 주면 새 건의 장부 칸에 day·pub False를 적는다 = 그날 납품 파일에 들어갈 건(day_file), 올린 뒤 pub True.
    - 장부엔 있는데 누적본에 그 건이 없으면(지난 실행이 장부만 올리고 누적본 올리기에서 실패, Codex 리뷰) 같은 번호로 되살린다."""
    for k in list(ledger):
        ledger[k] = _entry(ledger[k])
    warns: list[str] = []
    by_id = {f['properties']['raw_id']: f for f in feats}

    present = {str(int(float(r['OBJECTID']))) for r in rows if r.get('OBJECTID') not in (None, '')}
    for k, e in ledger.items():
        if not e.get('deleted') and not e.get('dup') and e['raw_id'] in by_id and k.split('~')[0] not in present:
            warns.append(f'병합본에 OBJECTID={k}(raw_id {e["raw_id"]})가 없음 — 파일엔 그대로(확인 필요)')

    cands, w2 = candidates(rows)
    warns += w2
    seen = {same(f['properties']): f['properties']['raw_id'] for f in feats}
    last = max([f['properties']['raw_id'] for f in feats] + [e['raw_id'] for e in ledger.values()], default=ID_START - 1)
    added: list[dict] = []
    for r in cands:
        key = str(int(float(r['OBJECTID'])))
        if key in ledger:
            e = ledger[key]
            if e.get('dup') or e.get('deleted'):
                continue
            f0 = by_id.get(e['raw_id'])
            if f0 is None:  # 장부만 있고 누적본에 없음 → 같은 번호로 되살림(번호는 새로 안 매김)
                f0 = feature(r, e['raw_id'])
                feats.append(f0)
                by_id[e['raw_id']] = f0
                seen[same(f0['properties'])] = e['raw_id']
                if e.get('day'):
                    e['pub'] = False  # 그날 파일도 다시 올리게
                warns.append(f'누적본에 없던 OBJECTID={key} raw_id {e["raw_id"]}를 같은 번호로 되살림')
                continue
            d = meters(_point(r), f0['geometry']['coordinates'])
            if d <= REUSE_M:
                continue  # 같은 공사(고친 것·조금 옮긴 것)
            near = lambda k2: (ledger[k2]['raw_id'] in by_id and not ledger[k2].get('deleted')
                               and meters(_point(r), by_id[ledger[k2]['raw_id']]['geometry']['coordinates']) <= REUSE_M)
            if any(k2.startswith(key + '~') and near(k2) for k2 in ledger):
                continue  # 지난 실행이 이미 새 건으로 넣은 것
            warns.append(f'번호 겹침 — 새 건으로 넣음: OBJECTID={key} raw_id {e["raw_id"]} 자리에서 {d:.0f} m · '
                         f'지금 {"/".join(r["_t"])} {r["_when"]:%Y-%m-%d %H:%M} {r.get("EDITUSER")}')
            key = f'{key}~{last + 1}'
        f = feature(r, last + 1)
        dup = seen.get(same(f['properties']))
        if dup is not None:
            ledger[key] = {'raw_id': dup, 'dup': True}
            warns.append(f'중복이라 안 넣음: OBJECTID={key} = raw_id {dup}')
            continue
        last += 1
        ledger[key] = {'raw_id': last, 'etcinfo': str(r.get('ETCINFO') or ''), **({'day': day, 'pub': False} if day else {})}
        seen[same(f['properties'])] = last
        by_id[last] = f
        feats.append(f)
        added.append(f)
    feats.sort(key=lambda f: f['properties']['raw_id'])
    return added, warns


def day_feats(feats: list[dict], ledger: dict, day: str) -> list[dict]:
    """96차 누적본 중 장부 day가 그날인 건(raw_id 순)."""
    ids = {e['raw_id'] for e in map(_entry, ledger.values()) if e.get('day') == day and not e.get('dup') and not e.get('deleted')}
    return sorted((f for f in feats if f['properties']['raw_id'] in ids), key=lambda f: f['properties']['raw_id'])


def day_file(old: list[dict], feats: list[dict], ledger: dict, day: str) -> list[dict]:
    """96차 그날 납품 파일 = 누적본에서 장부 day가 그날인 건(날짜 필터) ∪ 이미 있던 그날 파일(raw_id 순).
    이미 나간 파일은 줄어들지 않는다(Codex 리뷰): 91차에서 넘겨받은 옛 누적 파일(장부에 day 없음)의 날을 다시 병합해도 비지 않게."""
    out = {f['properties']['raw_id']: f for f in old}
    out.update((f['properties']['raw_id'], f) for f in day_feats(feats, ledger, day))
    return [out[k] for k in sorted(out)]


def pending_days(ledger: dict) -> list[str]:
    """아직 납품 파일로 못 올린 건(pub False)이 있는 날 — 지난 실행에서 올리기가 실패했으면 다음 실행이 다시 올린다(Codex 리뷰)."""
    return sorted({e['day'] for e in map(_entry, ledger.values())
                   if e.get('pub') is False and e.get('day') and not e.get('dup') and not e.get('deleted')})


def mark_published(ledger: dict, days) -> None:
    for e in map(_entry, ledger.values()):
        if e.get('day') in days and e.get('pub') is False:
            e['pub'] = True


# ---- 92차 SHP — json과 같은 속성(DBF 10자 이름 한계로 줄임) + SHP에만 etcinfo(ETC 원문, 넣을 때 값) ----
SHP_FIELDS = [
    ('cp_cd', 'N', 2, 0, 'cp_cd'), ('raw_id', 'N', 10, 0, 'raw_id'), ('event_cd', 'N', 3, 0, 'event_cd'),
    ('restrict', 'N', 1, 0, 'restriction'), ('chk_ticket', 'N', 1, 0, 'checked_ticket'),
    ('start_time', 'C', 19, 0, 'start_time_expect'), ('end_time', 'C', 19, 0, 'end_time_expect'),
    ('point', 'C', 40, 0, 'point'), ('desc_en', 'C', 80, 0, 'description_en'), ('desc_ar', 'C', 120, 0, 'description_ar'),
    ('link_mids', 'C', 254, 0, 'link_mids'), ('etcinfo', 'C', 254, 0, 'etcinfo'),
]


def shp_rows(feats: list[dict], ledger: dict) -> list[dict]:
    etc = {e['raw_id']: e.get('etcinfo', '') for e in map(_entry, ledger.values()) if not e.get('dup')}
    return [dict(f['properties'], X=f['geometry']['coordinates'][0], Y=f['geometry']['coordinates'][1],
                 link_mids=','.join(f['properties']['link_mids']), etcinfo=etc.get(f['properties']['raw_id'], ''))
            for f in feats]


def write_bundle(feats: list[dict], ledger: dict, folder: str, name: str) -> list[str]:
    """{name}(.geojson) + 같은 이름 SHP 묶음(.shp·.shx·.dbf·.prj·.cpg) → 만든 파일 경로들. SHP는 0건이면 안 만든다."""
    import json
    import os
    from . import shp_export
    shp_export.FIELD_SETS['road_control'] = lambda _dec: SHP_FIELDS
    geo = os.path.join(folder, name)
    with open(geo, 'w', encoding='utf-8') as f:
        json.dump({'type': 'FeatureCollection', 'features': feats}, f, ensure_ascii=False)
    out = [geo]
    if feats:
        base = geo[:-len('.geojson')]
        shp_export.write_points(shp_rows(feats, ledger), base, epsg=4326, field_set='road_control')
        out += [base + ext for ext in ('.shp', '.shx', '.dbf', '.prj', '.cpg')]
    return out


def master_source(names) -> str | None:
    """누적본을 읽을 파일 — 96차 road_control_master.geojson, 없으면(96차 전) 91차 누적 파일(이름순 첫 N1_road_control_v*_all.geojson)."""
    if MASTER_NAME in names:
        return MASTER_NAME
    found = sorted(n for n in names if MASTER_RE.match(n))
    return found[0] if found else None
