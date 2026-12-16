# 커밋 전 비밀값 검사(S12)를 git pre-commit 훅으로 건다. 저장소 루트에서 한 번:
#   powershell -ExecutionPolicy Bypass -File scripts\install_hooks.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$hooks = git rev-parse --git-path hooks  # worktree에서도 맞는 훅 폴더
if ($LASTEXITCODE -ne 0) { throw "git rev-parse failed ($LASTEXITCODE)" }
$path = Join-Path (Resolve-Path $hooks) 'pre-commit'
# LF·BOM 없이 써야 Git for Windows의 sh가 읽는다. 검사가 0이 아니면 exec의 종료 코드로 커밋이 막힌다.
$hook = "#!/bin/sh`nexec ./.venv/Scripts/python.exe scripts/check_secrets.py`n"
if ((Test-Path $path) -and ([IO.File]::ReadAllText($path) -cne $hook)) {
    Copy-Item $path "$path.bak" -Force
    Write-Warning "existing pre-commit hook backed up to $path.bak"
}
[IO.File]::WriteAllText($path, $hook)
'pre-commit hook installed'
