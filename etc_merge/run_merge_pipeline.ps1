<#
  전체 병합 파이프라인 오케스트레이터.
  BaseDb 를 OutputDb 로 복사하고, ImportDbs 목록을 병합해 넣는다.

  === 이전 버전과 달라진 점 ===
   - 레코드 동일성을 좌표가 아니라 (RUNTIME_ID, OBJECTID) 로 판정한다.
   - 삭제(EDITCODE='D')된 행은 결과 DB 에서 완전히 지운다. 흔적을 남기지 않으므로
     삭제 전 사본을 나중에 다시 넣으면 그 레코드는 되살아난다. 매 회차 최신
     병합본만 배포/수거하는 운영을 전제로 한다.
   - 좌표가 같다는 이유로 조사 결과를 임의로 버리지 않는다. 대신 병합 리포트에
     충돌 후보로 적는다.

  === 순환 사이클(병합 -> 배포 -> 조사 -> 병합 ...) 전제 ===
   - 결과 DB 를 그대로 조사자에게 배포하고, 다음 회차의 기준(BaseDb)으로 쓴다.
     같은 입력으로 다시 돌리면 아무것도 바뀌지 않는다(idempotent).
   - 결과 파일을 같은 이름으로 다시 뽑을 때는 이전 파일을 시각을 붙여 백업한다.
     회차 이력이 사라지면 되돌릴 방법이 없기 때문이다.

  각 하위 스크립트는 검증된 규칙을 따른다:
   - ODBC 로 여러 SELECT/INSERT/UPDATE 를 하는 단계는 자식 프로세스(자체 powershell.exe)
     하나에서 OdbcDataReader 로만 접근한다 (OdbcDataAdapter/DataTable 은 이 환경에서
     스키마를 잘못 매핑하는 버그가 있어 쓰지 않는다).
   - DDL(alter_dng_typ.ps1)은 자체 프로세스에서 DDL 만 하고 끝낸다.
   - build_merge_sql.ps1 은 ODBC 를 쓰지 않으므로 이 프로세스 안에서 직접(&) 호출한다.
   - compact_db.ps1 은 32비트 JRO 가 필요해서 자체적으로 32비트로 재실행한다.
#>
<#
  ImportDbs: PowerShell -File 로 외부 프로세스에서 호출할 때는 여러 토큰을 한
  string[] 파라미터에 넘겨도 자동으로 배열로 묶이지 않는다 (PowerShell 자체 문법을
  거치지 않고 순수 argv 로 넘어오기 때문). 그래서 "|" 로 구분한 문자열 하나로 받는다.
