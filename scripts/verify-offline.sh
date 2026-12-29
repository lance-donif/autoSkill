#!/usr/bin/env bash
# Offline / empty-cache / no-model / no-DSH end-to-end smoke check for autoSkill.
set -euo pipefail

REPO_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
BLOOD_BIN="${AUTOSKILL_BLOOD_BIN:-$(command -v autoskill-blood || true)}"
RG_BIN="${AUTOSKILL_RG_BIN:-$(command -v rg || true)}"
NODE_BIN="${AUTOSKILL_NODE_BIN:-$(command -v node || true)}"

if [ -z "$BLOOD_BIN" ] || [ ! -x "$BLOOD_BIN" ]; then
  echo "ERROR: autoskill-blood binary not found (set AUTOSKILL_BLOOD_BIN)" >&2
  exit 2
fi
if [ -z "$RG_BIN" ] || [ ! -x "$RG_BIN" ]; then
  echo "ERROR: rg binary not found (set AUTOSKILL_RG_BIN or add to PATH)" >&2
  exit 2
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "ERROR: node binary not found" >&2
  exit 2
fi

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/autoskill-offline-verify.XXXXXX")"
trap 'rm -rf "$WORKDIR"' EXIT

DATA_DIR="$WORKDIR/data"
CACHE_DIR="$WORKDIR/empty-cache"
REPORT_DIR="$WORKDIR/report"
VIEW_JSON="$WORKDIR/report-view.json"
SUMS_FILE="$WORKDIR/SHA256SUMS.txt"
NOTICE_FILE="$WORKDIR/THIRD_PARTY_NOTICES.txt"
mkdir -p "$DATA_DIR" "$CACHE_DIR" "$REPORT_DIR"

# Run with proxy and model environment variables cleared, empty cache, no DSH host.
run_clean() {
  env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u NO_PROXY \
      -u http_proxy -u https_proxy -u all_proxy -u no_proxy \
      -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u DEEPSEEK_API_KEY -u GEMINI_API_KEY \
      -u DSH_HOME -u DSH_PORT -u AUTOSKILL_HOST_TOKEN \
      XDG_CACHE_HOME="$CACHE_DIR" \
      AUTOSKILL_DATA_DIR="$DATA_DIR" \
      "$@"
}

echo "=== 1. autoskill-blood --version & doctor ==="
VER_OUT="$(run_clean "$BLOOD_BIN" --version)"
echo "$VER_OUT"
set +e
DOCTOR_OUT="$(run_clean "$BLOOD_BIN" doctor "$DATA_DIR")"
DOCTOR_EXIT=$?
set -e
echo "doctor (exit=$DOCTOR_EXIT): $DOCTOR_OUT"
"$NODE_BIN" -e '
  const d = JSON.parse(process.argv[1]);
  if (!d || d.db_writable !== true) {
    console.error("ERROR: doctor reported db_writable != true");
    process.exit(1);
  }
' "$DOCTOR_OUT"

echo "=== 2. rg --version & fixed-string search ==="
RG_VER="$("$RG_BIN" --version | head -n1)"
echo "$RG_VER"
printf 'alpha-token-123\nprice=$9.99 [exact]\n' > "$WORKDIR/kb-sample.txt"
RG_HIT="$("$RG_BIN" --no-ignore --hidden --fixed-strings -- '$9.99 [exact]' "$WORKDIR/kb-sample.txt")"
echo "rg fixed-string hit: $RG_HIT"
test "$RG_HIT" = 'price=$9.99 [exact]'

echo "=== 3. project add, case add-api, kb upsert/search ==="
run_clean "$BLOOD_BIN" project add off_proj "离线自检项目" "http://127.0.0.1:18080"
run_clean "$BLOOD_BIN" case add-api off_proj c_health "健康检查" GET "http://127.0.0.1:18080/health" 200 "ok"
run_clean "$BLOOD_BIN" kb upsert off_proj "domain" "登录规则" "离线测试知识条目 off_kb_token"
KB_OUT="$(run_clean "$BLOOD_BIN" kb search off_proj "off_kb_token")"
echo "kb search: $KB_OUT"
echo "$KB_OUT" | "$RG_BIN" --fixed-strings -- "off_kb_token" >/dev/null

echo "=== 4. DB-free --view-json report export ==="
cat > "$VIEW_JSON" <<'EOF'
{
  "project": { "id": "off_proj", "name": "离线自检项目", "base_url": "http://127.0.0.1:18080" },
  "cases": [
    {
      "id": "c_health",
      "project_id": "off_proj",
      "title": "健康检查",
      "kind": "api",
      "verdict": "passed",
      "expected": "HTTP 200 且包含 ok",
      "actual": "离线自检通过"
    }
  ],
  "recordings": [],
  "runs": [],
  "inventory": [],
  "knowledge": [],
  "summary": {
    "cases": 1,
    "passed": 1,
    "failed": 0,
    "blocked": 0,
    "unverified": 0,
    "unrun": 0,
    "total_ui_steps": 0,
    "bugs": 0,
    "locator_issues": 0,
    "reported_runs": []
  }
}
EOF
EXPORT_OUT="$(run_clean "$NODE_BIN" "$REPO_ROOT/skills/autoskill/scripts/export-report.mjs" --view-json "$VIEW_JSON" off_proj "$REPORT_DIR")"
echo "export-report: $EXPORT_OUT"
ls -1 "$REPORT_DIR"

echo "=== 5. package.json & release.yml guardrails ==="
if "$RG_BIN" --fixed-strings -- '"@playwright/cli"' "$REPO_ROOT/package.json" >/dev/null 2>&1; then
  echo "ERROR: package.json still contains @playwright/cli" >&2
  exit 1
fi
echo "package.json: no @playwright/cli (OK)"
if "$RG_BIN" --fixed-strings -- 'blood pkg update' "$REPO_ROOT/.github/workflows/release.yml" >/dev/null 2>&1; then
  echo "ERROR: release.yml still contains unlocked blood pkg update" >&2
  exit 1
fi
echo "release.yml: no blood pkg update (OK)"

echo "=== 6. License manifest & SHA256SUMS.txt drill ==="
MODEL_PT2="$REPO_ROOT/skills/autoskill/models/captcha/captcha-ctc.pt2"
NODE_VER="$("$NODE_BIN" --version)"
cat > "$NOTICE_FILE" <<EOF
autoSkill Third-Party Notices & Versions (offline verification)
- autoskill-blood: ${VER_OUT}
- ripgrep: ${RG_VER}
- Node.js: ${NODE_VER} (engines.node >= 24.15.0)
- captcha-ctc.pt2: Apache-2.0 (skills/autoskill/models/captcha/PaddleOCR-LICENSE)
- agent-browser: Apache-2.0 (native binary, CDP)
- argparse: PSF-2.0
EOF
cat "$NOTICE_FILE"

{
  sha256sum "$BLOOD_BIN"
  sha256sum "$RG_BIN"
  if [ -f "$MODEL_PT2" ]; then sha256sum "$MODEL_PT2"; fi
} > "$SUMS_FILE"
cat "$SUMS_FILE"
sha256sum -c "$SUMS_FILE"

echo "=== 7. Tested platform matrix ==="
echo "Tested platform: Linux $(uname -m) ($(uname -s))"
echo "Pending native verification: Windows x64, Linux ARM64 (verify on target hardware/CI runner)"
echo "OFFLINE_VERIFY_OK"
