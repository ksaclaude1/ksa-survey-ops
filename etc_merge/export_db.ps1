<#
  Access(Jet) DB 하나를 열어서 6개 테이블을 JSON 파일로 덤프한다.
  OdbcDataAdapter/DataTable 은 이 환경에서 스키마를 잘못 매핑하는 버그가 있어서
  쓰지 않고, OdbcDataReader 로 직접 순회한다 (컬럼 목록은 알려진 스키마를 명시).
#>
param(
    [Parameter(Mandatory=$true)][string]$DbPath,
    [Parameter(Mandatory=$true)][string]$Password,
    [Parameter(Mandatory=$true)][string]$OutDir
)

$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$connStr = "Driver={Microsoft Access Driver (*.mdb, *.accdb)};Dbq=$DbPath;Pwd=$Password;"
$conn = New-Object System.Data.Odbc.OdbcConnection($connStr)
$conn.Open()

$TABLES = [ordered]@{
    FW_RUNTIME    = @("RUNTIME_ID","GWVERSION","USERNAME","START_TIME","END_TIME","USERZONE","PURPOSE")
    FW_DANGER     = @("OBJECTID","X","Y","ANGLE","BOTHSIDES","LMT_VAL","COMMENT","EDITCODE","EDITDATE","EDITUSER","RUNTIME_ID","DNG_TYP")
    FW_DANGERTYPE = @("OBJECTID","DNG_TYP")
    FW_LANEINFO   = @("OBJECTID","MESH_ID","NODENUM1","NODENUM2","CAT_R","CAT_L","X","Y","DIR","LANEINFO","COMMENT","EDITCODE","EDITDATE","EDITUSER","RUNTIME_ID")
    FW_DIRINFO    = @("OBJECTID","MESH_ID","NODENUM1","NODENUM2","CAT_R","CAT_L","X","Y","DIR","DIRINFO","EDITCODE","EDITDATE","EDITUSER","RUNTIME_ID","APPLY_CODE","APPLY_DATE","APPLY_USER")
    FW_ETCINFO    = @("OBJECTID","X","Y","ETCCODE","ETCINFO","EDITCODE","EDITDATE","EDITUSER","RUNTIME_ID")
}

foreach ($t in $TABLES.Keys) {
    $cols = $TABLES[$t]
    $colList = ($cols | ForEach-Object { "[$_]" }) -join ","
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = "SELECT $colList FROM $t"
    $reader = $cmd.ExecuteReader()

    $jsonParts = New-Object System.Collections.Generic.List[string]
    while ($reader.Read()) {
        $obj = [ordered]@{}
        for ($i = 0; $i -lt $cols.Count; $i++) {
            $val = $reader.GetValue($i)
            if ($val -is [DBNull]) {
                $obj[$cols[$i]] = $null
            } elseif ($val -is [DateTime]) {
                $obj[$cols[$i]] = $val.ToString("o")
            } else {
                $obj[$cols[$i]] = $val
            }
        }
        $jsonParts.Add(([PSCustomObject]$obj | ConvertTo-Json -Depth 5 -Compress))
    }
    $reader.Close()

    $json = "[" + ([string]::Join(",", $jsonParts)) + "]"
    $outPath = Join-Path $OutDir "$t.json"
    [System.IO.File]::WriteAllText($outPath, $json, (New-Object System.Text.UTF8Encoding($true)))
    Write-Host "$t : $($jsonParts.Count) rows -> $outPath"
}

$conn.Close()