#>
param(
    [Parameter(Mandatory=$true)][string]$BaseDb,
    # 병합할 DB 들을 "|" 로 이어 붙인 문자열. 비어 있으면 기준 DB 만 정리한다.
    # (Mandatory 로 두면 빈 문자열이 넘어왔을 때 콘솔 입력을 기다리며 멈춘다)
    [string]$ImportDbs = "",
    [Parameter(Mandatory=$true)][string]$OutputDb,
    [Parameter(Mandatory=$true)][string]$Password,
    [switch]$SkipCompact,
    # 조사 툴이 남의 행을 고칠 때 RUNTIME_ID 를 덮어쓰는 경우에만 켠다.
    # 켜면 RUNTIME_ID 가 달라도 OBJECTID 가 같으면 같은 행으로 본다.
    [switch]$LooseMatchByObjectId,
    # FW_DANGER.DNG_TYP 를 FW_DANGERTYPE 값으로 채운다 (기본값: NULL 로 비운다)
    [switch]$FillDngTyp,
    # 삭제를 시각과 무관하게 이기게 한다 (삭제 = 최종, 되돌리기 불가).
    # 기본값은 EDITDATE 최신 우선이라 다음 회차에 오삭제를 되살릴 수 있다.
    [switch]$DeleteAlwaysWins,
    # 결과 파일이 이미 있을 때 백업하지 않고 덮어쓴다 (회차 이력을 잃는다)
    [switch]$NoBackup,
    # 좌표 충돌 리포트 반경 (0 = 완전히 같은 좌표만)
    [int]$DupRadius = 0,
    [string]$ReportPath = "",
    # 병합 SQL 생성기(merge_core). 비워 두면 예전 PowerShell 구현을 쓴다.
    # PowerShell 판은 행마다 함수를 50번쯤 부르는데 함수 호출 비용이 커서
    # 38만 행에 20~30분이 걸렸다. Python 판은 같은 출력을 129배 빠르게 낸다.
    [string]$MergeCoreExe = "",
    [string]$MergeCoreScript = "",
    # 3단계(JSON 추출)까지만 하고 멈춘다. 4단계(SQL 생성)는 호출한 쪽이 직접 하고,
    # 이어서 finish_merge.ps1 로 5~7단계를 돌린다.
    #
    # 왜 나눴나: 예전에는 여기서 ETC_Toolkit.exe 를 다시 실행해 4단계를 시켰는데,
    # "창 있는 프로그램을 PowerShell 이 실행" 하는 모양이라 보안 프로그램이
    # "parent process has different executable" 로 막았다. 프로그램이 자기 자신을
    # 다시 띄우지 않도록, 4단계는 GUI 프로세스 안에서 직접 하게 바꿨다.
    [switch]$ExportOnly
)

$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ImportDbList = @($ImportDbs -split '\|' | Where-Object { $_ -ne "" })

if ([string]::IsNullOrWhiteSpace($ReportPath)) {
    $ReportPath = Join-Path (Split-Path -Parent $OutputDb) `
        ([System.IO.Path]::GetFileNameWithoutExtension($OutputDb) + "_merge_report.txt")
}

function Step([string]$Name) {
    Write-Host ""
    Write-Host "===== $Name ====="
}

function RunChild([string]$ScriptName, [string[]]$ChildArgs) {
    $scriptPath = Join-Path $ScriptDir $ScriptName
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $scriptPath @ChildArgs
    if ($LASTEXITCODE -ne 0) { throw "$ScriptName failed (exit $LASTEXITCODE)" }
}

Step "0. Prepare output: copy base -> output"

# 경로 비교는 반드시 정규화해서 한다. 8.3 단축 경로("INAVI_~1")와 긴 경로가
# 같은 파일을 가리킬 수 있어 문자열 비교만으로는 같은 파일인지 알 수 없다.
function FullPathOf([string]$p) {
    if (Test-Path $p) { return (Get-Item -LiteralPath $p).FullName }
    return [System.IO.Path]::GetFullPath($p)
}
$outFull = FullPathOf $OutputDb

# 회차마다 같은 이름으로 뽑으면 지난 회차 병합본이 사라진다. 사이클에서 유일하게
# 되돌릴 수 없는 지점이므로, 덮어쓰기 전에 시각을 붙여 옆에 남긴다.
if (Test-Path $OutputDb) {
    $baseIsOutput = ((FullPathOf $BaseDb) -eq $outFull)
    if ($NoBackup) {
        if ($baseIsOutput) {
            throw "기준 DB 와 결과 파일이 같은 파일입니다. -NoBackup 을 쓰면 기준 DB 가 지워집니다. -NoBackup 을 빼거나 결과 파일 이름을 바꾸세요."
        }
        Remove-Item $OutputDb -Force
        Write-Host "기존 결과 파일을 덮어씁니다 (-NoBackup)"
    } else {
        $stamp = (Get-Item -LiteralPath $OutputDb).LastWriteTime.ToString("yyyyMMdd_HHmmss")
        $backup = Join-Path (Split-Path -Parent $outFull) `
            ([System.IO.Path]::GetFileNameWithoutExtension($outFull) + "_" + $stamp + [System.IO.Path]::GetExtension($outFull))
        if (Test-Path $backup) { Remove-Item $backup -Force }
        Move-Item -LiteralPath $OutputDb -Destination $backup
        Write-Host "이전 회차 결과를 백업했습니다: $backup"

        # 방금 옮긴 파일을 기준(또는 병합 대상)으로 지정했다면 백업본을 가리키게 한다.
        # 사이클에서 "지난 회차 결과를 기준으로, 같은 이름으로 다시 뽑기"가 정상 사용법이다.
        if ($baseIsOutput) {
            $BaseDb = $backup
            Write-Host "  기준 DB 가 그 파일이므로 백업본을 기준으로 사용합니다."
        }
        for ($i = 0; $i -lt $ImportDbList.Count; $i++) {
            if ((FullPathOf $ImportDbList[$i]) -eq $outFull) {
                $ImportDbList[$i] = $backup
                Write-Host "  병합 대상 하나가 그 파일이므로 백업본으로 대체합니다."
            }
        }
    }
}
if (-not (Test-Path $BaseDb)) { throw "기준 DB 를 찾을 수 없습니다: $BaseDb" }
Copy-Item -LiteralPath $BaseDb -Destination $OutputDb
Write-Host "Copied $BaseDb -> $OutputDb"

