"""계산 결과 → 구글 시트(도시 이름 탭) 기록 (Plan 4 T7, spec §8).

머리 줄 찾기는 web/js/lib/sheet.js 와 같다: 'SRC_FILE'이 든 줄 = 바운더리 표 머리(이름이 그 줄에 없으면 바로 위 줄),
'일자'가 든 줄 = 일자×조사자 표 머리(오른쪽 이름들, 빈 칸에서 끝, 합계·Total 건너뜀).
정해진 열·칸만 값으로 쓴다(USER_ENTERED, values.batchUpdate 한 번) — 시트에만 있는 행·열·서식은 안 건드린다.
"""
from __future__ import annotations

import datetime as dt
import re

COLS = {'assignee': '조사자', 'length_km': '연장(km)', 'status': '조사관리', 'start': '조사시작일', 'end': '조사완료일'}
TOTAL_LABELS = {'합계', 'Total'}
STATUSES = {'진행예정', '진행중', '완료'}
# 시트 철자 → 앱 이름(대소문자 무시). web/js/ui/sheet_import.js NAME_ALIASES·sheet_write.ts와 같아야 한다(공유 벡터가 확인).
NAME_ALIASES = {'USMAN': '우스만', 'MALIK1': '말릭1', 'MALIK2': '말릭2'}
# 괄호는 요일 한 글자만 — '2026. 9. 1(군사지역 재조사)'는 사람 메모(재리뷰 R1). re.ASCII = JS \d와 같게.
_DATE = re.compile(r'(\d{4})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})\s*\.?\s*(\([월화수목금토일]\))?', re.ASCII)
_NUM = re.compile(r'-?\d[\d,]*(\.\d+)?', re.ASCII)
WEEKDAY = '월화수목금토일'


def _idx(row: list, name: str) -> int:
    # 173차: 영문 머리글은 대소문자 무시(제다 V37 'src_file') — sheet_write.ts idx와 같게
    return next((j for j, c in enumerate(row) if str(c).strip().upper() == name.upper()), -1)


def _find_row(grid: list[list], marker: str) -> int:
    return next((i for i, r in enumerate(grid) if _idx(r, marker) != -1), -1)


def _idx_around(grid: list[list], i: int, name: str) -> int:
    j = _idx(grid[i], name)
    return j if j != -1 or i == 0 else _idx(grid[i - 1], name)


def _cell(grid: list[list], i: int, j: int) -> str:
    return str(grid[i][j]).strip() if i < len(grid) and 0 <= j < len(grid[i]) else ''


def _col(j: int) -> str:
    s = ''
    j += 1
    while j:
        j, r = divmod(j - 1, 26)
        s = chr(65 + r) + s
    return s


def _a1(rng: str) -> tuple[int, int]:
    """"'탭'!B7" → (6, 1)."""
    col, row = re.fullmatch(r'([A-Z]+)(\d+)', rng.rsplit('!', 1)[1]).groups()
    j = 0
    for ch in col:
        j = j * 26 + ord(ch) - 64
    return int(row) - 1, j - 1


def _iso(raw: str) -> str | None:
    """'YYYY-MM-DD(요일)'·'YYYY-M-D' → ISO, 아니면 None."""
    m = re.fullmatch(r'(\d{4})-(\d{1,2})-(\d{1,2})', re.sub(r'\([^)]*\)\s*$', '', raw).strip(), re.ASCII)
    if not m:
        return None
    try:
        return dt.date(*map(int, m.groups())).isoformat()
    except ValueError:
        return None


def _dot(iso: str | None) -> str:
    if not iso:
        return ''
    d = dt.date.fromisoformat(iso)
    return f'{d.year}. {d.month}. {d.day}'


def _value(key: str, v):
    if v is None:
        return ''
    if key in ('start', 'end'):
        return _dot(v)
    if key == 'length_km':
        return round(float(v), 1)
    return v


def _app_shaped(key: str, cur: str, users) -> bool:
    """앱이 쓰는 모양의 값인지 — 앱 값이 비었을 때 이런 칸만 비운다(사람 메모 '군사지역' 등은 절대 안 지움)."""
    if key == 'assignee':
        return cur in users or cur.upper() in NAME_ALIASES
    if key in ('start', 'end'):
        return _DATE.fullmatch(cur) is not None
    if key == 'length_km':
        return _NUM.fullmatch(cur) is not None
    return cur in STATUSES


def _date_iso(s: str) -> str | None:
    m = _DATE.fullmatch(s.strip())
    return f'{m[1]}-{int(m[2]):02d}-{int(m[3]):02d}' if m else None


