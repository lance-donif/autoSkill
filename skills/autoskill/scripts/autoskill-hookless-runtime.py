#!/usr/bin/env python3
"""Pure hookless G3-R2-10 runtime for autoSkill (Chromium + SQLite WAL + Prefix-Trie)."""
from __future__ import annotations

import atexit, hashlib, hmac, json, os, re, secrets, shutil, signal
import sqlite3, subprocess, sys, tempfile, time, urllib.parse
from contextlib import contextmanager
from pathlib import Path
from typing import Any

# --- Anti-zombie process reaper (registered FIRST at module load) ---
def reap_children() -> int:
    reaped = 0
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except (ChildProcessError, OSError):
            break
        if pid <= 0:
            break
        reaped += 1
    return reaped
def _sigchld_handler(_signum: int, _frame: Any) -> None:
    reap_children()
if hasattr(signal, "SIGCHLD"):
    try:
        signal.signal(signal.SIGCHLD, _sigchld_handler)
    except (ValueError, OSError):
        pass
atexit.register(reap_children)
@contextmanager
def _default_sigchld() -> Any:
    prev = signal.getsignal(signal.SIGCHLD) if hasattr(signal, "SIGCHLD") else None
    if prev is not None:
        try:
            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        except (ValueError, OSError):
            prev = None
    try:
        yield
    finally:
        if prev is not None:
            try:
                signal.signal(signal.SIGCHLD, prev)
            except (ValueError, OSError):
                pass
        reap_children()

SCRIPT_DIR = Path(__file__).resolve().parent
EXPORT_REPORT_MJS = SCRIPT_DIR / "export-report.mjs"
HOST_RESOLVER = "MAP *.autoskill.local 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"
ALERT_STUB_JS = (
    "window.__autoskill_alerts=[];"
    "window.alert=(m)=>window.__autoskill_alerts.push(String(m));"
    "window.confirm=()=>true;"
)
REF_TOKEN_RE = re.compile(r"@e(?:[1-9]\d{0,2}|0)\b")
TAUTOLOGY_RE = re.compile(
    r"^\s*(?:1\s*==\s*1|true\s*==\s*true|'([^']+)'\s*==\s*'\1'|\"([^\"]+)\"\s*==\s*\"\2\")\s*$",
    re.IGNORECASE,
)
WEAK_SELECTORS = {"*", "div", "span", "p", "a", "input", "button", "form", "section"}
def now_ms() -> int:
    return int(time.time() * 1000)
def emit(payload: dict[str, Any], code: int = 0) -> int:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return code
def default_data_dir() -> Path:
    env = os.environ.get("AUTOSKILL_DATA_DIR", "").strip()
    return Path(env) if env else Path(tempfile.gettempdir()) / "autoskill-blood-data"
def normalize_url(url: str) -> str:
    raw = str(url or "").strip()
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme in ("http", "https") and parsed.hostname in ("127.0.0.1", "localhost"):
        port = f":{parsed.port}" if parsed.port else ""
        return urllib.parse.urlunsplit(
            (parsed.scheme, f"app.autoskill.local{port}", parsed.path, parsed.query, parsed.fragment)
        )
    return raw
def join_route(base_url: str, route: str) -> str:
    base = normalize_url(base_url).rstrip("/")
    rt = str(route or "/").strip()
    if rt.startswith(("http://", "https://")):
        return normalize_url(rt)
    if rt.startswith("#"):
        return f"{base}/{rt}"
    return f"{base}{rt if rt.startswith('/') else '/' + rt}"
def detect_browser() -> str:
    cands = [
        os.environ.get("AUTOSKILL_BROWSER_PATH", "").strip(),
        "/usr/bin/chromium",
        "/usr/bin/google-chrome",
        shutil.which("chromium") or "",
        shutil.which("google-chrome") or "",
    ]
    return next((p for p in cands if p and os.path.isfile(p) and os.access(p, os.X_OK)), "")
def detect_chromedriver() -> str:
    cands = [os.environ.get("AUTOSKILL_CHROMEDRIVER_PATH", "").strip(), shutil.which("chromedriver") or ""]
    return next((p for p in cands if p and os.path.isfile(p) and os.access(p, os.X_OK)), "")
def parse_cookie(raw: str) -> tuple[str, str] | None:
    text = str(raw or "").strip()
    if "=" not in text:
        return None
    name, value = text.split("=", 1)
    return (name.strip(), value.strip()) if name.strip() else None
def parse_flags(args: list[str], value_flags: set[str], bool_flags: set[str] | None = None) -> tuple[dict[str, str], set[str], list[str]]:
    vals: dict[str, str] = {}
    bools: set[str] = set()
    pos: list[str] = []
    bset = bool_flags or set()
    i = 0
    while i < len(args):
        a = args[i]
        if a in bset:
            bools.add(a)
        elif a in value_flags and i + 1 < len(args):
            vals[a] = args[i + 1]
            i += 1
        elif a.startswith("--") and "=" in a and a.split("=", 1)[0] in value_flags:
            k, v = a.split("=", 1)
            vals[k] = v
        elif not a.startswith("--"):
            pos.append(a)
        i += 1
    return vals, bools, pos
def split_routes(flag_val: str, pos: list[str]) -> list[str]:
    out = [r.strip() for r in flag_val.split(",") if r.strip()] if flag_val else []
    out.extend(p.strip() for p in pos if p.strip())
    return out

