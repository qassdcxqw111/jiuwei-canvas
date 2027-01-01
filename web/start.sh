#!/usr/bin/env bash
# 九尾网页版一键启动（本地版）：服务器关了也能跑。
# 优先用已构建的 dist/ 静态服务；没有 dist 就先构建。
set -e
cd "$(dirname "$0")"
PORT="${PORT:-4173}"
if [ ! -f dist/index.html ]; then
  echo "还没构建，先装依赖并构建…"
  npm install
  npm run build
fi
echo "九尾网页版：http://127.0.0.1:${PORT}/  （Ctrl+C 停止）"
echo "数据只存这个浏览器本地；换浏览器/设备用页面里的导出/导入 JSON 搬家。"
exec python3 -m http.server "$PORT" --directory dist