def same(cur: str, v) -> bool:
    """시트에 지금 보이는 값과 같은지(sheet_upload.ts same()과 같다) — 숫자는 숫자로, 날짜는 ISO로 비교."""
    if isinstance(v, (int, float)):
        try:
            return cur != '' and float(cur.replace(',', '')) == v
        except ValueError:
            return False
    a, b = _date_iso(cur), _date_iso(str(v))
    if a and b:
        return a == b
    return cur == str(v).strip()


def write_city(sheets, sheet_id: str, city: str, rows: list[dict], daily: dict, users=(),
               tab_title: str | None = None) -> list[str]:
    """rows = [{bid, assignee, length_km, status, start, end}] (날짜 ISO 또는 None), daily = {(YYYY-MM-DD, 이름): km}.
    users = 사용자 이름 전부(앱 값이 빈 조사자 칸을 비울지 가른다). tab_title = 쓸 탭(cities.sheet_tab), 없으면 도시 이름.
    돌려주는 것 = 경고 목록. 탭이 없으면 아무것도 안 쓴다."""
    title = tab_title or city
    titles = [s['properties']['title'] for s in sheets.meta(sheet_id).get('sheets', [])]
    if title not in titles:
        # 12-17(사용자 「아직 메카 하지도 않고 데이터 업로드도 안 하는데 왜 오류를 줘」): 아직 시작 안 한 도시(일일 거리 없음)가
        # 탭이 없는 건 정상 — 조용히 건너뛴다. 탭 이름을 정해 뒀는데 없거나, 조사 기록이 생겼는데 탭이 없을 때만 알린다.
        return [f'시트 탭 없음({title}) — 시트 기록 건너뜀'] if (tab_title or daily) else []
    tab = "'" + title.replace("'", "''") + "'"
    grid = sheets.get(sheet_id, tab)
    data, warnings = plan(grid, tab, rows, daily, users)
    # 바뀐 칸만 보낸다(재리뷰 R3) — 같은 값을 매일 다시 쓰지 않게(그 열의 수식·수정 기록 보호)
    data = [d for d in data if not same(_cell(grid, *_a1(d['range'])), d['values'][0][0])]
    if data:
        sheets.batch_update(sheet_id, data)
    return warnings


def _daily_header(grid: list[list]) -> tuple[int, int, list[tuple[str, int]]]:
    """'일자' 머리 줄 → (줄, 일자 열, [(이름, 열)]) — 빈 칸에서 끝, 합계·Total 건너뜀. 없으면 (-1, -1, [])."""
    d = _find_row(grid, '일자')
    if d == -1:
        return -1, -1, []
    day_j = _idx(grid[d], '일자')
    out = []
    j = day_j + 1
    while _cell(grid, d, j):
        if _cell(grid, d, j) not in TOTAL_LABELS:
            out.append((_cell(grid, d, j), j))
        j += 1
    return d, day_j, out