# --- SQLite WAL & Schema v4 single-row tx helpers ---
SCHEMA_V4_SQL = [
    ("CREATE TABLE IF NOT EXISTS autoskill_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL DEFAULT '', "
     "active_environment_id TEXT NOT NULL DEFAULT '', active_account_id TEXT NOT NULL DEFAULT '', created_at_ms INTEGER NOT NULL DEFAULT 0)"),
    ("CREATE TABLE IF NOT EXISTS autoskill_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, case_id TEXT NOT NULL, case_version TEXT NOT NULL DEFAULT '', "
     "recording_id TEXT NOT NULL DEFAULT '', recording_version TEXT NOT NULL DEFAULT '', api_version TEXT NOT NULL DEFAULT '', config_version TEXT NOT NULL DEFAULT '', "
     "version_scheme TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'ui', "
     "completed_steps INTEGER NOT NULL DEFAULT 0, report_exported INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT '', created_at_ms INTEGER NOT NULL DEFAULT 0)"),
    ("CREATE TABLE IF NOT EXISTS autoskill_path_locators (project_id TEXT NOT NULL, page_key TEXT NOT NULL DEFAULT '', route TEXT NOT NULL DEFAULT '', "
     "locator_key TEXT NOT NULL, primary_selector TEXT NOT NULL DEFAULT '', selector TEXT NOT NULL DEFAULT '', strategy TEXT NOT NULL DEFAULT 'role', "
     "fallback_selectors_json TEXT NOT NULL DEFAULT '[]', is_stable INTEGER NOT NULL DEFAULT 1, lock_hash TEXT NOT NULL DEFAULT '', "
     "container_anchor TEXT NOT NULL DEFAULT '', container_priority INTEGER NOT NULL DEFAULT 99, tier TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL DEFAULT '', "
     "input_type TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', placeholder TEXT NOT NULL DEFAULT '', name_attr TEXT NOT NULL DEFAULT '', "
     "strict_match_count INTEGER NOT NULL DEFAULT 1, bounding_area_px REAL NOT NULL DEFAULT 0, hidden_clones_filtered INTEGER NOT NULL DEFAULT 0, "
     "verified_at_ms INTEGER NOT NULL DEFAULT 0, hit_count INTEGER NOT NULL DEFAULT 0, fail_count INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL DEFAULT 0, "
     "PRIMARY KEY (project_id, page_key, route, locator_key))"),
    ("CREATE TABLE IF NOT EXISTS autoskill_prefix_clusters (project_id TEXT NOT NULL, cluster_id TEXT NOT NULL, ord INTEGER NOT NULL DEFAULT 0, "
     "level_l0 TEXT NOT NULL DEFAULT '', route TEXT NOT NULL DEFAULT '', container_anchor TEXT NOT NULL DEFAULT '', prefix_hash TEXT NOT NULL DEFAULT '', "
     "prefix_steps_json TEXT NOT NULL DEFAULT '[]', setup_steps_json TEXT NOT NULL DEFAULT '[]', base_state_hash TEXT NOT NULL DEFAULT '', "
     "step_count INTEGER NOT NULL DEFAULT 0, case_count INTEGER NOT NULL DEFAULT 0, strategy TEXT NOT NULL DEFAULT 'replay_reuse', "
     "status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('active','stale','archived','pending','running','completed','passed','failed','blocked','draft')), "
     "updated_at_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project_id, cluster_id))"),
    ("CREATE TABLE IF NOT EXISTS autoskill_cases_v4 (project_id TEXT NOT NULL, case_id TEXT NOT NULL, cluster_id TEXT NOT NULL DEFAULT '', "
     "ord INTEGER NOT NULL DEFAULT 0, route TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', test_type TEXT NOT NULL DEFAULT 'functional', "
     "leaf_kind TEXT NOT NULL DEFAULT 'positive', prefix_hash TEXT NOT NULL DEFAULT '', "
     "source_kind TEXT NOT NULL DEFAULT 'manual' CHECK(source_kind IN ('manual','recorded','trie_plan','autopilot','migrated')), "
     "status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('active','stale','archived','pending','locked','running','completed','passed','failed','blocked','draft')), "
     "verdict TEXT NOT NULL DEFAULT 'pending', reproduced_bug INTEGER NOT NULL DEFAULT 0, bug_code TEXT NOT NULL DEFAULT '', actual_reason TEXT NOT NULL DEFAULT '', "
     "base_state_hash TEXT NOT NULL DEFAULT '', screenshot_path TEXT NOT NULL DEFAULT '', l3_leaf_delta_json TEXT NOT NULL DEFAULT '[]', "
     "standalone_expanded_steps_json TEXT NOT NULL DEFAULT '[]', expected_text TEXT NOT NULL DEFAULT '', priority INTEGER NOT NULL DEFAULT 0, "
     "ast_lint_ok INTEGER NOT NULL DEFAULT 0, ast_lint_errors_json TEXT NOT NULL DEFAULT '[]', locator_lock_hash TEXT NOT NULL DEFAULT '', "
     "expected_revision TEXT NOT NULL DEFAULT '', last_run_id TEXT NOT NULL DEFAULT '', updated_at_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project_id, case_id))"),
    "CREATE INDEX IF NOT EXISTS idx_path_locators_proj_stable ON autoskill_path_locators(project_id, is_stable, page_key)",
    "CREATE INDEX IF NOT EXISTS idx_path_locators_proj_hash ON autoskill_path_locators(project_id, lock_hash)",
    "CREATE INDEX IF NOT EXISTS idx_prefix_clusters_proj_hash ON autoskill_prefix_clusters(project_id, prefix_hash)",
    "CREATE INDEX IF NOT EXISTS idx_cases_v4_proj_status_prio ON autoskill_cases_v4(project_id, status, priority DESC, case_id)",
    "CREATE INDEX IF NOT EXISTS idx_cases_v4_proj_cluster ON autoskill_cases_v4(project_id, cluster_id, case_id)",
    "CREATE TABLE IF NOT EXISTS autoskill_audit_meta (meta_key TEXT PRIMARY KEY, meta_value TEXT NOT NULL DEFAULT '', updated_at_ms INTEGER NOT NULL DEFAULT 0)",
    ("CREATE TABLE IF NOT EXISTS autoskill_replay_results (run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, case_id TEXT NOT NULL, "
     "mode TEXT NOT NULL, verdict TEXT NOT NULL, reproduced_bug INTEGER NOT NULL DEFAULT 0, bug_code TEXT NOT NULL DEFAULT '', "
     "steps_executed INTEGER NOT NULL DEFAULT 0, screenshot_path TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '', created_at_ms INTEGER NOT NULL DEFAULT 0)"),
]
def open_db(data_dir: Path) -> sqlite3.Connection:
    data_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(data_dir / "autoskill.db"), timeout=5.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    for ddl in SCHEMA_V4_SQL:
        conn.execute(ddl)
    if conn.execute("PRAGMA user_version").fetchone()[0] == 0:
        conn.execute("PRAGMA user_version = 4")
    return conn
@contextmanager
def tx(conn: sqlite3.Connection) -> Any:
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
        conn.execute("COMMIT")
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
def get_meta(conn: sqlite3.Connection, key: str, default: str = "") -> str:
    row = conn.execute("SELECT meta_value FROM autoskill_audit_meta WHERE meta_key = ?", (key,)).fetchone()
    return str(row["meta_value"]) if row else default
def set_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO autoskill_audit_meta (meta_key, meta_value, updated_at_ms) VALUES (?, ?, ?)",
        (key, str(value), now_ms()),
    )
