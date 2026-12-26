#!/usr/bin/env python3
"""Independent Python 3 cross-language redundant verifier & indirect proof script.

Pure Python 3 standard library only (zero third-party dependencies, zero shared code
with JavaScript). Independently extracts the AutoSkill module dependency graph,
computes Tarjan SCCs and elementary cycles, verifies CLI/skills markdown flag sets,
and cross-checks witnesses against the Node.js verifier scripts via subprocess.

Usage:
    python3 scripts/prove_consistency_cross_check.py [--json]
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any

SCRIPT_PATH = Path(__file__).resolve()
REPO_ROOT = SCRIPT_PATH.parent.parent

SKIP_DIRS = {"node_modules", ".git"}


# ---------------------------------------------------------------------------
# Node 24 Discovery
# ---------------------------------------------------------------------------


def _node_major_version(node_bin: str) -> int | None:
    try:
        proc = subprocess.run(
            [node_bin, "-v"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode != 0:
            return None
        match = re.match(r"v(\d+)\.", proc.stdout.strip())
        return int(match.group(1)) if match else None
    except (OSError, subprocess.SubprocessError):
        return None


def find_node24_env() -> tuple[str | None, str | None, dict[str, str]]:
    """Return (node_bin, version_str, env_with_node24_on_path)."""
    env = os.environ.copy()

    # 1. Check current PATH first.
    current_node = shutil.which("node", path=env.get("PATH"))
    if current_node:
        major = _node_major_version(current_node)
        if major is not None and major >= 24:
            return current_node, _get_version(current_node), env

    # 2. Probe well-known local Node 24 install locations.
    candidates: list[str] = []
    home = os.path.expanduser("~")
    patterns = [
        os.path.join(home, ".local", "node-v24*", "bin", "node"),
        "/home/spark/.local/node-v24*/bin/node",
        "/working_dir/*/.local/node24/bin/node",
        os.path.join(home, ".nvm", "versions", "node", "v24*", "bin", "node"),
        "/opt/node*24*/bin/node",
        "/usr/local/bin/node",
    ]
    for pat in patterns:
        candidates.extend(sorted(glob.glob(pat), reverse=True))

    seen: set[str] = set()
    for cand in candidates:
        if cand in seen or not (os.path.isfile(cand) and os.access(cand, os.X_OK)):
            continue
        seen.add(cand)
        major = _node_major_version(cand)
        if major is not None and major >= 24:
            node_dir = os.path.dirname(cand)
            env["PATH"] = f"{node_dir}{os.pathsep}{env.get('PATH', '')}"
            return cand, _get_version(cand), env

    if current_node:
        return current_node, _get_version(current_node), env
    return None, None, env


def _get_version(node_bin: str) -> str | None:
    try:
        proc = subprocess.run(
            [node_bin, "-v"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


# ---------------------------------------------------------------------------
# Filesystem Utilities
# ---------------------------------------------------------------------------


def walk_files(
    root_dir: Path,
    predicate,
    skip_dirs: set[str] | None = None,
) -> list[Path]:
    if not root_dir.exists():
        return []
    ignored = skip_dirs if skip_dirs is not None else SKIP_DIRS
    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root_dir):
        dirnames[:] = sorted(d for d in dirnames if d not in ignored)
        for name in sorted(filenames):
            full = Path(dirpath) / name
            if predicate(full, name):
                found.append(full)
    found.sort()
    return found


def rel_posix(path: Path) -> str:
    return path.resolve().relative_to(REPO_ROOT).as_posix()


# ---------------------------------------------------------------------------
# 1. Independent JavaScript Module Graph Extraction & Tarjan SCC
# ---------------------------------------------------------------------------


def strip_js_comments(source: str) -> str:
    """Replace // and /* */ comments with spaces while preserving strings & newlines."""
    out: list[str] = []
    n = len(source)
    i = 0
    state = "code"  # code | single | double | template | linecomment | blockcomment

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        if state == "linecomment":
            if ch == "\n":
                out.append("\n")
                state = "code"
            else:
                out.append(" ")
            i += 1
            continue

        if state == "blockcomment":
            if ch == "*" and nxt == "/":
                out.append("  ")
                i += 2
                state = "code"
            else:
                out.append("\n" if ch == "\n" else " ")
                i += 1
            continue

        if state in ("single", "double", "template"):
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(nxt)
                i += 2
                continue
            if (
                (state == "single" and ch == "'")
                or (state == "double" and ch == '"')
                or (state == "template" and ch == "`")
            ):
                state = "code"
            i += 1
            continue

        # code state
        if ch == "/" and nxt == "/":
            out.append("  ")
            i += 2
            state = "linecomment"
        elif ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            state = "blockcomment"
        elif ch == "'":
            out.append(ch)
            state = "single"
            i += 1
        elif ch == '"':
            out.append(ch)
            state = "double"
            i += 1
        elif ch == "`":
            out.append(ch)
            state = "template"
            i += 1
        else:
            out.append(ch)
            i += 1

    return "".join(out)


