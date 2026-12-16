"""SDI 굴착(통제구간) 통제정보 매일 받기 (34차, docs/control-info.md).

python -m ci.digging [--workdir DIR] [--if-not-done] | --abort
env: SUPABASE_URL, SUPABASE_SERVICE_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN

흐름(RIPC_daily/fetch_ripc.py를 바탕으로): PAR(관리자가 [설정]에 넣은 OCI 읽기 링크)를 DB에서 읽음(control_info_par, 서비스 키만) →
ref/digging/manifest.json(+ ref/_release.json) → 날마다 current/sdi_balady_digging_request.gpkg를 임시 파일로 받아(md5 대조) 그날
기준일로 진행 중·도로 통제 공사만 고름(FILTER_RULE, 리뷰 I2 — 원본이 그대로여도 필터는 날짜에 따라 달라서 다시 거른다. 원본 md5는
대조·로그용) → --if-not-done(cron)은 오늘이 이미 '완료'(모든 도시 결과 있음, 같은 RULE_VERSION)면 건너뜀 → 도시마다 아마나(ammana 칸,
39차 — 관리자가 고른 값 또는 도시 이름으로 자동) 공사를 골라 SHP zip({도시}_통제구간_{YYYYMMDD}.zip — 42차, 전엔 _공사구간_ · fields.csv 포함) → Drive
KSA_조사관리/시스템/통제정보/{YYYYMMDD}/ 에 올림(지우지 않고 쌓는다 — 사용자 2026-11-07 "통제정보는 지우지 말고 쌓아줘") →
control_info_record로 실행·도시 결과를 한 번에 기록(같은 날 다시 돌려도 '완료'·'없음' 도시 행은 내려가지 않음 — SQL 가드).
OCI가 401·403이면 '실패'('PAR 만료'), 404면 '원본 경로를 찾지 못했습니다'(리뷰 m7). 값 형식이 가정과 다르면 크게 실패(리뷰 I3).
PAR는 로그·오류 글·DB 어디에도 넣지 않는다(mask). GitHub Actions에서는 ::add-mask::로 로그에서도 가린다.
"""
from __future__ import annotations

import argparse
import csv
import contextlib
import datetime as dt
import hashlib
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

from .supa import report

log = logging.getLogger('ci.digging')
PLACE = '통제정보'

# RIPC_daily fetch_ripc.py PAR_RE와 같은 버킷 — 끝 '/'까지 전체가 맞아야 한다(SQL control_info_par_ok·control_info.ts PAR_RE와 같음).
PAR_RE = re.compile(r'https://[A-Za-z0-9.-]+\.oci\.customer-oci\.com/p/[^/\s<>|]+/n/[^/\s<>|]+/b/prod_partner_common/o/', re.ASCII)
MANIFEST = 'ref/digging/manifest.json'
RELEASE = 'ref/_release.json'
GPKG = 'ref/digging/current/sdi_balady_digging_request.gpkg'

# 컬럼 정의는 사내 위키에만 있어(공사구간 자동화.md §3) 이름을 상수로 둔다 — 없으면 '실패'로 크게 알린다.
COL_STATUS = 'lic_status_code'
COL_ISSUE = 'issue_date'
COL_DURATION = 'digging_duration'
VALID_STATUS = 2  # 허가 '유효'(= 아직 닫히지 않음, '공사 중'이 아님 — 그래서 기간 조건을 같이 쓴다)
# ponytail: digging_duration 단위는 '일'로 가정(공지에 단위 없음). 첫 실행 로그의 기간 분포(최소·중앙·최대)로 확인하고, 시간·주라면 여기만.
DURATION_UNIT = 'D'
# 39차(사용자 2026-11-07 "공사 진행 상태는 굴착 시작이랑 재개만"): status(공사 진행 상태, 아랍어). 굴착 시작 = 실제 자료로 확인한 글자,
# 재개 = 표본에 없어 '재개(استئناف)'가 든 값으로 고른다 — 매 실행 로그의 status 값·건수 목록으로 첫 실행에서 확인한다.
COL_PROGRESS = 'status'
STATUS_STARTED = 'بدأ الحفر'   # 굴착 시작
STATUS_RESUME_PART = 'استئناف'  # 재개(이 글자가 든 값)
# 39차: 도로 통제 유형 — 제공 스키마(굴착 허가, 코드 표 ⑤)의 아랍어 원문. 49차(사용자 2026-11-08 "통제없음도 가지고 와줘")부터는
# 거르지 않고 칸만 남긴다(GIS에서 사용자가 거름) — 로그에 유형별 건수만. is_traffic_plan_required는 원천에서 값이 뒤바뀌었을 수
# 있어(스키마: "street_close_type을 우선 사용") 쓰지 않는다. 원천 텍스트는 끝 공백·줄바꿈이 있어 앞뒤를 다듬고 비교한다.
COL_CLOSE = 'street_close_type'
CLOSE_NONE = 'بدون إغلاق'      # 통제 없음 — 49차부터 남긴다
CLOSE_PARTIAL = 'إغلاق جزئي'   # 부분 통제
CLOSE_FULL = 'إغلاق كلي'       # 전면 통제
FILTER_RULE = (f'{COL_STATUS} = {VALID_STATUS} 그리고 {COL_ISSUE}(날짜) + {COL_DURATION}일 ≥ 기준일(실행한 리야드 날짜) '
               f'그리고 {COL_PROGRESS} = 굴착 시작·재개(도로 통제 유형은 거르지 않음 — 통제 없음 포함). 날짜·기간이 비었거나 읽을 수 없는 건은 뺀다.')