Step "1. Widen FW_DANGER.DNG_TYP"
RunChild "alter_dng_typ.ps1" @("-DbPath", $OutputDb, "-Password", $Password)

$script:keepWorkDir = $false
$workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("etc_merge_" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $workDir | Out-Null

try {
    Step "2. Export base(output) to JSON"
    $baseDir = Join-Path $workDir "src_0_base"
    RunChild "export_db.ps1" @("-DbPath", $OutputDb, "-Password", $Password, "-OutDir", $baseDir)
    # 리포트에서 "src_3_import" 대신 원래 파일 이름으로 부를 수 있게 남겨 둔다.
    [System.IO.File]::WriteAllText((Join-Path $baseDir "SOURCE.txt"), (Split-Path $BaseDb -Leaf), (New-Object System.Text.UTF8Encoding($false)))

    Step "3. Export each import DB to JSON"
    $sourceDirs = @($baseDir)
    $idx = 0
    foreach ($imp in $ImportDbList) {
        $idx++
        $dir = Join-Path $workDir "src_${idx}_import"
        Write-Host "-- Exporting $imp"
        RunChild "export_db.ps1" @("-DbPath", $imp, "-Password", $Password, "-OutDir", $dir)
        [System.IO.File]::WriteAllText((Join-Path $dir "SOURCE.txt"), (Split-Path $imp -Leaf), (New-Object System.Text.UTF8Encoding($false)))
        $sourceDirs += $dir
    }

    $sqlPath = Join-Path $workDir "merge.sql"

    if ($ExportOnly) {
        # 호출한 쪽(GUI)이 이어받을 수 있게 경로를 알려주고 끝낸다.
        # workDir 은 지우지 않는다 (아래 finally 에서도 건너뛴다).
        Write-Host ""
        Write-Host "===== 3단계까지 완료. 병합 SQL 생성은 호출한 쪽에서 진행합니다 ====="
        Write-Host "MERGEPIPE_WORKDIR=$workDir"
        Write-Host "MERGEPIPE_SQLPATH=$sqlPath"
        foreach ($d in $sourceDirs) { Write-Host "MERGEPIPE_SRCDIR=$d" }
        Write-Host "MERGEPIPE_EXPORT_DONE=1"
        # PowerShell 은 exit 해도 아래 finally 가 실행된다. 작업 폴더를 지우지
        # 않도록 표시해 둔다 (이걸 빼먹어서 merge.sql 을 쓸 폴더가 먼저 지워졌다).
        $script:keepWorkDir = $true
        exit 0
    }

    Step "4. Build merge SQL (identity = RUNTIME_ID + OBJECTID, no ODBC)"
    if ($MergeCoreExe -ne "") {
        $coreArgs = @()
        # 소스에서 실행할 때는 python.exe 에 스크립트 경로를 먼저 넘겨야 한다.
        # exe 로 묶였을 때는 exe 자신이 --merge-core 를 처리하므로 필요 없다.
        if ($MergeCoreScript -ne "") { $coreArgs += $MergeCoreScript }
        $coreArgs += @("--merge-core", "--out-sql", $sqlPath, "--report", $ReportPath,
                       "--dup-radius", [string]$DupRadius)
        if ($FillDngTyp)           { $coreArgs += "--fill-dngtyp" }
        if ($LooseMatchByObjectId) { $coreArgs += "--loose-match" }
        if ($DeleteAlwaysWins)     { $coreArgs += "--delete-always-wins" }
        $coreArgs += $sourceDirs

        # Start-Process -Wait 로 부른다. "& $exe" 로 부르면 안 되는 이유:
        # ETC_Toolkit.exe 는 GUI 서브시스템 실행 파일(console=False)이라 PowerShell 이
        # 끝날 때까지 기다리지 않고 곧바로 다음 줄로 넘어간다. 그러면 merge.sql 이
        # 아직 없는 채로 5단계가 돌아 "Could not find file ...merge.sql" 로 죽고,
        # $LASTEXITCODE 도 이전 명령 값이라 실패를 잡지 못한다.
        # 또 GUI 실행 파일은 콘솔에 글을 쓸 수 없으므로 출력을 파일로 받아서 옮겨 찍는다.
        $coreOut = Join-Path $workDir "merge_core.out"
        $coreErr = Join-Path $workDir "merge_core.err"
        # Start-Process 는 인자 배열을 공백으로 잇기만 하고 따옴표를 붙여주지 않는다.
        $quoted = @($coreArgs | ForEach-Object {
            if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
        })
        $proc = Start-Process -FilePath $MergeCoreExe -ArgumentList $quoted -Wait -PassThru `
                    -NoNewWindow -RedirectStandardOutput $coreOut -RedirectStandardError $coreErr
        foreach ($f in @($coreOut, $coreErr)) {
            if ((Test-Path $f) -and (Get-Item $f).Length -gt 0) {
                Get-Content -LiteralPath $f -Encoding UTF8 | ForEach-Object { Write-Host $_ }
            }
        }
        if ($proc.ExitCode -ne 0) { throw "merge core failed (exit $($proc.ExitCode))" }
        # 종료 코드가 0 이어도 결과 파일이 없으면 여기서 잡는다.
        if (-not (Test-Path $sqlPath)) {
            throw "merge core 가 SQL 파일을 만들지 않았습니다: $sqlPath"
        }
    } else {
        Write-Host "(merge core 미지정 - 예전 PowerShell 구현 사용)"
        $buildArgs = @{
            SourceDirs = $sourceDirs
            OutSqlPath = $sqlPath
            ReportPath = $ReportPath
            DupRadius  = $DupRadius
        }
        if ($FillDngTyp)           { $buildArgs["FillDngTyp"] = $true }
        if ($LooseMatchByObjectId) { $buildArgs["LooseMatchByObjectId"] = $true }
        if ($DeleteAlwaysWins)     { $buildArgs["DeleteAlwaysWins"] = $true }
        & (Join-Path $ScriptDir "build_merge_sql.ps1") @buildArgs
    }

    Step "5. Execute merge SQL against output"
    RunChild "execute_sql_script.ps1" @("-DbPath", $OutputDb, "-Password", $Password, "-SqlPath", $sqlPath)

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
    # exit 로 빠져나와도 이 블록은 실행된다. -ExportOnly 일 때는 이어받는 쪽이
    # 이 폴더 안에 merge.sql 을 써야 하므로 지우면 안 된다
    # (정리는 finish_merge.ps1 이 한다).
    if (-not $script:keepWorkDir) {
        Remove-Item $workDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Step "DONE"
Write-Host "Merged output: $OutputDb"
Write-Host "Merge report : $ReportPath"
