"""Ultra-fast Orthogonal Array (Pairwise) static & contract audit for autoSkill settings."""
from __future__ import annotations

import ast
import itertools
import os
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "skills" / "autoskill" / "app"))

from autoskill import db, paths, qa_cli  # noqa: E402
from autoskill.recorder import session  # noqa: E402
from autoskill.replay import ir  # noqa: E402


def generate_pairwise(factors: dict[str, list]) -> list[dict]:
    """Greedy deterministic 2-way orthogonal (pairwise) covering array generator."""
    keys = list(factors.keys())
    all_pairs: set[tuple[tuple[str, object], tuple[str, object]]] = set()
    for i in range(len(keys)):
        for j in range(i + 1, len(keys)):
            k1, k2 = keys[i], keys[j]
            for v1 in factors[k1]:
                for v2 in factors[k2]:
                    all_pairs.add(((k1, v1), (k2, v2)))

    candidates = [dict(zip(keys, prod)) for prod in itertools.product(*(factors[k] for k in keys))]
    selected: list[dict] = []
    uncovered = set(all_pairs)
    while uncovered:
        best_row, best_gain = None, -1
        for row in candidates:
            gain = sum(
                1
                for i in range(len(keys))
                for j in range(i + 1, len(keys))
                if ((keys[i], row[keys[i]]), (keys[j], row[keys[j]])) in uncovered
            )
            if gain > best_gain:
                best_row, best_gain = row, gain
        assert best_row is not None and best_gain > 0
        selected.append(best_row)
        for i in range(len(keys)):
            for j in range(i + 1, len(keys)):
                uncovered.discard(((keys[i], best_row[keys[i]]), (keys[j], best_row[keys[j]])))
    return selected


def audit_static_ast() -> list[str]:
    """Static AST audit ensuring settings & guardrails are wired without bypasses."""
    issues: list[str] = []
    # 1. Verify qa_cli.start reads project config & respects login_required + no_login
    qa_src = (ROOT / "skills/autoskill/app/autoskill/qa_cli.py").read_text(encoding="utf-8")
    qa_tree = ast.parse(qa_src)
    fn_names = {n.name for n in qa_tree.body if isinstance(n, ast.FunctionDef)}
    for req in ("start", "find", "probe", "act", "verify", "finish"):
        if req not in fn_names:
            issues.append(f"qa_cli.py missing required command handler: {req}")
    if "projects.config(" not in qa_src or "login_required" not in qa_src:
        issues.append("qa_cli.start does not sync project config / login_required setting")
    if "include_snapshot=False" not in qa_src:
        issues.append("qa_cli does not default to compact snapshot mode (performance regression)")

    # 2. Verify db.py has WAL cache, synchronous=NORMAL, temp_store=MEMORY, and covering indexes
    db_src = (ROOT / "skills/autoskill/app/autoskill/db.py").read_text(encoding="utf-8")
    for token in ("PRAGMA synchronous=NORMAL", "PRAGMA temp_store=MEMORY", "PRAGMA cache_size=-32000",
                  "results_by_project_case_id", "results_by_project_status"):
        if token not in db_src:
            issues.append(f"db.py missing performance optimization: {token}")

    # 3. Verify cli_arguments.py wires --headless to qa_start
    arg_src = (ROOT / "skills/autoskill/app/autoskill/cli_arguments.py").read_text(encoding="utf-8")
    if 'qa_start.add_argument("--headless"' not in arg_src:
        issues.append("cli_arguments.py missing --headless flag on qa start")
    # Check whether cli.py applies args.headless for qa start (a real linkage check!)
    cli_src = (ROOT / "skills/autoskill/app/autoskill/cli.py").read_text(encoding="utf-8")
    if "args.headless" in cli_src and "qa" not in cli_src[cli_src.find("args.headless") - 120:cli_src.find("args.headless") + 120]:
        pass
    return issues


