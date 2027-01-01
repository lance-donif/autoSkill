#!/usr/bin/env bash
set -euo pipefail

WS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if command -v blood >/dev/null 2>&1; then
  BLOOD_BIN="$(command -v blood)"
elif [[ -x /tmp/blood-home/bin/blood ]]; then
  BLOOD_BIN="/tmp/blood-home/bin/blood"
else
  echo "error: blood compiler not found on PATH or /tmp/blood-home/bin/blood" >&2
  exit 1
fi

if [[ -z "${BLOOD_CC:-}" ]]; then
  for cc_cand in clang-22 clang-19 clang-16 clang; do
    if command -v "$cc_cand" >/dev/null 2>&1; then
      export BLOOD_CC="$cc_cand"
      break
    fi
  done
fi

MODE="${1:-test}"
shift || true

cd "$WS_DIR"
export BLOOD_HOME="${BLOOD_HOME:-/tmp/blood-home}"
export BLOOD_TEST_TIMEOUT_MS="${BLOOD_TEST_TIMEOUT_MS:-30000}"

run_lint_zero_advice() {
  local tmp_lint
  tmp_lint="$(mktemp)"
  local lint_ec=0
  "$BLOOD_BIN" lint --format json "$@" > "$tmp_lint" || lint_ec=$?
  if [[ "$lint_ec" -ne 0 ]]; then
    "$BLOOD_BIN" lint "$@" || true
    rm -f "$tmp_lint"
    return "$lint_ec"
  fi
  local check_ec=0
  node -e '
    const fs = require("node:fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const errors = Number(d.errors || 0);
    const warnings = Number(d.warnings || 0);
    const advice = Number(d.advice || 0);
    const count = Number(d.count || 0);
    if (count !== 0 || errors !== 0 || warnings !== 0 || advice !== 0) {
      console.error(`blood lint failed zero-advice rule: count=${count} errors=${errors} warnings=${warnings} advice=${advice}`);
      for (const f of (d.findings || []).slice(0, 20)) {
        console.error(`  [${f.severity}] ${f.rule} ${f.span?.file || ""}:${f.span?.line || 0} ${f.message || ""}`);
      }
      process.exit(1);
    }
    console.log(`ok: lint (errors=0, warnings=0, advice=0)`);
  ' "$tmp_lint" || check_ec=$?
  rm -f "$tmp_lint"
  return "$check_ec"
}

case "$MODE" in
  version)
    "$BLOOD_BIN" --version
    ;;
  test)
    "$BLOOD_BIN" test --timeout 30 "$@"
    ;;
  native)
    "$BLOOD_BIN" test --engine native --timeout 30 "$@"
    ;;
  pbt)
    "$BLOOD_BIN" test --engine native --seeds 0:50 -k "pbt:" "$@"
    ;;
  pbt-vm)
    BLOOD_TEST_TIMEOUT_MS="${BLOOD_TEST_TIMEOUT_MS_VM:-120000}" "$BLOOD_BIN" test --engine vm --seeds 0:50 -k "pbt:" "$@"
    ;;
  check)
    "$BLOOD_BIN" check "$@"
    ;;
  lint)
    run_lint_zero_advice "$@"
    ;;
  gate)
    "$BLOOD_BIN" check "$@"
    run_lint_zero_advice "$@"
    "$BLOOD_BIN" test --timeout 30 "$@"
    "$BLOOD_BIN" test --engine native --seeds 0:50 -k "pbt:"
    ;;
  *)
    echo "usage: $0 {version|test|native|pbt|pbt-vm|check|lint|gate} [args...]" >&2
    exit 2
    ;;
esac
