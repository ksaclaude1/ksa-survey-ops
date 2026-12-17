"""ci.sheet.write_city — 가짜 Sheets(메모리 격자)로. 진짜 Google API는 안 부른다."""
import re

from ci.sheet import write_city


class FakeSheets:
    def __init__(self, tabs: dict[str, list[list]]):
        self.tabs = tabs
        self.calls: list[list[dict]] = []

    def meta(self, sheet_id):
        return {'sheets': [{'properties': {'title': t}} for t in self.tabs]}

    def get(self, sheet_id, rng):
        return [list(r) for r in self.tabs[rng.strip("'").replace("''", "'")]]

    def batch_update(self, sheet_id, data):
        self.calls.append(data)
        for d in data:
            tab, a1 = d['range'].rsplit('!', 1)
            col, row = re.fullmatch(r'([A-Z]+)(\d+)', a1).groups()
            j = 0
            for ch in col:
                j = j * 26 + ord(ch) - 64
            grid = self.tabs[tab.strip("'")]
            i, j = int(row) - 1, j - 1
            while len(grid) <= i:
                grid.append([])
            while len(grid[i]) <= j:
                grid[i].append('')
            grid[i][j] = d['values'][0][0]


def _grid():
    # 실제 리야드 탭 모양 축소판(익명): 요약 줄 → 라벨 줄(NO·바운더리·…·일자·이름) → SRC_FILE 줄, 일자 표가 오른쪽에 붙음,
    # 한 칸 띄고 M열에 SQL 헬퍼(SRC_FILE 줄부터 끝까지), 표 아래 줄에 잔여 라벨 '조사완료일'(G)과 ')'(M) — 실제 G347·W열 모양
    return [
        ['K', '전체 연장', '', '', '', '', '', '', '', '', '', '', ''],
        ['NO', '바운더리', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '비고', '일자', '조사자1', '조사자2', '', ''],
        ['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '', '2026-11-03(화)', '61', '62', '',
         '"SRC_FILE" in ('],
        ['1', 'RY_99_000', '조사자3', '55.5', '완료', '2026. 10. 12', '2026. 10. 13', '메모', '2026-11-04(수)', '', '', '',
         "'RY_99_000',"],
        ['2', 'RY_99_001', '조사자1', '12.0', '진행중', '2026. 9. 14', '', '', '', '', '', '', "'RY_99_001'"],
        ['', '', '', '', '', '', '조사완료일', '', '', '', '', '', ')'],
    ]


ROW = {'bid': 'RY_99_001', 'assignee': '조사자1', 'length_km': 12.04, 'status': '완료', 'start': '2026-09-14',
       'end': '2026-11-05'}


def test_missing_tab_quiet_for_city_not_started():
    """12-17: 조사 기록 없는 도시(메카처럼 아직 시작 전)는 탭이 없어도 경고 없음 — 탭 이름을 정해 뒀으면 경고."""
    s = FakeSheets({'리야드': _grid()})
    assert write_city(s, 'sid', '메카', [ROW], {}) == []
    assert write_city(s, 'sid', '메카', [ROW], {}, tab_title='메카탭')[0].startswith('시트 탭 없음(메카탭)')
    assert s.calls == []


def test_missing_tab_warns_no_write():
    s = FakeSheets({'다른도시': _grid()})
    w = write_city(s, 'sid', '리야드', [ROW], {('2026-11-05', '조사자1'): 50.0})
    assert w and '리야드' in w[0]
    assert s.calls == []
    # SRC_FILE 줄도 일자 줄도 없는 탭: 경고, 아무것도 안 씀
    s = FakeSheets({'리야드': [['a', 'b'], ['1', '2']]})
    w = write_city(s, 'sid', '리야드', [ROW], {('2026-11-05', '조사자1'): 50.0})
    assert any('SRC_FILE' in x for x in w) and any('일자' in x for x in w)
    assert s.calls == [] and s.tabs['리야드'] == [['a', 'b'], ['1', '2']]


