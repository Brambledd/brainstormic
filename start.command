#!/bin/sh
# macOS 双击启动器。启动失败时保留终端窗口，方便查看原因。
cd "$(dirname "$0")" || exit 1
if command -v node >/dev/null 2>&1; then
  node start.mjs "$@"
  code=$?
else
  echo '请先安装 Node.js 24 或更高版本 https://nodejs.org/'
  code=1
fi
if [ "$code" -ne 0 ]; then
  printf '按回车键关闭窗口…'
  read -r _
fi
exit "$code"