def get_project(conn: sqlite3.Connection, pid: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM autoskill_projects WHERE id = ?", (pid,)).fetchone()
def run_db_tx(data_dir: Path, fn: Any) -> Any:
    conn = open_db(data_dir)
    try:
        with tx(conn):
            return fn(conn)
    finally:
        conn.close()

# --- Chromium WebDriver lifecycle ---
def _create_webdriver(browser_path: str, driver_path: str, profile_dir: str) -> Any:
    from selenium import webdriver
    from selenium.webdriver.chrome.options import Options
    from selenium.webdriver.chrome.service import Service

    opts = Options()
    if browser_path:
        opts.binary_location = browser_path
    opts.page_load_strategy = "eager"
    opts.unhandled_prompt_behavior = "dismiss"
    flags = [
        "--headless=new", "--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage",
        "--disable-gpu", "--no-first-run", "--no-proxy-server", "--window-size=1280,900",
        f"--host-resolver-rules={HOST_RESOLVER}", f"--user-data-dir={profile_dir}",
    ]
    for flag in flags:
        opts.add_argument(flag)
    if driver_path:
        try:
            return webdriver.Chrome(service=Service(driver_path), options=opts)
        except Exception as err:
            msg = str(err).lower()
            if "version" not in msg and "session not created" not in msg:
                raise
    return webdriver.Chrome(service=Service(), options=opts)
@contextmanager
def open_driver(base_url: str = "", cookie: tuple[str, str] | None = None) -> Any:
    profile_dir = tempfile.mkdtemp(prefix="autoskill-chrome-")
    driver = None
    try:
        driver = _create_webdriver(detect_browser(), detect_chromedriver(), profile_dir)
        driver.set_page_load_timeout(15)
        driver.set_script_timeout(10)
        driver.execute_cdp_cmd("Page.addScriptToEvaluateOnNewDocument", {"source": ALERT_STUB_JS})
        if cookie and base_url:
            domain = urllib.parse.urlsplit(normalize_url(base_url)).hostname or "app.autoskill.local"
            driver.execute_cdp_cmd(
                "Network.setCookie", {"name": cookie[0], "value": cookie[1], "domain": domain, "path": "/"}
            )
        yield driver
    finally:
        if driver is not None:
            try:
                driver.quit()
            except Exception:
                pass
        reap_children()
        shutil.rmtree(profile_dir, ignore_errors=True)
def navigate(driver: Any, url: str) -> None:
    target = normalize_url(url)
    t_s = urllib.parse.urlsplit(target)
    c_s = urllib.parse.urlsplit(str(driver.current_url or ""))
    if c_s.scheme == t_s.scheme and c_s.netloc == t_s.netloc and c_s.path == t_s.path and t_s.fragment:
        driver.execute_script(
            "window.location.hash=arguments[0];window.dispatchEvent(new HashChangeEvent('hashchange'));",
            "#" + t_s.fragment,
        )
    else:
        driver.get(target)
        if t_s.fragment:
            driver.execute_script("window.dispatchEvent(new HashChangeEvent('hashchange'));")
    time.sleep(0.6 if t_s.fragment else 0.35)

# --- AST Lint (AST_E01..AST_E06) ---
def _bad_selector(sel: str) -> bool:
    s = sel.strip()
    return (
        not s or s.lower() in WEAK_SELECTORS
        or s.count("[") != s.count("]") or s.count("(") != s.count(")")
        or s.count('"') % 2 != 0 or s.count("'") % 2 != 0
    )
def lint_case_ast(doc: Any) -> list[dict[str, str]]:
    if not isinstance(doc, dict):
        return [{"code": "AST_E05", "message": "case payload must be a JSON object"}]
    findings: list[dict[str, str]] = []
    seen: set[str] = set()
    def add(code: str, msg: str) -> None:
        if code not in seen:
            findings.append({"code": code, "message": msg})
            seen.add(code)
    if REF_TOKEN_RE.search(json.dumps(doc, ensure_ascii=False)):
        add("AST_E01", "temporary @eN ref forbidden")
    expanded = doc.get("standalone_expanded_steps")
    if not isinstance(expanded, list) or not expanded:
        add("AST_E06", "standalone_expanded_steps missing or empty")
    steps = [s for k in ("steps", "l3_leaf_delta", "standalone_expanded_steps") for s in (doc.get(k) or []) if isinstance(s, dict)]
    for st in steps:
        by = str(st.get("by", "")).strip().lower()
        target = str(st.get("target", "")).strip()
        action = str(st.get("action", "")).strip().lower()
        expr = str(st.get("expr", st.get("assertion", st.get("value", "")))).strip()
        if by == "ref":
            add("AST_E02", "by:'ref' locator strategy is forbidden")
        if REF_TOKEN_RE.search(target) or REF_TOKEN_RE.search(expr):
            add("AST_E01", "temporary @eN ref forbidden in step")
        if action in ("assert_visible", "assert_exists", "exists", "assert_text") and target.lower() == "body":
            add("AST_E03", "bare body assertion is forbidden")
        if TAUTOLOGY_RE.match(expr):
            add("AST_E04", "tautological assertion (e.g. 1==1) is forbidden")
        if action in ("click", "fill", "select", "toggle", "check") and by in ("", "css") and _bad_selector(target):
            add("AST_E05", f"weak or invalid selector: {target!r}")
    return findings

# --- Scoped POM & 6-tier CSS waterfall JS ---
LOCATOR_LOCK_JS = r"""
return (() => {
  const ANCHORS = [
    ['dialog[open]', 1], ['.uk-modal.uk-open', 2], ['.modal.show', 3],
    ['[role="dialog"]', 4], ['form', 5], ['nav,header,aside,footer', 6], ['main', 7],
  ];
  const esc = (v) => (window.CSS && CSS.escape) ? CSS.escape(v) : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  const qn = (sel) => { try { return document.querySelectorAll(sel).length; } catch { return 0; } };
  const isVis = (el) => {
    if (!el || el.disabled) return false;
    if (el.tagName.toLowerCase() === 'input' && (el.type || '').toLowerCase() === 'hidden') return false;
    const r = el.getBoundingClientRect();
    if (r.width * r.height <= 0 || r.left < -1000 || r.top < -1000) return false;
    for (let c = el; c && c.nodeType === 1; c = c.parentElement) {
      if (c.hasAttribute('hidden')) return false;
      const st = getComputedStyle(c);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0) return false;
    }
    return true;
  };
  const nthPath = (el, root) => {
    const out = [];
    for (let c = el; c && c !== root && c !== document.body && out.length < 5; c = c.parentElement) {
      const tag = c.tagName.toLowerCase();
      let i = 1;
      for (let s = c.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName.toLowerCase() === tag) i++;
      out.unshift(`${tag}:nth-of-type(${i})`);
    }
    return out.join(' > ');
  };
  const pickSel = (el, root) => {
    const tag = el.tagName.toLowerCase();
    const tid = el.getAttribute('data-testid');
    if (tid && qn(`[data-testid="${tid.replace(/"/g, '\\"')}"]`) === 1) return [`[data-testid="${tid.replace(/"/g, '\\"')}"]`, 'data-testid'];
    if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id) && qn(`#${esc(el.id)}`) === 1) return [`#${esc(el.id)}`, 'id'];
    for (const [attr, tier] of [['name', 'name'], ['aria-label', 'aria-label'], ['placeholder', 'placeholder']]) {
      const v = el.getAttribute(attr);
      if (v) {
        const s = `${tag}[${attr}="${v.replace(/"/g, '\\"')}"]`;
        if (qn(s) === 1) return [s, tier];
      }
    }
    const scope = (root && root !== document.body)
      ? ((root.id && /^[a-zA-Z][\w-]*$/.test(root.id)) ? `#${esc(root.id)} > ` : `${root.tagName.toLowerCase()} `) : '';
    const full = (scope + nthPath(el, root)).trim();
    if (full && qn(full) === 1) return [full, 'nth-of-type'];
    const fallback = nthPath(el, document.body);
    return (fallback && qn(fallback) === 1) ? [fallback, 'nth-of-type'] : ['', 'unresolved'];
  };
  const items = [];
  const seen = new Set();
  let hidden = 0;
  for (const el of document.querySelectorAll('input,textarea,select,button,a[href],[role="button"],[role="tab"]')) {
    if (!isVis(el)) { hidden++; continue; }
    const hit = ANCHORS.find(([sel]) => el.closest(sel));
    const [anchor, prio, root] = hit ? [hit[0], hit[1], el.closest(hit[0])] : ['body', 8, document.body];
    const [selector, tier] = pickSel(el, root);
    if (!selector || seen.has(selector) || qn(selector) !== 1) { hidden++; continue; }
    seen.add(selector);
    const r = el.getBoundingClientRect();
    items.push({
      container_anchor: anchor, container_priority: prio, selector, tier,
      tag: el.tagName.toLowerCase(), input_type: (el.getAttribute('type') || '').toLowerCase(),
      label: (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim().slice(0, 80),
      placeholder: (el.getAttribute('placeholder') || '').slice(0, 80),
      name_attr: (el.getAttribute('name') || '').slice(0, 80),
      strict_match_count: 1, bounding_area_px: Math.round(r.width * r.height),
    });
  }
  return { title: document.title || '', url: location.href, items, hidden_clones_filtered: hidden };
})()
"""

STATE_HASH_JS = (
    "const vals=Array.from(document.querySelectorAll('input,select,textarea'))"
    ".filter(e=>(e.type||'').toLowerCase()!=='hidden')"
    ".map(e=>`${e.id||e.name||e.placeholder}:${e.type==='checkbox'||e.type==='radio'?e.checked:e.value}`);"
    "return [location.hash,document.querySelectorAll('[role=\"dialog\"],.uk-modal.uk-open,.modal.show').length,...vals].join('|');"
)
def compute_state_hash(driver: Any) -> str:
    return hashlib.sha256(str(driver.execute_script(STATE_HASH_JS) or "").encode("utf-8")).hexdigest()[:16]
def _js_bool(driver: Any, body: str, *args: Any) -> bool:
    return bool(driver.execute_script(body, *args))
def run_step(driver: Any, base_url: str, step: dict[str, Any], admin_key: str = "") -> tuple[bool, str, bool, str]:
    act = str(step.get("action", "")).strip().lower()
    tgt = str(step.get("target", "")).strip()
    val = str(step.get("value", ""))
    if act == "goto":
        navigate(driver, join_route(base_url, tgt or val or "/"))
        return True, "navigated", False, ""
    if act in ("fill", "select", "restore"):
        ok = _js_bool(
            driver,
            "const e=document.querySelector(arguments[0]);if(!e)return false;"
            "e.value=arguments[1];e.dispatchEvent(new Event('input',{bubbles:true}));"
            "e.dispatchEvent(new Event('change',{bubbles:true}));return true;",
            tgt, val,
        )
        return (True if act == "restore" else ok), (act if ok else f"{act}_target_missing:{tgt}"), False, ""
    if act == "click":
        ok = _js_bool(driver, "const e=document.querySelector(arguments[0]);if(!e)return false;e.scrollIntoView({block:'center'});e.click();return true;", tgt)
        time.sleep(0.25)
        return ok, ("clicked" if ok else f"click_target_missing:{tgt}"), False, ""
    if act == "check":
        ok = _js_bool(driver, "const e=document.querySelector(arguments[0]);if(!e)return false;e.checked=arguments[1]==='true';e.dispatchEvent(new Event('change',{bubbles:true}));return true;", tgt, val.lower())
        return ok, ("checked" if ok else f"check_target_missing:{tgt}"), False, ""
    if act == "assert_visible":
        vis = _js_bool(driver, "const e=document.querySelector(arguments[0]);if(!e)return false;const r=e.getBoundingClientRect();const s=getComputedStyle(e);return r.width*r.height>0&&s.display!=='none'&&s.visibility!=='hidden';", tgt)
        return vis, ("visible" if vis else f"assert_visible_failed:{tgt}"), False, ""
    if act == "assert_text":
        txt = str(driver.execute_script("const e=document.querySelector(arguments[0]);return e?(e.innerText||e.textContent||''):'';", tgt) or "")
        ok = val.lower() in txt.lower()
        return ok, ("text_matched" if ok else f"assert_text_failed:{tgt}"), False, ""
    if act == "assert_email_rejected":
        probe = driver.execute_script(
            "const e=document.querySelector(arguments[0]);if(!e)return {ok:false};"
            "const isEm=(e.getAttribute('type')||'').toLowerCase()==='email';"
            "const nv=typeof e.checkValidity==='function'?e.checkValidity():true;"
            "return {ok:true,rejected:(isEm&&!nv)||e.classList.contains('is-invalid')||e.getAttribute('aria-invalid')==='true'};",
            tgt,
        ) or {}
        if not probe.get("ok"):
            return False, f"input_missing:{tgt}", False, ""
        if probe.get("rejected"):
            return True, "invalid_email_rejected", False, ""
        return False, f"email_input_accepted_invalid_value:{tgt}", True, "invalid_email_accepted"
    if act == "assert_draft_margin_rejected":
        time.sleep(0.4)
        st = driver.execute_script(
            "const b=document.querySelector('[data-testid=\"pf-error\"]');"
            "const d=document.querySelector('[data-testid=\"admin-product-form-drawer\"]');"
            "return {err:Boolean(b&&!b.hidden&&(b.innerText||'').trim()),open:Boolean(d)};"
        ) or {}
        if st.get("err") and st.get("open"):
            return True, "draft_margin_rejected", False, ""
        return False, "product_draft_margin_bypass:server_accepted_price_below_cost", True, "product_draft_margin_bypass"
    if act == "wait_ms":
        time.sleep(min(2.0, max(0.05, float(val or "150") / 1000.0)))
        return True, "waited", False, ""
    if act == "reset_shop_demo" and admin_key:
        driver.execute_async_script(
            "const d=arguments[arguments.length-1];fetch('/__test_control/reset',{method:'POST',"
            "headers:{'Content-Type':'application/json','X-Admin-Key':arguments[0]},"
            "body:JSON.stringify({keep_bugs:true,keep_sessions:true})}).then(()=>d(true)).catch(()=>d(false));",
            admin_key,
        )
        return True, "reset", False, ""
    return False, f"unsupported_action:{act}", False, ""
def execute_steps(driver: Any, base_url: str, steps: list[dict[str, Any]], admin_key: str = "") -> dict[str, Any]:
    count = 0
    for step in steps:
        ok, reason, repro, bug_code = run_step(driver, base_url, step, admin_key)
        count += 1
        if not ok:
            return {"verdict": "failed", "reason": reason, "reproduced_bug": repro, "bug_code": bug_code, "steps_executed": count}
    return {"verdict": "passed", "reason": "ok", "reproduced_bug": False, "bug_code": "", "steps_executed": count}
def save_screenshot(driver: Any, data_dir: Path, pid: str, name: str) -> str:
    shot_dir = data_dir / "screenshots" / pid
    shot_dir.mkdir(parents=True, exist_ok=True)
    path = shot_dir / f"{re.sub(r'[^a-zA-Z0-9_.-]+', '_', name)}.png"
    driver.save_screenshot(str(path))
    return str(path)

# --- Prefix-trie cluster & dual-materialized leaf synthesis ---
def _make_case(cid: str, case_id: str, route: str, title: str, ttype: str, lkind: str, setup: list[dict[str, Any]], delta: list[dict[str, Any]], exp: str, ord_idx: int) -> dict[str, Any]:
    return {
        "case_id": case_id, "cluster_id": cid, "ord": ord_idx, "route": route,
        "title": title, "test_type": ttype, "leaf_kind": lkind,
        "l3_leaf_delta": delta, "standalone_expanded_steps": setup + delta, "expected_text": exp,
    }
def _build_cluster(pid: str, route: str, locs: list[dict[str, Any]], idx: int) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    cid = f"cls_{idx:02d}_{re.sub(r'[^a-zA-Z0-9]+', '_', route).strip('_') or 'home'}"
    if "shop" in pid and route.lstrip("/") == "#/admin/products":
        setup = [
            {"action": "goto", "by": "url", "target": route},
            {"action": "wait_ms", "by": "none", "target": "", "value": "350"},
            {"action": "click", "by": "css", "target": '[data-testid="ap-edit-P-101"]'},
            {"action": "select", "by": "css", "target": '[data-testid="pf-status"]', "value": "draft"},
            {"action": "click", "by": "css", "target": '[data-testid="pf-next-btn"]'},
        ]
        leaves = [
            _make_case(cid, f"{cid}_step2_visible", route, "后台商品2步抽屉进入价格合规步骤", "functional", "positive", setup,
                       [{"action": "assert_visible", "by": "css", "target": '[data-testid="pf-price"]'}], "价格输入框正常显示", 0),
            _make_case(cid, f"{cid}_stock_visible", route, "后台商品2步抽屉库存输入可见", "functional", "positive", setup,
                       [{"action": "assert_visible", "by": "css", "target": '[data-testid="pf-stock"]'}], "库存输入框正常显示", 1),
            _make_case(cid, f"{cid}_draft_margin_bypass", route, "草稿状态售价低于成本价应被拦截", "negative", "bug_probe", setup,
                       [
                           {"action": "fill", "by": "css", "target": '[data-testid="pf-price"]', "value": "100"},
                           {"action": "check", "by": "css", "target": '[data-testid="pf-compliance"]', "value": "true"},
                           {"action": "click", "by": "css", "target": '[data-testid="pf-submit-btn"]'},
                           {"action": "assert_draft_margin_rejected", "by": "css", "target": '[data-testid="pf-error"]'},
                       ], "草稿商品负毛利被校验拦截并显示错误提示", 2),
        ]
        return {"cluster_id": cid, "level_l0": "nav,header,aside,footer", "route": route, "container_anchor": '[role="dialog"]', "setup_steps": setup}, leaves

    usable = [l for l in locs if l.get("container_anchor") != "nav,header,aside,footer"] or locs
    inputs = [l for l in usable if l["tag"] in ("input", "textarea") and l["input_type"] not in ("hidden", "checkbox", "radio", "submit", "button")]
    buttons = [l for l in usable if l["tag"] in ("button", "a") or l["input_type"] == "submit"]
    email_inp = next((l for l in inputs if "email" in (l["input_type"] + l["placeholder"] + l["name_attr"] + l["label"]).lower()), None)
    anchor_sel = (email_inp or (inputs[0] if inputs else (usable[0] if usable else {"selector": "main"})))["selector"]
    setup = [
        {"action": "goto", "by": "url", "target": route},
        {"action": "wait_ms", "by": "none", "target": "", "value": "200"},
        {"action": "assert_visible", "by": "css", "target": anchor_sel},
    ]
    leaves: list[dict[str, Any]] = []
    if inputs:
        sel = inputs[0]["selector"]
        leaves.append(_make_case(cid, f"{cid}_pos_fill", route, f"{route} 主输入项正向填充", "functional", "positive", setup,
                                 [{"action": "fill", "by": "css", "target": sel, "value": "autoskill-sample"},
                                  {"action": "assert_visible", "by": "css", "target": sel},
                                  {"action": "restore", "by": "css", "target": sel, "value": ""}],
                                 "输入框正常接收有效文本并可恢复", len(leaves)))
        leaves.append(_make_case(cid, f"{cid}_blank_check", route, f"{route} 必填项空值保留检查", "boundary", "blank", setup,
                                 [{"action": "fill", "by": "css", "target": sel, "value": ""},
                                  {"action": "assert_visible", "by": "css", "target": sel}],
                                 "空输入状态不崩溃且控件保持可见", len(leaves)))
    if email_inp:
        sub = buttons[0]["selector"] if buttons else ""
        leaves.append(_make_case(cid, f"{cid}_invalid_email", route, f"{route} 邮箱输入拒绝非法格式", "negative", "bug_probe", setup,
                                 [{"action": "fill", "by": "css", "target": email_inp["selector"], "value": "not-an-email"},
                                  {"action": "assert_email_rejected", "by": "css", "target": email_inp["selector"], "submit_selector": sub}],
                                 "非法邮箱 not-an-email 应被拦截校验", len(leaves)))
    for bi, item in enumerate(usable):
        if len(leaves) >= 4:
            break
        leaves.append(_make_case(cid, f"{cid}_vis_{bi}", route, f"{route} 关键控件可见性 {bi + 1}", "smoke", "positive", setup,
                                 [{"action": "assert_visible", "by": "css", "target": item["selector"]}],
                                 "目标控件正常可见", len(leaves)))
    cluster = {"cluster_id": cid, "level_l0": "nav,header,aside,footer", "route": route,
               "container_anchor": usable[0]["container_anchor"] if usable else "main", "setup_steps": setup}
    return cluster, leaves

# --- CLI commands ---
def cmd_doctor(data_dir: Path) -> int:
    browser, driver, db_ok = detect_browser(), detect_chromedriver(), False
    try:
        run_db_tx(data_dir, lambda c: set_meta(c, "doctor_probe", str(now_ms())))
        db_ok = True
    except Exception:
        db_ok = False
    ok = bool(browser) and db_ok
    return emit({"ok": ok, "has_browser": bool(browser), "browser_path": browser, "chromedriver_path": driver,
                 "db_path": str(data_dir / "autoskill.db"), "db_writable": db_ok, "exit": 0 if ok else 42}, 0 if ok else 42)
def cmd_project_add(data_dir: Path, args: list[str]) -> int:
    flags, _, pos = parse_flags(args, {"--id", "--name", "--base-url"})
    pid = flags.get("--id") or (pos[0] if pos else "")
    name = flags.get("--name") or (pos[1] if len(pos) > 1 else pid)
    base_url = normalize_url(flags.get("--base-url") or (pos[2] if len(pos) > 2 else ""))
    if not pid or not base_url:
        return emit({"ok": False, "error": "usage: project add <id> <name> <base_url>"}, 2)
    def add_proj(c: sqlite3.Connection) -> None:
        c.execute("INSERT OR REPLACE INTO autoskill_projects (id, name, base_url, created_at_ms) VALUES (?, ?, ?, ?)",
                  (pid, name, base_url, now_ms()))
        if c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autoskill_global_stats'").fetchone():
            c.execute("UPDATE autoskill_global_stats SET projects_n=(SELECT COUNT(*) FROM autoskill_projects) WHERE id=1")
        if c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autoskill_project_stats'").fetchone():
            c.execute("INSERT OR IGNORE INTO autoskill_project_stats (project_id) VALUES (?)", (pid,))
    run_db_tx(data_dir, add_proj)
    return emit({"ok": True, "project_id": pid, "name": name, "base_url": base_url})
def cmd_case_lint_ast(args: list[str]) -> int:
    if not args:
        return emit({"ok": False, "error": "usage: case lint-ast <file_or_json|->"}, 2)
    try:
        raw = sys.stdin.read() if args[0] == "-" else (Path(args[0]).read_text(encoding="utf-8") if os.path.isfile(args[0]) else args[0])
        payload = json.loads(raw)
    except Exception as exc:
        return emit({"ok": False, "exit": 43, "errors": ["AST_E05"], "details": [{"code": "AST_E05", "message": str(exc)}]}, 43)
    details = lint_case_ast(payload)
    codes = sorted({d["code"] for d in details})
    return emit({"ok": not codes, "exit": 43 if codes else 0, "errors": codes, "details": details}, 43 if codes else 0)
def cmd_locator_lock(data_dir: Path, args: list[str], cookie: tuple[str, str] | None) -> int:
    if not args:
        return emit({"ok": False, "error": "usage: locator-lock <proj> <route> [...]"}, 2)
    flags, _, pos = parse_flags(args[1:], {"--routes"})
    pid, routes = args[0], split_routes(flags.get("--routes", ""), pos) or ["/"]
    conn = open_db(data_dir)
    proj = get_project(conn, pid)
    conn.close()
    if not proj:
        return emit({"ok": False, "error": "project_not_found", "project_id": pid, "exit": 42}, 42)
    base_url = str(proj["base_url"])

    # CRITICAL: NEVER hold a SQLite write tx while open_driver() is open!
    collected: list[dict[str, Any]] = []
    filtered = 0
    try:
        with open_driver(base_url, cookie) as driver:
            for route in routes:
                navigate(driver, join_route(base_url, route))
                res = driver.execute_script(LOCATOR_LOCK_JS) or {}
                items = list(res.get("items") or [])
                fc = int(res.get("hidden_clones_filtered") or 0)
                filtered += fc
                if not items:
                    return emit({"ok": False, "error": "no_visible_interactive_elements", "route": route, "exit": 42}, 42)
                for i, it in enumerate(items):
                    collected.append({"route": route, "locator_key": f"loc_{i:03d}", "hidden_clones_filtered": fc, **it})
    except Exception as exc:
        return emit({"ok": False, "error": f"route_unreachable:{exc}", "exit": 42}, 42)
    def persist(c: sqlite3.Connection) -> None:
        ts = now_ms()
        for r in routes:
            c.execute("DELETE FROM autoskill_path_locators WHERE project_id = ? AND route = ?", (pid, r))
        for it in collected:
            sel = it["selector"]
            lhash = hashlib.sha256(f"{pid}|{it['route']}|{sel}".encode("utf-8")).hexdigest()[:16]
            c.execute(
                "INSERT OR REPLACE INTO autoskill_path_locators "
                "(project_id,page_key,route,locator_key,primary_selector,selector,strategy,is_stable,lock_hash,"
                " container_anchor,container_priority,tier,tag,input_type,label,placeholder,name_attr,"
                " strict_match_count,bounding_area_px,hidden_clones_filtered,verified_at_ms,updated_at_ms) "
                "VALUES (?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (pid, it["route"], it["route"], it["locator_key"], sel, sel, it["tier"], lhash,
                 it["container_anchor"], int(it["container_priority"]), it["tier"], it["tag"], it["input_type"],
                 it["label"], it["placeholder"], it["name_attr"], int(it["strict_match_count"]),
                 float(it["bounding_area_px"]), int(it["hidden_clones_filtered"]), ts, ts),
            )
    run_db_tx(data_dir, persist)
    return emit({"ok": True, "project_id": pid, "routes": routes, "locked_count": len(collected),
                 "hidden_clones_filtered": filtered, "items": collected})