# 39차: 받는 SHP에서 빼는 칸 — is_traffic_plan_required(위 이유), digdate·outfitdate·gis_riskiness·road_riskiness_name(채움 약 0~3 %),
# project_desc(긴 자유 글 — DBF만 키운다). 나머지 37개 칸은 원본 순서 그대로.
DROP_COLS = ('is_traffic_plan_required', 'digdate', 'outfitdate', 'gis_riskiness', 'road_riskiness_name', 'project_desc')
# 39차: 거르기 규칙 버전 — 올리면 원본 md5가 그대로여도 오늘 파일을 한 번 다시 만든다(--if-not-done도 건너뛰지 않음). 기록 키 = md5#rule{N}.
RULE_VERSION = 3  # 49차: 통제 없음도 포함
RULE_TAG = f'#rule{RULE_VERSION}'
# 39차(사용자 "⑥ 아마나 16종 속성에서 해당 지역으로"): 도시 = 아마나 하나. 관리자가 [도시 설정]에서 고른 값(cities.control_ammana)이
# 먼저, 없으면 도시 이름(한국어, 띄어쓰기 무시)에 든 낱말 → 아랍어 조각이 든 아마나가 정확히 하나일 때 그것(norm_ar로 맞춤).
COL_AMMANA = 'ammana'
AMMANA_KEYWORDS = {
    '제다': 'جدة', '메카': 'مكة', '메디나': 'المدينة', '타이프': 'الطائف', '카심': 'القصيم', '알아흐사': 'الأحساء', '하일': 'حائل',
    '아시르': 'عسير', '지잔': 'جاز', '나지란': 'نجران', '북부국경': 'الحدود الشمالية', '동부': 'الشرقية', '하프르알바틴': 'حفر الباطن',
    '타북': 'تبوك', '알자우프': 'الجوف', '알바하': 'الباحة',
}
NO_AMMANA = '통제정보 아마나를 [도시 설정]에서 골라 주세요'
NO_RIYADH = '리야드는 이 자료에 없습니다'  # 제공 스키마: 리야드는 RIPC 채널
AMMANA_GONE = '고른 아마나가 이번 원본에 없습니다 — [도시 설정]에서 다시 골라 주세요'

ROOT = 'KSA_조사관리'
CONTROL_DIR = '통제정보'  # 실제 자리 = 시스템/통제정보(compute.SystemFolders, SYSTEM_NEW)
RIYADH = dt.timezone(dt.timedelta(hours=3))
TIMEOUT = 120
# 12-07: 05:07·05:52 cron이 로그 한 줄 없이 45분(job 상한) 멈췄다 — TIMEOUT은 소켓 한 번 기다림이라 조금씩 오는 응답은 끝이 없다.
# 파일 하나 받는 전체 시간 상한(평소 gpkg 30초 안쪽). 넘으면 '실패'로 남기고 다음 cron(15분 뒤)이 다시 받는다.
DOWNLOAD_S = 600
PAR_EXPIRED = 'PAR 만료'
NO_PAR = 'PAR 없음 — [설정] → 통제정보(OCI)에 링크를 넣어 주세요'
BAD_PAR = 'PAR 모양이 맞지 않습니다 — [설정]에서 다시 넣어 주세요'
ABORT_ERROR = 'runner_failed — Actions 로그 확인'
NOT_FOUND = '원본 경로를 찾지 못했습니다(404) — 원본 경로가 바뀌었거나 PAR가 만료됐을 수 있습니다'
DBF_TEXT_BYTES = 254  # DBF 글자 칸 상한(UTF-8 바이트, 아랍어 약 127자) — 넘는 값은 글자 경계에서 자르고 개수를 남긴다(리뷰 m2)
BAD_RATIO = 0.5  # 리뷰 I3: 상태가 숫자가 아니거나 기간 끝 날짜를 못 읽은 비율이 이보다 크면 형식이 바뀐 것으로 보고 실패
HEX32 = re.compile(r'[0-9a-f]{32}')
SHP_EXT = ('.shp', '.shx', '.dbf', '.prj', '.cpg')


