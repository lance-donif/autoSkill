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

case "$MODE" in
  version)
    "$BLOOD_BIN" --version
    ;;
  test)
    "$BLOOD_BIN" test --engine vm "$@"
    ;;
  native)
    "$BLOOD_BIN" test --engine native "$@"
    ;;
  build)
    OUT="${1:-/tmp/autoskill-blood}"
    shift || true
    "$BLOOD_BIN" build crates/autoskill_bin/main.blood --release -o "$OUT" "$@"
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
    "$BLOOD_BIN" test --engine vm "$@"
    "$BLOOD_BIN" test --engine native "$@"
    ;;
  *)
    echo "usage: $0 {version|test|native|build|check|lint|gate} [args...]" >&2
    exit 2
    ;;
esac
