#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export TASK_TOOLS="${TASK_TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/autoskill-task-tools}"
export SEED="${SEED:-424242}"
out="${TASK_OUT:-$(mktemp -d)}"
mkdir -p "$out"
echo "Task evidence: $out"
run() { node --unhandled-rejections=strict "$@"; }

resolve_bin() {
  local name="$1" candidate
  shift
  for candidate in "$@"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return 0
  fi
  return 1
}

detect_browser() {
  if [ -n "${AUTOSKILL_BROWSER_PATH:-}" ]; then
    if [ -x "$AUTOSKILL_BROWSER_PATH" ]; then
      echo "Browser: AUTOSKILL_BROWSER_PATH=$AUTOSKILL_BROWSER_PATH"
    else
      echo "WARN: AUTOSKILL_BROWSER_PATH=$AUTOSKILL_BROWSER_PATH is not executable." >&2
    fi
    return 0
  fi
  local found=""
  if found="$(resolve_bin chromium /usr/bin/chromium /usr/bin/google-chrome)"; then
    export AUTOSKILL_BROWSER_PATH="$found"
    echo "Browser (auto-detected): AUTOSKILL_BROWSER_PATH=$AUTOSKILL_BROWSER_PATH"
  elif found="$(resolve_bin google-chrome /usr/bin/google-chrome)"; then
    export AUTOSKILL_BROWSER_PATH="$found"
    echo "Browser (auto-detected): AUTOSKILL_BROWSER_PATH=$AUTOSKILL_BROWSER_PATH"
  else
    echo "WARN: Neither chromium nor google-chrome found; set AUTOSKILL_BROWSER_PATH for browser checks." >&2
  fi
}

case "${1:-all}" in
  tools)
    online=0
    if [ "${2:-}" = "--online" ] || [ "${ONLINE:-0}" = "1" ]; then
      online=1
    fi
    echo "Offline-first tool inspection (TASK_TOOLS=$TASK_TOOLS):"
    for tool in quint z3 dot lean; do
      if p="$(resolve_bin "$tool" "$TASK_TOOLS/node_modules/.bin/$tool" "/tmp/tools/bin/$tool")"; then
        echo "  [OK] $tool -> $p"
      else
        echo "  [MISSING] $tool"
      fi
    done
    detect_browser
    if [ "$online" -eq 1 ]; then
      mkdir -p "$TASK_TOOLS"
      for tool in fast-check @informalsystems/quint z3-solver; do
        printf '%s latest: ' "$tool"
        npm view --offline=false "$tool" version
      done
      # Install the tested versions outside the project; do not change its lockfiles.
      npm install --prefix "$TASK_TOOLS" --offline=false --no-save --ignore-scripts --no-audit --no-fund \
        fast-check@5.0.1 @informalsystems/quint@0.35.1 z3-solver@5.5.0
    else
      echo "Offline mode: skipped online 'npm view/install'. Pass '--online' (or ONLINE=1) to fetch npm tools."
    fi
    exit ;;
  replay)
    detect_browser
    run scripts/task-check/fuzz.mjs "${2:?choose lifecycle, edit, invalid or async}"
    exit ;;
  browser)
    detect_browser
    run --test scripts/task-check/browser.mjs
    exit ;;
  all) ;;
  *) echo 'usage: check-tasks.sh [tools [--online]|all|browser|replay PROPERTY]' >&2; exit 2 ;;
esac

detect_browser
quint="$(resolve_bin quint "$TASK_TOOLS/node_modules/.bin/quint" "/tmp/tools/bin/quint" || true)"
dot_bin="$(resolve_bin dot "/tmp/tools/bin/dot" || true)"
if [ -n "$quint" ]; then
  echo "Quint: $quint"
else
  echo "WARN: 'quint' not found in TASK_TOOLS ($TASK_TOOLS), /tmp/tools/bin, or PATH." >&2
fi
if [ -n "$dot_bin" ]; then
  echo "Graphviz dot: $dot_bin"
else
  echo "WARN: 'dot' not found in /tmp/tools/bin or PATH; SVG rendering will be skipped." >&2
fi
if z3_bin="$(resolve_bin z3 "/tmp/tools/bin/z3")"; then
  echo "Z3: $z3_bin"
elif [ ! -d "$TASK_TOOLS/node_modules/z3-solver" ]; then
  echo "WARN: 'z3' binary and TASK_TOOLS/node_modules/z3-solver not found." >&2
fi

blood check
blood lint
blood test
blood test --engine vm --seeds 0:50 -k 'pbt:'
blood build autoskill_bin.main --dev -o "$out/autoskill-blood"
export AUTOSKILL_BLOOD_BIN="$out/autoskill-blood"
if [ -n "$quint" ]; then
  "$quint" typecheck formal/TaskLifecycle.qnt
  "$quint" run formal/TaskLifecycle.qnt --backend=typescript --seed="$SEED" --max-samples=200 \
    --max-steps=30 --invariant=consistent --verbosity=1
else
  echo "ERROR: 'quint' is required for TaskLifecycle.qnt checks." >&2
  exit 1
fi
run scripts/task-check/contracts.mjs
if command -v lean >/dev/null 2>&1; then
  lean -DwarningAsError=true formal/TaskLifecycle.lean
else
  echo "WARN: 'lean' is not available on PATH (expected $(cat lean-toolchain 2>/dev/null || echo 'leanprover/lean4:v4.19.0')); skipping TaskLifecycle.lean check." >&2
fi
run skills/autoskill/scripts/design-cases.mjs scripts/task-check/interval.json > "$out/cases.json"
run --test tests/task-design.test.mjs tests/schedules.test.mjs tests/skills-formal.test.mjs
run scripts/task-check/fuzz.mjs
run scripts/task-check/bfs.mjs "$out"
if [ -n "$dot_bin" ]; then
  "$dot_bin" -Tsvg "$out/tasks.dot" -o "$out/tasks.svg"
else
  echo "WARN: skipping SVG generation because 'dot' is unavailable." >&2
fi
run --test scripts/task-check/browser.mjs