class DiggingError(RuntimeError):
    pass


class ParExpired(DiggingError):
    pass


def mask(text: str, par: str | None) -> str:
    """PAR 전체와 그 안의 토큰(/p/<토큰>/)을 *** 로."""
    if not par:
        return text
    out = text.replace(par, '***')
    m = re.search(r'/p/([^/]+)/', par)
    return out.replace(m.group(1), '***') if m and len(m.group(1)) >= 8 else out


def riyadh_today() -> str:
    return dt.datetime.now(RIYADH).date().isoformat()


def release_day(completed_at) -> str | None:
    """142차: 원본 반출 시각(_release.json completed_at, ISO) → 리야드 날짜. 못 읽으면 None."""
    try:
        t = dt.datetime.fromisoformat(str(completed_at).replace('Z', '+00:00'))
    except ValueError:
        return None
    return (t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)).astimezone(RIYADH).date().isoformat()


def fetch(par: str, rel: str, dest: str | None = None, opener=urllib.request.urlopen, clock=time.monotonic):
    """PAR + rel. dest가 없으면 바이트, 있으면 그 파일로 흘려 받고 md5(hex). 오류 글엔 URL을 넣지 않는다(rel만).
    401·403 = ParExpired, 404 = 원본 경로 없음(만료 PAR도 404를 줄 수 있어 글에 둘 다 적는다 — 리뷰 m7).
    전체가 DOWNLOAD_S를 넘으면 DiggingError(조각 사이에서 본다 — 조각 하나는 TIMEOUT이 끊는다)."""
    log.info('%s 받는 중', rel)
    start = clock()
    req = urllib.request.Request(par + rel, headers={'User-Agent': 'ksa-survey-ops'})
    try:
        r = opener(req, timeout=TIMEOUT)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise ParExpired(PAR_EXPIRED) from None
        if e.code == 404:
            raise DiggingError(f'{NOT_FOUND}: {rel}') from None
        raise DiggingError(f'OCI {rel} {e.code}') from None
    except (urllib.error.URLError, OSError):
        raise DiggingError(f'OCI {rel} 네트워크 오류') from None
    h, buf, size = hashlib.md5(), bytearray(), 0
    tmp = dest + '.part' if dest else None
    with r, (open(tmp, 'wb') if tmp else contextlib.nullcontext()) as out:
        while chunk := r.read(1 << 20):
            if clock() - start > DOWNLOAD_S:
                raise DiggingError(f'OCI {rel} 받기가 {DOWNLOAD_S // 60}분을 넘었습니다({size >> 20}MB에서 멈춤) — 다음 실행에서 다시 받습니다')
            size += len(chunk)
            if out:
                h.update(chunk)
                out.write(chunk)
            else:
                buf += chunk
    log.info('%s %dMB · %.0f초', rel, size >> 20, clock() - start)
    if not dest:
        return bytes(buf)
    os.replace(tmp, dest)
    return h.hexdigest()


def manifest_md5(manifest) -> tuple[str | None, bool]:
    """(md5, gpkg 것이 확실한가). 규격 문서를 못 봐서 모양을 가정하지 않고 찾는다: 이름에 'md5'가 든 칸의 32자 hex 중 같은 dict(또는 키
    경로)에 'gpkg'가 보이는 것이 하나뿐이면 그것(확실 — 내려받은 파일과 대조), 아니면 md5 값이 하나뿐이면 그것(변화 판단에만), 아니면 None."""
    found: list[tuple[str, bool]] = []  # (md5, gpkg 근처인가)

    def walk(x, path: str):
        if isinstance(x, dict):
            scalars = ' '.join(str(v) for v in x.values() if not isinstance(v, (dict, list))).lower()
            for k, v in x.items():
                kp = f'{path}/{k}'
                if 'md5' in str(k).lower() and isinstance(v, str) and HEX32.fullmatch(v.lower()):
                    found.append((v.lower(), 'gpkg' in kp.lower() or 'gpkg' in scalars))
                else:
                    walk(v, kp)
        elif isinstance(x, list):
            for i, v in enumerate(x):
                walk(v, f'{path}/{i}')

    walk(manifest, '')
    near = {v for v, g in found if g}
    if len(near) == 1:
        return near.pop(), True
    if len({v for v, _ in found}) == 1:
        return found[0][0], False
    return None, False



