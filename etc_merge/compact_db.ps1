<#
  Compacts a Jet (.db/.mdb) database in place using JRO.CompactDatabase.
  JRO (msjro.dll) is only registered as a 32-bit COM component on this
  machine, so if this script is running under 64-bit PowerShell it
  re-launches itself under SysWOW64 (32-bit) PowerShell and waits.
#>
param(
    [Parameter(Mandatory=$true)][string]$DbPath,
    [Parameter(Mandatory=$true)][string]$Password
)

$ErrorActionPreference = "Stop"

if (-not [Environment]::Is64BitProcess) {
    $tmpOut = "$DbPath.compact_tmp"
    if (Test-Path $tmpOut) { Remove-Item $tmpOut -Force }
    $jro = New-Object -ComObject "JRO.JetEngine"
    try {
        $srcConn = "Data Source=$DbPath;Jet OLEDB:Database Password=$Password;"
        $dstConn = "Data Source=$tmpOut;Jet OLEDB:Engine Type=5;Jet OLEDB:Database Password=$Password;"
        $jro.CompactDatabase($srcConn, $dstConn)
    } finally {
        [Runtime.InteropServices.Marshal]::ReleaseComObject($jro) | Out-Null
    }
    $beforeSize = (Get-Item $DbPath).Length
    Move-Item $tmpOut $DbPath -Force
    $afterSize = (Get-Item $DbPath).Length
    Write-Host "Compacted $DbPath : $beforeSize -> $afterSize bytes"
} else {
    $wow64Path = Join-Path $env:WINDIR "SysWOW64\WindowsPowerShell\v1.0\powershell.exe"
    & $wow64Path -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -DbPath $DbPath -Password $Password
    if ($LASTEXITCODE -ne 0) { throw "compact_db.ps1 (32-bit relaunch) failed with exit code $LASTEXITCODE" }
}
