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
    "$BLOOD_BIN" lint "$@"
    ;;
  gate)
    "$BLOOD_BIN" check "$@"
    "$BLOOD_BIN" lint "$@"
    "$BLOOD_BIN" test --timeout 30 "$@"
    "$BLOOD_BIN" test --engine native --seeds 0:50 -k "pbt:"
    ;;
  *)
    echo "usage: $0 {version|test|native|pbt|pbt-vm|check|lint|gate} [args...]" >&2
    exit 2
    ;;
esac