def plan(grid: list[list], tab: str, rows: list[dict], daily: dict, users=()) -> tuple[list[dict], list[str]]:
    """write_city의 몸통(시트 호출 없음) — 쓸 칸 [{range, values}]와 경고. tab = 따옴표 붙은 A1 탭 이름.
    users = 사용자 이름 전부. TS 포트 = supabase/functions/upload-session/sheet_write.ts, 둘은
    tests/sheet_write_vector.json으로 같은 답을 낸다."""
    users = set(users)
    warnings: list[str] = []
    data: list[dict] = []

    def put(i: int, j: int, v) -> None:
        data.append({'range': f'{tab}!{_col(j)}{i + 1}', 'values': [[v]]})

    h = _find_row(grid, 'SRC_FILE')
    bid_j = -1 if h == -1 else _idx(grid[h], 'SRC_FILE')
    if h == -1:  # 리야드 1차 탭처럼 SRC_FILE 줄 없이 라벨 줄(NO|바운더리|…|조사관리)만 — web/js/lib/sheet.js와 같게
        h = next((i for i, r in enumerate(grid) if _idx(r, '바운더리') != -1 and _idx(r, '조사관리') != -1), -1)
        bid_j = -1 if h == -1 else _idx(grid[h], '바운더리')
    # 별칭: 시트가 USMAN으로 쓰고 앱 이름(우스만)은 시트에 없으면 시트 철자로 쓴다(중복 이름 열·조사자 칸 바꿔쓰기 없음)
    a_j = -1 if h == -1 else _idx_around(grid, h, COLS['assignee'])
    on_sheet = {n for n, _ in _daily_header(grid)[2]}
    if a_j != -1:
        on_sheet |= {_cell(grid, i, a_j) for i in range(h + 1, len(grid))} - {''}
    spell: dict[str, str] = {}
    for n in sorted(on_sheet):
        a = NAME_ALIASES.get(n.upper())
        if a and a not in on_sheet:
            spell.setdefault(a, n)
    if spell:
        rows = [dict(r, assignee=spell.get(r.get('assignee'), r.get('assignee'))) for r in rows]
        daily = {(day, spell.get(n, n)): km for (day, n), km in daily.items()}
    kept = 0

    if h == -1:
        warnings.append('시트에 SRC_FILE 머리 줄 없음 — 바운더리 표 기록 건너뜀')
    else:
        no_j = _idx_around(grid, h, 'NO')
        cols = {k: _idx_around(grid, h, name) for k, name in COLS.items()}
        missing = [COLS[k] for k, j in cols.items() if j == -1]
        if missing:
            warnings.append(f'시트에 열 없음: {", ".join(missing)} — 그 열은 기록 안 함')
        cols = {k: j for k, j in cols.items() if j != -1}
        where: dict[str, int] = {}
        last = h
        for i in range(h + 1, len(grid)):
            b = _cell(grid, i, bid_j)
            if not b:
                continue
            last = i
            if b in where:
                warnings.append(f'시트에 SRC_FILE 중복: {b} — 첫 줄({where[b] + 1})만 기록')
            else:
                where[b] = i
        try:
            no = int(_cell(grid, last, no_j)) if last > h and no_j != -1 else 0
        except ValueError:
            no = sum(1 for i in range(h + 1, last + 1) if _cell(grid, i, bid_j))
        added = []
        for r in rows:
            i = where.get(r['bid'])
            if i is None:
                last += 1
                while any(_cell(grid, last, j) for j in [bid_j, no_j, *cols.values()] if j != -1):
                    last += 1  # 표 아래 사람이 쓴 칸(잔여 라벨·메모)은 덮지 않는다
                no += 1
                i = last
                added.append(r['bid'])
                put(i, bid_j, r['bid'])
                if no_j != -1:
                    put(i, no_j, no)
            for k, j in cols.items():
                v = _value(k, r.get(k))
                cur = _cell(grid, i, j)
                if v == '' and cur and not _app_shaped(k, cur, users):
                    kept += 1  # 사람이 쓴 글자 — 앱 값이 비어도 지우지 않는다
                    continue
                put(i, j, v)
        if added:
            warnings.append(f'시트에 없던 바운더리 {len(added)}개 표 끝에 추가: {", ".join(added[:10])}')
        if kept:
            warnings.append(f'앱에 값이 없어 시트 값을 그대로 둔 칸 {kept}개')

    if daily:
        d, day_j, header = _daily_header(grid)
        if d == -1:
            warnings.append("시트에 '일자' 머리 줄 없음 — 일일 조사거리 기록 건너뜀")
        else:
            names: dict[str, int] = {}
            for n, j in header:
                names.setdefault(n, j)
            j = day_j + 1
            while _cell(grid, d, j):
                j += 1
            day_rows: dict[str, int] = {}
            last_day = d
            for i in range(d + 1, len(grid)):
                iso = _iso(_cell(grid, i, day_j))
                if iso:
                    day_rows.setdefault(iso, i)
                    last_day = i
            for (day, name), km in sorted(daily.items()):
                if day not in day_rows:
                    last_day += 1
                    while _cell(grid, last_day, day_j):  # 날짜 아닌 메모 칸은 덮지 않는다
                        last_day += 1
                    day_rows[day] = last_day
                    put(last_day, day_j, f'{day}({WEEKDAY[dt.date.fromisoformat(day).weekday()]})')
                if name not in names:
                    if any(_cell(grid, i, j) for i in range(d, len(grid))):
                        # 표 바로 오른쪽 열이 비어 있지 않음(SQL 헬퍼 등) — 사람 칸을 덮지 않고 건너뜀
                        warnings.append(f'시트 일자 표 오른쪽에 빈 열 없음 — {name} 일일 조사거리 기록 건너뜀')
                        names[name] = -1
                    else:
                        names[name] = j
                        put(d, j, name)
                        j += 1
                if names[name] == -1:
                    continue
                put(day_rows[day], names[name], round(float(km), 1))

    return data, warnings
