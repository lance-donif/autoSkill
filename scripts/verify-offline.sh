#!/usr/bin/env bash
# Real network-isolated offline delivery verification for autoSkill.
# Supports AUTOSKILL_NET_ISOLATION=auto|unshare|docker|none (default: auto, fail-closed).
# Usage: bash scripts/verify-offline.sh [--out-dir <dir>]
set -euo pipefail

REPO_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
SCRIPT_PATH="$REPO_ROOT/scripts/verify-offline.sh"
BASH_BIN="$(command -v bash)"

# ---------------------------------------------------------------------------
# Parse arguments
# ---------------------------------------------------------------------------
OUT_DIR=""
INNER_MODE=0
ACTIVE_ISOLATION=""
WORK_ARG=""
OUT_ARG=""
STRACE_AVAILABLE=0
RESOLV_BOUND=0
IPTABLES_APPLIED=0
PRE_CACHE_FILES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out-dir)
      if [ $# -lt 2 ]; then
        echo "ERROR: --out-dir requires a path" >&2
        exit 2
      fi
      OUT_DIR="$2"
      shift 2
      ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      shift
      ;;
    --__inner)
      INNER_MODE=1
      ACTIVE_ISOLATION="$2"
      WORK_ARG="$3"
      OUT_ARG="$4"
      shift 4
      ;;
    -h|--help)
      echo "usage: $0 [--out-dir <dir>]"
      echo "env: AUTOSKILL_NET_ISOLATION=auto|unshare|docker|none (default: auto)"
      echo "     AUTOSKILL_BLOOD_BIN, AUTOSKILL_RG_BIN, AUTOSKILL_NODE_BIN,"
      echo "     AUTOSKILL_BROWSER_CLI_BIN, AUTOSKILL_BROWSER_PATH, TASK_TOOLS"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

abs_path() {
  local p="$1"
  if [ -z "$p" ]; then
    echo ""
    return 0
  fi
  if [ -e "$p" ]; then
    local d b
    d="$(dirname -- "$p")"
    b="$(basename -- "$p")"
    printf '%s/%s\n' "$(CDPATH= cd -- "$d" && pwd)" "$b"
  else
    printf '%s\n' "$p"
  fi
}

