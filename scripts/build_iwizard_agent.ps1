# 177차 iWizard 회사 랩탑 실행기 zip 빌드. 저장소 루트에서:
#   powershell -ExecutionPolicy Bypass -File scripts\build_iwizard_agent.ps1 -Python <pyinstaller·pywinauto가 깔린 python.exe>
# 결과: dist\iwizard-agent\KSA_iWizard_Agent_YYYYMMDD.zip (exe + Install.cmd + install_iwizard_agent.ps1). 설치 방법은 docs\iwizard-agent-install.md.
param([Parameter(Mandatory = $true)][string]$Python)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
& $Python -c "import pywinauto, PyInstaller"
if ($LASTEXITCODE -ne 0) { throw 'pywinauto·pyinstaller가 있는 python을 주세요' }
$out = 'dist\iwizard-agent'
$work = "$out\pkg"
Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
& $Python -m PyInstaller --noconfirm --onefile --noconsole --name KSA_iWizard_Agent --distpath $work `
    --workpath build\iwizard-agent --specpath build\iwizard-agent --paths . ci\iwizard_agent.py
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Copy-Item scripts\Install.cmd, scripts\install_iwizard_agent.ps1, scripts\Extract_SHP.cmd $work
# 178차: zip 이름에 실행기 판 번호(ci\iwizard_agent.py VERSION) — 날짜만으로는 같은 날 두 판이 헷갈렸다
$ver = (Select-String -Path ci\iwizard_agent.py -Pattern '^VERSION = (\d+)').Matches[0].Groups[1].Value
if (-not $ver) { throw 'ci\iwizard_agent.py VERSION을 못 읽음' }
$zip = "$out\KSA_iWizard_Agent_v$ver.zip"
Compress-Archive -Path "$work\*" -DestinationPath $zip -Force
"$zip  $((Get-Item $zip).Length) bytes"
