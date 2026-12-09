@echo off
echo === CEK CBT SERVER ===
echo.
echo [1] Ping server...
curl -s -o nul -w "Status: %{http_code}" http://localhost:3001
echo.
echo.
echo [2] Jumlah siswa di database...
node scripts/cek.js
echo.
pause