# ---------------------------------------------------------------------------
# Outer mode: resolve absolute tool paths before clearing environment, then
# enter real network isolation (unshare -rnm or docker --network=none).
# ---------------------------------------------------------------------------
if [ "$INNER_MODE" -eq 0 ]; then
  REQ_ISOLATION="${AUTOSKILL_NET_ISOLATION:-auto}"
  case "$REQ_ISOLATION" in
    auto|unshare|docker|none) ;;
    *)
      echo "ERROR: invalid AUTOSKILL_NET_ISOLATION='$REQ_ISOLATION' (expected auto|unshare|docker|none)" >&2
      exit 2
      ;;
  esac

  BLOOD_BIN="$(abs_path "${AUTOSKILL_BLOOD_BIN:-${AUTOSKILL_BIN:-$(command -v autoskill || command -v autoskill-blood || true)}}")"
  RG_BIN="$(abs_path "${AUTOSKILL_RG_BIN:-$(command -v rg || true)}")"
  NODE_BIN="$(abs_path "${AUTOSKILL_NODE_BIN:-$(command -v node || true)}")"
  AB_BIN="$(abs_path "${AUTOSKILL_BROWSER_CLI_BIN:-$(command -v agent-browser || true)}")"
  BROWSER_PATH="$(abs_path "${AUTOSKILL_BROWSER_PATH:-$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)}")"
  TASK_TOOLS_DIR="$(abs_path "${TASK_TOOLS:-}")"
  BLOOD_HOME_DIR="$(abs_path "${BLOOD_HOME:-}")"
  UNSHARE_BIN="$(command -v unshare || true)"
  DOCKER_BIN="$(command -v docker || true)"
  IP_BIN="$(command -v ip || true)"
  STRACE_BIN="$(command -v strace || true)"
  IPTABLES_BIN="$(command -v iptables || true)"
  IP6TABLES_BIN="$(command -v ip6tables || true)"
  MOUNT_BIN="$(command -v mount || true)"

  for req_name in BLOOD_BIN RG_BIN NODE_BIN; do
    req_val="${!req_name}"
    if [ -z "$req_val" ] || [ ! -x "$req_val" ]; then
      echo "ERROR: required executable $req_name not found (got '${req_val}')" >&2
      exit 2
    fi
  done

  if [ -n "$OUT_DIR" ]; then
    mkdir -p "$OUT_DIR"
    OUT_DIR="$(CDPATH= cd -- "$OUT_DIR" && pwd)"
    KEEP_OUT=1
  else
    OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/autoskill-offline-out.XXXXXX")"
    KEEP_OUT=1
  fi

  WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/autoskill-offline-work.XXXXXX")"
  cleanup_outer() {
    rm -rf "$WORKDIR"
  }
  trap cleanup_outer EXIT

  # Build clean minimal PATH containing only standard system dirs (binaries are passed by absolute path)
  CLEAN_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

  # Decide isolation backend (fail-closed by default)
  CHOSEN=""
  if [ "$REQ_ISOLATION" = "none" ]; then
    CHOSEN="none"
  elif [ "$REQ_ISOLATION" = "unshare" ]; then
    if [ -n "$UNSHARE_BIN" ] && [ -n "$IP_BIN" ] && "$UNSHARE_BIN" -rnm "$IP_BIN" link set lo up >/dev/null 2>&1; then
      CHOSEN="unshare"
    else
      echo "ERROR: AUTOSKILL_NET_ISOLATION=unshare requested, but unshare -rnm is unavailable" >&2
      CHOSEN="unavailable"
    fi
  elif [ "$REQ_ISOLATION" = "docker" ]; then
    if [ -n "$DOCKER_BIN" ] && "$DOCKER_BIN" info >/dev/null 2>&1; then
      CHOSEN="docker"
    else
      echo "ERROR: AUTOSKILL_NET_ISOLATION=docker requested, but docker is unavailable" >&2
      CHOSEN="unavailable"
    fi
  else
    # auto: prefer unshare -rnm, then docker --network=none, otherwise fail-closed
    if [ -n "$UNSHARE_BIN" ] && [ -n "$IP_BIN" ] && "$UNSHARE_BIN" -rnm "$IP_BIN" link set lo up >/dev/null 2>&1; then
      CHOSEN="unshare"
    elif [ -n "$DOCKER_BIN" ] && "$DOCKER_BIN" info >/dev/null 2>&1; then
      CHOSEN="docker"
    else
      CHOSEN="unavailable"
    fi
  fi

  if [ "$CHOSEN" = "unavailable" ]; then
    "$NODE_BIN" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const outDir = process.argv[1];
      const report = {
        schema_version: 1,
        generated_at: new Date().toISOString(),
        requested_isolation: process.argv[2],
        isolation_mode: "unavailable",
        isolation_status: "failed_no_isolation",
        passed: false,
        verdict: "FAIL_CLOSED_NO_ISOLATION",
        error: "Neither unshare -rnm nor docker --network=none is available",
      };
      fs.writeFileSync(path.join(outDir, "offline-verify-report.json"), JSON.stringify(report, null, 2) + "\n");
      fs.writeFileSync(path.join(outDir, "outbound-block-log.jsonl"), JSON.stringify({ ts: new Date().toISOString(), source: "isolation", action: "error", detail: report.error }) + "\n");
    ' "$OUT_DIR" "$REQ_ISOLATION"
    echo "ERROR: fail-closed — no real network isolation backend available" >&2
    exit 1
  fi

  # Common clean environment for inner execution:
  # All proxies, *_API_KEY, DSH_*, AUTOSKILL_AI_*, AUTOSKILL_ALLOW_PROXY, HOME, XDG_* are stripped via env -i.
  INNER_ENV=(
    "PATH=$CLEAN_PATH"
    "AUTOSKILL_BLOOD_BIN=$BLOOD_BIN"
    "AUTOSKILL_RG_BIN=$RG_BIN"
    "AUTOSKILL_NODE_BIN=$NODE_BIN"
    "AUTOSKILL_BROWSER_CLI_BIN=$AB_BIN"
    "AUTOSKILL_BROWSER_PATH=$BROWSER_PATH"
    "AGENT_BROWSER_EXECUTABLE_PATH=$BROWSER_PATH"
    "AGENT_BROWSER_SKIP_DOWNLOAD=1"
    "AUTOSKILL_TASK_TOOLS_DIR=$TASK_TOOLS_DIR"
    "AUTOSKILL_BLOOD_HOME_DIR=$BLOOD_HOME_DIR"
    "AUTOSKILL_IP_BIN=$IP_BIN"
    "AUTOSKILL_STRACE_BIN=$STRACE_BIN"
    "AUTOSKILL_IPTABLES_BIN=$IPTABLES_BIN"
    "AUTOSKILL_IP6TABLES_BIN=$IP6TABLES_BIN"
    "AUTOSKILL_MOUNT_BIN=$MOUNT_BIN"
    "NO_PROXY=127.0.0.1,localhost,::1"
    "no_proxy=127.0.0.1,localhost,::1"
    "LANG=C.UTF-8"
    "LC_ALL=C.UTF-8"
    "HOME=$WORKDIR/home"
    "TMPDIR=$WORKDIR/tmp"
    "XDG_DATA_HOME=$WORKDIR/xdg-data"
    "XDG_CONFIG_HOME=$WORKDIR/xdg-config"
    "XDG_CACHE_HOME=$WORKDIR/empty-cache"
    "AUTOSKILL_DATA_DIR=$WORKDIR/data"
    "AUTOSKILL_REQ_ISOLATION=$REQ_ISOLATION"
    "REPO_ROOT=$REPO_ROOT"
  )

  mkdir -p "$WORKDIR/home" "$WORKDIR/tmp" "$WORKDIR/xdg-data" "$WORKDIR/xdg-config" "$WORKDIR/empty-cache" "$WORKDIR/data"

  if [ "$CHOSEN" = "unshare" ]; then
    echo "=== Entering real network isolation: unshare -rnm ==="
    env -i "${INNER_ENV[@]}" "$UNSHARE_BIN" -rnm "$BASH_BIN" "$SCRIPT_PATH" --__inner unshare "$WORKDIR" "$OUT_DIR"
    exit $?
  elif [ "$CHOSEN" = "docker" ]; then
    DOCKER_IMG="${AUTOSKILL_OFFLINE_DOCKER_IMAGE:-ubuntu:24.04}"
    echo "=== Entering real network isolation: docker --network=none ($DOCKER_IMG) ==="
    # Mount repo, workdir, outdir, and binary parent dirs read-only as needed
    MOUNT_ARGS=(
      -v "$REPO_ROOT:$REPO_ROOT:ro"
      -v "$WORKDIR:$WORKDIR"
      -v "$OUT_DIR:$OUT_DIR"
    )
    for p in "$BLOOD_BIN" "$RG_BIN" "$NODE_BIN" "$AB_BIN" "$BROWSER_PATH" "$TASK_TOOLS_DIR"; do
      if [ -n "$p" ] && [ -e "$p" ]; then
        d="$( [ -d "$p" ] && echo "$p" || dirname -- "$p" )"
        case "$d" in
          "$REPO_ROOT"*|"$WORKDIR"*|"$OUT_DIR"*) ;;
          *) MOUNT_ARGS+=(-v "$d:$d:ro") ;;
        esac
      fi
    done
    DOCKER_ENV_ARGS=()
    for kv in "${INNER_ENV[@]}"; do
      DOCKER_ENV_ARGS+=(-e "$kv")
    done
    "$DOCKER_BIN" run --rm --network=none "${MOUNT_ARGS[@]}" "${DOCKER_ENV_ARGS[@]}" \
      "$DOCKER_IMG" "$BASH_BIN" "$SCRIPT_PATH" --__inner docker "$WORKDIR" "$OUT_DIR"
    exit $?
  else
    # Explicit AUTOSKILL_NET_ISOLATION=none: NEVER claim pass! Mark unisolated and exit 1.
    echo "=== WARNING: AUTOSKILL_NET_ISOLATION=none (UNISOLATED — will NOT pass) ==="
    set +e
    env -i "${INNER_ENV[@]}" "$BASH_BIN" "$SCRIPT_PATH" --__inner none "$WORKDIR" "$OUT_DIR"
    set -e
    echo "OUT_DIR=$OUT_DIR (isolation_status=unisolated, NOT PASSED)" >&2
    exit 1
  fi
fi

# ---------------------------------------------------------------------------
# Inner mode: executes inside isolated namespace (or marked unisolated).
# ---------------------------------------------------------------------------
WORKDIR="$WORK_ARG"
OUT_DIR="$OUT_ARG"
BLOOD_BIN="$AUTOSKILL_BLOOD_BIN"
RG_BIN="$AUTOSKILL_RG_BIN"
NODE_BIN="$AUTOSKILL_NODE_BIN"
AB_BIN="${AUTOSKILL_BROWSER_CLI_BIN:-}"
BROWSER_PATH="${AUTOSKILL_BROWSER_PATH:-}"
TASK_TOOLS_DIR="${AUTOSKILL_TASK_TOOLS_DIR:-}"
IP_BIN="${AUTOSKILL_IP_BIN:-}"
STRACE_BIN="${AUTOSKILL_STRACE_BIN:-}"
IPTABLES_BIN="${AUTOSKILL_IPTABLES_BIN:-}"
IP6TABLES_BIN="${AUTOSKILL_IP6TABLES_BIN:-}"
MOUNT_BIN="${AUTOSKILL_MOUNT_BIN:-}"

