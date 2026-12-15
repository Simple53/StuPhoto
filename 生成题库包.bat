@echo off
chcp 65001 >nul
title 学情考核助手 (StuPhoto) - 本地题库打包工具
echo ============================================================
echo   学情考核助手 (StuPhoto) 本地数据打包工具（纯离线）
echo   使用 uv 自动管理运行环境，不会修改系统 Python 环境
echo ============================================================
echo.

where uv >nul 2>nul
if %errorlevel% neq 0 (
    echo [错误] 未检测到 uv，请先安装 uv：https://docs.astral.sh/uv/
    pause
    exit /b 1
)

set /p EXCEL_PATH=请拖入或输入学生信息 Excel (.xlsx/.csv) 路径并回车: 
set "EXCEL_PATH=%EXCEL_PATH:"=%"

set /p PHOTO_DIR=请拖入或输入学生照片文件夹 / 照片压缩包 (.zip) 路径并回车: 
set "PHOTO_DIR=%PHOTO_DIR:"=%"

set /p OUT_NAME=输出文件名（直接回车默认 stuphoto_pack.json）: 
if "%OUT_NAME%"=="" set "OUT_NAME=stuphoto_pack.json"

echo.
echo 正在使用 uv 运行本地打包脚本...
uv run python tools/build_student_pack.py --excel "%EXCEL_PATH%" --photos "%PHOTO_DIR%" --output "%OUT_NAME%"

echo.
if %errorlevel% equ 0 (
    echo [成功] 请将生成的 "%OUT_NAME%" 导入「学情考核助手」网页版或手机 App。
) else (
    echo [失败] 打包过程中出现错误，请检查上方日志提示。
)
pause
