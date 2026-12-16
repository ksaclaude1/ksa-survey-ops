<#
  Clears FW_DANGER.DNG_TYP on every row (sets to NULL).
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
$cmd.CommandText = "UPDATE FW_DANGER SET [DNG_TYP] = NULL"
$n = $cmd.ExecuteNonQuery()
$conn.Close()
Write-Host "Cleared DNG_TYP on $n rows in $DbPath"
