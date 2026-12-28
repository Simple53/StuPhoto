@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在通过 uv 启动学情考核助手「请销假自动同步连接器」...
where uv >nul 2>&1
if %errorlevel%==0 (
    uv run python tools/leave_bridge.py
) else (
    python tools/leave_bridge.py
)
pause
