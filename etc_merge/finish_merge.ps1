<#
  run_merge_pipeline.ps1 -ExportOnly 로 3단계까지 끝내고, 호출한 쪽이 4단계
  (병합 SQL 생성)를 마친 뒤 이어서 도는 나머지 단계.

    5. 만들어진 merge.sql 을 결과 DB 에 실행
    6. FW_DANGER.DNG_TYP 정리 (-FillDngTyp 이면 건너뜀)
    7. 결과 DB 압축

  파이프라인을 둘로 나눈 이유는 run_merge_pipeline.ps1 의 -ExportOnly 설명 참고:
  프로그램이 자기 자신을 다시 실행하는 모양을 없애기 위해서다.
#>
param(
    [Parameter(Mandatory=$true)][string]$OutputDb,
    [Parameter(Mandatory=$true)][string]$Password,
    [Parameter(Mandatory=$true)][string]$SqlPath,
    # 끝나고 지울 임시 작업 폴더 (JSON 덤프가 들어 있다)
    [string]$WorkDir = "",
    [switch]$SkipCompact,
    [switch]$FillDngTyp
)

$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Step([string]$Name) {
    Write-Host ""
    Write-Host "===== $Name ====="
}
function RunChild([string]$ScriptName, [string[]]$ChildArgs) {
    $scriptPath = Join-Path $ScriptDir $ScriptName
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $scriptPath @ChildArgs
    if ($LASTEXITCODE -ne 0) { throw "$ScriptName failed (exit $LASTEXITCODE)" }
}

if (-not (Test-Path -LiteralPath $SqlPath)) {
    throw "병합 SQL 파일을 찾을 수 없습니다: $SqlPath"
}

try {
    Step "5. Execute merge SQL against output"
    RunChild "execute_sql_script.ps1" @("-DbPath", $OutputDb, "-Password", $Password, "-SqlPath", $SqlPath)

    if (-not $FillDngTyp) {
        Step "6. Clear FW_DANGER.DNG_TYP"
        RunChild "clear_dng_typ.ps1" @("-DbPath", $OutputDb, "-Password", $Password)
    } else {
        Write-Host ""
        Write-Host "(DNG_TYP filled from FW_DANGERTYPE, clear skipped)"
    }

    if (-not $SkipCompact) {
        Step "7. Compact output database"
        RunChild "compact_db.ps1" @("-DbPath", $OutputDb, "-Password", $Password)
    } else {
        Write-Host ""
        Write-Host "(compact skipped)"
    }
}
finally {
    if ($WorkDir -ne "" -and (Test-Path -LiteralPath $WorkDir)) {
        Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Step "DONE"
Write-Host "Merged output: $OutputDb"