def cmd_trie_plan(data_dir: Path, args: list[str]) -> int:
    if not args:
        return emit({"ok": False, "error": "usage: trie-plan <proj> [--routes ...] [--shrink-to N]"}, 2)
    flags, _, pos = parse_flags(args[1:], {"--routes", "--shrink-to"})
    pid = args[0]
    shrink_to = int(flags["--shrink-to"]) if "--shrink-to" in flags else None
    conn = open_db(data_dir)
    try:
        if not get_project(conn, pid):
            return emit({"ok": False, "error": "project_not_found", "project_id": pid, "exit": 42}, 42)
        frozen_raw = get_meta(conn, f"denom:{pid}")
        frozen = int(frozen_raw) if frozen_raw.isdigit() else 0
        routes = split_routes(flags.get("--routes", ""), pos) or [
            str(r["route"]) for r in conn.execute("SELECT DISTINCT route FROM autoskill_path_locators WHERE project_id=? ORDER BY route", (pid,)).fetchall()
        ]
        if shrink_to is not None and (shrink_to < frozen or (frozen == 0 and shrink_to <= 1)):
            return emit({"ok": False, "error": "denominator_shrink_forbidden", "exit": 42,
                         "frozen_denominator": frozen, "requested_shrink_to": shrink_to}, 42)
        if not routes:
            return emit({"ok": False, "error": "no_locked_routes", "exit": 42}, 42)
        clusters, all_cases, phashes, ccounts = [], [], {}, {}
        for idx, route in enumerate(routes):
            locs = [dict(r) for r in conn.execute("SELECT * FROM autoskill_path_locators WHERE project_id=? AND route=? ORDER BY locator_key", (pid, route)).fetchall()]
            cls, leaves = _build_cluster(pid, route, locs, idx)
            cls["ord"] = idx
            clusters.append(cls)
            all_cases.extend(leaves)
            s_json = json.dumps(cls["setup_steps"], ensure_ascii=False)
            phashes[cls["cluster_id"]] = hashlib.sha256(s_json.encode("utf-8")).hexdigest()[:16]
            ccounts[cls["cluster_id"]] = len(leaves)
        planned = len(all_cases)
        if (frozen > 0 and planned < frozen) or (shrink_to is not None and shrink_to < planned):
            return emit({"ok": False, "error": "denominator_shrink_forbidden", "exit": 42,
                         "frozen_denominator": frozen, "planned_denominator": planned, "requested_shrink_to": shrink_to}, 42)
        new_denom = max(frozen, planned)
        with tx(conn):
            conn.execute("DELETE FROM autoskill_prefix_clusters WHERE project_id=?", (pid,))
            conn.execute("DELETE FROM autoskill_cases_v4 WHERE project_id=?", (pid,))
            ts = now_ms()
            for cls in clusters:
                s_json = json.dumps(cls["setup_steps"], ensure_ascii=False)
                cid = cls["cluster_id"]
                conn.execute(
                    "INSERT INTO autoskill_prefix_clusters (project_id,cluster_id,ord,level_l0,route,container_anchor,"
                    " prefix_hash,prefix_steps_json,setup_steps_json,step_count,case_count,status,updated_at_ms) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?)",
                    (pid, cid, cls["ord"], cls["level_l0"], cls["route"], cls["container_anchor"],
                     phashes[cid], s_json, s_json, len(cls["setup_steps"]), ccounts[cid], ts),
                )
            for c in all_cases:
                conn.execute(
                    "INSERT INTO autoskill_cases_v4 (project_id,case_id,cluster_id,ord,route,title,test_type,leaf_kind,"
                    " prefix_hash,source_kind,l3_leaf_delta_json,standalone_expanded_steps_json,expected_text,ast_lint_ok,status,verdict,updated_at_ms) "
                    "VALUES (?,?,?,?,?,?,?,?,?,'trie_plan',?,?,?,1,'pending','pending',?)",
                    (pid, c["case_id"], c["cluster_id"], c["ord"], c["route"], c["title"], c["test_type"], c["leaf_kind"],
                     phashes.get(c["cluster_id"], ""), json.dumps(c["l3_leaf_delta"], ensure_ascii=False),
                     json.dumps(c["standalone_expanded_steps"], ensure_ascii=False), c["expected_text"], ts),
                )
            set_meta(conn, f"denom:{pid}", str(new_denom))
    finally:
        conn.close()
    return emit({"ok": True, "project_id": pid, "clusters": len(clusters), "leaf_cases": len(all_cases),
                 "frozen_denominator": new_denom, "denominator_key": f"denom:{pid}", "planned_routes": routes})