DATA_DIR="$WORKDIR/data"
CACHE_DIR="$WORKDIR/empty-cache"
REPORT_DIR="$WORKDIR/report"
VIEW_JSON="$WORKDIR/report-view.json"
LOG_JSONL="$OUT_DIR/outbound-block-log.jsonl"
REPORT_JSON="$OUT_DIR/offline-verify-report.json"
MANIFEST_JSON="$OUT_DIR/manifest.json"
SUMS_FILE="$OUT_DIR/SHA256SUMS"
STRACE_DIR="$WORKDIR/strace"
mkdir -p "$REPORT_DIR" "$STRACE_DIR"
: > "$LOG_JSONL"

SERVE_PID=""
SERVE_WORKER_PID=""
AI_SERVE_PID=""
AI_SERVE_WORKER_PID=""
AI_MOCK_PID=""

kill_pid_safely() {
  local pid="$1"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
    local i=0
    while [ "$i" -lt 20 ] && kill -0 "$pid" 2>/dev/null; do
      sleep 0.05
      i=$((i + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
    wait "$pid" 2>/dev/null || true
  fi
}

cleanup_inner() {
  kill_pid_safely "$AI_SERVE_WORKER_PID"
  kill_pid_safely "$AI_SERVE_PID"
  kill_pid_safely "$AI_MOCK_PID"
  kill_pid_safely "$SERVE_WORKER_PID"
  kill_pid_safely "$SERVE_PID"
}
trap cleanup_inner EXIT INT TERM

log_outbound() {
  local source="$1" target="$2" action="$3" detail="$4"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const rec = { ts: new Date().toISOString(), source: process.argv[2], target: process.argv[3], action: process.argv[4], detail: process.argv[5] };
    fs.appendFileSync(process.argv[1], JSON.stringify(rec) + "\n");
  ' "$LOG_JSONL" "$source" "$target" "$action" "$detail"
}

# 1. Configure network namespace hardening (for unshare)
if [ "$ACTIVE_ISOLATION" = "unshare" ]; then
  if [ -n "$IP_BIN" ]; then
    "$IP_BIN" link set lo up
  fi
  # Best-effort: mask /etc/resolv.conf with /dev/null
  if [ -n "$MOUNT_BIN" ] && "$MOUNT_BIN" --bind /dev/null /etc/resolv.conf 2>/dev/null; then
    RESOLV_BOUND=1
  fi
  # Best-effort: iptables OUTPUT rules allowing only loopback and dropping/counting everything else
  if [ -n "$IPTABLES_BIN" ] && "$IPTABLES_BIN" -L OUTPUT >/dev/null 2>&1; then
    "$IPTABLES_BIN" -A OUTPUT -o lo -j ACCEPT 2>/dev/null && \
    "$IPTABLES_BIN" -A OUTPUT -j DROP 2>/dev/null && \
    IPTABLES_APPLIED=1 || true
  fi
  if [ -n "$IP6TABLES_BIN" ] && "$IP6TABLES_BIN" -L OUTPUT >/dev/null 2>&1; then
    "$IP6TABLES_BIN" -A OUTPUT -o lo -j ACCEPT 2>/dev/null && \
    "$IP6TABLES_BIN" -A OUTPUT -j DROP 2>/dev/null || true
  fi
fi

# Test strace availability inside namespace
if [ -n "$STRACE_BIN" ] && "$STRACE_BIN" -f -e trace=connect -e signal=none /bin/true >/dev/null 2>&1; then
  STRACE_AVAILABLE=1
fi

run_traced() {
  local label="$1"
  shift
  if [ "$STRACE_AVAILABLE" -eq 1 ]; then
    "$STRACE_BIN" -f -e trace=connect -e signal=none -o "$STRACE_DIR/${label}.strace" "$@"
  else
    "$@"
  fi
}

echo "=== 0. Pre-check: environment scrubbed & empty cache ==="
ENV_LEAKS="$("$NODE_BIN" -e '
  const bad = Object.keys(process.env).filter(k =>
    /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy|DSH_|AUTOSKILL_AI_|AUTOSKILL_ALLOW_PROXY)/.test(k) ||
    /_API_KEY$/i.test(k)
  );
  console.log(bad.join(","));
')"
if [ -n "$ENV_LEAKS" ]; then
  echo "ERROR: unexpected env vars leaked into isolated run: $ENV_LEAKS" >&2
  exit 1
fi
PRE_CACHE_FILES="$({ find "$CACHE_DIR" "$HOME/.cache" -type f 2>/dev/null || true; } | wc -l | tr -d ' ')"
test "$PRE_CACHE_FILES" -eq 0
echo "empty cache verified: pre_files=$PRE_CACHE_FILES, env_leaks=0"

echo "=== 1. Negative outbound probes (IPv4 / IPv6 / DNS must fail when isolated) ==="
PROBE_JSON="$("$NODE_BIN" -e '
  const net = require("node:net");
  const dns = require("node:dns");
  const probeTcp = (host, port) => new Promise((resolve) => {
    const s = net.connect({ host, port });
    let done = false;
    const finish = (ok, detail) => { if (done) return; done = true; s.destroy(); resolve({ host, port, connected: ok, detail }); };
    s.setTimeout(1500, () => finish(false, "timeout"));
    s.on("connect", () => finish(true, "CONNECTED"));
    s.on("error", (e) => finish(false, e.code || e.message));
  });
  const probeDns = (name) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ name, resolved: false, detail: "timeout" }), 1500);
    dns.lookup(name, (err, addr) => {
      clearTimeout(timer);
      if (err) resolve({ name, resolved: false, detail: err.code || err.message });
      else resolve({ name, resolved: true, detail: addr });
    });
  });
  (async () => {
    const ipv4 = await probeTcp("1.1.1.1", 443);
    const ipv6 = await probeTcp("2606:4700:4700::1111", 443);
    const d = await probeDns("example.com");
    console.log(JSON.stringify({ ipv4, ipv6, dns: d }));
  })();
