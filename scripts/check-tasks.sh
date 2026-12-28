#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export TASK_TOOLS="${TASK_TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/autoskill-task-tools}"
export SEED="${SEED:-424242}"
out="${TASK_OUT:-$(mktemp -d)}"
mkdir -p "$out"
echo "Task evidence: $out"
run() { node --unhandled-rejections=strict "$@"; }
case "${1:-all}" in
  tools)
    mkdir -p "$TASK_TOOLS"
    for tool in fast-check @informalsystems/quint z3-solver; do
      printf '%s latest: ' "$tool"
      npm view --offline=false "$tool" version
    done
    # Install the tested versions outside the project; do not change its lockfiles.
    npm install --prefix "$TASK_TOOLS" --offline=false --no-save --ignore-scripts --no-audit --no-fund \
      fast-check@5.0.1 @informalsystems/quint@0.35.1 z3-solver@5.5.0
    exit ;;
  replay) run scripts/task-check/fuzz.mjs "${2:?choose lifecycle, edit, invalid or async}"; exit ;;
  browser) run --test scripts/task-check/browser.mjs; exit ;;
  all) ;;
  *) echo 'usage: check-tasks.sh [tools|all|browser|replay PROPERTY]' >&2; exit 2 ;;
esac

blood check
blood lint
blood test
blood test --engine vm --seeds 0:50 -k 'pbt:'
blood build autoskill_bin.main --dev -o "$out/autoskill-blood"
export AUTOSKILL_BLOOD_BIN="$out/autoskill-blood"
quint="$TASK_TOOLS/node_modules/.bin/quint"
"$quint" typecheck formal/TaskLifecycle.qnt
"$quint" run formal/TaskLifecycle.qnt --backend=typescript --seed="$SEED" --max-samples=200 \
  --max-steps=30 --invariant=consistent --verbosity=1
run scripts/task-check/contracts.mjs
lean -DwarningAsError=true formal/TaskLifecycle.lean
run skills/autoskill/scripts/design-cases.mjs scripts/task-check/interval.json > "$out/cases.json"
run --test tests/task-design.test.mjs tests/schedules.test.mjs tests/skills-formal.test.mjs
run scripts/task-check/fuzz.mjs
run scripts/task-check/bfs.mjs "$out"
dot -Tsvg "$out/tasks.dot" -o "$out/tasks.svg"
run --test scripts/task-check/browser.mjs
