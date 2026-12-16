param([ValidateRange(1, 2147483647)][int]$RequestId)

$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$python = (Get-Command python -CommandType Application | Select-Object -First 1).Source
$logDir = Join-Path $env:LOCALAPPDATA 'KSA_Uploader\iwizard-logs'
[void](New-Item -ItemType Directory -Force -Path $logDir)
$run = Join-Path $logDir ([guid]::NewGuid().ToString('N'))
$arguments = @('-u', '-m', 'ci.iwizard_preview', '--background')
if ($PSBoundParameters.ContainsKey('RequestId')) { $arguments += [string]$RequestId }
$worker = Start-Process -FilePath $python -ArgumentList $arguments -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput "$run.log" -RedirectStandardError "$run.err" -PassThru
[pscustomobject]@{ ProcessId = $worker.Id; Log = "$run.log"; ErrorLog = "$run.err" }