')"
echo "negative probes: $PROBE_JSON"
"$NODE_BIN" -e '
  const fs = require("node:fs");
  const p = JSON.parse(process.argv[1]);
  const log = process.argv[2];
  const isolated = process.argv[3] !== "none";
  const entries = [
    { source: "probe_ipv4", target: `${p.ipv4.host}:${p.ipv4.port}`, action: p.ipv4.connected ? "allowed" : "blocked", detail: p.ipv4.detail },
    { source: "probe_ipv6", target: `[${p.ipv6.host}]:${p.ipv6.port}`, action: p.ipv6.connected ? "allowed" : "blocked", detail: p.ipv6.detail },
    { source: "probe_dns", target: p.dns.name, action: p.dns.resolved ? "allowed" : "blocked", detail: p.dns.detail },
  ];
  for (const e of entries) fs.appendFileSync(log, JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n");
  if (isolated && (p.ipv4.connected || p.ipv6.connected || p.dns.resolved)) {
    console.error("ERROR: public outbound probe unexpectedly succeeded inside isolated namespace!");
    process.exit(1);
  }
' "$PROBE_JSON" "$LOG_JSONL" "$ACTIVE_ISOLATION"

echo "=== 2. Core CLI smoke (--version, doctor, rg, project, case, kb) ==="
VER_OUT="$(run_traced version "$BLOOD_BIN" --version)"
echo "$VER_OUT"
set +e
DOCTOR_OUT="$(run_traced doctor "$BLOOD_BIN" doctor "$DATA_DIR")"
DOCTOR_EXIT=$?
set -e
echo "doctor (exit=$DOCTOR_EXIT): $DOCTOR_OUT"
"$NODE_BIN" -e '
  const d = JSON.parse(process.argv[1]);
  const code = Number(process.argv[2]);
  if (code !== 0 && code !== 3) { console.error("doctor bad exit:", code); process.exit(1); }
  if (!d || d.db_writable !== true) { console.error("db_writable != true"); process.exit(1); }
  if (typeof d.has_agent_browser !== "boolean") { console.error("missing has_agent_browser field"); process.exit(1); }
' "$DOCTOR_OUT" "$DOCTOR_EXIT"

RG_VER="$("$RG_BIN" --version | head -n1)"
echo "$RG_VER"
printf 'alpha-token-123\nprice=$9.99 [exact]\n' > "$WORKDIR/kb-sample.txt"
RG_HIT="$("$RG_BIN" --no-ignore --hidden --fixed-strings -- '$9.99 [exact]' "$WORKDIR/kb-sample.txt")"
test "$RG_HIT" = 'price=$9.99 [exact]'

run_traced project_add "$BLOOD_BIN" project add off_proj "离线自检项目" "http://127.0.0.1:18080"
run_traced case_add "$BLOOD_BIN" case add-api off_proj c_health "健康检查" GET "http://127.0.0.1:18080/health" 200 "ok"
run_traced kb_upsert "$BLOOD_BIN" kb upsert off_proj "domain" "登录规则" "离线测试知识条目 off_kb_token"
KB_OUT="$(run_traced kb_search "$BLOOD_BIN" kb search off_proj "off_kb_token")"
echo "kb search: $KB_OUT"
echo "$KB_OUT" | "$RG_BIN" --fixed-strings -- "off_kb_token" >/dev/null

echo "=== 3. DB verify / snapshot / migrate --checkpoint / rollback drill ==="
DB_VERIFY_PRE="$(run_traced db_verify_pre "$BLOOD_BIN" db verify --data-dir "$DATA_DIR")"
echo "db verify pre: $DB_VERIFY_PRE"
DIGEST_PRE="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); if(!d.ok||!d.state_digest) process.exit(1); console.log(d.state_digest);' "$DB_VERIFY_PRE")"
SNAP_DB="$WORKDIR/autoskill.pre-t11.db"
cp -f "$DATA_DIR/autoskill.db" "$SNAP_DB"
SNAP_SHA="$(sha256sum "$SNAP_DB" | awk '{print $1}')"
cat > "$SNAP_DB.manifest.json" <<EOF
{
  "schema_version": 3,
  "checkpoint_id": "t11_snap",
  "backup_sha256": "$SNAP_SHA",
  "pre_state_digest": "$DIGEST_PRE"
}
EOF
DB_MIGRATE_OUT="$(run_traced db_migrate "$BLOOD_BIN" db migrate --data-dir "$DATA_DIR" --checkpoint t11_cp)"
echo "db migrate: $DB_MIGRATE_OUT"
"$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); if(!d.ok) process.exit(1);' "$DB_MIGRATE_OUT"
# Mutate state after snapshot, then roll back and verify digest aligns with pre-snapshot
run_traced kb_post_mut "$BLOOD_BIN" kb upsert off_proj "domain" "临时变更" "rollback_should_drop_this"
DB_VERIFY_MID="$(run_traced db_verify_mid "$BLOOD_BIN" db verify --data-dir "$DATA_DIR")"
DIGEST_MID="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); if(!d.ok) process.exit(1); console.log(d.state_digest);' "$DB_VERIFY_MID")"
test "$DIGEST_MID" != "$DIGEST_PRE"
DB_ROLLBACK_OUT="$(run_traced db_rollback "$BLOOD_BIN" db rollback --backup "$SNAP_DB" --data-dir "$DATA_DIR")"
echo "db rollback: $DB_ROLLBACK_OUT"
DB_VERIFY_POST="$(run_traced db_verify_post "$BLOOD_BIN" db verify --data-dir "$DATA_DIR")"
echo "db verify post: $DB_VERIFY_POST"
DIGEST_POST="$("$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); if(!d.ok) process.exit(1); console.log(d.state_digest);' "$DB_VERIFY_POST")"
test "$DIGEST_POST" = "$DIGEST_PRE"
echo "DB digest aligned after rollback: $DIGEST_POST"

echo "=== 4. Loopback serve HTTP 200 check ==="
HOST_TOKEN="$("$NODE_BIN" -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))')"
SERVE_OUT="$WORKDIR/serve.out"
if [ "$STRACE_AVAILABLE" -eq 1 ]; then
  env AUTOSKILL_HOST_TOKEN="$HOST_TOKEN" AUTOSKILL_UI_DIR="$REPO_ROOT/frontend" \
    "$STRACE_BIN" -f -e trace=connect -e signal=none -o "$STRACE_DIR/serve.strace" \
    "$BLOOD_BIN" serve 0 0 "$DATA_DIR" > "$SERVE_OUT" 2>"$WORKDIR/serve.err" &
else
  env AUTOSKILL_HOST_TOKEN="$HOST_TOKEN" AUTOSKILL_UI_DIR="$REPO_ROOT/frontend" \
    "$BLOOD_BIN" serve 0 0 "$DATA_DIR" > "$SERVE_OUT" 2>"$WORKDIR/serve.err" &
fi
SERVE_PID=$!
SERVE_PORT=""
SERVE_WORKER_PID=""
for _ in $(seq 1 100); do
  if [ -s "$SERVE_OUT" ]; then
    LISTEN_INFO="$("$NODE_BIN" -e '
      const fs = require("node:fs");
      const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
      for (const l of lines) {
        if (!l.trim().startsWith("{")) continue;
        try {
          const j = JSON.parse(l.trim());
          if (j.event === "listening" && j.port) { console.log(`${j.port} ${j.worker_pid || ""}`); process.exit(0); }
        } catch {}
      }
    ' "$SERVE_OUT" || true)"
    if [ -n "$LISTEN_INFO" ]; then
      SERVE_PORT="${LISTEN_INFO%% *}"
      SERVE_WORKER_PID="${LISTEN_INFO#* }"
      if [ "$SERVE_WORKER_PID" = "$SERVE_PORT" ]; then SERVE_WORKER_PID=""; fi
      break
    fi
  fi
  sleep 0.1
done
if [ -z "$SERVE_PORT" ]; then
  echo "ERROR: serve did not bind loopback port" >&2
  cat "$SERVE_OUT" "$WORKDIR/serve.err" >&2 || true
  exit 1
