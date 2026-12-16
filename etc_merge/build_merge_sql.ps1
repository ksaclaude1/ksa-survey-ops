<#
  ODBC 를 전혀 쓰지 않는 순수 텍스트/JSON 처리 단계.
  export_db.ps1 이 만든 JSON 폴더들을 읽어서 실행할 SQL 문 목록(.sql, 한 줄에 하나)과
  충돌 리포트를 만든다.

  SourceDirs[0] = 기준(=출력) DB 의 덤프, SourceDirs[1..n] = 병합할 DB 들의 덤프.

  === 레코드 동일성(PK) ===
  좌표(X,Y)가 아니라 "원본 키" = (RUNTIME_ID, OBJECTID) 로 판정한다.
  좌표는 편집으로 바뀌는 값이므로 PK 가 될 수 없다. 좌표를 키로 쓰면
   - 남의 점을 위치 이동하면 원본과 이동본이 둘로 갈라지고
   - 좌표를 그대로 두고 속성만 고치면 그 수정이 통째로 버려진다.

  === 병합 규칙 ===
   - 같은 원본 키가 여러 파일에 있으면 한 행의 여러 버전으로 보고 승자를 하나 고른다.
     승자: EDITDATE 최신 -> (같으면) 삭제 우선 -> (같으면) 목록상 뒤쪽 파일.
     삭제도 하나의 편집으로 본다. 병합본을 다시 뿌리고 또 조사하는 순환 사이클에서
     "잘못 지운 것을 다음 회차에 되살리는" 것이 가능해야 하기 때문이다.
     (-DeleteAlwaysWins 를 주면 삭제가 시각과 무관하게 이긴다 = 삭제는 최종.)
   - 삭제(EDITCODE='D')된 행은 결과 DB 에서 완전히 지운다. 삭제 이력을 남기지
     않으므로, 삭제 전 사본을 나중에 다시 병합에 넣으면 그 레코드는 되살아난다.
     매 회차 최신 병합본만 배포/수거하는 운영을 전제로 한다.
   - 어느 파일에 행이 "없는 것"은 삭제가 아니다. 삭제는 D 플래그로만 인정한다.
   - 좌표가 같아도 원본 키가 다르면 서로 다른 조사 결과다. 임의로 하나를 버리지 않고
     둘 다 남긴 뒤 충돌 리포트에 적는다. (예: 같은 카메라를 한 명은 버스정류장,
     한 명은 버스차로단속으로 조사한 경우 -> 사람이 판단해야 할 일이다.)
   - 서로 다른 조사자가 각자 새 행을 만들어 OBJECTID 가 겹치면 한쪽에 새 번호를
     준다. 결과 DB 는 그 행을 (원래 RUNTIME_ID, 새 OBJECTID) 로 갖고 있고, 다음
     회차에는 이 병합본을 그대로 배포하므로 같은 행으로 다시 매칭된다.
     결과 DB 에 별도의 보조 테이블은 만들지 않는다.
#>
param(
    [Parameter(Mandatory=$true)][string[]]$SourceDirs,
    [Parameter(Mandatory=$true)][string]$OutSqlPath,
    [Parameter(Mandatory=$true)][string]$ReportPath,
    [int]$DupRadius = 0,
    [switch]$FillDngTyp,
    [switch]$LooseMatchByObjectId,
    [switch]$DeleteAlwaysWins
)

$ErrorActionPreference = "Stop"

# ---------------------------------------------------------------- helpers

function Load-Json([string]$Path) {
    if (-not (Test-Path $Path)) { return @() }
    $text = [System.IO.File]::ReadAllText($Path)
    if ([string]::IsNullOrWhiteSpace($text) -or $text -eq "[]") { return @() }
    $parsed = ConvertFrom-Json -InputObject $text
    if ($null -eq $parsed) { return @() }
    # 앞의 쉼표가 없으면 원소가 1개일 때 PowerShell 이 배열을 풀어서 스칼라로 반환한다.
    return ,@($parsed)
}

