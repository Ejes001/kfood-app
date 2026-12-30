@echo off
setlocal
chcp 65001 >nul
title Deploy Kurir KAS Food Online
cd /d "%~dp0"

REM Pastikan git & gh portable ikut ditemukan walau PATH sesi lama belum refresh
if exist "%LOCALAPPDATA%\Programs\kas-tools\PortableGit\cmd\git.exe" set "PATH=%LOCALAPPDATA%\Programs\kas-tools\PortableGit\cmd;%PATH%"
if exist "%LOCALAPPDATA%\Programs\kas-tools\gh\bin\gh.exe" set "PATH=%LOCALAPPDATA%\Programs\kas-tools\gh\bin;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js tidak ditemukan. Instal Node.js 22+ dari https://nodejs.org lalu jalankan lagi file ini.
  pause
  exit /b 1
)

node scripts\setup-online.mjs %*
set "RC=%errorlevel%"

echo.
if "%RC%"=="0" (
  echo Deploy berhasil. Semua alamat URL juga tersimpan di file: deploy-info.txt
) else (
  echo Deploy berhenti dengan kode %RC%. Kirim file deploy-online.log ke asisten Anda untuk dibantu.
  echo (PIN dan secret tidak pernah ditulis ke file log tersebut.)
)
echo.
pause
endlocal & exit /b %RC%