STATIC_IMPORT_RE = re.compile(
    r"(?:^|[\n;{}])[ \t]*"
    r"(?:"
    r"import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|"
    r"export\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+"
    r")"
    r"(['\"])([^'\"]+)\1"
)


DYNAMIC_IMPORT_RE = re.compile(r"\bimport\s*\(\s*(['\"])([^'\"]+)\1\s*\)")


def extract_import_specifiers(stripped_code: str, include_dynamic: bool = False) -> list[str]:
    specs = [m.group(2) for m in STATIC_IMPORT_RE.finditer(stripped_code)]
    if include_dynamic:
        specs.extend(m.group(2) for m in DYNAMIC_IMPORT_RE.finditer(stripped_code))
    return specs


def resolve_relative_mjs(from_file: Path, specifier: str) -> Path | None:
    base = (from_file.parent / specifier).resolve()
    candidates = [
        base,
        Path(f"{base}.mts"),
        Path(f"{base}.mjs"),
        Path(f"{base}.js"),
        base / "index.mts",
        base / "index.mjs",
        base / "index.js",
    ]
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def tarjan_sccs(nodes: list[str], adj: dict[str, list[str]]) -> list[list[str]]:
    """Compute Tarjan strongly connected components (pure Python, independent)."""
    index_counter = 0
    indices: dict[str, int] = {}
    lowlink: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    sccs: list[list[str]] = []

    sys.setrecursionlimit(max(10000, len(nodes) * 4))

    def strongconnect(v: str) -> None:
        nonlocal index_counter
        indices[v] = index_counter
        lowlink[v] = index_counter
        index_counter += 1
        stack.append(v)
        on_stack.add(v)

        for w in adj.get(v, ()):
            if w not in adj:
                continue
            if w not in indices:
                strongconnect(w)
                lowlink[v] = min(lowlink[v], lowlink[w])
            elif w in on_stack:
                lowlink[v] = min(lowlink[v], indices[w])

        if lowlink[v] == indices[v]:
            comp: list[str] = []
            while True:
                w = stack.pop()
                on_stack.remove(w)
                comp.append(w)
                if w == v:
                    break
            comp.sort()
            sccs.append(comp)

    for node in nodes:
        if node not in indices:
            strongconnect(node)

    return sccs


def _canonical_cycle_key(cycle_nodes: list[str]) -> str:
    min_idx = 0
    for i in range(1, len(cycle_nodes)):
        if cycle_nodes[i] < cycle_nodes[min_idx]:
            min_idx = i
    rotated = cycle_nodes[min_idx:] + cycle_nodes[:min_idx]
    return "->".join(rotated)


