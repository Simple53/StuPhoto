@echo off
cd /d "%~dp0"
set TASK_NAME=StuPhoto_SyncHost
echo ======================================================
echo   学情考核助手 (StuPhoto) - Windows 开机静默自启配置
echo ======================================================
echo   1. 安装开机静默自启（登录后自动在后台运行，无黑框）
echo   2. 卸载开机自启任务
echo   3. 立即在后台静默启动一次
echo ======================================================
set /p CHOICE=请输入数字 (1/2/3): 

for /f "delims=" %%i in ('where pythonw 2^>nul') do set PYW=%%i
if "%PYW%"=="" (
    for /f "delims=" %%i in ('where python 2^>nul') do set PYW=%%i
)

if "%CHOICE%"=="1" (
    schtasks /Create /F /SC ONLOGON /RL LIMITED /TN "%TASK_NAME%" /TR "\"%PYW%\" \"%~dp0tools\leave_bridge.py\" --host 0.0.0.0 --port 4176 --heartbeat-min 10 --auto-sync-hours 6"
    if %errorlevel%==0 (
        echo [成功] 已注册开机静默自启任务：%TASK_NAME%
    ) else (
        echo [失败] 注册任务失败，请右键以管理员身份运行或检查任务计划程序。
    )
    pause
    exit /b
)

if "%CHOICE%"=="2" (
    schtasks /Delete /F /TN "%TASK_NAME%"
    echo [完成] 已卸载开机自启任务。
    pause
    exit /b
)

if "%CHOICE%"=="3" (
    start "" "%PYW%" "%~dp0tools\leave_bridge.py" --host 0.0.0.0 --port 4176 --heartbeat-min 10 --auto-sync-hours 6
    echo [完成] 已在后台静默启动，可在浏览器打开 http://127.0.0.1:4176/
    pause
    exit /b
)
