@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在打包 Toki 安装程序（不会包含你的账号、Cookie、配置、备份和输出图）...
call npm run build
if errorlevel 1 (
  echo.
  echo 打包失败，请把上面的报错发给开发者
) else (
  echo.
  echo 打包完成：dist 文件夹里的 Toki-Setup-版本号.exe
  start "" "%~dp0dist"
)
pause