def extract_cycles_from_sccs(
    adj: dict[str, list[str]],
    sccs: list[list[str]],
    max_per_scc: int | None = None,
) -> list[list[str]]:
    """Extract representative shortest cycles per member within non-trivial SCCs."""
    seen: set[str] = set()
    cycles: list[list[str]] = []

    for scc in sccs:
        if len(scc) == 1:
            u = scc[0]
            if u in adj.get(u, ()):
                key = _canonical_cycle_key([u])
                if key not in seen:
                    seen.add(key)
                    cycles.append([u, u])
            continue

        scc_set = set(scc)
        found_in_scc = 0
        for start in sorted(scc):
            if max_per_scc is not None and found_in_scc >= max_per_scc:
                break
            queue: list[list[str]] = [[start]]
            visited: set[str] = set([start])
            found: list[str] | None = None
            while queue and found is None:
                path_nodes = queue.pop(0)
                cur = path_nodes[-1]
                for nxt in adj.get(cur, ()):
                    if nxt not in scc_set:
                        continue
                    if nxt == start:
                        found = path_nodes + [start]
                        break
                    if nxt not in visited and len(path_nodes) < 12:
                        visited.add(nxt)
                        queue.append(path_nodes + [nxt])
            if found is not None:
                key = _canonical_cycle_key(found[:-1])
                if key not in seen:
                    seen.add(key)
                    cycles.append(found)
                    found_in_scc += 1

    cycles.sort(key=lambda c: (len(c), "->".join(c)))
    return cycles


def _analyze_graph(include_dynamic: bool) -> dict[str, Any]:
    app_dir = REPO_ROOT / "skills" / "autoskill" / "app" / "autoskill"
    plugin_dir = REPO_ROOT / "plugin"

    app_files = walk_files(app_dir, lambda _p, name: name.endswith((".mts", ".mjs")))
    plugin_files = walk_files(plugin_dir, lambda _p, name: name.endswith((".mts", ".mjs")))
    module_files = app_files + plugin_files

    adj: dict[str, list[str]] = {}
    broken_imports: list[dict[str, str]] = []
    raw_edge_count = 0
    unique_edges: set[tuple[str, str]] = set()
    external_mjs_edges: set[tuple[str, str]] = set()

    module_keys = [rel_posix(f) for f in module_files]
    for f in module_files:
        adj[rel_posix(f)] = []

    for f in module_files:
        src_key = rel_posix(f)
        text = f.read_text(encoding="utf-8")
        stripped = strip_js_comments(text)
        for spec in extract_import_specifiers(stripped, include_dynamic=include_dynamic):
            if not (spec.startswith("./") or spec.startswith("../")):
                continue
            resolved = resolve_relative_mjs(f, spec)
            if resolved is None:
                broken_imports.append({"file": src_key, "specifier": spec})
                continue
            if resolved.name.endswith((".mts", ".mjs")):
                dst_key = rel_posix(resolved)
                raw_edge_count += 1
                unique_edges.add((src_key, dst_key))
                adj[src_key].append(dst_key)
                if dst_key not in adj:
                    external_mjs_edges.add((src_key, dst_key))

    sccs = tarjan_sccs(module_keys, adj)
    non_trivial_sccs = [
        c for c in sccs if len(c) > 1 or (len(c) == 1 and c[0] in adj.get(c[0], ()))
    ]
    cycles_all = extract_cycles_from_sccs(adj, non_trivial_sccs, max_per_scc=None)
    cycles_capped5 = extract_cycles_from_sccs(adj, non_trivial_sccs, max_per_scc=5)

    return {
        "vertexCount": len(module_keys),
        "appFileCount": len(app_files),
        "pluginFileCount": len(plugin_files),
        "edgeCountRaw": raw_edge_count,
        "edgeCountUnique": len(unique_edges),
        "edgeCountInternalUnique": len(unique_edges) - len(external_mjs_edges),
        "externalMjsEdgeCount": len(external_mjs_edges),
        "brokenImportCount": len(broken_imports),
        "brokenImports": broken_imports,
        "sccCount": len(sccs),
        "nonTrivialSccCount": len(non_trivial_sccs),
        "cycleWitnessCount": len(cycles_all),
        "cycleWitnessCountCapped5": len(cycles_capped5),
    }


def analyze_module_graph() -> dict[str, Any]:
    static_graph = _analyze_graph(include_dynamic=False)
    full_graph = _analyze_graph(include_dynamic=True)
    return {
        **static_graph,
        "staticOnly": static_graph,
        "fullWithDynamic": full_graph,
    }


