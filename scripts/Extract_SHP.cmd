@echo off
rem 12-01: upload finished but SHP missing - extract SHP for one day and upload to Drive.
set /p DAY=Date (YYYY-MM-DD):
start "" "%LOCALAPPDATA%\KSA_iWizard_Agent\KSA_iWizard_Agent.exe" --shp %DAY%
echo Started. iWizard closes by itself when done. A message box shows only on failure.
pause