def source_key(manifest) -> tuple[str, bool]:
    """(변화 판단 키, 내려받은 gpkg와 대조할 md5인가). md5를 못 찾으면 manifest 전체의 md5."""
    md5, sure = manifest_md5(manifest)
    if md5:
        return md5, sure
    return 'manifest:' + hashlib.md5(json.dumps(manifest, sort_keys=True, ensure_ascii=False).encode()).hexdigest(), False


# ---- 거르기 ----

def _dates(s):
    import pandas as pd
    if pd.api.types.is_datetime64_any_dtype(s):
        d = s
    elif pd.api.types.is_numeric_dtype(s):
        v = pd.to_numeric(s, errors='coerce')
        unit = 'ms' if v.abs().median() >= 1e11 else 's'  # 리뷰 I3: epoch 초·밀리초를 크기로(1e11 초 = 5138년)
        d = pd.to_datetime(v, unit=unit, errors='coerce')
    else:
        d = pd.to_datetime(s.astype('string'), errors='coerce', format='mixed')
    if getattr(d.dt, 'tz', None) is not None:
        d = d.dt.tz_convert('Asia/Riyadh').dt.tz_localize(None)
    d = d.dt.normalize()
    return d.where((d >= pd.Timestamp('1990-01-01')) & (d <= pd.Timestamp('2100-12-31')))  # 히즈라력 해·epoch 오독은 못 읽은 것으로


def check_columns(fields) -> None:
    missing = [c for c in (COL_STATUS, COL_ISSUE, COL_DURATION, COL_PROGRESS, COL_CLOSE, COL_AMMANA) if c not in set(fields)]
    if missing:
        raise DiggingError(f'통제정보 원본에 필요한 칸이 없습니다: {", ".join(missing)} — 원본 규격이 바뀌었는지 확인해 주세요')


def active(gdf, today: str):
    """진행 중(허가 유효 + 기간 안) + 굴착 시작·재개 공사(FILTER_RULE — 49차: 도로 통제 유형은 거르지 않음). 기준일 당일에 끝나는 공사는 남긴다(≥).
    단계마다 건수와 status 값·건수를 로그로."""
    import pandas as pd
    check_columns(gdf.columns)
    code = pd.to_numeric(gdf[COL_STATUS], errors='coerce')
    end = _dates(gdf[COL_ISSUE]) + pd.to_timedelta(pd.to_numeric(gdf[COL_DURATION], errors='coerce'), unit=DURATION_UNIT)
    valid = code == VALID_STATUS
    bad = int((valid & end.isna()).sum())
    if valid.sum() and bad / valid.sum() > BAD_RATIO:  # 리뷰 I3: 히즈라력 글자 등 — 조용히 0건이 되지 않게
        raise DiggingError(f'{COL_ISSUE}·{COL_DURATION}을 읽지 못했습니다(유효 {int(valid.sum())}건 중 {bad}건) — 값 형식을 확인해 주세요')
    running = valid & end.notna() & (end.dt.normalize() >= pd.Timestamp(today))
    n_run = int(running.sum())
    prog = gdf[COL_PROGRESS].astype('string').str.strip()
    log.info('기간 안 %s 값·건수: %s', COL_PROGRESS, prog[running].fillna('(없음)').value_counts().to_dict())
    keep = running & ((prog == STATUS_STARTED) | prog.str.contains(STATUS_RESUME_PART, regex=False)).fillna(False)
    close = gdf[COL_CLOSE].astype('string').str.strip()
    names = {CLOSE_NONE: '통제 없음', CLOSE_PARTIAL: '부분 통제', CLOSE_FULL: '전면 통제'}
    by = close[keep].map(lambda v: names.get(v, v) if isinstance(v, str) else '(없음)').value_counts().to_dict()
    log.info('유효 %d건 → 기간 안 %d건 → 굴착 시작·재개 %d건 (도로 통제 유형별 — 거르지 않음: %s)', int(valid.sum()), n_run,
             int(keep.sum()), by)
    return gdf[keep.to_numpy()]