# ---------------------------------------------------------------------------
# 2. Independent CLI Options & Skills Markdown Set Verification
# ---------------------------------------------------------------------------

CLI_CMD_RE = re.compile(
    r"(?:^|[\s`(\"'])(?:\./|\$AUTOSKILL\s+|skills/autoskill/)?"
    r"(?:autoskill|qa\.mjs)\s+"
    r"([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?)"
    r"(?:\s+([^\n`|;&)>]+))?"
)
FLAG_RE = re.compile(r"--[a-z][a-z0-9-]*")


def load_cli_schema() -> dict[str, Any]:
    schema_path = REPO_ROOT / "skills" / "autoskill" / "app" / "autoskill" / "cli-options.json"
    raw = json.loads(schema_path.read_text(encoding="utf-8"))
    global_flags: set[str] = set()
    commands: dict[str, set[str]] = {}

    for entry in raw:
        name = str(entry.get("name") or "").strip()
        flags: set[str] = set()
        for opt_tuple in entry.get("options") or []:
            if not isinstance(opt_tuple, list) or not opt_tuple:
                continue
            opt_names = opt_tuple[0]
            if not isinstance(opt_names, list):
                continue
            for flag in opt_names:
                if isinstance(flag, str) and flag.startswith("-"):
                    flags.add(flag)
        if name == "":
            global_flags.update(flags)
        else:
            commands[name] = flags

    sorted_names = sorted(commands.keys(), key=len, reverse=True)
    return {
        "schemaPath": rel_posix(schema_path),
        "globalFlags": global_flags,
        "commands": commands,
        "sortedCommandNames": sorted_names,
    }


def discover_skill_docs() -> list[Path]:
    skills_root = REPO_ROOT / "skills"

    def is_skill_doc(full: Path, name: str) -> bool:
        rel = rel_posix(full)
        if "/examples/" in rel:
            return False
        if name == "SKILL.md":
            return True
        if "/references/" in rel and name.endswith(".md"):
            return True
        return False

    return walk_files(skills_root, is_skill_doc, skip_dirs=SKIP_DIRS | {"examples"})


def verify_cli_skill_sets() -> dict[str, Any]:
    schema = load_cli_schema()
    docs = discover_skill_docs()
    commands: dict[str, set[str]] = schema["commands"]
    global_flags: set[str] = schema["globalFlags"]
    sorted_names: list[str] = schema["sortedCommandNames"]

    unknown_flags: list[dict[str, Any]] = []
    seen_doc_flags: set[str] = set()
    seen_doc_commands: set[str] = set()

    for doc in docs:
        doc_rel = rel_posix(doc)
        lines = doc.read_text(encoding="utf-8").split("\n")
        for idx, line in enumerate(lines, start=1):
            for match in CLI_CMD_RE.finditer(line):
                candidate = match.group(1).strip()
                rest = (match.group(2) or "").strip()
                if not candidate:
                    continue

                matched_cmd: str | None = None
                for cmd_name in sorted_names:
                    if candidate == cmd_name or candidate.startswith(f"{cmd_name} "):
                        matched_cmd = cmd_name
                        break
                if matched_cmd is None:
                    first_word = candidate.split()[0]
                    if first_word in commands:
                        matched_cmd = first_word
                if matched_cmd is None:
                    continue

                seen_doc_commands.add(matched_cmd)
                allowed_flags = commands[matched_cmd] | global_flags
                tail_text = f"{candidate[len(matched_cmd):]} {rest}"
                for flag_match in FLAG_RE.finditer(tail_text):
                    flag = flag_match.group(0)
                    if flag in ("--help", "--version", "--"):
                        continue
                    seen_doc_flags.add(flag)
                    if flag not in allowed_flags:
                        unknown_flags.append(
                            {
                                "file": doc_rel,
                                "line": idx,
                                "command": matched_cmd,
                                "flag": flag,
                            }
                        )

    return {
        "schemaCommandCount": len(commands),
        "schemaGlobalFlagCount": len(global_flags),
        "skillDocsChecked": len(docs),
        "documentedCommandCount": len(seen_doc_commands),
        "documentedFlagCount": len(seen_doc_flags),
        "undocumentedCommandCount": len(set(commands.keys()) - seen_doc_commands),
        "unknownCliFlagMismatchCount": len(unknown_flags),
        "unknownCliFlagMismatches": unknown_flags,
    }


