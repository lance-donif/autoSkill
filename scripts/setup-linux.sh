#!/bin/sh
# Configure the extracted native Linux / Kylin / UOS offline bundle without downloading anything.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -f "$root/skills/autoskill/SKILL.md" ]; then
  skill="$root/skills/autoskill"
elif [ -f "$root/../skills/autoskill/SKILL.md" ]; then
  root=$(CDPATH= cd -- "$root/.." && pwd)
  skill="$root/skills/autoskill"
else
  echo '未找到 skills/autoskill/SKILL.md，请在离线包根目录运行 setup-linux.sh。' >&2
  exit 2
fi

case "$(uname -m)" in
  x86_64|amd64) target=linux-x64 ;;
  aarch64|arm64) target=linux-arm64 ;;
  *) echo '仅支持 Linux x86_64 / ARM64（麒麟/统信）。' >&2; exit 2 ;;
esac

vendor="$root/vendor/$target"
if [ ! -f "$vendor/node/bin/node" ]; then
  echo "未找到匹配 CPU 架构 ($target) 的离线 Node 运行时：$vendor/node/bin/node" >&2
  exit 2
fi

# Some graphical ZIP extractors drop Unix executable bits. All paths stay inside this bundle.
for bin in "$root/autoskill-blood" "$root/marrow_run" "$skill/autoskill" \
  "$vendor"/node/bin/* "$root"/node_modules/.bin/* \
  "$vendor"/chrome/chrome-*/chrome "$vendor"/chrome/chrome-*/chrome_crashpad_handler \
  "$vendor"/chrome/chrome-*/chrome_sandbox "$vendor"/chrome/chrome-*/chrome-wrapper; do
  if [ -f "$bin" ]; then chmod u+x "$bin"; fi
done

echo "autoSkill 离线包 ($target) 权限已配置。"
echo "启动自检: $skill/autoskill doctor"
if [ "$#" -gt 0 ]; then
  exec "$skill/autoskill" "$@"
fi
exec "$skill/autoskill" doctor
