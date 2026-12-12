@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ================================
echo   理发店记账系统 - 上传到 GitHub
echo ================================
echo.
git status --short
echo.
set /p msg=这次改了什么（直接回车=自动填时间）: 
if "%msg%"=="" set msg=update %date% %time%
git add -A
git commit -m "%msg%"
git push
echo.
echo 完成。按任意键关闭。
pause >nul