function ParseDateVal($val) {
    if ($null -eq $val) { return $null }
    if ($val -is [DateTime]) { return $val }
    $s = ([string]$val).Trim()
    if ($s -eq "") { return $null }
    $dt = [DateTime]::MinValue
    # export_db.ps1 은 ISO("o") 로 쓰지만, ConvertFrom-Json 이 이미 DateTime 으로
    # 바꿔 놓는 경우도 있어 InvariantCulture -> CurrentCulture 순으로 시도한다.
    if ([DateTime]::TryParse($s, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$dt)) { return $dt }
    if ([DateTime]::TryParse($s, [Globalization.CultureInfo]::CurrentCulture, [Globalization.DateTimeStyles]::None, [ref]$dt)) { return $dt }
    return $null
}

function SqlStr($val) {
    if ($null -eq $val) { return "NULL" }
    # .sql 은 "한 줄에 한 문장" 형식이므로 값 안의 줄바꿈은 공백으로 바꾼다.
    # (그대로 두면 문장이 두 줄로 쪼개져 실행이 깨진다)
    $s = ([string]$val).Replace("`r`n", " ").Replace("`r", " ").Replace("`n", " ")
    return "'" + $s.Replace("'", "''") + "'"
}
function SqlInt($val) {
    if ($null -eq $val -or $val -eq "") { return "NULL" }
    return [string]([int]$val)
}
function SqlDate($val) {
    $dt = ParseDateVal $val
    if ($null -eq $dt) { return "NULL" }
    return "#" + $dt.ToString("yyyy-MM-dd HH:mm:ss") + "#"
}
function SqlVal($val, [string]$t) {
    if ($t -eq "i") { return (SqlInt $val) }
    if ($t -eq "date") { return (SqlDate $val) }
    return (SqlStr $val)
}

# 비교용 정규화 값. 타입별로 표현 차이를 없애서 "내용이 실제로 달라졌는지"만 본다.
function CmpVal($val, [string]$t) {
    if ($t -eq "date") {
        $dt = ParseDateVal $val
        if ($null -eq $dt) { return "" }
        return $dt.ToString("yyyy-MM-ddTHH:mm:ss")
    }
    if ($t -eq "i") {
        if ($null -eq $val -or $val -eq "") { return "" }
        return [string]([int]$val)
    }
    if ($null -eq $val) { return "" }
    return ([string]$val).Trim()
}

# RUNTIME_ID 는 파일마다 중괄호/대소문자 표기가 다를 수 있어 정규화해서 비교한다.
function NormRt($val) {
    if ($null -eq $val) { return "" }
    return (([string]$val).Trim().Trim('{','}')).ToUpperInvariant()
}
function IdKey($rt, $oid) {
    return (NormRt $rt) + "|" + ([string][int]$oid)
}
function IsDeleted($row) {
    return ((([string]$row.EDITCODE).Trim()).ToUpperInvariant() -eq "D")
}

# ---------------------------------------------------------------- schema