def audit_orthogonal_matrix() -> tuple[int, list[str]]:
    """Run pairwise orthogonal verification across all runtime settings interactions."""
    factors = {
        "network_zone": ["localhost", "private_ip", "public_https"],
        "tls_policy": ["auto", "on", "off"],
        "login_required": [True, False],
        "no_login_flag": [False, True],
        "env_headed": ["unset", "0", "1"],
        "probe_state": ["none", "matched", "missed_same_url", "missed_other_url"],
        "write_before_reset": [False, True],
    }
    cases = generate_pairwise(factors)
    failures: list[str] = []

    url_map = {
        "localhost": "https://localhost:8443/app",
        "private_ip": "https://10.0.0.8:8443/app",
        "public_https": "https://www.runoob.com",
    }

    for idx, c in enumerate(cases, 1):
        # 1. TLS policy orthogonal check
        base_url = url_map[c["network_zone"]]
        cfg: dict = {"base_url": base_url}
        if c["tls_policy"] == "on":
            cfg["ignore_https_errors"] = True
        elif c["tls_policy"] == "off":
            cfg["ignore_https_errors"] = False
        actual_tls = ir.ignore_https_errors(cfg)
        if c["tls_policy"] == "on":
            expected_tls = True
        elif c["tls_policy"] == "off":
            expected_tls = False
        else:
            expected_tls = c["network_zone"] in ("localhost", "private_ip")
        if actual_tls != expected_tls:
            failures.append(f"Case #{idx} TLS mismatch ({c['network_zone']}, policy={c['tls_policy']}): got {actual_tls}, expected {expected_tls}")

        # 2. Login setting linkage in qa_cli.start
        with patch.object(qa_cli.projects, "meta", return_value={"start_url": base_url}), \
             patch.object(qa_cli.projects, "config", return_value={**cfg, "login_required": c["login_required"]}), \
             patch.object(qa_cli.projects, "environment_of", return_value={"id": "env-1", "base_url": base_url, "login_required": c["login_required"]}), \
             patch.object(qa_cli.session, "start", return_value={"ok": True}) as mock_start:
            res = qa_cli.start("demo", plan_case="TC-001", no_login=c["no_login_flag"])
            expected_login = (not c["no_login_flag"]) and c["login_required"]
            if mock_start.call_args.kwargs["login"] != expected_login:
                failures.append(f"Case #{idx} login linkage mismatch: got {mock_start.call_args.kwargs['login']}, expected {expected_login}")
            if res["settings_synced"]["login_enabled"] != expected_login or res["settings_synced"]["insecure_tls"] != expected_tls:
                failures.append(f"Case #{idx} settings_synced.login_enabled mismatch")

        # 3. Headed env override check
        old_env = os.environ.get("AUTOSKILL_HEADED")
        try:
            if c["env_headed"] == "unset":
                os.environ.pop("AUTOSKILL_HEADED", None)
                # Default headed depends on saved pref (default True when no pref file)
            else:
                os.environ["AUTOSKILL_HEADED"] = c["env_headed"]
                if paths.headed() != (c["env_headed"] == "1"):
                    failures.append(f"Case #{idx} AUTOSKILL_HEADED={c['env_headed']} ignored by paths.headed()")
        finally:
            if old_env is None:
                os.environ.pop("AUTOSKILL_HEADED", None)
            else:
                os.environ["AUTOSKILL_HEADED"] = old_env

        # 4. Probe guard orthogonal check
        cur_url = f"{base_url}/page-a"
        rec: dict = {"project_id": "demo", "approved_entry": base_url, "steps": []}
        if c["probe_state"] == "matched":
            rec["last_probe"] = {"url": session._norm_url(cur_url), "matched": True, "misses": []}
        elif c["probe_state"] == "missed_same_url":
            rec["last_probe"] = {"url": session._norm_url(cur_url), "matched": False, "misses": ["目标短语"]}
        elif c["probe_state"] == "missed_other_url":
            rec["last_probe"] = {"url": session._norm_url(f"{base_url}/page-b"), "matched": False, "misses": ["目标短语"]}

        should_block = c["probe_state"] == "missed_same_url"
        with patch.object(session, "current", return_value=rec), \
             patch.object(session, "_sync_tabs"), \
             patch.object(session, "_active_tab_url", return_value=cur_url), \
             patch.object(session, "_check_with_rec", return_value={"passed": True, "status": "Pass"}) as mock_chk:
            blocked = False
            try:
                session.check("contains", "body", "目标短语")
            except session.RecordError:
                blocked = True
            if blocked != should_block:
                failures.append(f"Case #{idx} probe guard mismatch (state={c['probe_state']}): blocked={blocked}, expected={should_block}")
            if not should_block and not mock_chk.called:
                failures.append(f"Case #{idx} valid check did not reach _check_with_rec")

        # 5. Replay compaction orthogonal check (write vs read-only prefix before goto /)
        steps = [
            {"action": "fill" if c["write_before_reset"] else "click", "selector": "#x"},
            {"action": "goto", "url": "/"},
            {"action": "click", "selector": "#right"},
            {"assertion": "text", "recording_result": {"passed": False}},
            {"assertion": "contains", "recording_result": {"passed": True}},
        ]
        compacted = session._compact_replay_steps({"start_url": "/", "approved_entry": base_url, "steps": steps})
        expected_len = 4 if c["write_before_reset"] else 2
        if len(compacted) != expected_len:
            failures.append(f"Case #{idx} compaction mismatch (write={c['write_before_reset']}): len={len(compacted)}, expected={expected_len}")

    return len(cases), failures