def read_active(path: str, today: str):
    """(원본 건수, 유효 건수, 진행 중 GeoDataFrame). 칸이 없으면 읽기 전에 실패. 상태 조건은 읽을 때 걸러 메모리를 아낀다(33만 건)."""
    import geopandas as gpd
    import pyogrio
    import pandas as pd
    info = pyogrio.read_info(path)
    check_columns(info['fields'])
    total = int(info['features'])
    st = pyogrio.read_dataframe(path, columns=[COL_STATUS], read_geometry=False)[COL_STATUS]
    st = st[st.notna() & (st.astype('string').str.strip() != '')]
    bad = int(pd.to_numeric(st, errors='coerce').isna().sum())
    if len(st) and bad / len(st) > BAD_RATIO:  # 리뷰 I3: 상태가 글자(아랍어 상태명 등)면 CAST가 0이 되어 조용히 0건
        raise DiggingError(f'{COL_STATUS} 값이 숫자가 아닙니다({len(st)}건 중 {bad}건) — 값 형식을 확인해 주세요')
    if bad:
        log.warning('%s 숫자가 아닌 값 %d건은 뺍니다', COL_STATUS, bad)
    cols = [f for f in info['fields'] if f not in DROP_COLS]  # 39차: 뺄 칸은 읽지도 않는다
    gdf = gpd.read_file(path, engine='pyogrio', columns=cols, where=f'CAST("{COL_STATUS}" AS INTEGER) = {VALID_STATUS}')
    if gdf.crs is None:
        gdf = gdf.set_crs(4326)
    elif gdf.crs.to_epsg() != 4326:
        gdf = gdf.to_crs(4326)
    if total and not len(gdf):
        raise DiggingError(f'{COL_STATUS} = {VALID_STATUS}인 행이 없습니다(원본 {total}건) — 값 형식을 확인해 주세요')
    if len(gdf):
        dur = pd.to_numeric(gdf[COL_DURATION], errors='coerce')
        log.info('기간(%s) 분포 — 최소 %s · 중앙 %s · 최대 %s (단위 %s로 가정)', COL_DURATION, dur.min(), dur.median(), dur.max(),
                 DURATION_UNIT)
    out = active(gdf, today)
    if len(gdf) and not len(out):
        raise DiggingError(f'진행 중인 공사가 0건입니다(유효 {len(gdf)}건) — {COL_ISSUE}·{COL_DURATION}·{COL_PROGRESS} 형식·단위를 '
                           '확인해 주세요')
    return total, len(gdf), out


# ---- 도시 → 아마나 · SHP zip ----

def norm_ar(s) -> str:
    """아랍어 비교용: 앞뒤 공백·타트윌(ـ) 빼고 أإآ→ا, ة→ه, ى→ي, 공백 하나로."""
    t = str(s or '').replace('ـ', '').translate(str.maketrans('أإآةى', 'اااهي'))
    return ' '.join(t.split())


def ammana_counts(path: str) -> dict[str, int]:
    """원본 전체의 아마나 값(앞뒤 다듬음)·건수 — [도시 설정] 고르기 목록용."""
    import pyogrio
    col = pyogrio.read_dataframe(path, columns=[COL_AMMANA], read_geometry=False)[COL_AMMANA].astype('string').str.strip()
    return {str(k): int(v) for k, v in col[col.notna() & (col != '')].value_counts().items()}


def pick_ammana(name: str, choice: str | None, values) -> tuple[str | None, str | None]:
    """(아마나 값, '없음' 이유). 관리자가 고른 값이 먼저(이번 원본에 없으면 이유), 아니면 도시 이름 낱말로 정확히 하나.
    norm_ar가 같은 표기들(أ/ا·ة/ه 등)은 아마나 하나로 본다 — 자동에서 모호로 치지 않고, 거를 때도 norm_ar로 맞춰 둘 다 담는다(리뷰 I1)."""
    values = list(values)
    if choice and choice.strip():
        want = norm_ar(choice)
        hit = [v for v in values if norm_ar(v) == want]
        return (hit[0], None) if hit else (None, AMMANA_GONE)
    key = re.sub(r'\s+', '', str(name))
    if '리야드' in key or 'riyadh' in key.lower():
        return None, NO_RIYADH
    parts = {norm_ar(ar) for ko, ar in AMMANA_KEYWORDS.items() if ko in key}
    hit = [v for v in values if any(p in norm_ar(v) for p in parts)]
    return (hit[0], None) if len({norm_ar(v) for v in hit}) == 1 else (None, NO_AMMANA)