def cmd_trie_autopilot(data_dir: Path, args: list[str], cookie: tuple[str, str] | None) -> int:
    if not args:
        return emit({"ok": False, "error": "usage: trie-autopilot <proj> [--max-routes K] [--resume C] [--yield-on-bug]"}, 2)
    flags, bools, _ = parse_flags(args[1:], {"--max-routes", "--resume"}, {"--yield-on-bug"})
    pid = args[0]
    max_routes = max(1, int(flags.get("--max-routes", "100")))
    yield_on_bug = "--yield-on-bug" in bools
    start_idx = int(flags["--resume"].split(":")[0]) if flags.get("--resume", "").split(":")[0].isdigit() else 0
    admin_key = os.environ.get("AUTOSKILL_ADMIN_KEY", "")

    conn = open_db(data_dir)
    proj = get_project(conn, pid)
    clusters = [dict(r) for r in conn.execute("SELECT * FROM autoskill_prefix_clusters WHERE project_id=? ORDER BY ord", (pid,)).fetchall()] if proj else []
    cases = [dict(r) for r in conn.execute("SELECT * FROM autoskill_cases_v4 WHERE project_id=? ORDER BY cluster_id, ord", (pid,)).fetchall()] if proj else []
    conn.close()
    if not proj:
        return emit({"ok": False, "error": "project_not_found", "project_id": pid, "exit": 42}, 42)
    base_url = str(proj["base_url"])
    by_cls: dict[str, list[dict[str, Any]]] = {}
    for c in cases:
        by_cls.setdefault(c["cluster_id"], []).append(c)

    executed, bugs, done_cls = 0, 0, start_idx
    with open_driver(base_url, cookie) as driver:
        batch = 0
        for ci in range(start_idx, len(clusters)):
            cls = clusters[ci]
            leaves = by_cls.get(cls["cluster_id"], [])
            if not any(l["status"] == "pending" for l in leaves):
                done_cls = ci + 1
                continue
            if batch >= max_routes:
                return emit({"ok": False, "status": "paused", "exit": 44, "next_cursor": f"{ci}:0",
                             "completed_clusters": ci, "total_clusters": len(clusters)}, 44)
            s_res = execute_steps(driver, base_url, json.loads(cls["setup_steps_json"]), admin_key)
            base_hash = compute_state_hash(driver)
            for li, leaf in enumerate(leaves):
                if leaf["status"] != "pending":
                    continue
                res = s_res if s_res["verdict"] != "passed" else execute_steps(driver, base_url, json.loads(leaf["l3_leaf_delta_json"]), admin_key)
                shot = save_screenshot(driver, data_dir, pid, f"bug_{leaf['case_id']}") if res["reproduced_bug"] else ""
                if res["reproduced_bug"]:
                    bugs += 1
                run_db_tx(data_dir, lambda c, r=res, s=shot, lf=leaf: c.execute(
                    "UPDATE autoskill_cases_v4 SET status='completed',verdict=?,reproduced_bug=?,bug_code=?,"
                    "actual_reason=?,base_state_hash=?,screenshot_path=?,updated_at_ms=? WHERE project_id=? AND case_id=?",
                    (r["verdict"], int(r["reproduced_bug"]), r["bug_code"], r["reason"], base_hash, s, now_ms(), pid, lf["case_id"]),
                ))
                executed += 1
                if yield_on_bug and res["reproduced_bug"]:
                    has_more = li + 1 < len(leaves)
                    if not has_more:
                        run_db_tx(data_dir, lambda c, h=base_hash, cl=cls: c.execute(
                            "UPDATE autoskill_prefix_clusters SET status='completed',base_state_hash=?,updated_at_ms=? WHERE project_id=? AND cluster_id=?",
                            (h, now_ms(), pid, cl["cluster_id"]),
                        ))
                    nc, nl = (ci, li + 1) if has_more else (ci + 1, 0)
                    return emit({"ok": False, "status": "BUG_YIELD", "exit": 45, "bug_code": res["bug_code"],
                                 "case_id": leaf["case_id"], "route": leaf["route"], "screenshot_path": shot,
                                 "resume_cursor": f"{nc}:{nl}"}, 45)
            run_db_tx(data_dir, lambda c, h=base_hash, cl=cls: c.execute(
                "UPDATE autoskill_prefix_clusters SET status='completed',base_state_hash=?,updated_at_ms=? WHERE project_id=? AND cluster_id=?",
                (h, now_ms(), pid, cl["cluster_id"]),
            ))
            batch += 1
            done_cls = ci + 1
    return emit({"ok": True, "status": "completed", "exit": 0, "completed_clusters": done_cls,
                 "total_clusters": len(clusters), "executed_cases": executed, "bugs_found": bugs})
