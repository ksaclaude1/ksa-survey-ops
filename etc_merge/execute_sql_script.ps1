<#
  ODBC 전용 프로세스: 미리 만들어진 .sql 텍스트 파일을 한 줄씩 그대로 실행한다.
  Command 객체를 매 줄마다 새로 만들면 statement 핸들이 고갈되므로, 하나의
  Command 객체를 재사용한다.

  트랜잭션에 대하여:
    문장마다 자동 커밋하면 Jet 이 매번 디스크에 쓴다. 묶어서 커밋하면 약 1.8배
    빨라지지만(실측), Jet 에는 한 트랜잭션이 잡을 수 있는 잠금 수 상한
    (MaxLocksPerFile, 기본 9500)이 있어 덩어리가 크면 실패할 수 있다.
    그래서 배치가 어떤 이유로든 실패하면 그 배치를 통째로 롤백하고, 같은 문장들을
    예전처럼 하나씩 자동 커밋으로 다시 실행한다. 최악의 경우 예전 속도로
    돌아갈 뿐 병합이 멈추지는 않는다.
    -NoTransaction 을 주면 처음부터 자동 커밋으로만 실행한다.
#>
param(
    [Parameter(Mandatory=$true)][string]$DbPath,
    [Parameter(Mandatory=$true)][string]$Password,
    [Parameter(Mandatory=$true)][string]$SqlPath,
    [int]$SkipCount = 0,
    # 한 트랜잭션에 묶을 문장 수. 크게 잡을수록 빠르지만 잠금 상한에 걸리기 쉽다.
    [int]$BatchSize = 500,
    [switch]$NoTransaction
)

$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$lines = [System.IO.File]::ReadAllLines($SqlPath)

$connStr = "Driver={Microsoft Access Driver (*.mdb, *.accdb)};Dbq=$DbPath;Pwd=$Password;"
$conn = New-Object System.Data.Odbc.OdbcConnection($connStr)
$conn.Open()

$script:executed = 0
$script:errors = 0
$fellBack = 0

function Run-Plain([string[]]$stmts, [int]$firstLineNo) {
    # 예전 방식: 문장마다 자동 커밋. 실패해도 그 줄만 건너뛴다.
    $cmd = $conn.CreateCommand()
    $n = 0
    foreach ($stmt in $stmts) {
        $cmd.CommandText = $stmt
        try {
            [void]$cmd.ExecuteNonQuery()
            $script:executed++
        } catch {
            $script:errors++
            Write-Host ("ERROR at line {0} : {1}" -f ($firstLineNo + $n), $_.Exception.Message)
            Write-Host "SQL: $stmt"
            if ($script:errors -gt 20) { $cmd.Dispose(); throw "Too many errors, aborting" }
        }
        $n++
    }
    $cmd.Dispose()
}

function Run-Batch([string[]]$stmts, [int]$firstLineNo) {
    if ($NoTransaction) { Run-Plain $stmts $firstLineNo; return $false }
    $tx = $null
    $cmd = $null
    try {
        $tx = $conn.BeginTransaction()
        $cmd = $conn.CreateCommand()
        $cmd.Transaction = $tx
        foreach ($stmt in $stmts) {
            $cmd.CommandText = $stmt
            [void]$cmd.ExecuteNonQuery()
        }
        $tx.Commit()
        $cmd.Dispose()
        $script:executed += $stmts.Count
        return $false
    } catch {
        # 트랜잭션 통째로 되돌리고, 같은 문장들을 예전 방식으로 다시 실행한다.
        Write-Host ("[알림] {0}번째 줄부터 {1}개 문장을 트랜잭션으로 실행하다 실패했습니다. 한 줄씩 다시 실행합니다." -f $firstLineNo, $stmts.Count)
        Write-Host ("       사유: {0}" -f $_.Exception.Message)
        if ($null -ne $cmd) { try { $cmd.Dispose() } catch {} }
        if ($null -ne $tx)  { try { $tx.Rollback() } catch {} }
        Run-Plain $stmts $firstLineNo
        return $true
    }
}

# 실행할 문장만 (줄 번호를 유지한 채) 배치로 모은다
$batch = New-Object System.Collections.Generic.List[string]
$batchFirstLine = 0
$i = 0
$lastLine = 0
foreach ($line in $lines) {
    $i++
    if ($i -le $SkipCount) { continue }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    if ($batch.Count -eq 0) { $batchFirstLine = $i }
    $batch.Add($line)
    $lastLine = $i
    if ($batch.Count -ge $BatchSize) {
        if (Run-Batch $batch.ToArray() $batchFirstLine) { $fellBack++ }
        $batch.Clear()
        Write-Host "Executed $script:executed statements (up to line $i)..."
    }
}
if ($batch.Count -gt 0) {
    if (Run-Batch $batch.ToArray() $batchFirstLine) { $fellBack++ }
}

$conn.Close()
if ($fellBack -gt 0) {
    Write-Host ("[알림] 배치 {0}개가 트랜잭션으로 안 되어 한 줄씩 실행했습니다 (결과는 같고 그만큼 느려집니다)." -f $fellBack)
}
Write-Host "Done. Executed $script:executed statements (lines $($SkipCount+1)..$lastLine), $script:errors errors."
