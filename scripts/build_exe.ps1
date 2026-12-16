# 배포용 exe 빌드 (S13). 저장소 루트에서:
#   powershell -ExecutionPolicy Bypass -File scripts\build_exe.ps1 -BrokerUrl https://<ref>.supabase.co/functions/v1/upload-session
# 먼저 한 번: .\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
# BROKER_URL은 빌드하는 동안만 uploader/_build_const.py(gitignore)에 쓰고 끝나면 지운다 — 배포 exe는 --broker-url을 무시한다.
param([Parameter(Mandatory = $true)][string]$BrokerUrl)
$ErrorActionPreference = 'Stop'
# -cnotmatch: 대소문자 구분(-notmatch는 [a-z]에 대문자도 통과시킨다). 프로젝트 ref 칸은 소문자·숫자·-만
if ($BrokerUrl -cnotmatch '^https://[a-z0-9-]+\.supabase\.co/functions/v1/upload-session$') {
    throw "BrokerUrl must look like https://<ref>.supabase.co/functions/v1/upload-session"
}
Set-Location (Split-Path $PSScriptRoot -Parent)
# 43차: .sha256 셋째 줄 version=NN(uploader.VERSION) — 홈페이지 installer_info가 읽고, 설치된 업로더는 더 크면 스스로 바꾼다
# 55차: exe 이름에도 판 번호 — dist\uploader-vNN\KSA_Uploader_vNN.exe(+ .sha256). 홈페이지 올리기는 이름의 NN과 version= 줄이 같아야 받는다
$appVersion = & .\.venv\Scripts\python.exe -c "import uploader; print(uploader.VERSION)"
if ($LASTEXITCODE -ne 0 -or $appVersion -notmatch '^\d+$') { throw "uploader.VERSION capture failed ($LASTEXITCODE)" }
$name = "KSA_Uploader_v$appVersion"
$out = "dist\uploader-v$appVersion"
$exe = "$out\$name.exe"
$const = 'uploader\_build_const.py'
try {
    # 검사를 통과했어도 파이썬 소스에 문자열을 끼워 넣지 않는다: JSON 문자열 = 유효한 파이썬 문자열 리터럴
    [IO.File]::WriteAllText((Join-Path (Get-Location) $const), "BROKER_URL = $(ConvertTo-Json $BrokerUrl)`n")
    & .\.venv\Scripts\pyinstaller.exe --noconfirm --onefile --windowed --name $name --distpath $out `
        --add-data "supabase/functions/_shared/upload_rules.json;." uploader/__main__.py
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Remove-Item $const -ErrorAction SilentlyContinue
}
$hash = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()
$versions = & .\.venv\Scripts\python.exe -c "import sys, PyInstaller; print(f'python={sys.version.split()[0]} pyinstaller={PyInstaller.__version__}')"
if ($LASTEXITCODE -ne 0) { throw "version capture failed ($LASTEXITCODE)" }
Set-Content -Path "$exe.sha256" -Value @($hash, $versions, "version=$appVersion") -Encoding ascii
"$exe  $hash  $((Get-Item $exe).Length) bytes  $versions  version=$appVersion"