# OBJECTID 와 DNG_TYP 은 병합 대상 컬럼에서 뺀다.
#   OBJECTID : 파일마다 다르게 붙는 지역 번호라 값 자체를 옮기면 안 된다.
#   DNG_TYP  : FW_DANGERTYPE 에서 파생되는 값이라 마지막에 따로 채운다.
$TABLES = [ordered]@{
    FW_DANGER = @(
        @{n="X";t="i"},@{n="Y";t="i"},@{n="ANGLE";t="i"},@{n="BOTHSIDES";t="s"},@{n="LMT_VAL";t="s"},
        @{n="COMMENT";t="s"},@{n="EDITCODE";t="s"},@{n="EDITDATE";t="date"},@{n="EDITUSER";t="s"},
        @{n="RUNTIME_ID";t="s"}
    )
    FW_LANEINFO = @(
        @{n="MESH_ID";t="s"},@{n="NODENUM1";t="i"},@{n="NODENUM2";t="i"},@{n="CAT_R";t="i"},@{n="CAT_L";t="i"},
        @{n="X";t="i"},@{n="Y";t="i"},@{n="DIR";t="s"},@{n="LANEINFO";t="s"},@{n="COMMENT";t="s"},
        @{n="EDITCODE";t="s"},@{n="EDITDATE";t="date"},@{n="EDITUSER";t="s"},@{n="RUNTIME_ID";t="s"}
    )
    FW_DIRINFO = @(
        @{n="MESH_ID";t="s"},@{n="NODENUM1";t="i"},@{n="NODENUM2";t="i"},@{n="CAT_R";t="i"},@{n="CAT_L";t="i"},
        @{n="X";t="i"},@{n="Y";t="i"},@{n="DIR";t="s"},@{n="DIRINFO";t="s"},
        @{n="EDITCODE";t="s"},@{n="EDITDATE";t="date"},@{n="EDITUSER";t="s"},@{n="RUNTIME_ID";t="s"},
        @{n="APPLY_CODE";t="s"},@{n="APPLY_DATE";t="date"},@{n="APPLY_USER";t="i"}
    )
    FW_ETCINFO = @(
        @{n="X";t="i"},@{n="Y";t="i"},@{n="ETCCODE";t="s"},@{n="ETCINFO";t="s"},
        @{n="EDITCODE";t="s"},@{n="EDITDATE";t="date"},@{n="EDITUSER";t="s"},@{n="RUNTIME_ID";t="s"}
    )
}
# 리포트에 찍을 "이 점이 무엇인지" 라벨 컬럼
$LABEL_COL = @{ FW_DANGER = "COMMENT"; FW_LANEINFO = "LANEINFO"; FW_DIRINFO = "DIRINFO"; FW_ETCINFO = "ETCINFO" }

$sql    = New-Object System.Collections.Generic.List[string]
$report = New-Object System.Collections.Generic.List[string]

function Rep([string]$line) { $report.Add($line); Write-Host $line }

Rep "=============================================================="
Rep " ETC DB merge - identity = (RUNTIME_ID, OBJECTID)"
Rep ("  sources        : base=" + $SourceDirs[0] + " imports=" + ($SourceDirs.Count - 1))
Rep ("  승자 규칙      : " + $(if ($DeleteAlwaysWins) { "삭제 무조건 우선 (삭제=최종)" } else { "EDITDATE 최신 우선 (삭제도 편집으로 취급)" }))
Rep ("  loose matching : " + [bool]$LooseMatchByObjectId)
Rep ("  dup radius     : " + $DupRadius)
Rep "=============================================================="
Rep ""

# ---------------------------------------------------------------- load

$srcCount = $SourceDirs.Count
$data = @{}
foreach ($t in $TABLES.Keys) { $data[$t] = @{} }
$dangerType = @{}
$runtimeRows = @{}

