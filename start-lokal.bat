@echo off
setlocal
chcp 65001 >nul
title Server Lokal Kurir KAS Food
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js tidak ditemukan. Instal Node.js 22+ dari https://nodejs.org lalu jalankan lagi file ini.
  pause
  exit /b 1
)

echo Menjalankan server lokal Kurir KAS Food di port 3000...
echo PIN Admin & PIN Kurir awal ditampilkan di bawah (dan disimpan di data\PIN-AWAL-LOKAL.txt).
echo Tutup jendela ini atau tekan Ctrl+C untuk mematikan server lokal.
echo.

start "" "http://localhost:3000/#admin"
node server\index.js
pause