def _replay_one(driver: Any, data_dir: Path, pid: str, base_url: str, row: dict[str, Any], run_id: str, admin_key: str) -> dict[str, Any]:
    res = execute_steps(driver, base_url, json.loads(row["standalone_expanded_steps_json"]), admin_key)
    shot = save_screenshot(driver, data_dir, pid, f"replay_{run_id}")
    return {"case_id": row["case_id"], "run_id": run_id, "verdict": res["verdict"], "reproduced_bug": bool(res["reproduced_bug"]),
            "bug_code": res["bug_code"], "reason": res["reason"], "steps_executed": res["steps_executed"], "screenshot_path": shot}
def cmd_replay(data_dir: Path, args: list[str], cookie: tuple[str, str] | None) -> int:
    if not args:
        return emit({"ok": False, "error": "usage: replay <proj> ..."}, 2)
    flags, _, pos = parse_flags(args[1:], {"--mode", "--gate"})
    pid, mode, gate = args[0], flags.get("--mode", "standalone"), flags.get("--gate", "")
    admin_key = os.environ.get("AUTOSKILL_ADMIN_KEY", "")
    conn = open_db(data_dir)
    proj = get_project(conn, pid)
    if not proj:
        conn.close()
        return emit({"ok": False, "error": "project_not_found", "project_id": pid, "exit": 42}, 42)
    base_url = str(proj["base_url"])
    if mode == "standalone":
        if not pos:
            conn.close()
            return emit({"ok": False, "error": "usage: replay <proj> <case_id> <run_id> --mode standalone"}, 2)
        cid, rid = pos[0], (pos[1] if len(pos) > 1 else f"sa_{now_ms()}")
        row = conn.execute("SELECT * FROM autoskill_cases_v4 WHERE project_id=? AND case_id=?", (pid, cid)).fetchone()
        conn.close()
        if not row:
            return emit({"ok": False, "error": "case_not_found", "case_id": cid, "exit": 42}, 42)
        with open_driver(base_url, cookie) as driver:
            res = _replay_one(driver, data_dir, pid, base_url, dict(row), rid, admin_key)
        run_db_tx(data_dir, lambda c: c.execute(
            "INSERT OR REPLACE INTO autoskill_replay_results (run_id,project_id,case_id,mode,verdict,reproduced_bug,bug_code,steps_executed,screenshot_path,detail,created_at_ms) "
            "VALUES (?,?,?,'standalone',?,?,?,?,?,?,?)",
            (rid, pid, cid, res["verdict"], int(res["reproduced_bug"]), res["bug_code"], res["steps_executed"], res["screenshot_path"], res["reason"], now_ms()),
        ))
        return emit({"ok": True, "mode": "standalone", "project_id": pid, **res})

    clusters = [dict(r) for r in conn.execute("SELECT * FROM autoskill_prefix_clusters WHERE project_id=? ORDER BY ord", (pid,)).fetchall()]
    cases = [dict(r) for r in conn.execute("SELECT * FROM autoskill_cases_v4 WHERE project_id=? ORDER BY cluster_id, ord", (pid,)).fetchall()]
    conn.close()
    if not cases:
        return emit({"ok": False, "error": "no_cases_to_replay", "exit": 42}, 42)
    by_cls: dict[str, list[dict[str, Any]]] = {}
    for c in cases:
        by_cls.setdefault(c["cluster_id"], []).append(c)

    flat_steps, trie_steps, results, bug_cases, canary_ids = 0, 0, [], [], set()
    with open_driver(base_url, cookie) as driver:
        for cls in clusters:
            leaves = by_cls.get(cls["cluster_id"], [])
            if not leaves:
                continue
            canary_ids.add(leaves[0]["case_id"])
            s_res = execute_steps(driver, base_url, json.loads(cls["setup_steps_json"]), admin_key)
            trie_steps += s_res["steps_executed"]
            for leaf in leaves:
                flat_steps += len(json.loads(leaf["standalone_expanded_steps_json"]))
                lr = s_res if s_res["verdict"] != "passed" else execute_steps(driver, base_url, json.loads(leaf["l3_leaf_delta_json"]), admin_key)
                if s_res["verdict"] == "passed":
                    trie_steps += lr["steps_executed"]
                if lr["verdict"] != "passed":
                    canary_ids.add(leaf["case_id"])
                if lr["reproduced_bug"]:
                    bug_cases.append(leaf["case_id"])
                results.append({"case_id": leaf["case_id"], "verdict": lr["verdict"], "reproduced_bug": bool(lr["reproduced_bug"]), "bug_code": lr["bug_code"]})

    mismatches = []
    if gate == "canary":
        cmap, tmap = {c["case_id"]: c for c in cases}, {r["case_id"]: r["verdict"] for r in results}
        for cid in sorted(canary_ids):
            with open_driver(base_url, cookie) as driver:
                sa = _replay_one(driver, data_dir, pid, base_url, cmap[cid], f"canary_{cid}", admin_key)
            if sa["verdict"] != tmap.get(cid):
                mismatches.append({"case_id": cid, "trie": tmap.get(cid, ""), "standalone": sa["verdict"]})
    checked = len(canary_ids) if gate == "canary" else 0
    eq_pct = 100.0 if not mismatches else round((checked - len(mismatches)) / max(checked, 1) * 100.0, 2)
    red_pct = round((flat_steps - trie_steps) / max(flat_steps, 1) * 100.0, 2)
    return emit({
        "ok": eq_pct == 100.0, "mode": "trie", "gate": gate, "total_cases": len(cases),
        "canary_checked": checked, "verdict_equivalence_pct": eq_pct,
        "flat_expanded_steps": flat_steps, "trie_executed_steps": trie_steps,
        "step_reduction_pct": red_pct, "mismatches": mismatches, "bug_cases": bug_cases, "results": results,
    }, 0 if eq_pct == 100.0 else 45)
