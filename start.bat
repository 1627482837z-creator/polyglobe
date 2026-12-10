@echo off
REM POLYGLOBE 3D · 情报图层（独立版）一键启动（Windows）
REM 用法：把本文件放进项目文件夹，双击即可。
REM   首次运行会自动 bun install + bun run build；
REM   之后只要 client\dist 已构建就直接启动，不用每次都构建。
REM   启动后会自动打开浏览器（http://localhost:3000）。
REM   不要关这个黑窗口——关掉服务就停了；按 Ctrl+C 停止。
REM 代理：启动前先打开 Clash Verge 等代理软件，服务端启动时会自动识别端口。
REM 开机自启：右键本文件 → 发送到 → 桌面快捷方式，再把快捷方式放进
REM   按 Win+R 输入 shell:startup 打开的文件夹。

chcp 65001 >nul
title POLYGLOBE 3D
cd /d "%~dp0"

where bun >nul 2>nul
if errorlevel 1 (
  echo [错误] 找不到 bun，请先安装 Bun：https://bun.sh
  echo 安装后重新双击本文件。
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [1/3] 首次运行，正在安装依赖（bun install）…
  call bun install
  if errorlevel 1 (
    echo [错误] 依赖安装失败，请看上面的报错。
    pause
    exit /b 1
  )
) else (
  echo [1/3] 依赖已安装，跳过。
)

if not exist "client\dist\index.html" (
  echo [2/3] 正在构建前端（bun run build）…
  call bun run build
  if errorlevel 1 (
    echo [错误] 前端构建失败，请看上面的报错。
    pause
    exit /b 1
  )
) else (
  echo [2/3] 前端已构建，跳过 build。（更新代码后想重新构建：删掉 client\dist 文件夹再双击）
)

echo [3/3] 正在启动服务…（不要关这个窗口，按 Ctrl+C 停止）
start "" /min cmd /c "timeout /t 4 /nobreak >nul & start http://localhost:3000"
call bun run start

echo.
echo 服务已停止。按任意键关闭本窗口。
pause >nul