fi
HTTP_CHECK="$("$NODE_BIN" -e '
  (async () => {
    const port = process.argv[1];
    const r1 = await fetch(`http://127.0.0.1:${port}/`);
    const r2 = await fetch(`http://127.0.0.1:${port}/api/status`);
    const body2 = await r2.text();
    console.log(JSON.stringify({ root_status: r1.status, api_status: r2.status, api_body: JSON.parse(body2) }));
    if (r1.status !== 200 || r2.status !== 200) process.exit(1);
  })();
' "$SERVE_PORT")"
echo "loopback HTTP check: $HTTP_CHECK"
kill_pid_safely "$SERVE_WORKER_PID"; SERVE_WORKER_PID=""
kill_pid_safely "$SERVE_PID"; SERVE_PID=""

echo "=== 5. DB-free --view-json report export ==="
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
    "cases": 1, "passed": 1, "failed": 0, "blocked": 0, "unverified": 0, "unrun": 0,
    "total_ui_steps": 0, "bugs": 0, "locator_issues": 0, "reported_runs": []
  }
}
EOF
EXPORT_OUT="$(run_traced export_report "$NODE_BIN" "$REPO_ROOT/autoSkill/scripts/export-report.mjs" --view-json "$VIEW_JSON" off_proj "$REPORT_DIR")"
echo "export-report: $EXPORT_OUT"
test "$(find "$REPORT_DIR" -type f | wc -l)" -ge 1

echo "=== 6. Intranet AI boundary verification (separate step) ==="
AI_VERIFY_JSON="$(AUTOSKILL_ACTIVE_ISO="$ACTIVE_ISOLATION" STRACE_BIN="$STRACE_BIN" STRACE_DIR="$STRACE_DIR" STRACE_AVAILABLE="$STRACE_AVAILABLE" "$NODE_BIN" -e '
  const http = require("node:http");
  const { spawn } = require("node:child_process");
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");

  const workDir = process.argv[1];
  const bloodBin = process.argv[2];
  const aiDataDir = path.join(workDir, "ai-data");
  fs.mkdirSync(path.join(aiDataDir, "projects", "aip1", "knowledge", "rules"), { recursive: true });
  fs.writeFileSync(
    path.join(aiDataDir, "projects", "aip1", "knowledge", "rules", "r.md"),
    "---\nid: r\ndoc_type: rule\nstatus: confirmed\nsource: manual\n---\nqty 2..8\n",
    "utf8"
  );

  let mockHits = 0;
  const mockServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => body += c);
    req.on("end", () => {
      mockHits++;
      const mId = body.match(/knowledge_id=([^\s\\]+)/);
      const mVer = body.match(/knowledge_version=([^\s\\]+)/);
      const mSnip = body.match(/snippet_id=([^\s\\]+)/);
      const refs = mId && mVer && mSnip ? [{ knowledge_id: mId[1], knowledge_version: mVer[1], snippet_id: mSnip[1] }] : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          rule_spec: {
            requirement_id: "REQ-T11-AI",
            title: "T11 AI mock rule",
            input_domains: [{ name: "qty", data_type: "int", has_min: true, min_value: 2, has_max: true, max_value: 8 }],
            expected_outcomes: [{ description: "Valid qty accepted", expected_source: "confirmed_kb", confirmed: true, origin: "manual" }],
            origin: "manual",
            confirmed: true,
          },
          knowledge_refs: refs,
          preconditions: ["user_logged_in"],
        }) } }],
      }));
    });
  });

  async function runCase(label, envExtra) {
    const token = crypto.randomBytes(16).toString("hex");
    const useStrace = process.env.STRACE_AVAILABLE === "1" && process.env.STRACE_BIN && process.env.STRACE_DIR;
    const cmd = useStrace ? process.env.STRACE_BIN : bloodBin;
    const args = useStrace
      ? ["-f", "-e", "trace=connect", "-e", "signal=none", "-o", path.join(process.env.STRACE_DIR, `ai_${label}.strace`), bloodBin, "serve", "0", "0", aiDataDir]
      : ["serve", "0", "0", aiDataDir];
    const child = spawn(cmd, args, {
      env: { ...process.env, AUTOSKILL_DATA_DIR: aiDataDir, AUTOSKILL_HOST_TOKEN: token, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let workerPid = null;
    try {
      const port = await new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("ai serve timeout")), 15000);
        child.stdout.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          for (const l of buf.split("\n")) {
            if (!l.trim().startsWith("{")) continue;
            try {
              const j = JSON.parse(l.trim());
              if (j.event === "listening" && j.port) { clearTimeout(timer); workerPid = j.worker_pid || null; resolve(j.port); return; }
            } catch {}
          }
        });
        child.on("exit", (c) => { clearTimeout(timer); reject(new Error(`serve exited ${c}`)); });
      });
      const post = async (p, payload) => {
        const r = await fetch(`http://127.0.0.1:${port}${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(payload),
        });
        return { status: r.status, body: await r.json() };
      };
      await post("/api/projects", { id: "aip1", name: "AI Verify", base_url: "http://127.0.0.1:9999" });
      return await post("/api/projects/aip1/design/generate", {
        prompt: "qty between 2 and 8",
        query: "qty",
        design_task_id: `dt-${crypto.randomBytes(4).toString("hex")}`,
        int_spec: { field: "qty", min: 1, max: 10, accept: "ok", reject: "err", rule_source: "REQ-FALLBACK" },
      });
    } finally {
      if (workerPid) { try { process.kill(workerPid, "SIGTERM"); } catch {} }
      try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
      await new Promise((r) => {
        const t = setTimeout(() => {
          try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
          if (workerPid) { try { process.kill(workerPid, "SIGKILL"); } catch {} }
          r();
        }, 800);
        child.once("exit", () => { clearTimeout(t); r(); });
      });
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }

  (async () => {
    await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
    const mockPort = mockServer.address().port;
    try {
      const offRes = await runCase("off", { AUTOSKILL_AI_MODE: "off" });
      const hitsAfterOff = mockHits;
      const mockRes = await runCase("loopback", {
        AUTOSKILL_AI_MODE: "intranet_openai",
        AUTOSKILL_AI_BASE_URL: `http://127.0.0.1:${mockPort}`,
        AUTOSKILL_AI_MODEL: "local-t11",
        AUTOSKILL_AI_TIMEOUT_MS: "2000",
      });
      const pubDenyRes = await runCase("pub_policy", {
        AUTOSKILL_AI_MODE: "intranet_openai",
        AUTOSKILL_AI_BASE_URL: "http://1.1.1.1:80",
        AUTOSKILL_AI_MODEL: "pub-blocked",
        AUTOSKILL_AI_TIMEOUT_MS: "1000",
      });
      const pubNetRes = await runCase("pub_net", {
        AUTOSKILL_AI_MODE: "intranet_openai",
        AUTOSKILL_AI_BASE_URL: "http://1.1.1.1:80",
        AUTOSKILL_AI_ALLOWED_HOSTS: "1.1.1.1",
        AUTOSKILL_AI_MODEL: "pub-net-blocked",
        AUTOSKILL_AI_TIMEOUT_MS: "1000",
      });
      const out = {
        ai_off: { status: offRes.status, source: offRes.body.source, mock_hits: hitsAfterOff },
        ai_loopback_mock: { status: mockRes.status, source: mockRes.body.source, fallback_reason: mockRes.body.fallback_reason, mock_hits: mockHits },
        ai_public_url_policy: { status: pubDenyRes.status, source: pubDenyRes.body.source, fallback_reason: pubDenyRes.body.fallback_reason },
        ai_public_net_isolated: { status: pubNetRes.status, source: pubNetRes.body.source, fallback_reason: pubNetRes.body.fallback_reason },
      };
      console.log(JSON.stringify(out));
      if (hitsAfterOff !== 0) throw new Error("AUTOSKILL_AI_MODE=off triggered network call");
      if (mockRes.body.source !== "ai_assisted") throw new Error("intranet_openai loopback mock failed: " + JSON.stringify(mockRes.body));
      if (pubDenyRes.body.source !== "rules_fallback") throw new Error("public URL policy did not fall back");
      if (process.env.AUTOSKILL_ACTIVE_ISO !== "none" && pubNetRes.body.source !== "rules_fallback") {
        throw new Error("public IP inside netns did not fall back");
      }
    } finally {
      mockServer.close();
    }
  })().catch((e) => { console.error(e); process.exit(1); });