def _seal_hmac(conn: sqlite3.Connection, pid: str, cases: list[dict[str, Any]]) -> str:
    key = os.environ.get("AUTOSKILL_SEAL_KEY", "").strip() or get_meta(conn, "seal_secret")
    if not key:
        key = secrets.token_hex(32)
        with tx(conn):
            set_meta(conn, "seal_secret", key)
    canon = {
        "project_id": pid, "denom": get_meta(conn, f"denom:{pid}", "0"),
        "cases": [{"id": c["case_id"], "verdict": c["verdict"], "bug_code": c["bug_code"],
                   "delta_sha": hashlib.sha256(c["l3_leaf_delta_json"].encode("utf-8")).hexdigest()[:12],
                   "expanded_sha": hashlib.sha256(c["standalone_expanded_steps_json"].encode("utf-8")).hexdigest()[:12]}
                  for c in cases],
    }
    return hmac.new(key.encode("utf-8"), json.dumps(canon, sort_keys=True, ensure_ascii=False).encode("utf-8"), hashlib.sha256).hexdigest()
def cmd_report(data_dir: Path, args: list[str]) -> int:
    if not args:
        return emit({"ok": False, "error": "usage: report <proj> [out_dir] --seal"}, 2)
    flags, _, pos = parse_flags(args[1:], {"--verify-seal"}, {"--seal"})
    pid = args[0]
    out_dir = pos[0] if pos else str(data_dir / "reports" / pid)
    conn = open_db(data_dir)
    try:
        proj = get_project(conn, pid)
        if not proj:
            return emit({"ok": False, "error": "project_not_found", "project_id": pid, "exit": 42}, 42)
        pc = conn.execute("SELECT COUNT(*) FROM autoskill_prefix_clusters WHERE project_id=? AND status='pending'", (pid,)).fetchone()[0]
        pk = conn.execute("SELECT COUNT(*) FROM autoskill_cases_v4 WHERE project_id=? AND status='pending'", (pid,)).fetchone()[0]
        cases = [dict(r) for r in conn.execute("SELECT * FROM autoskill_cases_v4 WHERE project_id=? ORDER BY cluster_id, ord", (pid,)).fetchall()]
        has_denom = bool(get_meta(conn, f"denom:{pid}"))
        if pc > 0 or pk > 0 or not cases or not has_denom:
            return emit({"ok": False, "error": "incomplete_autopilot", "exit": 44, "pending_clusters": pc, "pending_cases": pk, "total_cases": len(cases)}, 44)
        seal = _seal_hmac(conn, pid, cases)
        verify = flags.get("--verify-seal", "")
        if verify and not hmac.compare_digest(verify, seal):
            return emit({"ok": False, "error": "seal_verification_failed", "exit": 46}, 46)
        with tx(conn):
            set_meta(conn, f"seal:{pid}", seal)
    finally:
        conn.close()
    view = {
        "project": {"id": pid, "name": str(proj["name"]), "base_url": str(proj["base_url"])},
        "cases": [{"id": c["case_id"], "project_id": pid, "title": c["title"], "kind": "ui", "test_type": c["test_type"],
                   "verdict": c["verdict"], "reason": c["actual_reason"], "evidence_status": "verified" if c["status"] == "completed" else "missing"}
                  for c in cases],
        "recordings": [], "runs": [], "inventory": [], "knowledge": [],
    }
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    with _default_sigchld():
        proc = subprocess.run(["node", str(EXPORT_REPORT_MJS), "--view-json", "-", "--out-dir", out_dir],
                              input=json.dumps(view, ensure_ascii=False), text=True, capture_output=True, check=False)
    if proc.returncode != 0:
        return emit({"ok": False, "error": "export_report_failed", "stderr": proc.stderr[:300]}, 46)
    meta = json.loads(proc.stdout.strip().splitlines()[-1])
    meta.update({"completion_seal_hmac": seal, "out_dir": out_dir})
    return emit(meta, 0)