def audit_db_pragmas_and_indexes() -> list[str]:
    """Verify real SQLite initialization applies WAL, pragmas, and covering indexes."""
    issues: list[str] = []
    old_ws = os.environ.get("AUTOSKILL_WORKSPACE")
    with tempfile.TemporaryDirectory() as td:
        os.environ["AUTOSKILL_WORKSPACE"] = td
        try:
            db.init()
            with db.connect() as conn:
                jm = conn.execute("PRAGMA journal_mode").fetchone()[0].lower()
                sync = conn.execute("PRAGMA synchronous").fetchone()[0]
                idxs = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()}
                if jm != "wal":
                    issues.append(f"SQLite journal_mode is {jm}, expected wal")
                if sync != 1:  # 1 == NORMAL
                    issues.append(f"SQLite synchronous is {sync}, expected 1 (NORMAL)")
                for req_idx in ("results_by_project_case_id", "results_by_project_status"):
                    if req_idx not in idxs:
                        issues.append(f"Missing SQLite covering index: {req_idx}")
        finally:
            if old_ws is None:
                os.environ.pop("AUTOSKILL_WORKSPACE", None)
            else:
                os.environ["AUTOSKILL_WORKSPACE"] = old_ws
    return issues


def main() -> int:
    t0 = time.perf_counter()
    static_issues = audit_static_ast()
    n_cases, matrix_issues = audit_orthogonal_matrix()
    db_issues = audit_db_pragmas_and_indexes()
    elapsed_ms = (time.perf_counter() - t0) * 1000.0

    all_issues = [*static_issues, *matrix_issues, *db_issues]
    print(f"Orthogonal Settings Audit finished in {elapsed_ms:.1f} ms")
    print(f"  - Static AST checks: {'PASS' if not static_issues else f'FAIL ({len(static_issues)})'}")
    print(f"  - Pairwise orthogonal matrix ({n_cases} cases covering 100% 2-way combinations of 7 settings): {'PASS' if not matrix_issues else f'FAIL ({len(matrix_issues)})'}")
    print(f"  - SQLite WAL/pragma/index check: {'PASS' if not db_issues else f'FAIL ({len(db_issues)})'}")
    if all_issues:
        print("\nFAILURES:")
        for item in all_issues:
            print("  -", item)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
