@echo off
rem v10: re-open as administrator (scheduled task with highest privileges, so iWizard updates need no UAC prompt)
net session >nul 2>&1 || (powershell -NoProfile -Command "Start-Process -Verb RunAs -FilePath '%~f0'" & exit /b)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install_iwizard_agent.ps1"
pause
