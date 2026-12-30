@echo off
cd /d "%~dp0"
echo ======================================================
echo   StuPhoto - 放行 Windows 防火墙 TCP 4176 端口
echo   (用于手机通过 Tailscale / 局域网直连工作电脑同步主机)
echo ======================================================
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo 正在请求管理员权限以添加防火墙规则...
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)
netsh advfirewall firewall delete rule name="StuPhoto Sync Host (TCP 4176)" >nul 2>&1
netsh advfirewall firewall add rule name="StuPhoto Sync Host (TCP 4176)" dir=in action=allow protocol=TCP localport=4176 profile=any
if %errorlevel%==0 (
    echo [成功] 已放行入站 TCP 4176 端口！
) else (
    echo [失败] 添加防火墙规则失败，请检查系统安全软件拦截。
)
where tailscale >nul 2>&1
if %errorlevel%==0 (
    echo.
    echo 当前本机 Tailscale IP:
    tailscale ip -4
    echo 请在手机打开: http://^<上面的IP^>:4176/?host_token=^<同步主机窗口里的口令^>
) else (
    echo.
    echo 未检测到 tailscale 命令，请确保工作电脑与手机均已登录同一 Tailscale 账号。
)
echo.
pause