' "$WORKDIR" "$BLOOD_BIN")"
echo "AI boundary check: $AI_VERIFY_JSON"
log_outbound "ai_boundary" "127.0.0.1:mock" "allowed_loopback" "intranet_openai loopback mock"
log_outbound "ai_boundary" "1.1.1.1:80" "blocked" "public URL rejected/network-isolated -> rules_fallback"

echo "=== 7. Parse strace & iptables counters into outbound-block-log.jsonl ==="
IPTABLES_DROPS="unavailable"
if [ "$IPTABLES_APPLIED" -eq 1 ] && [ -n "$IPTABLES_BIN" ]; then
  IPTABLES_DROPS="$("$IPTABLES_BIN" -nvL OUTPUT -x 2>/dev/null | awk '/DROP/{print $1; exit}' || echo "0")"
  log_outbound "iptables_output" "non-loopback" "counter" "drops=${IPTABLES_DROPS}"
fi

STRACE_SUMMARY="$("$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = process.argv[1];
  const logFile = process.argv[2];
  const available = process.argv[3] === "1";
  let totalConnects = 0;
  let loopbackConnects = 0;
  let nonLoopbackBlocked = 0;
  let nonLoopbackAllowed = 0;
  if (available && fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".strace")) continue;
      const lines = fs.readFileSync(path.join(dir, f), "utf8").split("\n");
      for (const line of lines) {
        if (!line.includes("connect(")) continue;
        if (!line.includes("AF_INET")) continue;
        totalConnects++;
        const addrMatch = line.match(/(?:sin_addr|sin6_addr)=inet_pton\([^,]+,\s*"([^"]+)"\)/) || line.match(/sin_addr=inet_addr\("([^"]+)"\)/);
        const addr = addrMatch ? addrMatch[1] : "unknown";
        const isLoop = addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1" || addr === "0.0.0.0";
        const retMatch = line.match(/\)\s*=\s*(-?\d+)/);
        const ret = retMatch ? Number(retMatch[1]) : -1;
        if (isLoop) {
          loopbackConnects++;
        } else {
          const allowed = ret === 0 || line.includes("EINPROGRESS");
          if (allowed) nonLoopbackAllowed++;
          else nonLoopbackBlocked++;
          fs.appendFileSync(logFile, JSON.stringify({
            ts: new Date().toISOString(),
            source: `strace:${f}`,
            target: addr,
            action: allowed ? "allowed" : "blocked",
            detail: line.trim().slice(0, 200),
          }) + "\n");
        }
      }
    }
  }
  console.log(JSON.stringify({ available, total_inet_connects: totalConnects, loopback_connects: loopbackConnects, non_loopback_blocked: nonLoopbackBlocked, non_loopback_allowed: nonLoopbackAllowed }));
' "$STRACE_DIR" "$LOG_JSONL" "$STRACE_AVAILABLE")"
echo "strace summary: $STRACE_SUMMARY"

echo "=== 8. Check cache remained empty after execution ==="
POST_CACHE_FILES="$({ find "$CACHE_DIR" "$HOME/.cache" -type f 2>/dev/null || true; } | wc -l | tr -d ' ')"
echo "cache files after run: $POST_CACHE_FILES (expected 0)"

echo "=== 9. Generate runtime vs verify manifest.json, SHA256SUMS, and static checks ==="
export BLOOD_BIN RG_BIN NODE_BIN AB_BIN BROWSER_PATH TASK_TOOLS_DIR
export ACTIVE_ISOLATION RESOLV_BOUND IPTABLES_APPLIED IPTABLES_DROPS
export PRE_CACHE_FILES POST_CACHE_FILES VER_OUT RG_VER DOCTOR_EXIT
export DIGEST_PRE DIGEST_POST PROBE_JSON AI_VERIFY_JSON STRACE_SUMMARY
export REQ_ISOLATION="${AUTOSKILL_REQ_ISOLATION:-auto}"

