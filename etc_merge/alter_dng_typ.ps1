<#
  DNG_TYP field size widen only. Runs ALTER TABLE in its own single connection,
  in its own process, and does nothing else (avoids the driver's schema-cache
  corruption bug where a SELECT after ALTER TABLE on the same connection breaks).
#>
param(
    [Parameter(Mandatory=$true)][string]$DbPath,
    [Parameter(Mandatory=$true)][string]$Password
)

$ErrorActionPreference = "Stop"
$connStr = "Driver={Microsoft Access Driver (*.mdb, *.accdb)};Dbq=$DbPath;Pwd=$Password;"
$conn = New-Object System.Data.Odbc.OdbcConnection($connStr)
$conn.Open()
$cmd = $conn.CreateCommand()
$cmd.CommandText = "ALTER TABLE FW_DANGER ALTER COLUMN DNG_TYP TEXT(20)"
[void]$cmd.ExecuteNonQuery()
$conn.Close()
Write-Host "DNG_TYP widened to TEXT(20) on $DbPath"
