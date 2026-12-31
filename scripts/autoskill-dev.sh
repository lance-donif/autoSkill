#!/bin/sh
# Development-only source checkout launcher (not shipped in Release bundles).
# Release bundles ship a single native binary: autoSkill/autoskill (Linux) or autoSkill/autoskill.exe (Windows).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)
SKILL_DIR="${REPO_ROOT}/autoSkill"
HOOKLESS_PY="${SKILL_DIR}/scripts/autoskill-hookless-runtime.py"

export AUTOSKILL_ROOT="${AUTOSKILL_ROOT:-${SKILL_DIR}}"
if [ -z "${AUTOSKILL_UI_DIR:-}" ] && [ -d "${REPO_ROOT}/frontend" ]; then
  export AUTOSKILL_UI_DIR="${REPO_ROOT}/frontend"
fi

if [ -n "${AUTOSKILL_BLOOD_BIN:-}" ] && [ -x "${AUTOSKILL_BLOOD_BIN}" ]; then
  exec "${AUTOSKILL_BLOOD_BIN}" "$@"
elif [ -x "${SKILL_DIR}/autoskill" ]; then
  exec "${SKILL_DIR}/autoskill" "$@"
elif [ -x "${REPO_ROOT}/autoskill" ]; then
  exec "${REPO_ROOT}/autoskill" "$@"
elif [ -x "${REPO_ROOT}/autoskill-blood" ]; then
  exec "${REPO_ROOT}/autoskill-blood" "$@"
elif command -v blood >/dev/null 2>&1 && [ -f "${REPO_ROOT}/workspace.blood" ]; then
  cd "${REPO_ROOT}"
  exec blood run autoskill_bin.main -- "$@"
elif [ -f "${REPO_ROOT}/workspace.blood" ]; then
  for BLOOD_BIN in "${BLOOD_HOME:-/tmp/blood-home}/bin/blood" "${BLOOD_HOME:-/tmp/blood-home}/blood"; do
    if [ -x "${BLOOD_BIN}" ]; then
      cd "${REPO_ROOT}"
      exec "${BLOOD_BIN}" run autoskill_bin.main -- "$@"
    fi
  done
elif [ -f "${HOOKLESS_PY}" ] && command -v python3 >/dev/null 2>&1; then
  exec python3 "${HOOKLESS_PY}" "$@"
fi

echo '{"error":"autoskill binary not found. Build with blood build autoskill_bin.main --dev -o autoSkill/autoskill or set AUTOSKILL_BLOOD_BIN."}' >&2
exit 3