def test_updates_only_known_columns():
    s = FakeSheets({'리야드': _grid()})
    before = _grid()
    assert write_city(s, 'sid', '리야드', [ROW], {}) == []
    g = s.tabs['리야드']
    assert g[4][2:7] == ['조사자1', '12.0', '완료', '2026. 9. 14', '2026. 11. 5']  # 같은 값(12.0·조사자1·시작일)은 다시 안 씀
    for i, row in enumerate(before):  # 그 다섯 칸 말고는 그대로(NO·SRC_FILE·비고·일자 표·다른 행)
        for j, v in enumerate(row):
            if not (i == 4 and 2 <= j <= 6):
                assert g[i][j] == v, (i, j)


def test_appends_new_bid_row():
    s = FakeSheets({'리야드': _grid()})
    new = {'bid': 'RY_99_009', 'assignee': None, 'length_km': 3.0, 'status': '진행예정', 'start': None, 'end': None}
    new2 = dict(new, bid='RY_99_010')
    w = write_city(s, 'sid', '리야드', [ROW, new, new2], {})
    assert any('RY_99_009' in x for x in w)
    g = s.tabs['리야드']
    assert g[5][6] == '조사완료일' and g[5][12] == ')'  # 표 아래 잔여 줄은 그대로(덮지 않고 그 다음 줄에)
    assert g[6] == [3, 'RY_99_009', '', 3.0, '진행예정']  # 빈 칸('')은 보내지 않음(재리뷰 R3)
    assert g[7][:2] == [4, 'RY_99_010']


def test_daily_cell_and_new_date_row():
    s = FakeSheets({'리야드': _grid()})
    w = write_city(s, 'sid', '리야드', [], {('2026-11-04', '조사자2'): 81.26, ('2026-11-05', '조사자1'): 50.0,
                                             ('2026-11-05', '조사자4'): 12.0, ('2026-11-05', '조사자5'): 7.0})
    g = s.tabs['리야드']
    assert g[3][8:11] == ['2026-11-04(수)', '', 81.3]  # 있는 날짜 행·이름 열 → 그 칸만
    assert g[4][8] == '2026-11-05(목)'  # 없는 날짜 행 → 표 끝에
    assert g[4][9] == 50.0
    assert g[1][11] == '조사자4' and g[4][11] == 12.0  # 없는 이름 열 → 표 바로 오른쪽 빈 열에
    # 그다음 열(M)은 SQL 헬퍼가 있어 조사자5는 경고만, 칸은 그대로
    assert any('조사자5' in x for x in w)
    assert g[1][12] == '' and g[4][12] == "'RY_99_001'" and g[2][12] == '"SRC_FILE" in ('
    assert g[2][9:11] == ['61', '62']  # 다른 날짜 칸은 그대로


def test_one_batch_update_call():
    s = FakeSheets({'리야드': _grid()})
    write_city(s, 'sid', '리야드', [ROW], {('2026-11-05', '조사자1'): 50.0})
    assert len(s.calls) == 1
    assert all(d['range'].startswith("'리야드'!") for d in s.calls[0])


def test_shared_vector_matches_ts_port():
    """tests/sheet_write_vector.json — TS 포트(sheet_write.ts planCity)도 같은 파일로 같은 답을 확인한다."""
    import json
    import os

    from ci.sheet import NAME_ALIASES, plan
    with open(os.path.join(os.path.dirname(__file__), 'sheet_write_vector.json'), encoding='utf-8') as f:
        vec = json.load(f)
    assert vec['aliases'] == NAME_ALIASES  # TS·웹도 같은 별칭(node 테스트가 확인)
    cases = vec['cases']
    assert len(cases) >= 5
    for c in cases:
        data, w = plan([list(r) for r in c['grid']], c['tab'], c['rows'], {(d, n): k for d, n, k in c['daily']}, c['users'])
        assert [[d['range'], d['values'][0][0]] for d in data] == c['expect']['data'], c['name']
        assert w == c['expect']['warnings'], c['name']