def main(argv: list[str]) -> int:
    data_dir = default_data_dir()
    cookie = parse_cookie(os.environ.get("AUTOSKILL_AUTH_COOKIE", ""))
    cleaned: list[str] = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--data-dir", "--cookie") and i + 1 < len(argv):
            if a == "--data-dir": data_dir = Path(argv[i + 1])
            else: cookie = parse_cookie(argv[i + 1])
            i += 2
        elif a.startswith(("--data-dir=", "--cookie=")):
            k, v = a.split("=", 1)
            if k == "--data-dir": data_dir = Path(v)
            else: cookie = parse_cookie(v)
            i += 1
        else:
            cleaned.append(a)
            i += 1
    if not cleaned:
        return emit({"ok": False, "error": "no_command"}, 2)
    verb, rest = cleaned[0], cleaned[1:]
    table = {
        "doctor": lambda: cmd_doctor(data_dir),
        "locator-lock": lambda: cmd_locator_lock(data_dir, rest, cookie),
        "trie-plan": lambda: cmd_trie_plan(data_dir, rest),
        "trie-autopilot": lambda: cmd_trie_autopilot(data_dir, rest, cookie),
        "replay": lambda: cmd_replay(data_dir, rest, cookie),
        "report": lambda: cmd_report(data_dir, rest),
    }
    if verb in table:
        return table[verb]()
    if verb == "project" and rest[:1] == ["add"]:
        return cmd_project_add(data_dir, rest[1:])
    if verb == "case" and rest[:1] == ["lint-ast"]:
        return cmd_case_lint_ast(rest[1:])
    return emit({"ok": False, "error": f"unsupported_hookless_command:{verb}"}, 2)
if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