def shp_names(cols: list[str]) -> list[str]:
    """DBF 칸 이름(10자, ASCII). 영문이면 앞 10자, 아니면 F01… — 겹치면 뒤에 _2… 원래 이름은 fields.csv에."""
    out: list[str] = []
    used: set[str] = set()
    for i, c in enumerate(cols, 1):
        base = str(c)[:10] if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', str(c)) else f'F{i:02d}'
        name, k = base, 1
        while name.lower() in used:
            k += 1
            name = f'{base[:10 - len(str(k)) - 1]}_{k}'
        used.add(name.lower())
        out.append(name)
    return out


def safe_name(s: str) -> str:
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', s).strip() or '_'


def _cut(v, counter: list[int]):
    if isinstance(v, str) and len(b := v.encode('utf-8')) > DBF_TEXT_BYTES:
        counter[0] += 1
        return b[:DBF_TEXT_BYTES].decode('utf-8', 'ignore')  # 글자 경계에서
    return v


def write_zip(sub, base: str, outdir: str) -> tuple[str, int]:
    """(zip 경로, 잘린 글자 값 수). SHP(.shp/.shx/.dbf/.prj/.cpg, UTF-8) + fields.csv(DBF 이름 → 원래 이름)를 base.zip으로.
    날짜·시각 칸은 ISO 글자로(DBF 날짜는 시각을 잃는다). 글자 값은 DBF 상한 254바이트까지(리뷰 m2)."""
    import pandas as pd
    geom = sub.geometry.name
    sub = sub[sub.geometry.notna() & ~sub.geometry.is_empty]
    cols = [c for c in sub.columns if c != geom]
    names = shp_names(cols)
    cut = [0]
    out = sub.rename(columns=dict(zip(cols, names)))
    for n in names:
        if pd.api.types.is_datetime64_any_dtype(out[n]):
            out[n] = out[n].dt.strftime('%Y-%m-%dT%H:%M:%S').where(out[n].notna(), None)
        elif out[n].dtype == object or pd.api.types.is_string_dtype(out[n]):
            out[n] = out[n].map(lambda v: _cut(v.isoformat() if isinstance(v, (dt.date, dt.datetime)) else v, cut))
    d = tempfile.mkdtemp(prefix='shp_', dir=outdir)
    try:
        shp = os.path.join(d, base + '.shp')
        out.to_file(shp, engine='pyogrio', encoding='UTF-8')
        fields = os.path.join(d, 'fields.csv')
        with open(fields, 'w', encoding='utf-8-sig', newline='') as f:
            w = csv.writer(f)
            w.writerow(['shp_field', 'original_name'])
            w.writerows(zip(names, cols))
        zp = os.path.join(outdir, base + '.zip')
        with zipfile.ZipFile(zp, 'w', zipfile.ZIP_DEFLATED) as zf:
            for ext in SHP_EXT:
                p = os.path.join(d, base + ext)
                if os.path.exists(p):
                    zf.write(p, base + ext)
            zf.write(fields, 'fields.csv')
        return zp, cut[0]
    finally:
        shutil.rmtree(d, ignore_errors=True)


# ---- 한 번 실행 ----