def test_label_row_only_tab_writes_by_bid_label():
    # 리야드 1차 탭처럼 SRC_FILE 줄 없이 라벨 줄만 — '바운더리' 열을 ID로
    grid = [['NO', '바운더리', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일'], ['1', 'A', '', '1.0', '진행중', '', '']]
    s = FakeSheets({'리야드': grid})
    assert write_city(s, 'sid', '리야드', [dict(ROW, bid='A')], {}) == []
    assert s.tabs['리야드'][1] == ['1', 'A', '조사자1', 12.0, '완료', '2026. 9. 14', '2026. 11. 5']


def _alias_grid():
    # 시트는 USMAN(별칭 철자)으로 씀 — 앱 이름은 우스만
    return [
        ['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '', '일자', 'USMAN', ''],
        ['1', 'A', 'USMAN', '1.0', '진행중', '군사지역', '2026. 9. 1', '', '2026-09-01(화)', '3', ''],
        ['2', 'B', '조사자9', '1.0', '진행중', '2026. 9. 2', '', '', '', '', ''],
    ]


def test_alias_spelling_kept_no_duplicate_column():
    from ci.sheet import plan
    rows = [{'bid': 'A', 'assignee': '우스만', 'length_km': 1.0, 'status': '진행중', 'start': None, 'end': '2026-09-01'}]
    data, w = plan(_alias_grid(), "'t'", rows, {('2026-09-01', '우스만'): 4.0})
    got = {d['range']: d['values'][0][0] for d in data}
    assert got["'t'!C2"] == 'USMAN'  # 조사자 칸은 시트 철자 그대로
    assert got["'t'!J2"] == 4.0  # USMAN 열에 씀
    assert "'t'!K1" not in got  # 우스만 새 이름 열 없음
    assert not any('빈 열' in x for x in w)


def test_empty_app_value_clears_only_app_shaped_cells():
    from ci.sheet import plan
    rows = [{'bid': 'A', 'assignee': '우스만', 'length_km': 1.0, 'status': '진행중', 'start': None, 'end': None},
            {'bid': 'B', 'assignee': None, 'length_km': 1.0, 'status': '진행중', 'start': None, 'end': None}]
    data, w = plan(_alias_grid(), "'t'", rows, {}, users=['조사자9', '우스만'])
    got = {d['range']: d['values'][0][0] for d in data}
    assert "'t'!F2" not in got  # '군사지역' 메모는 남김
    assert got["'t'!G2"] == '' and got["'t'!F3"] == ''  # 앱이 쓰는 날짜 모양은 비움
    assert got["'t'!C3"] == ''  # 배정 해제 → 사용자 이름은 비움
    assert '앱에 값이 없어 시트 값을 그대로 둔 칸 1개' in w
    # 사용자가 아닌 글자(사람 메모)는 조사자 칸이어도 남김
    data, _ = plan(_alias_grid(), "'t'", rows[1:], {}, users=[])
    assert "'t'!C3" not in {d['range'] for d in data}


def test_date_with_note_in_parens_and_non_ascii_digits_kept():
    """재리뷰 R1: 괄호는 요일 한 글자만 날짜 모양 — '2026. 9. 1(군사지역 재조사)'는 사람 메모라 안 지운다.
    Minor: 아랍-인도 숫자는 JS 정규식처럼 숫자 모양이 아니다(re.ASCII)."""
    from ci.sheet import plan
    grid = [['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일'],
            ['1', 'A', '', '٣', '진행중', '2026. 9. 1(군사지역 재조사)', '2026-09-02(수)']]
    data, w = plan(grid, "'t'", [{'bid': 'A', 'assignee': None, 'length_km': None, 'status': '진행중',
                                  'start': None, 'end': None}], {})
    got = {d['range']: d['values'][0][0] for d in data}
    assert "'t'!F2" not in got and "'t'!D2" not in got
    assert got["'t'!G2"] == ''  # 요일 붙은 앱 모양 날짜는 비운다
    assert '앱에 값이 없어 시트 값을 그대로 둔 칸 2개' in w


def test_write_city_sends_only_changed_cells():
    """재리뷰 R3: 매일 계산도 시트에 이미 같은 값인 칸은 다시 쓰지 않는다(수식 칸 보호·쓰기 범위 최소)."""
    s = FakeSheets({'리야드': _grid()})
    same = dict(ROW, assignee='조사자1', length_km=12.0, status='진행중', start='2026-09-14', end=None)
    assert write_city(s, 'sid', '리야드', [same], {}) == []
    assert s.calls == []  # 바뀐 칸 없음 → batchUpdate 안 부름
    write_city(s, 'sid', '리야드', [dict(same, status='완료')], {})
    assert [d['range'] for d in s.calls[0]] == ["'리야드'!E5"]