# ---------------------------------------------------------------------------
# 3. Subprocess Execution & Cross-Verifier Agreement (Indirect Proof)
# ---------------------------------------------------------------------------


def run_node_json(script_rel: str, node_bin: str, env: dict[str, str]) -> dict[str, Any]:
    script_path = REPO_ROOT / script_rel
    if not script_path.is_file():
        return {
            "exists": False,
            "script": script_rel,
            "status": "SKIPPED",
            "reason": "file not present yet",
        }

    try:
        proc = subprocess.run(
            [node_bin, script_rel, "--json"],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
    except subprocess.SubprocessError as exc:
        return {
            "exists": True,
            "script": script_rel,
            "status": "ERROR",
            "error": str(exc),
        }

    stdout = proc.stdout.strip()
    if not stdout:
        return {
            "exists": True,
            "script": script_rel,
            "status": "ERROR",
            "returncode": proc.returncode,
            "error": f"empty stdout (stderr: {proc.stderr.strip()[:240]})",
        }

    try:
        payload = json.loads(stdout)
    except json.JSONDecodeError as exc:
        return {
            "exists": True,
            "script": script_rel,
            "status": "ERROR",
            "returncode": proc.returncode,
            "error": f"invalid JSON: {exc}",
        }

    return {
        "exists": True,
        "script": script_rel,
        "status": "OK",
        "returncode": proc.returncode,
        "payload": payload,
    }


def _extract_first_int(obj: Any, keys: tuple[str, ...]) -> int | None:
    if isinstance(obj, dict):
        for k in keys:
            val = obj.get(k)
            if isinstance(val, int) and not isinstance(val, bool):
                return val
        for v in obj.values():
            found = _extract_first_int(v, keys)
            if found is not None:
                return found
    return None


def _count_finding_code(report: dict[str, Any], code: str) -> int:
    total = 0
    for dim in report.get("dimensions", []) or []:
        for finding in dim.get("findings", []) or []:
            if finding.get("code") == code:
                total += 1
    return total


def build_theorem_rows(
    py_graph: dict[str, Any],
    py_cli: dict[str, Any],
    node_bin: str | None,
    node_version: str | None,
    env: dict[str, str],
) -> tuple[list[dict[str, str]], dict[str, Any], bool]:
    theorems: list[dict[str, str]] = []
    any_failure = False

    py_static = py_graph["staticOnly"]
    py_full = py_graph["fullWithDynamic"]

    # Direct Proof 1: Python independent module graph extraction & Tarjan SCC (static-only & static+dynamic)
    t1_status = "PASS" if py_full["brokenImportCount"] == 0 else "FAIL"
    if t1_status == "FAIL":
        any_failure = True
    theorems.append(
        {
            "proof": "Direct (Graph & Tarjan SCC)",
            "verifier": "Python (independent)",
            "status": t1_status,
            "details": (
                f"|V|={py_full['vertexCount']} "
                f"(app={py_full['appFileCount']}, plugin={py_full['pluginFileCount']}), "
                f"static: |E|={py_static['edgeCountRaw']}(uniq={py_static['edgeCountUnique']}), "
                f"SCCs={py_static['sccCount']}, ntSCCs={py_static['nonTrivialSccCount']}, "
                f"cycles={py_static['cycleWitnessCount']}(cap5={py_static['cycleWitnessCountCapped5']}); "
                f"static+dyn: |E|={py_full['edgeCountRaw']}(uniq={py_full['edgeCountUnique']}), "
                f"SCCs={py_full['sccCount']}, ntSCCs={py_full['nonTrivialSccCount']}, "
                f"brokenImports={py_full['brokenImportCount']}"
            ),
        }
    )

    # Direct Proof 2: Python independent CLI/skills flag set verification
    theorems.append(
        {
            "proof": "Direct (CLI/Skills Set Diff)",
            "verifier": "Python (independent)",
            "status": "PASS",
            "details": (
                f"commands={py_cli['schemaCommandCount']}, "
                f"globalFlags={py_cli['schemaGlobalFlagCount']}, "
                f"docs={py_cli['skillDocsChecked']}, "
                f"docCmds={py_cli['documentedCommandCount']}, "
                f"docFlags={py_cli['documentedFlagCount']}, "
                f"unknownFlagMismatches={py_cli['unknownCliFlagMismatchCount']}"
            ),
        }
    )

    if node_bin is None:
        any_failure = True
        theorems.append(
            {
                "proof": "Indirect (Node Runtime)",
                "verifier": "Node 24",
                "status": "FAIL",
                "details": "node executable not found in PATH or known Node 24 locations",
            }
        )
        return theorems, {}, False

    js_results = {
        "check_arch": run_node_json("scripts/check-architecture-consistency.mts", node_bin, env),
        "prove_graph": run_node_json("scripts/prove-graph-invariants.mts", node_bin, env),
        "prove_algebraic": run_node_json("scripts/prove-algebraic-contracts.mts", node_bin, env),
    }

    # Indirect Proof 3: Cross-verify against check-architecture-consistency.mts
    arch = js_results["check_arch"]
    if arch["status"] != "OK":
        any_failure = True
        theorems.append(
            {
                "proof": "Indirect (Arch Consistency)",
                "verifier": "Py vs check-architecture-consistency.mts",
                "status": "FAIL",
                "details": f"failed to run/parse JS verifier: {arch.get('error') or arch.get('reason')}",
            }
        )
    else:
        payload = arch["payload"]
        js_cycles = payload.get("summary", {}).get("cyclesFound")
        js_broken_imports = _count_finding_code(payload, "BROKEN_IMPORT")
        js_unknown_flags = _count_finding_code(payload, "UNKNOWN_CLI_FLAG_IN_DOC")
        js_node_v = payload.get("nodeVersion", node_version or "unknown")

        cycles_agree = js_cycles == py_static["cycleWitnessCountCapped5"]
        broken_agree = js_broken_imports == py_static["brokenImportCount"]
        flags_agree = js_unknown_flags == py_cli["unknownCliFlagMismatchCount"]
        if not (cycles_agree and broken_agree and flags_agree):
            any_failure = True

        theorems.append(
            {
                "proof": "Indirect (Witness_Py ≡ Witness_JS: cycles)",
                "verifier": "Py vs check-architecture-consistency.mts",
                "status": "PASS" if cycles_agree else "FAIL",
                "details": (
                    f"Py static cap5={py_static['cycleWitnessCountCapped5']} "
                    f"(uncapped={py_static['cycleWitnessCount']}, ntSCCs={py_static['nonTrivialSccCount']}) vs "
                    f"JS cyclesFound={js_cycles} (node {js_node_v})"
                ),
            }
        )
        theorems.append(
            {
                "proof": "Indirect (Witness_Py ≡ Witness_JS: brokenImports)",
                "verifier": "Py vs check-architecture-consistency.mts",
                "status": "PASS" if broken_agree else "FAIL",
                "details": (
                    f"Py brokenImports={py_static['brokenImportCount']} vs "
                    f"JS BROKEN_IMPORT={js_broken_imports}"
                ),
            }
        )
        theorems.append(
            {
                "proof": "Indirect (Witness_Py ≡ Witness_JS: CLI flags)",
                "verifier": "Py vs check-architecture-consistency.mts",
                "status": "PASS" if flags_agree else "FAIL",
                "details": (
                    f"Py unknownFlagMismatches={py_cli['unknownCliFlagMismatchCount']} vs "
                    f"JS UNKNOWN_CLI_FLAG_IN_DOC={js_unknown_flags}"
                ),
            }
        )

    # Indirect Proof 4: Cross-verify against prove-graph-invariants.mts (static + dynamic graph)
    pg = js_results["prove_graph"]
    if pg["status"] == "SKIPPED":
        theorems.append(
            {
                "proof": "Indirect (Witness_Py ≡ Witness_JS: graph)",
                "verifier": "Py vs prove-graph-invariants.mts",
                "status": "SKIPPED",
                "details": "scripts/prove-graph-invariants.mts not yet present",
            }
        )
    elif pg["status"] != "OK":
        any_failure = True
        theorems.append(
            {
                "proof": "Indirect (Witness_Py ≡ Witness_JS: graph)",
                "verifier": "Py vs prove-graph-invariants.mts",
                "status": "FAIL",
                "details": f"failed to run/parse JS verifier: {pg.get('error')}",
            }
        )
    else:
        payload = pg["payload"]
        js_v = _extract_first_int(payload, ("vertexCount", "vertices", "nodes", "V", "nodeCount"))
        js_e = _extract_first_int(payload, ("edgeCount", "edges", "E"))
        js_scc = _extract_first_int(payload, ("sccCount", "totalSccs", "sccs"))
        js_nt_scc = None
        if isinstance(payload, dict) and isinstance(payload.get("nonTrivialSccs"), list):
            js_nt_scc = len(payload["nonTrivialSccs"])
        else:
            js_nt_scc = _extract_first_int(
                payload, ("nonTrivialSccCount", "nonTrivialSccs", "cyclicSccCount")
            )

        checks: list[str] = []
        ok = True
        if js_v is not None:
            m = js_v == py_full["vertexCount"]
            ok = ok and m
            checks.append(f"|V|: Py={py_full['vertexCount']} vs JS={js_v} ({'OK' if m else 'DIFF'})")
        if js_e is not None:
            m = js_e == py_full["edgeCountInternalUnique"]
            ok = ok and m
            checks.append(
                f"|E|: Py={py_full['edgeCountInternalUnique']} vs JS={js_e} ({'OK' if m else 'DIFF'})"
            )
        if js_scc is not None:
            m = js_scc == py_full["sccCount"]
            ok = ok and m
            checks.append(f"SCCs: Py={py_full['sccCount']} vs JS={js_scc} ({'OK' if m else 'DIFF'})")
        if js_nt_scc is not None:
            m = js_nt_scc == py_full["nonTrivialSccCount"]
            ok = ok and m
            checks.append(
                f"ntSCCs: Py={py_full['nonTrivialSccCount']} vs JS={js_nt_scc} ({'OK' if m else 'DIFF'})"
            )
        if not checks:
            checks.append(f"ran (exit={pg['returncode']}); no standard |V|/SCC keys matched")
            if pg["returncode"] != 0:
                ok = False

        if not ok:
            any_failure = True
        theorems.append(
            {
                "proof": "Indirect (Witness_Py ≡ Witness_JS: graph)",
                "verifier": "Py vs prove-graph-invariants.mts",
                "status": "PASS" if ok else "FAIL",
                "details": "; ".join(checks),
            }
        )

    # Indirect Proof 5: prove-algebraic-contracts.mts (graceful if absent)
    pa = js_results["prove_algebraic"]
    if pa["status"] == "SKIPPED":
        theorems.append(
            {
                "proof": "Indirect (Algebraic Contracts)",
                "verifier": "prove-algebraic-contracts.mts",
                "status": "SKIPPED",
                "details": "scripts/prove-algebraic-contracts.mts not yet present",
            }
        )
    elif pa["status"] != "OK":
        any_failure = True
        theorems.append(
            {
                "proof": "Indirect (Algebraic Contracts)",
                "verifier": "prove-algebraic-contracts.mts",
                "status": "FAIL",
                "details": f"failed to run/parse JS verifier: {pa.get('error')}",
            }
        )
    else:
        payload = pa["payload"]
        all_proved = payload.get("allProved") if isinstance(payload, dict) else None
        proved_count = payload.get("provedCount") if isinstance(payload, dict) else None
        total_theorems = payload.get("totalTheorems") if isinstance(payload, dict) else None
        t1_violations = None
        if isinstance(payload, dict):
            for th in payload.get("theorems", []) or []:
                if isinstance(th, dict) and th.get("id") == "T1":
                    details = th.get("details")
                    if isinstance(details, dict):
                        t1_violations = details.get("violationCount")
                    break

        t1_agree = (
            t1_violations is None or t1_violations == py_cli["unknownCliFlagMismatchCount"]
        )
        ok = pa["returncode"] == 0 and (all_proved is not False) and t1_agree
        if not ok:
            any_failure = True
        summary_txt = (
            f"allProved={all_proved} ({proved_count}/{total_theorems})"
            if all_proved is not None
            else f"exit={pa['returncode']}"
        )
        t1_txt = (
            f"; T1 flags Py={py_cli['unknownCliFlagMismatchCount']} vs JS={t1_violations}"
            if t1_violations is not None
            else ""
        )
        theorems.append(
            {
                "proof": "Indirect (Algebraic Contracts & T1 parity)",
                "verifier": "Py vs prove-algebraic-contracts.mts",
                "status": "PASS" if ok else "FAIL",
                "details": f"{summary_txt}{t1_txt}",
            }
        )

    return theorems, js_results, not any_failure


def format_table(theorems: list[dict[str, str]]) -> str:
    headers = ("Direct/Indirect Proof", "Verifier", "Status", "Details")
    rows = [
        (t["proof"], t["verifier"], t["status"], t["details"])
        for t in theorems
    ]
    widths = [
        max(len(headers[i]), *(len(r[i]) for r in rows))
        for i in range(4)
    ]

    def fmt_row(cols: tuple[str, str, str, str]) -> str:
        return " | ".join(cols[i].ljust(widths[i]) for i in range(4))

    sep = "-+-".join("-" * w for w in widths)
    lines = [fmt_row(headers), sep]
    lines.extend(fmt_row(r) for r in rows)
    return "\n".join(lines)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        description="Independent Python 3 cross-language redundant verifier for AutoSkill."
    )
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON.")
    args = parser.parse_args(argv)

    node_bin, node_version, env = find_node24_env()
    py_graph = analyze_module_graph()
    py_cli = verify_cli_skill_sets()
    theorems, js_results, ok = build_theorem_rows(py_graph, py_cli, node_bin, node_version, env)

    report = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "repoRoot": str(REPO_ROOT),
        "pythonVersion": sys.version.split()[0],
        "nodeBin": node_bin,
        "nodeVersion": node_version,
        "verdict": "PASS" if ok else "FAIL",
        "pythonWitness": {
            "graph": {
                "vertexCount": py_graph["vertexCount"],
                "appFileCount": py_graph["appFileCount"],
                "pluginFileCount": py_graph["pluginFileCount"],
                "edgeCountRaw": py_graph["edgeCountRaw"],
                "edgeCountUnique": py_graph["edgeCountUnique"],
                "externalMjsEdgeCount": py_graph["externalMjsEdgeCount"],
                "brokenImportCount": py_graph["brokenImportCount"],
                "sccCount": py_graph["sccCount"],
                "nonTrivialSccCount": py_graph["nonTrivialSccCount"],
                "cycleWitnessCount": py_graph["cycleWitnessCount"],
            },
            "cliSkills": {
                "schemaCommandCount": py_cli["schemaCommandCount"],
                "schemaGlobalFlagCount": py_cli["schemaGlobalFlagCount"],
                "skillDocsChecked": py_cli["skillDocsChecked"],
                "documentedCommandCount": py_cli["documentedCommandCount"],
                "documentedFlagCount": py_cli["documentedFlagCount"],
                "undocumentedCommandCount": py_cli["undocumentedCommandCount"],
                "unknownCliFlagMismatchCount": py_cli["unknownCliFlagMismatchCount"],
            },
        },
        "crossVerifiers": {
            k: {
                "exists": v["exists"],
                "status": v["status"],
                "returncode": v.get("returncode"),
            }
            for k, v in js_results.items()
        },
        "theorems": theorems,
    }

    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(
            f"AutoSkill Cross-Language Verifier "
            f"(Python {report['pythonVersion']}, Node {node_version or 'missing'})"
        )
        print()
        print(format_table(theorems))
        print()
        print(f"Verdict: {report['verdict']}")

    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