def run(day: str, supa, drive, workdir: str, opener=urllib.request.urlopen, if_not_done: bool = False) -> dict:
    """{'day', 'status'(완료|실패|건너뜀), 'error', 'total', 'kept', 'cities': [...]} — 건너뜀 말고는 control_info_record로 남긴다.
    if_not_done(cron): 오늘이 이미 '완료'이고 바운더리 있는 모든 도시에 오늘 결과('완료'·'없음')가 있으면 아무것도 안 하고 '건너뜀'(리뷰 m8)."""
    dday = day.replace('-', '')
    log.info('%s 시작%s', day, ' (cron — 오늘 기록 확인)' if if_not_done else '')
    if if_not_done:
        t = supa.rpc('control_info_today', {'p_day': day}) or {}
        ids = {c['id'] for c in supa.rpc('control_info_cities', {}) or []}
        last = supa.rpc('control_info_last', {}) or {}
        same_rule = str(last.get('md5') or '').endswith(RULE_TAG)  # 39차: 옛 규칙 결과면 다시
        # 142차(사용자 「통제 정보 업데이트도 아침 6시에는 끝나야 돼」): cron을 05시대로 당겼다 — 반출(05:00) 전에 돌아 어제 원본으로
        # 만든 '완료'면 건너뛰지 않고 다시(오늘 반출된 원본을 받을 때까지 다음 cron이 또 본다).
        fresh = release_day(last.get('release')) == day
        if t.get('status') == '완료' and ids <= set(t.get('cities') or []) and same_rule and fresh:
            log.info('%s: 오늘 이미 완료 — 건너뜀', day)
            return {'day': day, 'status': '건너뜀', 'error': None, 'total': None, 'kept': None, 'cities': []}
    par = supa.rpc('control_info_par', {}) or ''
    if par and os.environ.get('GITHUB_ACTIONS') == 'true':  # Actions 로그에서도 가린다(값은 GitHub만 본다)
        print(f'::add-mask::{par}')
        if m := re.search(r'/p/([^/]+)/', par):
            print(f'::add-mask::{m.group(1)}')
    supa.rpc('control_info_run_start', {'p_day': day})
    meta: dict = {'release': None, 'md5': None, 'total': None, 'kept': None}

    def record(status: str, error: str | None = None, rows: list[dict] | None = None) -> dict:
        error = mask(error, par)[:500] if error else None
        supa.rpc('control_info_record', {'p_day': day, 'p_status': status, 'p_error': error, 'p_release': meta['release'],
                                         'p_md5': meta['md5'], 'p_total': meta['total'], 'p_kept': meta['kept'],
                                         'p_cities': rows or []})
        (log.error if status == '실패' else log.info)('%s: %s%s', day, status, f' — {error}' if error else '')
        if status == '실패':  # 12-17 점검: 관리자 알림(오류 글은 이미 PAR를 가림)
            report(supa, PLACE, f'{day} 통제정보 받기 실패 — 웹 [설정] [지금 받기]로 다시 받아 주세요(PAR 만료면 새 PAR 입력)',
                   error or '')
        return {'day': day, 'status': status, 'error': error, 'total': meta['total'], 'kept': meta['kept'], 'cities': rows or []}

    if not par:
        return record('실패', NO_PAR)
    if not PAR_RE.fullmatch(par):
        return record('실패', BAD_PAR)
    tmp = None
    try:
        manifest = json.loads(fetch(par, MANIFEST, opener=opener))
        try:
            meta['release'] = json.loads(fetch(par, RELEASE, opener=opener)).get('completed_at')
        except ParExpired:
            raise
        except (DiggingError, ValueError, AttributeError):
            log.warning('_release.json 못 읽음 — manifest만으로 원본 변화 판단(로그용)')
        key, verify = source_key(manifest)
        meta['md5'] = key + RULE_TAG  # 39차: 원본 + 규칙 버전 — 규칙이 바뀌면 '갱신 없음'이 아니다
        cities = supa.rpc('control_info_cities', {}) or []  # 39차: 바운더리 없어도 — 아마나로 나눈다
        last = supa.rpc('control_info_last', {}) or {}
        if last.get('md5') == meta['md5'] and last.get('release') == meta['release']:  # 리뷰 I2: 건너뛰지 않는다 — 필터는 날짜에 따라 다르다
            log.info('원본 갱신 없음(필터만 다시) — %s', meta['release'] or key)
        os.makedirs(workdir, exist_ok=True)
        tmp = tempfile.mkdtemp(prefix='dig_', dir=workdir)
        path = os.path.join(tmp, 'digging.gpkg')
        got = fetch(par, GPKG, dest=path, opener=opener)
        if verify and got != key:
            raise DiggingError('내려받은 gpkg md5가 manifest와 다릅니다 — 다음 실행에서 다시 받습니다')
        total, valid, gdf = read_active(path, day)
        meta['total'], meta['kept'] = total, len(gdf)
        log.info('원본 %d건 → 유효(%s=%d) %d건 → 진행 중·굴착 시작·재개 %d건 (%s)', total, COL_STATUS, VALID_STATUS, valid, len(gdf),
                 FILTER_RULE)
        counts = ammana_counts(path)
        log.info('아마나 %d종: %s', len(counts), counts)
        supa.rpc('control_info_ammana_record', {'p_day': day, 'p_values': [{'value': k, 'count': v} for k, v in counts.items()]})
        os.remove(path)
        amm = gdf[COL_AMMANA].astype('string').fillna('').map(norm_ar)  # 리뷰 I1: 표기가 달라도 같은 아마나면 같이
        rows, failed, folder, cut = [], 0, None, 0
        for c in cities:
            try:
                value, why = pick_ammana(c['name'], c.get('ammana'), counts)
                if why:
                    rows.append({'city_id': c['id'], 'status': '없음', 'count': 0, 'error': why})
                    log.warning('%s: %s', c['name'], why)
                    continue
                sub = gdf[(amm == norm_ar(value)).to_numpy()]
                log.info('%s → 아마나 %s', c['name'], value)
                if len(sub) == 0:
                    rows.append({'city_id': c['id'], 'status': '없음', 'count': 0})
                    continue
                name = f'{safe_name(c["name"])}_통제구간_{dday}'  # 42차(사용자 "파일명은 {도시}_통제구간_{날짜}.zip") — 안 파일도 같은 이름, 옛 Drive 파일은 그대로
                zp, n = write_zip(sub, name, tmp)
                cut += n
                folder = folder or drive.ensure_path([ROOT, CONTROL_DIR, dday])
                fid = drive.upload(folder, name + '.zip', zp)
                if not fid:
                    raise DiggingError('Drive 파일 id를 받지 못했습니다')
                rows.append({'city_id': c['id'], 'status': '완료', 'count': len(sub), 'file_name': name + '.zip',
                             'file_id': fid, 'size': os.path.getsize(zp)})
                log.info('%s: %d건 · %d바이트', c['name'], len(sub), os.path.getsize(zp))
                os.remove(zp)
            except Exception as e:  # 한 도시 실패는 기록하고 다음 도시로
                failed += 1
                rows.append({'city_id': c['id'], 'status': '실패', 'error': mask(f'{type(e).__name__}: {e}', par)[:500]})
        if need := [r for r in rows if r['status'] == '없음' and r.get('error')]:  # 리뷰 m1: 설정 필요한 도시를 실행 로그에도
            log.warning('없음(설정 필요) %d개 도시 — %s', len(need), ', '.join(sorted({r['error'] for r in need})))
        if cut:
            log.warning('DBF 글자 칸 %d바이트를 넘어 잘린 글자 값 %d개 — 원문은 원본 gpkg에', DBF_TEXT_BYTES, cut)
        return record('실패' if failed else '완료', f'{failed}개 도시 실패' if failed else None, rows)
    except ParExpired:
        return record('실패', PAR_EXPIRED)
    except DiggingError as e:  # 우리가 쓴 한국어 이유 그대로
        return record('실패', str(e))
    except Exception as e:
        return record('실패', f'{type(e).__name__}: {e}')
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)


