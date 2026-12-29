#!/usr/bin/env bash
# Run from any directory. Keep proof artifacts and the development build private.
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if command -v lean >/dev/null 2>&1; then
  (
    cd formal
    export LEAN_PATH="$work"
    for module in AutoSkillInvariants Skills Dsh Frontend Api Routes Security Store Record Replay Schedule TaskLifecycle; do
      echo "Checking $module"
      lean -DwarningAsError=true -o "$work/$module.olean" "$module.lean"
    done
    lean -DwarningAsError=true --run ProjectApi.lean > "$work/requests"
  )
else
  echo "ERROR: 'lean' is not available on PATH (expected $(cat lean-toolchain 2>/dev/null || echo 'leanprover/lean4:v4.19.0'))." >&2
  echo "Lean proof compilation and ProjectApi matrix generation cannot run without a Lean 4 toolchain." >&2
  exit 1
fi
node scripts/check-api-contracts.mjs
if command -v quint >/dev/null 2>&1; then
  echo "Checking formal/TaskWorker.qnt"
  quint typecheck formal/TaskWorker.qnt
  quint run --backend=typescript --seed=424242 --max-samples=300 --max-steps=35 --invariant=AllSafety formal/TaskWorker.qnt
  quint test formal/TaskWorker.qnt
else
  echo "WARN: 'quint' not on PATH; skipping TaskWorker.qnt check" >&2
fi
node --test tests/*-model.test.mjs tests/*-formal.test.mjs
blood test --engine vm -k 'model:'
blood build autoskill_bin.main --dev -o "$work/autoskill-blood"
AUTOSKILL_BLOOD_BIN="$work/autoskill-blood" node scripts/check-project-api.mjs "$work/requests"
