@echo off
rem 182차 Drive 자동 정리 — 작업 스케줄러 "KSA Drive 정리"가 10일마다 03:00에 부른다(drive_cleanup.py auto).
rem 받은 파일·기록: ..\drive_archive (archive\, auto_log.txt). 토큰은 처음 한 번 login-save.
chcp 65001 >nul
set PYTHONUTF8=1
cd /d "%~dp0.."
".venv\Scripts\python.exe" scripts\drive_cleanup.py --client-json "..\client_secret_81757886227-gupu3bt5e5mlatuliuig3hr8j08uu2m5.apps.googleusercontent.com.json" --out "..\drive_archive" auto >> "..\drive_archive\auto_log.txt" 2>&1
