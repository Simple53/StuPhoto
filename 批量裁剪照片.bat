@echo off
chcp 65001 >nul
title 学籍照片批量裁剪（300x420 -> 300x340）
cd /d "%~dp0"

where uv >nul 2>nul
if %errorlevel% neq 0 (
    echo [错误] 未检测到 uv，请先安装：https://docs.astral.sh/uv/
    pause
    exit /b 1
)

echo 用法：直接回车 = 搜索本目录下所有 zip；也可拖入文件夹或单个 zip。
set "TARGET="
set /p TARGET=请输入或拖入要处理的文件夹 / zip 路径: 
set "TARGET=%TARGET:"=%"
if "%TARGET%"=="" set "TARGET=%~dp0"

uv run python tools/crop_photos_zip.py "%TARGET%"
echo.
pause