for ($s = 0; $s -lt $srcCount; $s++) {
    $dir = $SourceDirs[$s]
    foreach ($t in $TABLES.Keys) { $data[$t][$s] = Load-Json (Join-Path $dir "$t.json") }
    $dangerType[$s] = Load-Json (Join-Path $dir "FW_DANGERTYPE.json")
    $runtimeRows[$s] = Load-Json (Join-Path $dir "FW_RUNTIME.json")
    $label = if ($s -eq 0) { "base" } else { "import$s" }
    Rep ("[{0}] {1}" -f $label, $dir)
    Rep ("     RUNTIME={0} DANGER={1} DANGERTYPE={2} LANEINFO={3} DIRINFO={4} ETCINFO={5}" -f `
        $runtimeRows[$s].Count, $data["FW_DANGER"][$s].Count, $dangerType[$s].Count,
        $data["FW_LANEINFO"][$s].Count, $data["FW_DIRINFO"][$s].Count, $data["FW_ETCINFO"][$s].Count)
}
Rep ""


# ---------------------------------------------------------------- FW_RUNTIME

$knownRt = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($o in $runtimeRows[0]) { [void]$knownRt.Add((NormRt $o.RUNTIME_ID)) }
$rtIns = 0
for ($s = 1; $s -lt $srcCount; $s++) {
    foreach ($o in $runtimeRows[$s]) {
        $rid = NormRt $o.RUNTIME_ID
        if ($knownRt.Contains($rid)) { continue }
        [void]$knownRt.Add($rid)
        $sql.Add("INSERT INTO FW_RUNTIME ([RUNTIME_ID],[GWVERSION],[USERNAME],[START_TIME],[END_TIME],[USERZONE],[PURPOSE]) VALUES (" +
            (SqlStr $o.RUNTIME_ID) + "," + (SqlStr $o.GWVERSION) + "," + (SqlStr $o.USERNAME) + "," +
            (SqlDate $o.START_TIME) + "," + (SqlDate $o.END_TIME) + "," + (SqlStr $o.USERZONE) + "," + (SqlStr $o.PURPOSE) + ");")
        $rtIns++
    }
}
Rep "FW_RUNTIME : insert=$rtIns (already present=$($runtimeRows[0].Count))"
Rep ""

# ---------------------------------------------------------------- merge

$finalRows = New-Object System.Collections.Generic.List[object]  # 좌표 충돌 리포트용
$winnerAll = @{}                                                  # 테이블 -> id -> winner

foreach ($t in $TABLES.Keys) {
    $cols = $TABLES[$t]
    $baseRows = $data[$t][0]

    $outRows       = @{}                                                  # id -> 기준 DB 의 행
    $identityToOut = @{}                                                  # "rt|oid" -> id
    $winner        = @{}                                                  # id -> @{row;src}
    $anchorSig     = @{}                                                  # id -> 그 행을 처음 만든 버전의 내용
    $changedSigs   = @{}                                                  # id -> 그와 다른 내용들
    $conflictSrcs  = @{}                                                  # id -> 서로 다르게 고친 파일 번호
    $usedIds       = New-Object 'System.Collections.Generic.HashSet[int]'
    $maxId         = 0

    foreach ($o in $baseRows) {
        $oid = [int]$o.OBJECTID
        $outRows[$oid] = $o
        $identityToOut[(IdKey $o.RUNTIME_ID $oid)] = $oid
        $winner[$oid] = @{ row = $o; src = 0 }
        [void]$usedIds.Add($oid)
        if ($oid -gt $maxId) { $maxId = $oid }
    }
    $nextId = $maxId + 1

    function RowSig($row, $cols) {
        $parts = New-Object System.Collections.Generic.List[string]
        foreach ($c in $cols) { $parts.Add((CmpVal $row.($c.n) $c.t)) }
        return [string]::Join([char]1, $parts)
    }

    $stat = @{ matched = 0; updated = 0; inserted = 0; deleted = 0; renumbered = 0
               rtMismatch = 0; idCollision = 0 }
    $rtMismatchSamples = New-Object System.Collections.Generic.List[string]

    for ($s = 1; $s -lt $srcCount; $s++) {
        foreach ($o in $data[$t][$s]) {
            $oid = [int]$o.OBJECTID
            $k = IdKey $o.RUNTIME_ID $oid

            $target = $null
            if ($identityToOut.ContainsKey($k)) {
                $target = $identityToOut[$k]
            } elseif ($outRows.ContainsKey($oid)) {
                # 기준 DB 에 이미 있던 번호인데 RUNTIME_ID 가 다르다.
                # = 조사 툴이 남의 행을 고칠 때 RUNTIME_ID 를 덮어썼다는 신호일 수 있다.
                #   (이 건수가 많으면 -LooseMatchByObjectId 를 켜야 한다는 뜻)
                $stat.rtMismatch++
                if ($rtMismatchSamples.Count -lt 10) {
                    $rtMismatchSamples.Add(("    import{0} OBJECTID={1} RUNTIME_ID={2} / 기준 DB 의 같은 번호 행은 RUNTIME_ID={3} (X={4} Y={5})" -f `
                        $s, $oid, (NormRt $o.RUNTIME_ID), (NormRt $outRows[$oid].RUNTIME_ID), $o.X, $o.Y))
                }
                if ($LooseMatchByObjectId) { $target = $oid }
            } elseif ($usedIds.Contains($oid)) {
                # 이번 병합에서 다른 파일이 먼저 쓴 번호다. 서로 다른 조사자가 각자
                # 새 행을 만들면 번호가 겹치는 게 정상이므로 경고 대상이 아니다.
                $stat.idCollision++
            }

            if ($null -ne $target) {
                $stat.matched++
                $cur = $winner[$target]
                # 충돌 = "서로 다른 두 파일이 같은 행을 서로 다르게 고쳤다".
                # 한 파일만 고친 것은 정상적인 편집이므로 충돌이 아니다.
                $sig = RowSig $o $cols
                if (-not $anchorSig.ContainsKey($target)) {
                    $anchorSig[$target] = RowSig $winner[$target].row $cols
                    $changedSigs[$target] = New-Object 'System.Collections.Generic.HashSet[string]'
                    $conflictSrcs[$target] = New-Object System.Collections.Generic.List[int]
                }
                if ($sig -ne $anchorSig[$target]) {
                    if ($changedSigs[$target].Add($sig)) { $conflictSrcs[$target].Add($s) }
                }

                # 승자: EDITDATE 최신 -> (같으면) 삭제 우선 -> (같으면) 뒤쪽 파일.
                # 삭제를 시각과 무관하게 이기게 하면 오삭제가 영구 확정되므로,
                # 삭제도 하나의 편집으로 두고 시각으로 판정한다.
                $cD = IsDeleted $cur.row
                $nD = IsDeleted $o
                $take = $null
                if ($DeleteAlwaysWins) {
                    if ($nD -and -not $cD) { $take = $true }
                    elseif ($cD -and -not $nD) { $take = $false }
                }
                if ($null -eq $take) {
                    $cT = ParseDateVal $cur.row.EDITDATE; if ($null -eq $cT) { $cT = [DateTime]::MinValue }
                    $nT = ParseDateVal $o.EDITDATE;       if ($null -eq $nT) { $nT = [DateTime]::MinValue }
                    if ($nT -gt $cT) { $take = $true }
                    elseif ($nT -lt $cT) { $take = $false }
                    elseif ($nD -ne $cD) { $take = $nD }        # 같은 시각이면 삭제 우선
                    else { $take = ($s -gt $cur.src) }
                }
                if ($take) { $winner[$target] = @{ row = $o; src = $s } }
            } else {
                # 새 행. 가능하면 원래 번호를 그대로 쓰고, 이미 쓰였으면 새 번호를 준다.
                $newId = $oid
                if ($usedIds.Contains($newId) -or $newId -le 0) {
                    while ($usedIds.Contains($nextId)) { $nextId++ }
                    $newId = $nextId
                    $stat.renumbered++
                }
                [void]$usedIds.Add($newId)
                $identityToOut[$k] = $newId
                $winner[$newId] = @{ row = $o; src = $s }
                $stat.inserted++
            }
        }
    }

    # ---- SQL 생성
    foreach ($id in ($winner.Keys | Sort-Object)) {
        $w = $winner[$id]

        if (IsDeleted $w.row) {
            # 삭제된 행은 결과 DB 에서 완전히 지운다. 흔적을 남기지 않는다.
            # 기준 DB 에 없던 행(이번 회차에 추가되고 바로 지워진 행)이면
            # 애초에 INSERT 하지 않는 것으로 끝난다.
            if ($outRows.ContainsKey($id)) {
                if ($t -eq "FW_DANGER") { $sql.Add("DELETE FROM FW_DANGERTYPE WHERE [OBJECTID] = $id;") }
                $sql.Add("DELETE FROM $t WHERE [OBJECTID] = $id;")
            }
            $stat.deleted++
            continue
        }

        if ($outRows.ContainsKey($id)) {
            if ($w.src -eq 0) { continue }
            $sets = New-Object System.Collections.Generic.List[string]
            foreach ($c in $cols) {
                if ($c.n -eq "RUNTIME_ID") { continue }   # 결과 DB 의 행 신원은 바꾸지 않는다
                if ((CmpVal $w.row.($c.n) $c.t) -ne (CmpVal $outRows[$id].($c.n) $c.t)) {
                    $sets.Add("[$($c.n)] = " + (SqlVal $w.row.($c.n) $c.t))
                }
            }
            if ($sets.Count -eq 0) { continue }
            $sql.Add("UPDATE $t SET " + [string]::Join(", ", $sets) + " WHERE [OBJECTID] = $id;")
            $stat.updated++
        } else {
            $names = "[OBJECTID]," + (($cols | ForEach-Object { "[$($_.n)]" }) -join ",")
            $vals = New-Object System.Collections.Generic.List[string]
            $vals.Add([string]$id)
            foreach ($c in $cols) { $vals.Add((SqlVal $w.row.($c.n) $c.t)) }
            $sql.Add("INSERT INTO $t ($names) VALUES (" + [string]::Join(",", $vals) + ");")
        }
    }

    $winnerAll[$t] = $winner

    # ---- 좌표 충돌 리포트용 수집 (삭제된 행은 제외)
    $labelCol = $LABEL_COL[$t]
    foreach ($id in $winner.Keys) {
        $r = $winner[$id].row
        if (IsDeleted $r) { continue }
        if ($null -eq $r.X -or $null -eq $r.Y) { continue }
        $finalRows.Add([PSCustomObject]@{
            Tbl = $t; Id = $id; X = [int]$r.X; Y = [int]$r.Y
            Rt = (NormRt $r.RUNTIME_ID); User = [string]$r.EDITUSER; Label = [string]$r.($labelCol)
        })
    }

    $conflictIds = @($conflictSrcs.Keys | Where-Object { $conflictSrcs[$_].Count -ge 2 } | Sort-Object)
    Rep ("{0} : 기준={1}행  매칭={2}  수정={3}  추가={4}  삭제={5}  번호재부여={6}  동시수정충돌={7}" -f `
        $t, @($baseRows).Count, $stat.matched, $stat.updated, $stat.inserted, $stat.deleted, $stat.renumbered, $conflictIds.Count)
    if ($stat.rtMismatch -gt 0) {
        Rep ("  [주의] 기준 DB 에 있던 OBJECTID 인데 RUNTIME_ID 가 다른 행 {0}건 (loose 매칭={1})" -f `
            $stat.rtMismatch, [bool]$LooseMatchByObjectId)
        Rep  "         조사 툴이 남의 행을 고칠 때 RUNTIME_ID 를 덮어쓰면 이 값이 크게 나온다."
        Rep  "         그 경우 -LooseMatchByObjectId 를 켜야 수정/삭제가 원본 행에 붙는다."
        foreach ($line in $rtMismatchSamples) { Rep $line }
    }
    if ($conflictIds.Count -gt 0) {
        Rep "  [동시 수정] 서로 다른 파일이 같은 행을 다르게 고쳤다. 승자만 반영된다:"
        $cShown = 0
        foreach ($id in $conflictIds) {
            if ($cShown -ge 200) { Rep ("    ... 이하 {0}건 생략" -f ($conflictIds.Count - 200)); break }
            $cShown++
            $w = $winner[$id]
            $who = if ($w.src -eq 0) { "기준 DB" } else { "import$($w.src)" }
            Rep ("    OBJECTID={0} 고친 파일=[{1}] -> 채택={2} (EDITCODE={3} EDITDATE={4} EDITUSER={5})" -f `
                $id, ($conflictSrcs[$id] -join ","), $who, $w.row.EDITCODE, $w.row.EDITDATE, $w.row.EDITUSER)
        }
    }
}
Rep ""

# ---------------------------------------------------------------- FW_DANGERTYPE

# 각 소스별로 "그 파일 기준 OBJECTID -> 유형 목록"
$childBySrc = @{}
for ($s = 0; $s -lt $srcCount; $s++) {
    $h = @{}
    foreach ($c in $dangerType[$s]) {
        $oid = [int]$c.OBJECTID
        if (-not $h.ContainsKey($oid)) { $h[$oid] = New-Object System.Collections.Generic.List[string] }
        $h[$oid].Add([string]$c.DNG_TYP)
    }
    $childBySrc[$s] = $h
}
function TypSet($list) {
    if ($null -eq $list) { return "" }
    return [string]::Join(",", (@($list) | Sort-Object -Unique))
}

$dtChanged = 0; $dtRows = 0
$finalTyp = @{}
foreach ($id in ($winnerAll["FW_DANGER"].Keys | Sort-Object)) {
    $w = $winnerAll["FW_DANGER"][$id]
    # 지워진 부모의 자식은 위에서 이미 지웠다.
    if (IsDeleted $w.row) { continue }
    $srcOid = [int]$w.row.OBJECTID
    $curList = $null
    if ($childBySrc[0].ContainsKey($id)) { $curList = $childBySrc[0][$id] }
    $newList = $curList
    # 승자가 기준 DB 가 아니고, 그 파일이 FW_DANGERTYPE 를 실제로 갖고 있을 때만 교체한다.
    # (일부만 추출된 DB 때문에 유형이 통째로 날아가는 것을 막는 안전장치)
    if ($w.src -ne 0 -and $childBySrc[$w.src].Count -gt 0) {
        $newList = $null
        if ($childBySrc[$w.src].ContainsKey($srcOid)) { $newList = $childBySrc[$w.src][$srcOid] }
    }
    $finalTyp[$id] = (TypSet $newList)

    if ((TypSet $curList) -ne (TypSet $newList)) {
        $sql.Add("DELETE FROM FW_DANGERTYPE WHERE [OBJECTID] = $id;")
        foreach ($v in (@($newList) | Sort-Object -Unique)) {
            if ($null -eq $v -or $v -eq "") { continue }
            $sql.Add("INSERT INTO FW_DANGERTYPE ([OBJECTID],[DNG_TYP]) VALUES ($id," + (SqlStr $v) + ");")
            $dtRows++
        }
        $dtChanged++
    }
}
Rep "FW_DANGERTYPE : parent changed=$dtChanged rows written=$dtRows"

if ($FillDngTyp) {
    $n = 0
    foreach ($id in ($finalTyp.Keys | Sort-Object)) {
        if ($finalTyp[$id] -eq "") { continue }
        $sql.Add("UPDATE FW_DANGER SET [DNG_TYP] = " + (SqlStr $finalTyp[$id]) + " WHERE [OBJECTID] = $id;")
        $n++
    }
    Rep "FW_DANGER.DNG_TYP : filled on $n rows"
}

# FW_DANGER 는 "무엇을 조사했는지"가 DNG_TYP 에 들어 있으므로 리포트 라벨을 보강한다.
foreach ($r in $finalRows) {
    if ($r.Tbl -ne "FW_DANGER") { continue }
    $tv = ""
    if ($finalTyp.ContainsKey($r.Id)) { $tv = $finalTyp[$r.Id] }
    $r.Label = "DNG_TYP=[" + $tv + "] " + $r.Label
}

Rep ""

# ---------------------------------------------------------------- 좌표 충돌 리포트

# 원본 키가 다르면 자동으로 합치지 않는다. 대신 같은(또는 가까운) 좌표에 서로 다른
# 조사 결과가 앉아 있는 경우를 전부 뽑아 사람이 판단할 수 있게 한다.
$n = $finalRows.Count
$parent = New-Object 'int[]' $n
for ($i = 0; $i -lt $n; $i++) { $parent[$i] = $i }
function FindRoot([int]$i) {
    while ($script:parent[$i] -ne $i) { $script:parent[$i] = $script:parent[$script:parent[$i]]; $i = $script:parent[$i] }
    return $i
}
function Union([int]$a, [int]$b) {
    $ra = FindRoot $a; $rb = FindRoot $b
    if ($ra -ne $rb) { $script:parent[$rb] = $ra }
}

$cell = [Math]::Max(1, $DupRadius)
$buckets = @{}
for ($i = 0; $i -lt $n; $i++) {
    $r = $finalRows[$i]
    $bk = "$([Math]::Floor($r.X / $cell))_$([Math]::Floor($r.Y / $cell))"
    if (-not $buckets.ContainsKey($bk)) { $buckets[$bk] = New-Object System.Collections.Generic.List[int] }
    $buckets[$bk].Add($i)
}
$offsets = @(-1, 0, 1)
for ($i = 0; $i -lt $n; $i++) {
    $r = $finalRows[$i]
    $bx = [Math]::Floor($r.X / $cell); $by = [Math]::Floor($r.Y / $cell)
    foreach ($dx in $offsets) {
        foreach ($dy in $offsets) {
            $bk = "$($bx + $dx)_$($by + $dy)"
            if (-not $buckets.ContainsKey($bk)) { continue }
            foreach ($j in $buckets[$bk]) {
                if ($j -le $i) { continue }
                $o = $finalRows[$j]
                if ($DupRadius -le 0) {
                    if ($o.X -eq $r.X -and $o.Y -eq $r.Y) { Union $i $j }
                } else {
                    $ddx = $o.X - $r.X; $ddy = $o.Y - $r.Y
                    if (($ddx * $ddx + $ddy * $ddy) -le ($DupRadius * $DupRadius)) { Union $i $j }
                }
            }
        }
    }
}
$groups = @{}
for ($i = 0; $i -lt $n; $i++) {
    $root = FindRoot $i
    if (-not $groups.ContainsKey($root)) { $groups[$root] = New-Object System.Collections.Generic.List[int] }
    $groups[$root].Add($i)
}
$dupGroups = @($groups.Keys | Where-Object { $groups[$_].Count -gt 1 })

Rep "=============================================================="
Rep " 좌표 충돌 후보 (같은 지점에 서로 다른 레코드) : $($dupGroups.Count) 건"
Rep "  자동으로 합치지 않는다. 잘못된 쪽을 조사 툴에서 지우면 다음 병합에서"
Rep "  D 플래그로 반영된다."
Rep "=============================================================="
$shown = 0
foreach ($g in $dupGroups) {
    if ($shown -ge 500) { Rep "  ... (이하 $($dupGroups.Count - 500) 건 생략)"; break }
    $shown++
    $items = $groups[$g]
    $first = $finalRows[$items[0]]
    Rep ("[{0}] X={1} Y={2}" -f $shown, $first.X, $first.Y)
    foreach ($idx in $items) {
        $r = $finalRows[$idx]
        Rep ("    {0} OBJECTID={1} X={2} Y={3} RUNTIME_ID={4} EDITUSER={5} : {6}" -f `
            $r.Tbl, $r.Id, $r.X, $r.Y, $r.Rt, $r.User, $r.Label)
    }
}
Rep ""

# ---------------------------------------------------------------- write

[System.IO.File]::WriteAllLines($OutSqlPath, $sql.ToArray(), (New-Object System.Text.UTF8Encoding($true)))
[System.IO.File]::WriteAllLines($ReportPath, $report.ToArray(), (New-Object System.Text.UTF8Encoding($true)))
Write-Host "Wrote $($sql.Count) SQL statements to $OutSqlPath"
Write-Host "Wrote merge report to $ReportPath"