"$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");

  const repoRoot = process.env.REPO_ROOT;
  const outDir = process.argv[1];
  const sha256File = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

  // Parse package.lock (7 official Blood packages locked to v0.0.28)
  const lockPath = path.join(repoRoot, "package.lock");
  const lockRaw = fs.readFileSync(lockPath, "utf8");
  const lockDeps = [];
  for (const block of lockRaw.split("LockedDep {").slice(1)) {
    const body = block.split("}")[0];
    const get = (k) => { const m = body.match(new RegExp(`${k}:\\s*"([^"]*)"`)); return m ? m[1] : null; };
    const testOnly = /test_only:\s*true/.test(body);
    lockDeps.push({
      name: get("name"),
      url: get("url"),
      version: get("version"),
      ref: get("ref"),
      commit: get("commit"),
      hash: get("hash"),
      path: get("path"),
      test_only: testOnly,
    });
  }

  // Parse workspace.blood single-package check
  const wsRaw = fs.readFileSync(path.join(repoRoot, "workspace.blood"), "utf8");
  const membersMatch = wsRaw.match(/members:\s*\[([^\]]*)\]/s);
  const members = membersMatch ? [...membersMatch[1].matchAll(/"([^"]+)"/g)].map(m => m[1]) : [];
  const hasBackendDir = fs.existsSync(path.join(repoRoot, "backend"));

  // Check zero TS files outside frontend/
  const tsFiles = [];
  const walk = (dir, relBase) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if ([".git", "node_modules", "frontend", "target", ".blood-cache"].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else if (/\.(ts|mts|cts|tsx)$/.test(ent.name)) tsFiles.push(rel);
    }
  };
  walk(repoRoot, "");

  // Check zero Dify / vector model / external CDN in runtime artifacts
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const badPkgDeps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) })
    .filter(k => /playwright|dify|qdrant|milvus|chromadb|weaviate|pinecone|sentence-transformers/i.test(k));
  const pnpmLockPath = path.join(repoRoot, "pnpm-lock.yaml");
  const pnpmLockText = fs.existsSync(pnpmLockPath) ? fs.readFileSync(pnpmLockPath, "utf8") : "";
  const badPnpmLockHits = pnpmLockText
    .split("\n")
    .filter(line => /@playwright\/cli|\bplaywright-core\b|\bplaywright[@:]/i.test(line));

  const cdnHits = [];
  const scanCdn = (dir, relBase) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) scanCdn(full, rel);
      else if (/\.(html|css|js|mjs)$/.test(ent.name)) {
        const txt = fs.readFileSync(full, "utf8");
        if (/(?:src|href)\s*=\s*["\x27]https?:\/\//i.test(txt) || /cdn\.jsdelivr|unpkg\.com|fonts\.googleapis|cdnjs\.cloudflare/i.test(txt)) {
          cdnHits.push(rel);
        }
      }
    }
  };
  scanCdn(path.join(repoRoot, "frontend"), "frontend");

  const difyVectorHits = [];
  const scanDify = (dir, relBase) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["models", "examples"].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) scanDify(full, rel);
      else if (/\.(blood|js|mjs|html|json)$/.test(ent.name) && !ent.name.startsWith("verify_") && ent.name !== "openapi.json") {
        const lines = fs.readFileSync(full, "utf8").split("\n");
        lines.forEach((line, idx) => {
          if (/^\s*\/\//.test(line)) return; // ignore comments (e.g. "Zero Dify, zero vector")
          if (/\b(dify_api|qdrant|milvus|chromadb|weaviate|pinecone|sentence[-_]transformers|vector_db|vectordb)\b/i.test(line)) {
            difyVectorHits.push(`${rel}:${idx + 1}`);
          }
        });
      }
    }
  };
  scanDify(path.join(repoRoot, "cli"), "cli");
  scanDify(path.join(repoRoot, "plugin"), "plugin");
  scanDify(path.join(repoRoot, "frontend"), "frontend");

  // Enumerate runtime bundle files vs excluded files (no .onnx, no .py except hookless runtime, no skills/blood/, no README.md)
  const runtimeExcludes = [
    "autoSkill/models/captcha/captcha-ctc.onnx",
    "autoSkill/models/captcha/convert_onnx_to_pt2.py",
    "skills/blood/",
    "autoSkill/examples/",
    "formal/",
    "tests/",
  ];
  const runtimeStaticFiles = [];
  const collectRuntime = (relRoot) => {
    const absRoot = path.join(repoRoot, relRoot);
    if (!fs.existsSync(absRoot)) return;
    const st = fs.statSync(absRoot);
    if (st.isFile()) { runtimeStaticFiles.push(relRoot); return; }
    for (const ent of fs.readdirSync(absRoot, { withFileTypes: true })) {
      const rel = `${relRoot}/${ent.name}`;
      if (runtimeExcludes.some(ex => rel === ex || rel.startsWith(ex.endsWith("/") ? ex : ex + "/"))) continue;
      if (ent.isDirectory()) collectRuntime(rel);
      else runtimeStaticFiles.push(rel);
    }
  };
  for (const top of ["package.json", "cordis.patch.yml", "icon.svg", "plugin", "locale", "frontend", "autoSkill"]) {
    collectRuntime(top);
  }
  const runtimePyAllowlist = new Set([
    "autoSkill/scripts/autoskill-hookless-runtime.py",
  ]);
  const badInRuntime = runtimeStaticFiles.filter(f =>
    f.endsWith(".onnx")
    || (f.endsWith(".py") && !runtimePyAllowlist.has(f))
    || f.startsWith("skills/blood/")
    || f.startsWith("autoSkill/examples/")
  );

  // Verify captcha-ctc.pt2 SHA-256 matches captcha-ctc.json pt2Sha256
  const pt2Path = path.join(repoRoot, "autoSkill/models/captcha/captcha-ctc.pt2");
  const pt2MetaPath = path.join(repoRoot, "autoSkill/models/captcha/captcha-ctc.json");
  const pt2Meta = JSON.parse(fs.readFileSync(pt2MetaPath, "utf8"));
  const pt2Sha = fs.existsSync(pt2Path) ? sha256File(pt2Path) : null;
  const pt2ShaMatches = Boolean(pt2Meta.pt2Sha256 && pt2Sha === pt2Meta.pt2Sha256);

  // TASK_TOOLS (verify bundle)
  let taskTools = { configured: false, path: process.env.TASK_TOOLS_DIR || null, dependencies: {} };
  if (process.env.TASK_TOOLS_DIR) {
    const ttPkg = path.join(process.env.TASK_TOOLS_DIR, "package.json");
    if (fs.existsSync(ttPkg)) {
      const j = JSON.parse(fs.readFileSync(ttPkg, "utf8"));
      taskTools = { configured: true, path: process.env.TASK_TOOLS_DIR, dependencies: j.dependencies || {} };
    }
  }

  // Binary checksums
  const bloodSha = sha256File(process.env.BLOOD_BIN);
  const rgSha = sha256File(process.env.RG_BIN);
  const nodeSha = sha256File(process.env.NODE_BIN);
  const abSha = process.env.AB_BIN && fs.existsSync(process.env.AB_BIN) ? sha256File(process.env.AB_BIN) : null;
  const lockSha = sha256File(lockPath);

  // Write SHA256SUMS (verifiable with sha256sum -c from any cwd)
  const sumLines = [
    `${bloodSha}  ${process.env.BLOOD_BIN}`,
    `${rgSha}  ${process.env.RG_BIN}`,
    `${nodeSha}  ${process.env.NODE_BIN}`,
    ...(abSha ? [`${abSha}  ${process.env.AB_BIN}`] : []),
    ...(pt2Sha ? [`${pt2Sha}  ${pt2Path}`] : []),
    `${lockSha}  ${lockPath}`,
  ];
  fs.writeFileSync(path.join(outDir, "SHA256SUMS"), sumLines.join("\n") + "\n");

  const manifest = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    license_notice: {
      package_json_license: pkg.license || "UNLICENSED",
      root_license_file_present: fs.existsSync(path.join(repoRoot, "LICENSE")),
      note: "根 LICENSE 缺失，待仓库所有者确认版权主体与 SPDX 标识；当前 package.json 标注 UNLICENSED。",
    },
    packages: {
      runtime: {
        description: "离线运行时包（根目录仅 DSH 必需项 + 自包含 autoSkill/，不含测试/形式化验证工具、原始 .onnx、skills/blood/、examples/ 与 Chrome）",
        binaries: {
          autoskill_blood: { path: process.env.BLOOD_BIN, version: process.env.VER_OUT, sha256: bloodSha, license: "pending root LICENSE owner confirmation" },
          ripgrep: { path: process.env.RG_BIN, version: process.env.RG_VER, sha256: rgSha, license: "MIT OR Unlicense" },
          node: { path: process.env.NODE_BIN, version: process.version, sha256: nodeSha, license: "MIT" },
          agent_browser: { path: process.env.AB_BIN || null, sha256: abSha, license: "Apache-2.0" },
        },
        models: {
          captcha_ctc_pt2: {
            rel_path: "autoSkill/models/captcha/captcha-ctc.pt2",
            sha256: pt2Sha,
            meta_pt2_sha256: pt2Meta.pt2Sha256 || null,
            meta_sha256_match: pt2ShaMatches,
            license: "Apache-2.0 (PaddleOCR-LICENSE) / MIT (LICENSE) / training datasets CC BY 4.0, CC0 1.0, Apache 2.0 (NOTICE.md)",
          },
        },
        external_browser: {
          component: "google-chrome",
          redistributable: false,
          classification: "proprietary_external_not_redistributable",
          note: "专有外置浏览器，不可再分发；由目标机预装或通过 AUTOSKILL_BROWSER_PATH 指定。",
        },
        blood_package_lock: {
          file: "package.lock",
          sha256: lockSha,
          dep_count: lockDeps.length,
          deps: lockDeps,
        },
        excluded_from_runtime: runtimeExcludes,
        runtime_static_file_count: runtimeStaticFiles.length,
        forbidden_files_found_in_runtime: badInRuntime,
      },
      verify: {
        description: "验证工具包（独立于运行时包，仅用于验收与回归）",
        task_tools: taskTools,
        includes: ["formal/", "tests/", "scripts/", "skills/blood/", "autoSkill/examples/"],
      },
    },
    platform_matrix: {
      linux_x86_64: process.platform === "linux" && process.arch === "x64" ? "tested" : "待验证",
      linux_arm64: process.platform === "linux" && process.arch === "arm64" ? "tested" : "待验证",
      windows_x64: process.platform === "win32" && process.arch === "x64" ? "tested" : "待验证",
    },
  };
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  const straceSummary = JSON.parse(process.env.STRACE_SUMMARY);
  const probes = JSON.parse(process.env.PROBE_JSON);
  const aiBoundary = JSON.parse(process.env.AI_VERIFY_JSON);
  const activeIso = process.env.ACTIVE_ISOLATION;
  const isIsolated = activeIso === "unshare" || activeIso === "docker";
  const postCacheFiles = Number(process.env.POST_CACHE_FILES);
  const preCacheFiles = Number(process.env.PRE_CACHE_FILES);

  const checks = {
    isolation_active: isIsolated,
    cache_empty_before_and_after: preCacheFiles === 0 && postCacheFiles === 0,
    public_ipv4_blocked: !probes.ipv4.connected,
    public_ipv6_blocked: !probes.ipv6.connected,
    public_dns_blocked: !probes.dns.resolved,
    strace_no_non_loopback_allowed: !straceSummary.available || straceSummary.non_loopback_allowed === 0,
    loopback_http_200: true,
    db_rollback_digest_aligned: process.env.DIGEST_PRE === process.env.DIGEST_POST,
    ai_off_zero_network: aiBoundary.ai_off.mock_hits === 0,
    ai_loopback_mock_ok: aiBoundary.ai_loopback_mock.source === "ai_assisted",
    ai_public_fallback_ok: aiBoundary.ai_public_url_policy.source === "rules_fallback" && aiBoundary.ai_public_net_isolated.source === "rules_fallback",
    single_blood_package: members.length === 1 && members[0] === "cli" && !hasBackendDir,
    zero_ts_outside_frontend: tsFiles.length === 0,
    zero_bad_npm_deps: badPkgDeps.length === 0,
    zero_playwright_in_pnpm_lock: badPnpmLockHits.length === 0,
    zero_dify_vector_deps: difyVectorHits.length === 0,
    zero_external_cdn_links: cdnHits.length === 0,
    runtime_bundle_excludes_forbidden: badInRuntime.length === 0,
    blood_lock_seven_deps: lockDeps.length === 7,
    pt2_sha256_matches_meta: pt2ShaMatches,
    release_yml_no_pkg_update: !fs.readFileSync(path.join(repoRoot, ".github/workflows/release.yml"), "utf8").includes("blood pkg update"),
  };

  const allChecksPass = Object.values(checks).every(Boolean);
  const report = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    requested_isolation: process.env.REQ_ISOLATION,
    isolation_mode: activeIso,
    isolation_status: isIsolated ? "isolated" : "unisolated",
    isolation_hardening: {
      resolv_conf_masked: process.env.RESOLV_BOUND === "1",
      iptables_applied: process.env.IPTABLES_APPLIED === "1",
      iptables_output_drops: process.env.IPTABLES_DROPS,
      strace_available: straceSummary.available,
    },
    passed: isIsolated && allChecksPass,
    verdict: !isIsolated ? "UNISOLATED_NOT_PASSED" : (allChecksPass ? "PASS" : "FAIL"),
    cache: { pre_files: preCacheFiles, post_files: postCacheFiles },
    outbound_probes: probes,
    strace: straceSummary,
    db_rollback: { digest_pre: process.env.DIGEST_PRE, digest_post: process.env.DIGEST_POST, aligned: process.env.DIGEST_PRE === process.env.DIGEST_POST },
    ai_boundary: aiBoundary,
    static_checks: {
      blood_workspace_members: members,
      has_backend_dir: hasBackendDir,
      ts_files_outside_frontend: tsFiles,
      bad_npm_deps: badPkgDeps,
      dify_vector_hits: difyVectorHits,
      external_cdn_hits: cdnHits,
      forbidden_in_runtime: badInRuntime,
      blood_lock_dep_count: lockDeps.length,
    },
    checks,
    platform_matrix: manifest.platform_matrix,
  };
  fs.writeFileSync(path.join(outDir, "offline-verify-report.json"), JSON.stringify(report, null, 2) + "\n");

  if (!isIsolated) {
    console.error("UNISOLATED_NOT_PASSED: isolation_mode=" + activeIso);
    process.exit(1);
  }
  if (!allChecksPass) {
    console.error("OFFLINE_VERIFY_FAILED:", JSON.stringify(checks, null, 2));
    process.exit(1);
  }
' "$OUT_DIR"

echo "=== 10. Verify SHA256SUMS ==="
sha256sum -c "$SUMS_FILE"

echo "=== 11. Platform matrix ==="
echo "Tested platform: Linux $(uname -m) ($(uname -s))"
echo "Pending native verification (待验证): Linux ARM64, Windows x64"
echo "Artifacts written to: $OUT_DIR"
echo "OFFLINE_VERIFY_OK"
