$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'KSA_iWizard_Agent.exe'
if (!(Test-Path -LiteralPath $exe)) { throw '같은 폴더의 KSA_iWizard_Agent.exe를 확인하세요.' }
$defaultWizard = 'D:\00_KSA_현지조사관련 프로그램\iwizard\iwizard_ksa_local_v2.1.30\iWizard.exe'
Add-Type -AssemblyName System.Windows.Forms
$picker = New-Object System.Windows.Forms.OpenFileDialog
$picker.Title = '회사 노트북에 설치된 iWizard.exe를 선택하세요'
$picker.Filter = 'iWizard 실행 파일 (iWizard.exe)|iWizard.exe|실행 파일 (*.exe)|*.exe'
$picker.CheckFileExists = $true
$picker.FileName = 'iWizard.exe'
if (Test-Path -LiteralPath $defaultWizard) { $picker.InitialDirectory = Split-Path -Parent $defaultWizard }
if ($picker.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) {
    throw 'iWizard.exe 선택이 취소되어 설치를 중단했습니다.'
}
if ([IO.Path]::GetFileName($picker.FileName) -ine 'iWizard.exe') {
    throw 'iWizard.exe 파일을 선택하세요.'
}
$wizard = $picker.FileName
# 177차: 새 판으로 바꿀 때 떠 있는 옛 실행기를 먼저 끈다(안 끄면 exe 덮어쓰기가 막히고, 한 번에 하나만 도는 규칙 때문에 새 것이 바로 꺼진다)
Get-Process -Name 'KSA_iWizard_Agent' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2
$destination = Join-Path $env:LOCALAPPDATA 'KSA_iWizard_Agent'
[void](New-Item -ItemType Directory -Force -Path $destination)
Copy-Item -LiteralPath $exe -Destination $destination -Force
$target = Join-Path $destination 'KSA_iWizard_Agent.exe'
# 12-09 v10(사용자 「실행기를 관리자 권한으로」): iWizard [업데이트]가 사용자 권한 창을 띄워 실행기가 멈췄다 —
# 시작프로그램 바로 가기 대신 '가장 높은 권한' 작업 스케줄러로 로그인 때 켠다(실행기가 켠 iWizard·업데이트도 관리자라 창이 안 뜸).
Remove-Item -LiteralPath (Join-Path ([Environment]::GetFolderPath('Startup')) 'KSA iWizard Agent.lnk') -ErrorAction SilentlyContinue
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $target -Argument ('--iwizard-exe "' + $wizard + '"') -WorkingDirectory $destination
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'KSA iWizard Agent' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'KSA iWizard Agent'
Write-Host "설치 완료. 선택한 iWizard: $wizard"
Write-Host "Windows 로그인($user) 후 관리자 권한으로 자동 실행됩니다. 회사망과 관리자 업로더 로그인이 필요합니다."
