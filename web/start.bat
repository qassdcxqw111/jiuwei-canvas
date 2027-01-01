@echo off
rem 九尾网页版一键启动（Windows 本地版）
cd /d %~dp0
if not exist dist\index.html (
  echo 还没构建，先装依赖并构建…
  call npm install
  call npm run build
)
echo 九尾网页版：http://127.0.0.1:4173/  （关窗口停止）
start http://127.0.0.1:4173/
python -m http.server 4173 --directory dist
pause
