"""55차 리뷰 I3: 사용자 바로가기(.lnk — 바탕화면·시작 메뉴·작업 표시줄 고정)를 새 exe로 옮긴다. 옛 exe를 지우기 전에(update.cleanup).
새 파이썬 의존성 없이 PowerShell의 WScript.Shell(COM)을 subprocess로 부른다. 값(경로)은 명령 문자열이 아니라 환경 변수로 넘긴다
(한글·공백·인용부호가 끼어들 자리가 없게). 테스트는 이 클래스 대신 가짜(find/retarget)를 쓴다 — 진짜 COM은 안 부른다."""
from __future__ import annotations

import base64
import json
import os
import subprocess

_FIND = r'''
# 리뷰 N1: 오류를 삼키면(WScript.Shell 못 만듦·폴더 못 읽음) 빈 목록 = '바로가기 없음'으로 보여 옛 exe를 지운다 — 어떤 오류든 exit 1
# (부르는 쪽 _run이 예외로 → protect_links가 옛 exe를 남김). 없는 폴더만 건너뛴다(Test-Path로 먼저 본다).
$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  $dirs = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'),
    [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('CommonPrograms'),
    (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'),
    (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\StartMenu'))
  $sh = New-Object -ComObject WScript.Shell
  $out = @()
  foreach ($d in $dirs) {
    if (-not $d -or -not (Test-Path -LiteralPath $d)) { continue }
    foreach ($f in Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -File) {
      $t = $sh.CreateShortcut($f.FullName).TargetPath
      if ($t) { $out += [pscustomobject]@{ l = $f.FullName; t = $t } }
    }
  }
  ConvertTo-Json -Compress -InputObject @($out)
} catch {
  [Console]::Error.WriteLine($_.Exception.GetType().Name)
  exit 1
}
'''

_RETARGET = r'''
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$sh = New-Object -ComObject WScript.Shell
$new = $env:KSA_LNK_NEW
$failed = @()
$list = ConvertFrom-Json $env:KSA_LNK_LIST  # 5.1: @(ConvertFrom-Json …)는 배열 전체를 한 칸으로 감싼다 — 변수로 받아 돈다
foreach ($p in $list) {
  try {
    $l = $sh.CreateShortcut($p)
    $l.TargetPath = $new
    $l.WorkingDirectory = Split-Path -Parent $new
    $l.IconLocation = "$new,0"
    $l.Save()
    if ($sh.CreateShortcut($p).TargetPath -ine $new) { $failed += $p }
  } catch { $failed += $p }
}
ConvertTo-Json -Compress -InputObject @($failed)
'''


def _run(script: str, env: dict[str, str], timeout: float = 60) -> list:
    """스크립트를 -EncodedCommand(UTF-16LE base64)로. 창 없이, 실패·시간 초과·이상한 출력은 예외(부르는 쪽이 '옛 exe 남김'으로)."""
    enc = base64.b64encode(script.encode('utf-16-le')).decode('ascii')
    r = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
                       env={**os.environ, **env}, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout, check=True,
                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    out = json.loads(r.stdout.decode('utf-8-sig').strip() or '[]')
    return out if isinstance(out, list) else [out]


class PowerShellShortcuts:
    def find(self) -> list[tuple[str, str]]:
        """[(바로가기 경로, 대상 경로)]."""
        return [(row['l'], row['t']) for row in _run(_FIND, {})]

    def retarget(self, links: list[str], new: str) -> set[str]:
        """links를 new로(작업 폴더 = new 폴더, 아이콘 = new). 못 고친 바로가기 경로들."""
        new = os.path.realpath(new)  # 긴 이름(8.3 짧은 이름이면 저장 뒤 비교가 어긋난다)
        return {str(p) for p in _run(_RETARGET, {'KSA_LNK_NEW': new, 'KSA_LNK_LIST': json.dumps(links)})}