def make_supa(url: str, key: str):  # 테스트가 바꿔 끼운다
    from .supa import Supa
    return Supa(url, key)


def make_drive(cid: str, secret: str, refresh: str):
    from .compute import SystemFolders
    from .google import Drive, Google
    return SystemFolders(Drive(Google(cid, secret, refresh)))


def main(argv: list[str] | None = None) -> int:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
    ap = argparse.ArgumentParser(prog='python -m ci.digging')
    ap.add_argument('--workdir', default='.cache/digging')
    ap.add_argument('--abort', action='store_true', help="워크플로 실패·취소 뒤: 오늘의 '대기'·'받는 중'을 실패로")
    ap.add_argument('--if-not-done', action='store_true', help="cron: 오늘 이미 '완료'면 건너뜀")
    a = ap.parse_args(argv)
    env = os.environ
    miss = [k for k in ('SUPABASE_URL', 'SUPABASE_SERVICE_KEY') if not env.get(k)]
    if not a.abort:
        miss += [k for k in ('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN') if not env.get(k)]
    if miss:
        print('환경 변수 없음: ' + ', '.join(miss), file=sys.stderr)  # 이름만
        return 2
    supa = make_supa(env['SUPABASE_URL'], env['SUPABASE_SERVICE_KEY'])
    if a.abort:
        # 12-17 점검: 자정을 넘겨 끝난 실행도 닫게 어제·오늘 둘 다(더 오래된 '대기'·'받는 중'은 서버 pg_cron 정리가)
        today = riyadh_today()
        days = [(dt.date.fromisoformat(today) - dt.timedelta(days=1)).isoformat(), today]
        n = sum(int(supa.rpc('control_info_abort', {'p_day': d, 'p_error': ABORT_ERROR}) or 0) for d in days)
        print(json.dumps({'aborted': n}))
        if n:
            report(supa, PLACE, '통제정보 러너가 중간에 끝났습니다 — 웹 [설정] [지금 받기]로 다시 받아 주세요', f'{n}건 실패로 닫음')
        return 0
    drive = make_drive(env['GOOGLE_CLIENT_ID'], env['GOOGLE_CLIENT_SECRET'], env['GOOGLE_REFRESH_TOKEN'])
    res = run(riyadh_today(), supa, drive, a.workdir, if_not_done=a.if_not_done)
    print(json.dumps({k: res[k] for k in ('day', 'status', 'error', 'total', 'kept')}, ensure_ascii=False))
    return 0 if res['status'] in ('완료', '건너뜀') else 1


if __name__ == '__main__':
    sys.exit(main())
