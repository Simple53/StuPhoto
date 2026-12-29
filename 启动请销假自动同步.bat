@echo off
cd /d "%~dp0"
echo 正在启动 StuPhoto 私人同步主机（10分钟心跳保活 + 6小时自动同步 + 手机访问）...
where uv >nul 2>&1
if %errorlevel%==0 (
    uv run python tools/leave_bridge.py --host 0.0.0.0 --port 4176 --heartbeat-min 10 --auto-sync-hours 6
) else (
    python tools/leave_bridge.py --host 0.0.0.0 --port 4176 --heartbeat-min 10 --auto-sync-hours 6
)
pause
