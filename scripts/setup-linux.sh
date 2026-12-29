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
  "$vendor/bin/agent-browser" "$vendor/agent-browser" \
  "$vendor/bin/rg" "$vendor/rg" \
  "$vendor"/node/bin/* "$root"/node_modules/.bin/* \
  "$vendor"/chrome/chrome-*/chrome "$vendor"/chrome/chrome-*/chrome_crashpad_handler \
  "$vendor"/chrome/chrome-*/chrome_sandbox "$vendor"/chrome/chrome-*/chrome-wrapper; do
  if [ -f "$bin" ]; then chmod u+x "$bin"; fi
done

# Verify core offline bundle components (no network downloads).
# Note: Linux binaries (autoskill-blood, marrow_run, rg 16.0.0, agent-browser) target glibc <= 2.28 ABI.
model_pt2="$skill/models/captcha/captcha-ctc.pt2"
for req in "$root/autoskill-blood" "$root/marrow_run" "$model_pt2"; do
  if [ ! -f "$req" ]; then
    echo "警告: 缺少核心离线组件：$req" >&2
  fi
done
if [ ! -f "$vendor/bin/agent-browser" ] && [ ! -f "$vendor/agent-browser" ]; then
  echo "警告: 未在 $vendor 中找到原生 agent-browser 二进制" >&2
fi
if [ ! -f "$vendor/bin/rg" ] && [ ! -f "$vendor/rg" ]; then
  echo "警告: 未在 $vendor 中找到原生 rg (16.0.0) 二进制" >&2
fi

if [ -f "$root/SHA256SUMS.txt" ] && command -v sha256sum >/dev/null 2>&1; then
  (cd "$root" && sha256sum -c --ignore-missing SHA256SUMS.txt)
fi

echo "autoSkill 离线包 ($target) 权限已配置（含 marrow_run + captcha-ctc.pt2 13 MB、agent-browser、rg 16.0.0 / glibc <= 2.28 基线）。"
echo "启动自检: $skill/autoskill doctor"
if [ "$#" -gt 0 ]; then
  exec "$skill/autoskill" "$@"
fi
exec "$skill/autoskill" doctor
