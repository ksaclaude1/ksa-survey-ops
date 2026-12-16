# -*- coding: utf-8 -*-
"""build_merge_sql.ps1 의 Python 이식.

왜 옮겼나: 병합 규칙 자체는 해시테이블 기반이라 문제가 없는데, PowerShell 에서는
함수 호출 한 번이 60us 나 든다(인라인 대비 35배). 병합 루프가 행마다 CmpVal/SqlVal/
ParseDateVal 등을 ~50번 부르므로 행당 3.8ms 가 되어, 38만 행이면 20~30분이 걸렸다.
같은 알고리즘을 Python 으로 옮기면 함수 호출 비용이 사라져 수 초로 끝난다.

규칙은 한 줄도 바꾸지 않았다. 원본과 같은 입력을 주면 .sql 과 리포트가 바이트 단위로
같아야 하며, 그 비교로 검증한다. 원본 build_merge_sql.ps1 은 대조용으로 남겨 둔다.

  SourceDirs[0] = 기준(=출력) DB 의 덤프, SourceDirs[1..n] = 병합할 DB 들의 덤프.

  === 레코드 동일성(PK) ===
  좌표(X,Y)가 아니라 "원본 키" = (RUNTIME_ID, OBJECTID) 로 판정한다.

  === 병합 규칙 ===
   - 같은 원본 키가 여러 파일에 있으면 승자를 하나 고른다.
     승자: EDITDATE 최신 -> (같으면) 삭제 우선 -> (같으면) 목록상 뒤쪽 파일.
   - 삭제(EDITCODE='D')된 행은 결과 DB 에서 완전히 지운다.
   - 좌표가 같아도 원본 키가 다르면 서로 다른 조사 결과다. 둘 다 남기고 리포트에 적는다.
   - OBJECTID 가 겹치면 한쪽에 새 번호를 준다.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import io
import json
import math
import os
import sys

# ---------------------------------------------------------------- helpers

_MIN_DATE = _dt.datetime(1, 1, 1, 0, 0, 0)


def load_json(path):
    if not os.path.exists(path):
        return []
    with open(path, "rb") as f:
        raw = f.read()
    if raw[:3] == b"\xef\xbb\xbf":
        raw = raw[3:]
    text = raw.decode("utf-8")
    if not text.strip() or text.strip() == "[]":
        return []
    parsed = json.loads(text)
    if parsed is None:
        return []
    if isinstance(parsed, dict):
        return [parsed]
    return parsed


def parse_date_val(val):
    """export_db.ps1 이 쓴 ISO("o") 문자열을 datetime 으로. 실패하면 None."""
    if val is None:
        return None
    if isinstance(val, _dt.datetime):
        return val
    s = str(val).strip()
    if s == "":
        return None
    # "2026-08-29T08:22:37.0000000" 처럼 소수점 이하가 7자리라 fromisoformat 이 못 읽는다.
    t = s
    if "." in t:
        head, _, frac = t.partition(".")
        digits = ""
        rest = ""
        for i, ch in enumerate(frac):
            if ch.isdigit():
                digits += ch
            else:
                rest = frac[i:]
                break
        t = head + ("." + digits[:6] if digits else "") + rest
    if t.endswith("Z"):
        t = t[:-1] + "+00:00"
    try:
        d = _dt.datetime.fromisoformat(t)
        return d.replace(tzinfo=None) if d.tzinfo is not None else d
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            return _dt.datetime.strptime(s, fmt)
        except ValueError:
            continue
    return None


# 전각 숫자(０-９)·마침표(．) -> 반각. 한글 입력기 전각 모드로 친 '３０' '５．５' 를 '30' '5.5' 로.
_FW_DIGITS = str.maketrans("０１２３４５６７８９．", "0123456789.")


def has_fw_digit(val):
    return val is not None and str(val) != str(val).translate(_FW_DIGITS)


def sql_str(val):
    if val is None:
        return "NULL"
    # .sql 은 "한 줄에 한 문장" 형식이므로 값 안의 줄바꿈은 공백으로 바꾼다.
    s = str(val).translate(_FW_DIGITS).replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
    return "'" + s.replace("'", "''") + "'"


def _to_int(val):
    """PowerShell 의 [int] 캐스팅과 맞춘다 (실수는 은행가 반올림)."""
    if isinstance(val, bool):
        return int(val)
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        # PowerShell [int] 는 banker's rounding
        import decimal
        return int(decimal.Decimal(val).quantize(0, rounding=decimal.ROUND_HALF_EVEN))
    s = str(val).strip()
    try:
        return int(s)
    except ValueError:
        f = float(s)
        import decimal
        return int(decimal.Decimal(f).quantize(0, rounding=decimal.ROUND_HALF_EVEN))


def sql_int(val):
    if val is None or val == "":
        return "NULL"
    return str(_to_int(val))


def sql_date(val):
    d = parse_date_val(val)
    if d is None:
        return "NULL"
    return "#" + d.strftime("%Y-%m-%d %H:%M:%S") + "#"


def sql_val(val, t):
    if t == "i":
        return sql_int(val)
    if t == "date":
        return sql_date(val)
    return sql_str(val)


def cmp_val(val, t):
    """비교용 정규화 값. 타입별 표현 차이를 없애 내용이 실제로 달라졌는지만 본다."""
    if t == "date":
        d = parse_date_val(val)
        if d is None:
            return ""
        return d.strftime("%Y-%m-%dT%H:%M:%S")
    if t == "i":
        if val is None or val == "":
            return ""
        return str(_to_int(val))
    if val is None:
        return ""
    return str(val).strip()


def norm_rt(val):
    if val is None:
        return ""
    return str(val).strip().strip("{}").upper()


def id_key(rt, oid):
    return norm_rt(rt) + "|" + str(_to_int(oid))


def is_deleted(row):
    v = row.get("EDITCODE")
    return ("" if v is None else str(v)).strip().upper() == "D"


SESSION_CLASH_DIST = 300
SESSION_CLASH_SAME_I_DIST = 10


def session_clash(a, b):
    """(RUNTIME_ID, OBJECTID) 는 같지만 서로 다른 사람이 각자 새로 추가한 행인가.

    DB 를 복사해 다른 사람이 이어 쓰면 세션 ID 와 번호 매기기가 그대로 이어져
    신원이 겹친다. 같은 행의 나중 모습이라면 고친 것(U)이나 지운 것(D)이어야 하고,
    새로 추가(I)일 수는 없다. 그래서 입력자가 다르고 더 나중 행이 I 면 별개 행이다.
    (먼저 I, 나중에 남이 U 로 고친 것은 정상 수정이므로 같은 행으로 둔다.)

    또 좌표가 SESSION_CLASH_DIST(약 300m) 넘게 떨어져 있으면 별개 행이다. 좌표 단위는
    약 1m(경도 1도=80000, 위도 1도=120000)이고, 실측(2026-10-22)에서 정상 수정은
    거의 다 같은 좌표, 옮겨도 300 이내였다. 겹친 쪽이 나중에 자기 행을 고쳐(U)
    위의 I 규칙에 안 걸리는 경우를 이걸로 잡는다.
    처음엔 1000(1km)이었는데, 같은 사람의 DB 사본 두 개가 갈라져 600~800 떨어진
    새 지점을 같은 세션·번호로 넣은 경우(2026-10-21 배준호 기타정보 66건)를 못 잡아
    한쪽이 덮어써졌다 → 300 으로 낮춤 (2026-10-27).
    """
    try:
        d = math.hypot(float(a.get("X")) - float(b.get("X")),
                       float(a.get("Y")) - float(b.get("Y")))
    except (TypeError, ValueError):
        d = None
    if d is not None and d > SESSION_CLASH_DIST:
        return True
    code = lambda r: _ps(r.get("EDITCODE")).strip().upper()
    user = lambda r: _ps(r.get("EDITUSER")).strip().lower()
    # 둘 다 새로 추가(I)인데 입력 시각이 다르고 10m 넘게 떨어져 있으면 따로 찍은 두 지점이다.
    # (2026-10-21 hsh1043: 같은 세션·번호로 53m 떨어진 유턴표지 두 개가 07:52/08:07 에 각각 추가)
    # 같은 지점을 옮긴 거였다면 중복이 하나 생기지만, 누락보다 낫다.
    if (d is not None and d > SESSION_CLASH_SAME_I_DIST and code(a) == "I" and code(b) == "I"
            and _ps(a.get("EDITDATE")) != _ps(b.get("EDITDATE"))):
        return True
    if user(a) == user(b):
        return False
    ta = parse_date_val(a.get("EDITDATE")) or _MIN_DATE
    tb = parse_date_val(b.get("EDITDATE")) or _MIN_DATE
    later = b if tb > ta else a
    return code(later) == "I"


def is_update(row):
    """EDITCODE='U' = 이미 있던 지점을 고친 것.

    조사 툴이 남의 행을 고칠 때 RUNTIME_ID 를 자기 것으로 덮어쓰기 때문에,
    같은 지점인데도 신원이 달라져 새 행처럼 들어온다. 그래서 'U' 인 행은
    조사자·세션이 달라도 같은 좌표·타입이면 같은 지점으로 본다.
    """
    v = row.get("EDITCODE")
    return ("" if v is None else str(v)).strip().upper() == "U"


# ---------------------------------------------------------------- schema

# OBJECTID 와 DNG_TYP 은 병합 대상 컬럼에서 뺀다.
TABLES = [
    ("FW_DANGER", [
        ("X", "i"), ("Y", "i"), ("ANGLE", "i"), ("BOTHSIDES", "s"), ("LMT_VAL", "s"),
        ("COMMENT", "s"), ("EDITCODE", "s"), ("EDITDATE", "date"), ("EDITUSER", "s"),
        ("RUNTIME_ID", "s"),
    ]),
    ("FW_LANEINFO", [
        ("MESH_ID", "s"), ("NODENUM1", "i"), ("NODENUM2", "i"), ("CAT_R", "i"), ("CAT_L", "i"),
        ("X", "i"), ("Y", "i"), ("DIR", "s"), ("LANEINFO", "s"), ("COMMENT", "s"),
        ("EDITCODE", "s"), ("EDITDATE", "date"), ("EDITUSER", "s"), ("RUNTIME_ID", "s"),
    ]),
    ("FW_DIRINFO", [
        ("MESH_ID", "s"), ("NODENUM1", "i"), ("NODENUM2", "i"), ("CAT_R", "i"), ("CAT_L", "i"),
        ("X", "i"), ("Y", "i"), ("DIR", "s"), ("DIRINFO", "s"),
        ("EDITCODE", "s"), ("EDITDATE", "date"), ("EDITUSER", "s"), ("RUNTIME_ID", "s"),
        ("APPLY_CODE", "s"), ("APPLY_DATE", "date"), ("APPLY_USER", "i"),
    ]),
    ("FW_ETCINFO", [
        ("X", "i"), ("Y", "i"), ("ETCCODE", "s"), ("ETCINFO", "s"),
        ("EDITCODE", "s"), ("EDITDATE", "date"), ("EDITUSER", "s"), ("RUNTIME_ID", "s"),
    ]),
]
LABEL_COL = {"FW_DANGER": "COMMENT", "FW_LANEINFO": "LANEINFO",
             "FW_DIRINFO": "DIRINFO", "FW_ETCINFO": "ETCINFO"}

# 중복 판정에서 '타입' 자리에 쓰는 컬럼. FW_DANGER 는 유형이 자식 테이블에 있어
# 여기 없고, 나머지는 그 테이블의 내용 컬럼을 타입으로 본다.
CONTENT_COL = {"FW_LANEINFO": "LANEINFO", "FW_DIRINFO": "DIRINFO", "FW_ETCINFO": "ETCINFO"}


def typ_set(lst):
    """PowerShell 의 (Sort-Object -Unique) 후 콤마 결합과 같은 결과."""
    if lst is None:
        return ""
    return ",".join(sorted(set(str(x) for x in lst)))


# ---------------------------------------------------------------- main

def run(source_dirs, out_sql_path, report_path, dup_radius=0,
        fill_dngtyp=False, loose_match=False, delete_always_wins=False,
        echo=None):
    sql = []
    report = []

    def rep(line=""):
        report.append(line)
        if echo:
            echo(line)

    rep("==============================================================")
    rep(" ETC DB merge - identity = (RUNTIME_ID, OBJECTID)")
    rep("  sources        : base=" + source_dirs[0] + " imports=" + str(len(source_dirs) - 1))
    rep("  승자 규칙      : " + ("삭제 무조건 우선 (삭제=최종)" if delete_always_wins
                             else "EDITDATE 최신 우선 (삭제도 편집으로 취급)"))
    rep("  loose matching : " + ("True" if loose_match else "False"))
    rep("  dup radius     : " + str(dup_radius))
    rep("==============================================================")
    rep("")

    # ---- load
    src_count = len(source_dirs)
    data = {t: {} for t, _ in TABLES}
    danger_type = {}
    runtime_rows = {}
    src_name = {}
    for s, d in enumerate(source_dirs):
        for t, _ in TABLES:
            data[t][s] = load_json(os.path.join(d, t + ".json"))
        danger_type[s] = load_json(os.path.join(d, "FW_DANGERTYPE.json"))
        runtime_rows[s] = load_json(os.path.join(d, "FW_RUNTIME.json"))
        # export_db 가 남긴 원래 DB 파일 이름. 리포트를 사람이 읽을 수 있게 한다.
        try:
            with io.open(os.path.join(d, "SOURCE.txt"), "r", encoding="utf-8") as fh:
                src_name[s] = fh.read().strip() or os.path.basename(d.rstrip("\\/"))
        except Exception:
            src_name[s] = os.path.basename(d.rstrip("\\/"))
        label = "base" if s == 0 else "import%d" % s
        rep("[{0}] {1}".format(label, d))
        rep("     RUNTIME={0} DANGER={1} DANGERTYPE={2} LANEINFO={3} DIRINFO={4} ETCINFO={5}".format(
            len(runtime_rows[s]), len(data["FW_DANGER"][s]), len(danger_type[s]),
            len(data["FW_LANEINFO"][s]), len(data["FW_DIRINFO"][s]), len(data["FW_ETCINFO"][s])))
    rep("")

    # ---- FW_RUNTIME
    known_rt = set(norm_rt(o.get("RUNTIME_ID")) for o in runtime_rows[0])
    rt_ins = 0
    for s in range(1, src_count):
        for o in runtime_rows[s]:
            rid = norm_rt(o.get("RUNTIME_ID"))
            if rid in known_rt:
                continue
            known_rt.add(rid)
            sql.append(
                "INSERT INTO FW_RUNTIME ([RUNTIME_ID],[GWVERSION],[USERNAME],[START_TIME],[END_TIME],[USERZONE],[PURPOSE]) VALUES (" +
                sql_str(o.get("RUNTIME_ID")) + "," + sql_str(o.get("GWVERSION")) + "," +
                sql_str(o.get("USERNAME")) + "," + sql_date(o.get("START_TIME")) + "," +
                sql_date(o.get("END_TIME")) + "," + sql_str(o.get("USERZONE")) + "," +
                sql_str(o.get("PURPOSE")) + ");")
            rt_ins += 1
    rep("FW_RUNTIME : insert=%d (already present=%d)" % (rt_ins, len(runtime_rows[0])))
    rep("")

    # ---- FW_DANGERTYPE 를 먼저 읽어 둔다.
    # FW_DANGER 의 "내용이 같은가" 를 볼 때 유형 목록까지 함께 봐야 하기 때문이다.
    # (부모 행이 같아도 유형이 다르면 다른 조사 결과다)
    child_by_src = {}
    for s in range(src_count):
        h = {}
        for c in danger_type[s]:
            oid = _to_int(c.get("OBJECTID"))
            h.setdefault(oid, []).append(_ps(c.get("DNG_TYP")))
        child_by_src[s] = h

    # ---- 계보 판정
    #
    # 운영 방식: 병합본을 조사자 전원에게 배포하고, 각자 그 파일에서 추가/수정/삭제한
    # 뒤 다시 모아 병합한다. 그러면 물려받은 행은 모든 파일에서 OBJECTID 가 같다.
    # 그 경우 조사 툴이 RUNTIME_ID 를 덮어써도 번호로 원본을 찾을 수 있다.
    #
    # 다만 예전에 다른 계보에서 갈라져 나온 파일은 번호가 전혀 다른 지점을 가리키므로
    # 번호로 붙이면 남의 조사 결과를 망가뜨린다. 그래서 파일마다 "이 병합본에서
    # 파생된 것인가" 를 먼저 재고, 파생된 파일에만 번호 매칭을 켠다.
    #
    # 재는 법: 기준의 최대 OBJECTID 이하인 행(=물려받았어야 할 행) 중 좌표가 기준과
    # 같은 비율. 같은 계보면 거의 100%, 다른 계보면 뚝 떨어진다(실측 0~20%).
    #
    # 판정은 파일 단위로 한다. 파생 여부는 파일의 성질이지 테이블의 성질이 아니고,
    # 행이 적은 테이블(FW_LANEINFO 등)만 따로 보면 표본이 모자라 엉뚱하게 갈린다.
    #
    # === 번호를 믿을 수 있는 구간 (shared_max) ===
    # "번호가 같으면 같은 객체" 는 물려받은 번호에만 해당한다. 조사자가 새로 딴
    # 번호는 각자 독립적으로 매기므로 파일이 달라도 겹칠 뿐, 같은 지점이 아니다.
    #
    # 한 회차 늦은 파일을 병합하면 이게 문제가 된다. A 가 지난 회차에 새로 딴
    # 251~255 번은, 그 사이 병합본에 들어간 B 의 251~255 번과 전혀 다른 지점인데
    # 번호만 보고 붙이면 B 의 조사 결과를 덮어쓴다.
    #
    # 그래서 파일마다 "번호가 통하는 상한" 을 따로 구한다: 기준과 좌표·RUNTIME_ID 가
    # 완전히 같은 행(= 손대지 않고 물려받은 게 분명한 행)의 최대 OBJECTID. 그 위는
    # 각자 딴 번호이므로 번호 매칭을 하지 않고 내용으로만 맞춘다.
    # 정상 운영(매 회차 전원 수거)이면 상한이 기준의 최대 번호까지 올라가 손해가 없다.
    LINEAGE_MIN_RATE = 0.95
    LINEAGE_MIN_ROWS = 200
    derived = {}          # src -> True/False
    shared_max = {}       # src -> 번호로 매칭해도 되는 OBJECTID 상한

    rep("[계보 판정] 조사자 파일이 이 기준 병합본에서 나온 것인지 확인")
    base_key = {}
    for t, _cols in TABLES:
        h = {}
        for o in data[t][0]:
            h[_to_int(o.get("OBJECTID"))] = (cmp_val(o.get("X"), "i"),
                                             cmp_val(o.get("Y"), "i"),
                                             norm_rt(o.get("RUNTIME_ID")))
        base_key[t] = (h, max(h) if h else 0)

    for s in range(1, src_count):
        cand = same = 0
        smax = {}   # 상한은 테이블마다 따로. OBJECTID 는 테이블별로 매겨지기 때문이다.
        for t, _cols in TABLES:
            h, base_max = base_key[t]
            smax[t] = 0
            for o in data[t][s]:
                oid = _to_int(o.get("OBJECTID"))
                if oid > base_max or oid not in h:
                    continue
                cand += 1
                b = h[oid]
                if (cmp_val(o.get("X"), "i"), cmp_val(o.get("Y"), "i")) == b[:2]:
                    same += 1
                    # 좌표까지 같고 세션도 같으면 손대지 않고 물려받은 행이다.
                    if norm_rt(o.get("RUNTIME_ID")) == b[2] and oid > smax[t]:
                        smax[t] = oid
        rate = (same / cand) if cand else 0.0
        ok = cand >= LINEAGE_MIN_ROWS and rate >= LINEAGE_MIN_RATE
        derived[s] = ok
        for t, _cols in TABLES:
            shared_max[(t, s)] = smax[t] if ok else 0
        rep("    {0:<24} 물려받은 행 {1:>6}개 중 좌표 일치 {2:5.1f}%  -> {3}".format(
            src_name.get(s, "import%d" % s), cand, rate * 100,
            "이 병합본에서 파생됨 (번호로도 매칭)" if ok else "다른 계보 (번호 매칭 안 함)"))
        if ok:
            behind = ["{0} <= {1} (기준 {2})".format(t, smax[t], base_key[t][1])
                      for t, _c in TABLES if base_key[t][1] > 0 and smax[t] < base_key[t][1]]
            if behind:
                rep("    {0:<24} 한 회차 뒤진 파일입니다. 번호가 통하는 구간까지만 번호로 맞추고,".format(""))
                rep("    {0:<24} 그 위(각자 새로 딴 번호)는 내용으로만 맞춥니다: {1}".format("", ", ".join(behind)))
    rep("    ※ 파생된 파일은 수정하면서 좌표·타입이 바뀌어도 OBJECTID 로 원본을 찾습니다.")
    rep("")

    # ---- merge
    final_rows = []
    winner_all = {}
    dedup_stat = {}

    for t, cols in TABLES:
        base_rows = data[t][0]
        out_rows = {}
        identity_to_out = {}
        winner = {}
        anchor_sig = {}
        changed_sigs = {}
        conflict_srcs = {}
        used_ids = set()
        max_id = 0

        def row_sig(row, src=None):
            """같은 지점인지 보는 지문: 좌표 + 타입 + RUNTIME_ID + 조사자.

            OBJECTID 는 파일마다 붙는 지역 번호라 신원이 될 수 없다. 번호를 새로
            받은 행이 다음 회차에 원래 번호를 달고 돌아와도 이 지문으로 붙는다.

            네 가지가 모두 같을 때만 같은 행으로 본다. 좌표와 타입이 같아도
            조사자나 조사 세션이 다르면 서로 다른 조사 결과이므로 합치지 않고
            둘 다 남긴다 (좌표 충돌 리포트에 적힌다).

            타입: FW_DANGER 는 유형 목록(FW_DANGERTYPE), 나머지는 내용 컬럼.
            """
            if t == "FW_DANGER":
                ty = typ_set(child_by_src.get(src or 0, {}).get(_to_int(row.get("OBJECTID"))))
            else:
                ty = cmp_val(row.get(CONTENT_COL[t]), "s")
            return "\x01".join([
                cmp_val(row.get("X"), "i"),
                cmp_val(row.get("Y"), "i"),
                ty,
                norm_rt(row.get("RUNTIME_ID")),
                _ps(row.get("EDITUSER")).strip(),
            ])

        def loose_sig(row, src=None):
            """조사자·세션을 뺀 지문: 좌표 (+ FW_DANGER 는 타입도).

            EDITCODE='U' (남의 지점을 고친 행)에만 쓴다. 고칠 때 RUNTIME_ID 가
            덮어써져 신원이 끊기므로, 이때만 조사자를 무시하고 같은 지점으로 본다.
            내용 컬럼(LANEINFO/DIRINFO/ETCINFO)은 '수정'이 바꾸는 값 그 자체라
            지문에 넣으면 안 된다 — 수정 전/후가 서로 다른 지점으로 갈려서 둘 다
            남는다. FW_DANGER 는 타입이 별도 테이블(FW_DANGERTYPE)이라 영향 없음.
            """
            if t == "FW_DANGER":
                ty = typ_set(child_by_src.get(src or 0, {}).get(_to_int(row.get("OBJECTID"))))
                return "\x01".join([cmp_val(row.get("X"), "i"), cmp_val(row.get("Y"), "i"), ty])
            return "\x01".join([cmp_val(row.get("X"), "i"), cmp_val(row.get("Y"), "i")])

        # ---- 기준 DB 안에 이미 쌓여 있는 중복부터 정리한다.
        #
        # 왜 쌓였나: 번호가 겹쳐 새 번호를 준 행이, 다음 회차에 조사자의 원본
        # 번호를 달고 다시 들어오면 신원이 안 맞아 또 삽입된다. 회차마다 반복되어
        # 같은 행이 여러 벌 쌓인다. OBJECTID 말고는 모든 값이 같으므로 구분할
        # 정보가 없고, 하나만 남겨도 잃는 것이 없다.
        sig_to_out = {}
        loose_to_out = {}
        dropped = 0
        # 기준에서 중복으로 지운 번호 -> 그 자리를 대신 맡은 번호.
        # 파생 파일이 지워진 번호를 달고 들어와도 원본 행을 찾게 해 준다.
        merged_into = {}

        def absorb(keep, row):
            """같은 지점으로 판정된 행을 흡수한다. 번호는 남는 쪽(작은 번호)을
            쓰고, 내용은 더 최근에 편집된 쪽을 쓴다."""
            kt = parse_date_val(winner[keep]["row"].get("EDITDATE")) or _MIN_DATE
            nt = parse_date_val(row.get("EDITDATE")) or _MIN_DATE
            if nt > kt:
                winner[keep] = {"row": row, "src": 0}

        for o in base_rows:
            oid = _to_int(o.get("OBJECTID"))
            sig = row_sig(o, 0)
            lsig = loose_sig(o, 0)
            # 'U' 는 남의 지점을 고친 것이라 조사자가 달라도 같은 지점으로 본다.
            if sig not in sig_to_out and is_update(o) and lsig in loose_to_out:
                keep = loose_to_out[lsig]
                absorb(keep, o)
                merged_into[oid] = keep
                if t == "FW_DANGER":
                    sql.append("DELETE FROM FW_DANGERTYPE WHERE [OBJECTID] = %d;" % oid)
                sql.append("DELETE FROM %s WHERE [OBJECTID] = %d;" % (t, oid))
                dropped += 1
                used_ids.add(oid)
                if oid > max_id:
                    max_id = oid
                continue
            if sig in sig_to_out:
                # 같은 지점이 이미 있다. 번호가 작은 쪽을 남기고 이 행은 지운다.
                # 내용은 최신 것이 남아야 한다.
                absorb(sig_to_out[sig], o)
                merged_into[oid] = sig_to_out[sig]
                if t == "FW_DANGER":
                    sql.append("DELETE FROM FW_DANGERTYPE WHERE [OBJECTID] = %d;" % oid)
                sql.append("DELETE FROM %s WHERE [OBJECTID] = %d;" % (t, oid))
                dropped += 1
                # 번호는 다시 쓰지 않는다 (지우기 전에 그 번호로 INSERT 가 나가면 꼬인다)
                used_ids.add(oid)
                if oid > max_id:
                    max_id = oid
                continue
            sig_to_out[sig] = oid
            loose_to_out.setdefault(lsig, oid)
            out_rows[oid] = o
            identity_to_out[id_key(o.get("RUNTIME_ID"), oid)] = oid
            winner[oid] = {"row": o, "src": 0}
            used_ids.add(oid)
            if oid > max_id:
                max_id = oid
        next_id = max_id + 1
        dedup_stat[t] = dropped

        stat = dict(matched=0, updated=0, inserted=0, deleted=0, renumbered=0,
                    rtMismatch=0, idCollision=0, sigMatched=0, uMatched=0,
                    lineageMatched=0, sessionClash=0)
        # (세션, 번호) 신원을 처음 등록한 행. 신원 충돌 판정에 쓴다.
        ident_row = {oid: o for oid, o in out_rows.items()}
        rt_mismatch_samples = []

        for s in range(1, src_count):
            for o in data[t][s]:
                oid = _to_int(o.get("OBJECTID"))
                k = id_key(o.get("RUNTIME_ID"), oid)

                target = None
                # (세션, 번호)가 같아도 같은 행이 아닐 수 있다: 조사자의 DB 를 다른
                # 사람이 복사해 이어서 조사하면, 둘이 같은 RUNTIME_ID 로 같은 번호를
                # 각자 새로 딴다. 둘 다 새로 추가(I)한 행인데 입력자가 다르면 서로
                # 다른 지점이다. 예전엔 날짜가 최신인 쪽만 남아 다른 쪽이 통째로
                # 사라졌다 (2026-10-22 실측: 20261010_김봉근 오전 작업이, 그 DB 를
                # 복사해 쓴 yjkwon 의 10/12 행에 덮여 위험지점 333건 누락).
                tk = identity_to_out.get(k)
                collided = tk is not None and session_clash(ident_row[tk], o)
                if collided:
                    tk = None
                    stat["sessionClash"] += 1
                # 번호로 붙여도 되는가: 파생된 파일이고, 물려받은 번호 구간 안일 때만.
                # 그 위는 조사자마다 따로 딴 번호라 같은 번호라도 다른 지점이다.
                by_oid = derived.get(s) and oid <= shared_max.get((t, s), 0) and not collided
                # 상한은 '그 아래 번호가 전부 물려받은 것' 을 보장하지 못한다. 몇 회차 늦은
                # 파일은 우연히 높은 번호 하나가 그대로 남아 상한이 올라가고, 그 아래에
                # 조사자가 새로 딴 번호가 섞인다 (2026-10-28 실측: etc_김윤호 상한 102856
                # 아래에서 yhkim 이 새로 넣은 행이 3~10km 떨어진 남의 지점 587건을 덮어씀).
                # 그래서 같은 번호의 기준 행과도 세션 충돌 판정을 한 번 더 한다.
                if by_oid:
                    ref = out_rows.get(oid) or out_rows.get(merged_into.get(oid))
                    if ref is not None and session_clash(ref, o):
                        by_oid = False
                        stat["sessionClash"] += 1

                if tk is not None:
                    target = tk
                elif collided:
                    pass   # 아래 내용 비교로 넘어가고, 못 찾으면 새 번호로 추가된다
                elif oid in out_rows:
                    # 기준 DB 에 있던 번호인데 RUNTIME_ID 가 다르다.
                    # 물려받은 번호라면 그게 곧 원본이므로 그대로 붙인다.
                    # 수정하면서 좌표·타입이 바뀌어도 연결된다.
                    stat["rtMismatch"] += 1
                    if len(rt_mismatch_samples) < 10:
                        rt_mismatch_samples.append(
                            "    import{0} OBJECTID={1} RUNTIME_ID={2} / 기준 DB 의 같은 번호 행은 RUNTIME_ID={3} (X={4} Y={5})".format(
                                s, oid, norm_rt(o.get("RUNTIME_ID")),
                                norm_rt(out_rows[oid].get("RUNTIME_ID")),
                                _ps(o.get("X")), _ps(o.get("Y"))))
                    if loose_match or by_oid:
                        target = oid
                        if by_oid:
                            stat["lineageMatched"] += 1
                elif by_oid and oid in merged_into:
                    # 기준에서 중복으로 지운 번호다. 그 자리를 맡은 행에 붙인다.
                    target = merged_into[oid]
                    stat["lineageMatched"] += 1
                elif oid in used_ids:
                    # 이번 병합에서 다른 파일이 먼저 쓴 번호. 정상이므로 경고 대상 아님.
                    stat["idCollision"] += 1

                # (RUNTIME_ID, OBJECTID) 로 못 찾았으면 '내용' 으로 한 번 더 찾는다.
                # 번호를 새로 받은 행이 다음 회차에 원본 번호를 달고 돌아와도
                # 같은 행으로 붙게 하려는 것이다. 이게 없으면 회차마다 중복이 쌓인다.
                # 내용이 100% 같을 때만 같은 행으로 본다 (다른 조사 결과를 임의로
                # 합치지 않는다).
                if target is None:
                    sig = row_sig(o, s)
                    if sig in sig_to_out:
                        target = sig_to_out[sig]
                        stat["sigMatched"] += 1
                    elif is_update(o):
                        # 남의 지점을 고친 행은 조사자가 달라도 같은 지점으로 본다.
                        lsig = loose_sig(o, s)
                        if lsig in loose_to_out:
                            target = loose_to_out[lsig]
                            stat["uMatched"] += 1

                if target is not None:
                    stat["matched"] += 1
                    cur = winner[target]
                    sig = row_sig(o)
                    if target not in anchor_sig:
                        anchor_sig[target] = row_sig(cur["row"])
                        changed_sigs[target] = set()
                        conflict_srcs[target] = []
                    if sig != anchor_sig[target]:
                        if sig not in changed_sigs[target]:
                            changed_sigs[target].add(sig)
                            conflict_srcs[target].append(s)

                    c_d = is_deleted(cur["row"])
                    n_d = is_deleted(o)
                    take = None
                    if delete_always_wins:
                        if n_d and not c_d:
                            take = True
                        elif c_d and not n_d:
                            take = False
                    if take is None:
                        c_t = parse_date_val(cur["row"].get("EDITDATE")) or _MIN_DATE
                        n_t = parse_date_val(o.get("EDITDATE")) or _MIN_DATE
                        if n_t > c_t:
                            take = True
                        elif n_t < c_t:
                            take = False
                        elif n_d != c_d:
                            take = n_d
                        else:
                            take = (s > cur["src"])
                    if take:
                        winner[target] = {"row": o, "src": s}
                else:
                    new_id = oid
                    if new_id in used_ids or new_id <= 0:
                        while next_id in used_ids:
                            next_id += 1
                        new_id = next_id
                        stat["renumbered"] += 1
                    used_ids.add(new_id)
                    if k not in identity_to_out:   # 충돌한 행은 원래 주인의 신원을 뺏지 않는다
                        identity_to_out[k] = new_id
                    ident_row[new_id] = o
                    # 같은 내용이 뒤 파일에서 또 들어오면 여기에 붙게 등록해 둔다.
                    sig_to_out.setdefault(row_sig(o, s), new_id)
                    loose_to_out.setdefault(loose_sig(o, s), new_id)
                    winner[new_id] = {"row": o, "src": s}
                    stat["inserted"] += 1

        # ---- 병합이 끝난 뒤 한 번 더 중복 정리.
        #
        # 앞의 정리는 '병합 전' 내용으로 했는데, 그 뒤 UPDATE 로 값이 바뀌면서
        # 그제서야 서로 같아지는 행들이 생긴다(한쪽이 다른 쪽 내용으로 갱신되는
        # 경우). 최종 내용으로 다시 한 번 봐야 남김없이 정리된다.
        def final_types(wid, w):
            cur = child_by_src[0].get(wid)
            new = cur
            if w["src"] != 0 and len(child_by_src[w["src"]]) > 0:
                new = child_by_src[w["src"]].get(_to_int(w["row"].get("OBJECTID")))
            return typ_set(new)

        final_sig = {}
        final_loose = {}
        for wid in sorted(winner.keys()):
            w = winner[wid]
            if is_deleted(w["row"]):
                continue
            if t == "FW_DANGER":
                ty = final_types(wid, w)
            else:
                ty = cmp_val(w["row"].get(CONTENT_COL[t]), "s")
            sig = "\x01".join([
                cmp_val(w["row"].get("X"), "i"),
                cmp_val(w["row"].get("Y"), "i"),
                ty,
                norm_rt(w["row"].get("RUNTIME_ID")),
                _ps(w["row"].get("EDITUSER")).strip(),
            ])
            parts = sig.split("\x01")
            lsig = parts[0] + "\x01" + parts[1] + "\x01" + ty
            if sig in final_sig:
                # 좌표+타입+런타임+조사자가 모두 같은 확실한 중복
                keep = final_sig[sig]
                kt = parse_date_val(winner[keep]["row"].get("EDITDATE")) or _MIN_DATE
                nt = parse_date_val(w["row"].get("EDITDATE")) or _MIN_DATE
                if nt > kt:
                    winner[keep] = w
                if wid in out_rows:
                    if t == "FW_DANGER":
                        sql.append("DELETE FROM FW_DANGERTYPE WHERE [OBJECTID] = %d;" % wid)
                    sql.append("DELETE FROM %s WHERE [OBJECTID] = %d;" % (t, wid))
                del winner[wid]
                dedup_stat[t] = dedup_stat.get(t, 0) + 1
                continue
            final_sig[sig] = wid
            final_loose.setdefault(lsig, []).append(wid)

        # 좌표+타입은 같은데 조사자가 다른 묶음 중, 'U'(남의 지점을 고친 행)가
        # 하나라도 있으면 같은 지점을 고친 것이므로 번호가 가장 작은 행만 남긴다.
        # 읽는 순서에 좌우되지 않도록 묶음을 다 모은 뒤에 판정한다.
        for lsig, ids in final_loose.items():
            if len(ids) < 2:
                continue
            if not any(is_update(winner[i]["row"]) for i in ids if i in winner):
                continue
            ids = sorted(i for i in ids if i in winner)
            if len(ids) < 2:
                continue
            keep = ids[0]
            for wid in ids[1:]:
                kt = parse_date_val(winner[keep]["row"].get("EDITDATE")) or _MIN_DATE
                nt = parse_date_val(winner[wid]["row"].get("EDITDATE")) or _MIN_DATE
                if nt > kt:
                    winner[keep] = winner[wid]
                if wid in out_rows:
                    if t == "FW_DANGER":
                        sql.append("DELETE FROM FW_DANGERTYPE WHERE [OBJECTID] = %d;" % wid)
                    sql.append("DELETE FROM %s WHERE [OBJECTID] = %d;" % (t, wid))
                del winner[wid]
                dedup_stat[t] = dedup_stat.get(t, 0) + 1

        # ---- SQL 생성
        for wid in sorted(winner.keys()):
            w = winner[wid]
            if is_deleted(w["row"]):
                if wid in out_rows:
                    if t == "FW_DANGER":
                        sql.append("DELETE FROM FW_DANGERTYPE WHERE [OBJECTID] = %d;" % wid)
                    sql.append("DELETE FROM %s WHERE [OBJECTID] = %d;" % (t, wid))
                stat["deleted"] += 1
                continue

            if wid in out_rows:
                # 기준 행 그대로면 건너뛴다. src 가 0 이어도 중복 정리로 기준의 다른(더 최신)
                # 행을 흡수했으면 내용이 다르다 (2026-10-28: iou432 가 08:10:50 에 지우고
                # 08:10:52 에 같은 자리에 다시 찍은 위험지점이 D 로 남아 재추가가 사라짐).
                # 그래도 기준 행에 남은 전각 숫자는 반각으로 고친다 (sql_str 이 바꿔 씀).
                same = w["row"] is out_rows[wid]
                sets = []
                for cn, ct in cols:
                    if cn == "RUNTIME_ID":
                        continue   # 결과 DB 의 행 신원은 바꾸지 않는다
                    old = out_rows[wid].get(cn)
                    if (ct == "s" and has_fw_digit(old)) or (
                            not same and cmp_val(w["row"].get(cn), ct) != cmp_val(old, ct)):
                        sets.append("[%s] = %s" % (cn, sql_val(w["row"].get(cn), ct)))
                if not sets:
                    continue
                sql.append("UPDATE %s SET %s WHERE [OBJECTID] = %d;" % (t, ", ".join(sets), wid))
                stat["updated"] += 1
            else:
                names = "[OBJECTID]," + ",".join("[%s]" % c[0] for c in cols)
                vals = [str(wid)] + [sql_val(w["row"].get(cn), ct) for cn, ct in cols]
                sql.append("INSERT INTO %s (%s) VALUES (%s);" % (t, names, ",".join(vals)))

        winner_all[t] = winner

        # ---- 좌표 충돌 리포트용 수집 (삭제된 행은 제외)
        label_col = LABEL_COL[t]
        for wid in winner.keys():
            r = winner[wid]["row"]
            if is_deleted(r):
                continue
            if r.get("X") is None or r.get("Y") is None:
                continue
            final_rows.append({
                "Tbl": t, "Id": wid, "X": _to_int(r.get("X")), "Y": _to_int(r.get("Y")),
                "Rt": norm_rt(r.get("RUNTIME_ID")),
                "User": _ps(r.get("EDITUSER")), "Label": _ps(r.get(label_col)),
            })

        # 중복 정리로 사라진 번호는 뺀다 (그 행은 다른 행에 흡수됐다)
        conflict_ids = sorted(k for k in conflict_srcs
                              if len(conflict_srcs[k]) >= 2 and k in winner)
        rep("{0} : 기준={1}행  매칭={2}  수정={3}  추가={4}  삭제={5}  번호재부여={6}  동시수정충돌={7}".format(
            t, len(base_rows), stat["matched"], stat["updated"], stat["inserted"],
            stat["deleted"], stat["renumbered"], len(conflict_ids)))
        if dedup_stat.get(t) or stat["sigMatched"]:
            rep("  [중복 정리] 기준 DB 에 이미 쌓여 있던 같은 내용의 행 {0}건을 지웠고,".format(
                dedup_stat.get(t, 0)))
            rep("              번호가 달라 새 행이 될 뻔한 {0}건을 같은 행으로 붙였습니다.".format(
                stat["sigMatched"]))
            if stat["uMatched"]:
                rep("              그중 {0}건은 남의 지점을 고친 행(EDITCODE=U)이라, 조사자가".format(
                    stat["uMatched"]))
                rep("              달라도 좌표·타입이 같으면 같은 지점으로 붙였습니다.")
            rep("              (합칠 때 번호는 작은 것, 내용은 최신 것을 남깁니다)")
        if stat["sessionClash"] > 0:
            rep("  [세션 겹침] 같은 세션·번호지만 다른 지점(따로 찍은 새 행, 또는 300m 넘게 떨어짐) {0}건을 별개로 넣었습니다.".format(
                stat["sessionClash"]))
            rep("              (누군가 다른 조사자의 DB 를 복사해 이어서 조사한 경우)")
        if stat["lineageMatched"] > 0:
            rep("  [계보 매칭] 파생 파일에서 온 {0}건을 OBJECTID 로 원본 행에 붙였습니다.".format(
                stat["lineageMatched"]))
            rep("              조사 툴이 RUNTIME_ID 를 덮어써도, 좌표·타입이 바뀌어도 연결됩니다.")
        if stat["rtMismatch"] > stat["lineageMatched"]:
            rep("  [주의] 기준 DB 에 있던 OBJECTID 인데 RUNTIME_ID 가 다르고, 계보가 달라 번호로")
            rep("         붙이지 못한 행 {0}건. 좌표·타입으로만 맞췄습니다.".format(
                stat["rtMismatch"] - stat["lineageMatched"]))
            rep("         이 병합본을 배포해 전원이 같은 파일에서 작업하면 다음 회차에 사라집니다.")
            for line in rt_mismatch_samples:
                rep(line)
        if conflict_ids:
            rep("  [동시 수정] 서로 다른 파일이 같은 행을 다르게 고쳤다. 승자만 반영된다:")
            shown = 0
            for cid in conflict_ids:
                if shown >= 200:
                    rep("    ... 이하 {0}건 생략".format(len(conflict_ids) - 200))
                    break
                shown += 1
                w = winner[cid]
                who = "기준 DB" if w["src"] == 0 else src_name.get(w["src"], "import%d" % w["src"])
                rep("    OBJECTID={0} 고친 파일=[{1}] -> 채택={2} (EDITCODE={3} EDITDATE={4} EDITUSER={5})".format(
                    cid, ",".join(str(x) for x in conflict_srcs[cid]), who,
                    _ps(w["row"].get("EDITCODE")), _ps(w["row"].get("EDITDATE")),
                    _ps(w["row"].get("EDITUSER"))))
    rep("")

    # ---- FW_DANGERTYPE
    child_by_src = {}
    for s in range(src_count):
        h = {}
        for c in danger_type[s]:
            oid = _to_int(c.get("OBJECTID"))
            h.setdefault(oid, []).append(_ps(c.get("DNG_TYP")))
        child_by_src[s] = h

    dt_changed = 0
    dt_rows = 0
    final_typ = {}
    for wid in sorted(winner_all["FW_DANGER"].keys()):
        w = winner_all["FW_DANGER"][wid]
        if is_deleted(w["row"]):
            continue
        src_oid = _to_int(w["row"].get("OBJECTID"))
        cur_list = child_by_src[0].get(wid)
        new_list = cur_list
        # 승자가 기준 DB 가 아니고, 그 파일이 FW_DANGERTYPE 를 실제로 갖고 있을 때만 교체
        if w["src"] != 0 and len(child_by_src[w["src"]]) > 0:
            new_list = child_by_src[w["src"]].get(src_oid)
        final_typ[wid] = typ_set(new_list)

        if typ_set(cur_list) != typ_set(new_list):
            sql.append("DELETE FROM FW_DANGERTYPE WHERE [OBJECTID] = %d;" % wid)
            for v in (sorted(set(new_list)) if new_list else []):
                if v is None or v == "":
                    continue
                sql.append("INSERT INTO FW_DANGERTYPE ([OBJECTID],[DNG_TYP]) VALUES (%d,%s);" % (wid, sql_str(v)))
                dt_rows += 1
            dt_changed += 1
    rep("FW_DANGERTYPE : parent changed=%d rows written=%d" % (dt_changed, dt_rows))

    if fill_dngtyp:
        n = 0
        for wid in sorted(final_typ.keys()):
            if final_typ[wid] == "":
                continue
            sql.append("UPDATE FW_DANGER SET [DNG_TYP] = %s WHERE [OBJECTID] = %d;" % (sql_str(final_typ[wid]), wid))
            n += 1
        rep("FW_DANGER.DNG_TYP : filled on %d rows" % n)

    for r in final_rows:
        if r["Tbl"] != "FW_DANGER":
            continue
        r["Label"] = "DNG_TYP=[" + final_typ.get(r["Id"], "") + "] " + r["Label"]

    rep("")

    # ---- 좌표 충돌 리포트 (union-find + 격자 버킷)
    n = len(final_rows)
    parent = list(range(n))

    def find_root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def union(a, b):
        ra, rb = find_root(a), find_root(b)
        if ra != rb:
            parent[rb] = ra

    cell = max(1, dup_radius)
    buckets = {}
    for i, r in enumerate(final_rows):
        bk = (r["X"] // cell, r["Y"] // cell)
        buckets.setdefault(bk, []).append(i)
    for i, r in enumerate(final_rows):
        bx, by = r["X"] // cell, r["Y"] // cell
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                lst = buckets.get((bx + dx, by + dy))
                if not lst:
                    continue
                for j in lst:
                    if j <= i:
                        continue
                    o = final_rows[j]
                    if dup_radius <= 0:
                        if o["X"] == r["X"] and o["Y"] == r["Y"]:
                            union(i, j)
                    else:
                        ddx = o["X"] - r["X"]
                        ddy = o["Y"] - r["Y"]
                        if ddx * ddx + ddy * ddy <= dup_radius * dup_radius:
                            union(i, j)
    groups = {}
    for i in range(n):
        groups.setdefault(find_root(i), []).append(i)
    # 원본 PowerShell 은 해시테이블 열거 순서를 그대로 썼는데, 그 순서는 정의되어
    # 있지 않아 같은 입력이라도 실행마다 리포트 순서가 달라질 수 있었다.
    # 가장 앞선 행 번호 기준으로 정렬해 항상 같은 순서가 나오게 한다.
    dup_groups = sorted((g for g in groups if len(groups[g]) > 1), key=lambda g: min(groups[g]))

    rep("==============================================================")
    rep(" 좌표 충돌 후보 (같은 지점에 서로 다른 레코드) : %d 건" % len(dup_groups))
    rep("  자동으로 합치지 않는다. 잘못된 쪽을 조사 툴에서 지우면 다음 병합에서")
    rep("  D 플래그로 반영된다.")
    rep("==============================================================")
    shown = 0
    for g in dup_groups:
        if shown >= 500:
            rep("  ... (이하 %d 건 생략)" % (len(dup_groups) - 500))
            break
        shown += 1
        items = groups[g]
        first = final_rows[items[0]]
        rep("[{0}] X={1} Y={2}".format(shown, first["X"], first["Y"]))
        for idx in items:
            r = final_rows[idx]
            rep("    {0} OBJECTID={1} X={2} Y={3} RUNTIME_ID={4} EDITUSER={5} : {6}".format(
                r["Tbl"], r["Id"], r["X"], r["Y"], r["Rt"], r["User"], r["Label"]))

    # ---- 출력
    # 원본 PowerShell 출력과 같은 형식으로 쓴다: UTF-8 BOM + CRLF.
    # execute_sql_script.ps1 이 File.ReadAllLines 로 읽는데, BOM 이 있어야
    # 한글이 들어간 값을 확실히 UTF-8 로 인식한다.
    with io.open(out_sql_path, "w", encoding="utf-8-sig", newline="\r\n") as f:
        for line in sql:
            f.write(line + "\n")
    with io.open(report_path, "w", encoding="utf-8-sig", newline="\r\n") as f:
        for line in report:
            f.write(line + "\n")

    msg1 = "Wrote %d SQL statements to %s" % (len(sql), out_sql_path)
    msg2 = "Wrote merge report to %s" % report_path
    if echo:
        echo(msg1)
        echo(msg2)
    return len(sql)


def _ps(val):
    """PowerShell 의 [string] 캐스팅과 맞춘다 (null -> 빈 문자열)."""
    return "" if val is None else str(val)


def main(argv=None):
    p = argparse.ArgumentParser(description="ETC DB 병합 SQL 생성 (build_merge_sql.ps1 의 Python 판)")
    p.add_argument("--out-sql", required=True)
    p.add_argument("--report", required=True)
    p.add_argument("--dup-radius", type=int, default=0)
    p.add_argument("--fill-dngtyp", action="store_true")
    p.add_argument("--loose-match", action="store_true")
    p.add_argument("--delete-always-wins", action="store_true")
    p.add_argument("sources", nargs="+")
    a = p.parse_args(argv)

    def echo(line):
        # GUI 서브시스템 exe 로 묶인 채 출력이 연결되지 않으면 sys.stdout 이 None 이다.
        # 그때 예외를 내면 병합이 통째로 죽으므로 조용히 넘어간다(결과는 리포트 파일에 남는다).
        out = sys.stdout
        if out is None:
            return
        try:
            out.write(line + "\n")
        except (UnicodeEncodeError, ValueError, OSError):
            try:
                out.write(line.encode("utf-8", "replace").decode("utf-8", "replace") + "\n")
            except Exception:
                pass

    run(a.sources, a.out_sql, a.report, dup_radius=a.dup_radius,
        fill_dngtyp=a.fill_dngtyp, loose_match=a.loose_match,
        delete_always_wins=a.delete_always_wins, echo=echo)
    return 0


if __name__ == "__main__":
    sys.exit(main())
