#!/usr/bin/env python3
"""Standalone blind QA validator for autoSkill SKILL.md and markdown docs.

Stdlib-only Python 3 script. Does not modify any repository files.
Usage:
    python3 scripts/test_skills_blind.py [--repo PATH] [--json]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

DEFAULT_REPO = Path(
    "/working_dir/c_c5573025fc5f8376/artifacts/file_generation/ttl=63d/intermediate/autoSkill"
)
NODE24_BIN = Path.home() / ".local" / "node24" / "bin"


@dataclass
class Issue:
    category: str
    severity: str  # "FAIL"
    location: str  # relative_path:line
    message: str


@dataclass
class CheckResult:
    category: str
    status: str  # "PASS" or "FAIL"
    checked: int
    issues: List[Issue] = field(default_factory=list)


def rel_path(repo: Path, path: Path) -> str:
    try:
        return path.resolve().relative_to(repo.resolve()).as_posix()
    except ValueError:
        return str(path)


def discover_markdown_docs(repo: Path) -> Tuple[List[Path], List[Path], List[Path]]:
    """Return (skill_files, other_docs, example_docs_referenced)."""
    skills_root = repo / "skills"
    if not skills_root.is_dir():
        return [], [], []

    skill_files: List[Path] = []
    other_docs: List[Path] = []
    example_prefix = (skills_root / "autoskill" / "examples").resolve()

    for dirpath, dirnames, filenames in os.walk(skills_root):
        dirnames[:] = sorted(d for d in dirnames if d not in {"node_modules", ".git"})
        dp = Path(dirpath).resolve()
        if dp == example_prefix or example_prefix in dp.parents:
            continue
        for fname in sorted(filenames):
            if not fname.lower().endswith(".md"):
                continue
            fpath = Path(dirpath) / fname
            if fname == "SKILL.md":
                skill_files.append(fpath)
            else:
                other_docs.append(fpath)

    # Check if any non-example doc references a file inside skills/autoskill/examples/
    referenced_examples: Set[Path] = set()
    link_re = re.compile(r"\[[^\]]*\]\(([^)#\s]+)")
    ex_path_re = re.compile(r"examples/[A-Za-z0-9._/\-]+\.md")
    for doc in skill_files + other_docs:
        text = doc.read_text(encoding="utf-8", errors="replace")
        for m in link_re.finditer(text):
            target = m.group(1)
            if "://" in target or target.startswith("#"):
                continue
            cand = (doc.parent / target).resolve()
            if (cand == example_prefix or example_prefix in cand.parents) and cand.is_file() and cand.suffix.lower() == ".md":
                referenced_examples.add(cand)
        for m in ex_path_re.finditer(text):
            cand = (skills_root / "autoskill" / m.group(0)).resolve()
            if cand.is_file():
                referenced_examples.add(cand)

    return sorted(skill_files), sorted(other_docs), sorted(referenced_examples)


# ---------------------------------------------------------------------------
# Check 1: Discovery
# ---------------------------------------------------------------------------
def check_discovery(repo: Path, skill_files: List[Path], all_docs: List[Path]) -> CheckResult:
    issues: List[Issue] = []
    if not skill_files:
        issues.append(Issue("1_discover", "FAIL", "skills/", "No SKILL.md files discovered under skills/"))
    if not all_docs:
        issues.append(Issue("1_discover", "FAIL", "skills/", "No markdown files discovered under skills/"))
    return CheckResult("1_discover", "PASS" if not issues else "FAIL", len(all_docs), issues)


# ---------------------------------------------------------------------------
# Check 2: SKILL.md YAML Frontmatter Validation
# ---------------------------------------------------------------------------
def parse_simple_yaml_frontmatter(lines: List[str]) -> Tuple[Optional[Dict[str, str]], Optional[int], List[str]]:
    """Minimal strict YAML frontmatter parser using stdlib only."""
    errors: List[str] = []
    if not lines or lines[0].strip() != "---":
        return None, None, ["Missing opening '---' YAML frontmatter delimiter on line 1"]

    end_idx: Optional[int] = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx is None:
        return None, None, ["Missing closing '---' YAML frontmatter delimiter"]

    data: Dict[str, str] = {}
    current_key: Optional[str] = None
    for idx in range(1, end_idx):
        raw = lines[idx]
        line_no = idx + 1
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if raw.startswith((" ", "\t")):
            if current_key is None:
                errors.append(f"Line {line_no}: unexpected indented line outside a key: {raw!r}")
            else:
                data[current_key] = (data[current_key] + " " + stripped).strip()
            continue
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_\-]*):\s*(.*)$", raw)
        if not m:
            errors.append(f"Line {line_no}: invalid YAML frontmatter line: {raw!r}")
            continue
        key, val = m.group(1), m.group(2).strip()
        if key in data:
            errors.append(f"Line {line_no}: duplicate YAML key {key!r}")
        if (val.startswith('"') and val.endswith('"') and len(val) >= 2) or (
            val.startswith("'") and val.endswith("'") and len(val) >= 2
        ):
            val = val[1:-1]
        data[key] = val
        current_key = key

    return data, end_idx + 1, errors


def check_frontmatter(repo: Path, skill_files: List[Path]) -> CheckResult:
    issues: List[Issue] = []
    for sf in skill_files:
        rp = rel_path(repo, sf)
        lines = sf.read_text(encoding="utf-8", errors="replace").splitlines()
        data, _, parse_errors = parse_simple_yaml_frontmatter(lines)
        for err in parse_errors:
            issues.append(Issue("2_frontmatter", "FAIL", f"{rp}:1", err))
        if data is None:
            continue
        for req in ("name", "description"):
            if req not in data:
                issues.append(Issue("2_frontmatter", "FAIL", f"{rp}:1", f"Missing required frontmatter key '{req}'"))
            elif not data[req].strip():
                issues.append(Issue("2_frontmatter", "FAIL", f"{rp}:1", f"Frontmatter key '{req}' is empty"))
        # Validate name syntax if present
        name = data.get("name", "")
        if name and not re.match(r"^[a-z0-9][a-z0-9\-]*$", name):
            issues.append(Issue("2_frontmatter", "FAIL", f"{rp}:2", f"Invalid skill name format '{name}' (expected lowercase kebab-case)"))
    return CheckResult("2_frontmatter", "PASS" if not issues else "FAIL", len(skill_files), issues)


# ---------------------------------------------------------------------------
# Check 3: Local File Paths, Script Paths & Markdown Links
# ---------------------------------------------------------------------------
MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")
LOCAL_PATH_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_/:])((?:\./|\.\./)?(?:references|scripts|models|app|examples)/[A-Za-z0-9._/\-]+\.(?:md|mjs|js|json|sql|sh|cmd|yaml|yml|svg|onnx))"
)


def is_external_or_placeholder(target: str) -> bool:
    t = target.strip()
    if not t or t.startswith("#") or t.startswith("mailto:"):
        return True
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.\-]*://", t):
        return True
    if any(ch in t for ch in ("<", ">", "{", "}", "*", "$")):
        return True
    return False


def check_local_paths(repo: Path, docs: List[Path]) -> CheckResult:
    issues: List[Issue] = []
    checked = 0
    for doc in docs:
        rp = rel_path(repo, doc)
        lines = doc.read_text(encoding="utf-8", errors="replace").splitlines()
        in_fence = False
        for line_idx, line in enumerate(lines, start=1):
            stripped = line.strip()
            if stripped.startswith("```"):
                in_fence = not in_fence
                continue

            # 1) Markdown links
            for m in MD_LINK_RE.finditer(line):
                raw_target = m.group(1).strip().split()[0]  # drop optional title
                target = raw_target.split("#", 1)[0].split("?", 1)[0]
                if is_external_or_placeholder(target):
                    continue
                checked += 1
                cand = (doc.parent / target).resolve()
                if not cand.exists():
                    issues.append(
                        Issue(
                            "3_paths_links",
                            "FAIL",
                            f"{rp}:{line_idx}",
                            f"Broken markdown link target '{raw_target}' (resolved: {cand})",
                        )
                    )

            # 2) Explicit local script/file path references inside inline code / prose (skip code fences with mock paths)
            if not in_fence:
                for m in LOCAL_PATH_TOKEN_RE.finditer(line):
                    token = m.group(1)
                    if is_external_or_placeholder(token):
                        continue
                    # Avoid double-counting paths already inside markdown link parens
                    if f"({token}" in line:
                        continue
                    checked += 1
                    candidates = [
                        (doc.parent / token).resolve(),
                        (doc.parent.parent / token).resolve(),
                        (repo / "skills" / "autoskill" / token).resolve(),
                        (repo / token).resolve(),
                    ]
                    if not any(c.exists() for c in candidates):
                        issues.append(
                            Issue(
                                "3_paths_links",
                                "FAIL",
                                f"{rp}:{line_idx}",
                                f"Referenced local path '{token}' does not exist on disk",
                            )
                        )

            # 3) Explicit launcher references like ./autoskill or autoskill.cmd
            if not in_fence:
                for launcher in ("./autoskill", "autoskill.cmd"):
                    if launcher in line:
                        checked += 1
                        lpath = repo / "skills" / "autoskill" / launcher.lstrip("./")
                        if not lpath.exists():
                            issues.append(
                                Issue(
                                    "3_paths_links",
                                    "FAIL",
                                    f"{rp}:{line_idx}",
                                    f"Launcher '{launcher}' missing at {rel_path(repo, lpath)}",
                                )
                            )

    return CheckResult("3_paths_links", "PASS" if not issues else "FAIL", checked, issues)


# ---------------------------------------------------------------------------
# Check 4: CLI Subcommands & --flag Options Cross-Check
# ---------------------------------------------------------------------------
def load_cli_spec(repo: Path) -> Tuple[Set[str], Dict[str, Set[str]], Set[str], Set[str], Set[str], Set[str]]:
    """Return (top_cmds, cmd_flags, all_valid_flags, global_flags, browser_subcmds, check_types)."""
    cli_opts_path = repo / "skills" / "autoskill" / "app" / "autoskill" / "cli-options.json"
    entries = json.loads(cli_opts_path.read_text(encoding="utf-8"))

    global_flags: Set[str] = set()
    cmd_flags: Dict[str, Set[str]] = {}
    all_valid_flags: Set[str] = set()
    top_cmds: Set[str] = set()

    for entry in entries:
        name = entry.get("name", "")
        opts: Set[str] = set()
        for opt_pair in entry.get("options", []):
            names = opt_pair[0] if isinstance(opt_pair, list) and opt_pair else []
            for flag in names:
                if isinstance(flag, str) and flag.startswith("--"):
                    opts.add(flag)
                    all_valid_flags.add(flag)
        if name == "":
            global_flags.update(opts)
        else:
            cmd_flags[name] = opts
            top_cmds.add(name.split()[0])

    # Include -h / --help globally
    global_flags.update({"--help"})
    all_valid_flags.update({"--help"})

    # Also extract browser subcommands and check types from cli.mts / host-operations.mts / qa-cli.mts
    cli_mjs_text = (repo / "skills" / "autoskill" / "app" / "autoskill" / "cli.mts").read_text(
        encoding="utf-8", errors="replace"
    )
    qa_cli_text = (repo / "skills" / "autoskill" / "app" / "autoskill" / "qa-cli.mts").read_text(
        encoding="utf-8", errors="replace"
    )
    # Capture --flag tokens explicitly checked in cli.mts / qa-cli.mts / recorder snapshot handlers
    flag_sources = cli_mjs_text + "\n" + qa_cli_text
    for rel in ("recorder/page-actions.mts", "recorder/session.mts"):
        p = repo / "skills" / "autoskill" / "app" / "autoskill" / rel
        if p.is_file():
            flag_sources += "\n" + p.read_text(encoding="utf-8", errors="replace")
    for m in re.finditer(r"['\"](--[a-z][a-z0-9\-]*)['\"]", flag_sources):
        all_valid_flags.add(m.group(1))

    # Extract browser subcommands from host-operations.mts
    host_ops_text = (repo / "plugin" / "host-operations.mts").read_text(encoding="utf-8", errors="replace")
    browser_subcmds: Set[str] = set()
    m_allowed = re.search(r"ALLOWED_BROWSER_COMMANDS(?:\s*:\s*[^=]+)?\s*=\s*Object\.freeze\(\[(.*?)\]\);", host_ops_text, re.S)
    if m_allowed:
        browser_subcmds.update(re.findall(r"['\"]([a-z][a-z0-9\-]*)['\"]", m_allowed.group(1)))

    # Extract check types from replay/ui.mts or cli-options.json
    check_types: Set[str] = set()
    check_entry = next((e for e in entries if e.get("name") == "check"), None)
    if check_entry:
        for opt_pair in check_entry.get("options", []):
            if opt_pair and isinstance(opt_pair[1], dict) and "choices" in opt_pair[1]:
                check_types.update(opt_pair[1]["choices"])

    # Also scan cli.mts for check type constants
    ui_mjs = repo / "skills" / "autoskill" / "app" / "autoskill" / "replay" / "ui.mts"
    if ui_mjs.is_file():
        ui_text = ui_mjs.read_text(encoding="utf-8", errors="replace")
        for m in re.finditer(r"case\s+['\"]([a-z_]+)['\"]\s*:", ui_text):
            check_types.add(m.group(1))

    # Extract qa-cli exported functions as verified qa subcommands
    for m in re.finditer(r"export\s+(?:async\s+)?function\s+([a-z][a-z0-9_]*)\s*\(", qa_cli_text):
        fn = m.group(1)
        if not fn.startswith("_"):
            cmd_flags.setdefault(f"qa {fn}", set())

    return top_cmds, cmd_flags, all_valid_flags, global_flags, browser_subcmds, check_types


def _extract_command_candidates_from_backticks(text: str, top_cmds: Set[str]) -> List[Tuple[str, Optional[str], List[str]]]:
    """Return list of (top_cmd, subcmd_or_None, [flags]) from inline backticks or shell lines."""
    results: List[Tuple[str, Optional[str], List[str]]] = []
    # Match optional `autoskill [--session X] ` prefix followed by a known top command
    t = text.strip()
    t = re.sub(r"^(?:\./)?autoskill(?:\.cmd)?\s+", "", t)
    # Strip leading global flags like --session qa1
    while True:
        m = re.match(r"^--(?:session|runtime-context|host-session|input-base)\s+\S+\s+", t)
        if not m:
            break
        t = t[m.end():]
    tokens = t.split()
    if not tokens:
        return results
    top = tokens[0]
    if top not in top_cmds:
        return results
    sub: Optional[str] = None
    if len(tokens) >= 2 and re.match(r"^[a-z][a-z0-9\-]*$", tokens[1]) and not tokens[1].startswith("-"):
        sub = tokens[1]
    flags = [tok.split("=", 1)[0] for tok in re.findall(r"--[a-z][a-z0-9\-]*", t)]
    results.append((top, sub, flags))
    return results


def _check_one_cli_cmd(
    top: str,
    sub: Optional[str],
    flags: List[str],
    rp: str,
    line_no: int,
    cmd_flags: Dict[str, Set[str]],
    all_valid_flags: Set[str],
    global_flags: Set[str],
    browser_subcmds: Set[str],
    check_types: Set[str],
    issues: List[Issue],
) -> int:
    checked = 1
    full_cmd = f"{top} {sub}" if sub else top
    has_subcommands = any(k.startswith(f"{top} ") for k in cmd_flags)

    # Validate subcommand
    if sub:
        if top == "browser":
            if sub not in browser_subcmds and sub not in {"batch", "links", "probe", "cookies", "storage", "network", "state", "pdf", "har", "download"}:
                # Check if cli.mts / agent.mts knows it; record mismatch if unknown
                issues.append(Issue("4_cli_contract", "FAIL", f"{rp}:{line_no}", f"Unknown browser subcommand 'browser {sub}'"))
        elif top == "check":
            if check_types and sub not in check_types:
                issues.append(Issue("4_cli_contract", "FAIL", f"{rp}:{line_no}", f"Unknown check assertion type 'check {sub}'"))
        elif has_subcommands and full_cmd not in cmd_flags:
            # Some commands take positional args instead of subcommands (e.g. `delete case`, `export postman`)
            # All subcommands of `has_subcommands` commands are in cli-options.json
            issues.append(Issue("4_cli_contract", "FAIL", f"{rp}:{line_no}", f"CLI subcommand '{full_cmd}' not found in cli-options.json / qa-cli.mts"))

    # Determine allowed flags for this command/subcommand
    if full_cmd in cmd_flags:
        allowed_flags = cmd_flags[full_cmd] | global_flags | cmd_flags.get(top, set())
    elif top in cmd_flags:
        allowed_flags = cmd_flags[top] | global_flags
        # If sub was a positional arg or unknown, union all subcommand flags for that top cmd to avoid noise
        for k, v in cmd_flags.items():
            if k.startswith(f"{top} "):
                allowed_flags |= v
    else:
        allowed_flags = all_valid_flags

    for fl in flags:
        checked += 1
        if fl in global_flags:
            continue
        if fl not in allowed_flags:
            if fl in all_valid_flags:
                issues.append(
                    Issue(
                        "4_cli_contract",
                        "FAIL",
                        f"{rp}:{line_no}",
                        f"Flag '{fl}' is not declared on '{full_cmd if full_cmd in cmd_flags else top}' in cli-options.json",
                    )
                )
            else:
                issues.append(
                    Issue(
                        "4_cli_contract",
                        "FAIL",
                        f"{rp}:{line_no}",
                        f"Unknown CLI flag '{fl}' (context: '{full_cmd}') not found in cli-options.json / cli.mts",
                    )
                )
    return checked


def check_cli_contract(repo: Path, docs: List[Path]) -> CheckResult:
    top_cmds, cmd_flags, all_valid_flags, global_flags, browser_subcmds, check_types = load_cli_spec(repo)
    issues: List[Issue] = []
    checked = 0

    for doc in docs:
        rp = rel_path(repo, doc)
        lines = doc.read_text(encoding="utf-8", errors="replace").splitlines()
        in_fence = False
        fence_lang = ""
        for line_idx, line in enumerate(lines, start=1):
            stripped = line.strip()
            if stripped.startswith("```"):
                if not in_fence:
                    in_fence = True
                    fence_lang = stripped[3:].strip().lower()
                else:
                    in_fence = False
                    fence_lang = ""
                continue

            if in_fence:
                if fence_lang in {"sh", "bash", "shell", "console", "ps1", "powershell", "cmd"}:
                    for top, sub, flags in _extract_command_candidates_from_backticks(stripped, top_cmds):
                        checked += _check_one_cli_cmd(
                            top, sub, flags, rp, line_idx,
                            cmd_flags, all_valid_flags, global_flags, browser_subcmds, check_types, issues,
                        )
                continue

            # Inline backticks
            for bt in re.findall(r"`([^`]+)`", line):
                # Skip DSH array args like ["snapshot","--grep","词"]
                if bt.strip().startswith("[") or bt.strip().startswith("{"):
                    continue
                # Skip pure API paths or tool calls
                if bt.strip().startswith(("/api/", "autoskill_", "GET ", "POST ", "PUT ", "PATCH ", "DELETE ")):
                    continue
                # Split shorthand `a|b` only when checking `foo list|show`? Handle primary patterns cleanly.
                # Skip flag-only fragments like `--url` or `--session <ID>` (checked separately below)
                if bt.strip().startswith("--"):
                    for fl in re.findall(r"--[a-z][a-z0-9\-]*", bt):
                        checked += 1
                        if fl not in all_valid_flags:
                            issues.append(Issue("4_cli_contract", "FAIL", f"{rp}:{line_idx}", f"Unknown CLI flag '{fl}' not in cli-options.json / cli.mts"))
                    continue
                # Skip pipe-separated subcommand dictionaries when there are no spaces before | (e.g. `schedule list|show|create`)
                m_pipe_dict = re.match(r"^([a-z][a-z0-9\-]*)\s+([a-z][a-z0-9\-]*(?:\|[a-z][a-z0-9\-]*)+)(.*)$", bt.strip())
                if m_pipe_dict and m_pipe_dict.group(1) in top_cmds:
                    top = m_pipe_dict.group(1)
                    subs = m_pipe_dict.group(2).split("|")
                    tail_flags = [tok for tok in re.findall(r"--[a-z][a-z0-9\-]*", m_pipe_dict.group(3))]
                    for sub in subs:
                        checked += _check_one_cli_cmd(
                            top, sub, [], rp, line_idx,
                            cmd_flags, all_valid_flags, global_flags, browser_subcmds, check_types, issues,
                        )
                    for fl in tail_flags:
                        checked += 1
                        if fl not in all_valid_flags:
                            issues.append(Issue("4_cli_contract", "FAIL", f"{rp}:{line_idx}", f"Unknown CLI flag '{fl}' not in cli-options.json / cli.mts"))
                    continue

                for top, sub, flags in _extract_command_candidates_from_backticks(bt, top_cmds):
                    # Ignore `project update --url` where `sub` would be skipped cleanly
                    # Ignore `check` prose mentioning `check` alone or `record`
                    checked += _check_one_cli_cmd(
                        top, sub, flags, rp, line_idx,
                        cmd_flags, all_valid_flags, global_flags, browser_subcmds, check_types, issues,
                    )

    return CheckResult("4_cli_contract", "PASS" if not issues else "FAIL", checked, issues)


# ---------------------------------------------------------------------------
# Check 5: Plugin Tool Names, resources, operations, actions & parameters
# ---------------------------------------------------------------------------
def _extract_js_string_array(text: str, const_name: str) -> Set[str]:
    m = re.search(rf"export\s+const\s+{const_name}(?:\s*:\s*[^=]+)?\s*=\s*(?:Object\.freeze\()?\[(.*?)\]", text, re.S)
    if not m:
        return set()
    return set(re.findall(r"['\"]([^'\"]+)['\"]", m.group(1)))


def _extract_object_keys_block(text: str, anchor: str) -> Set[str]:
    idx = text.find(anchor)
    if idx == -1:
        return set()
    brace_start = text.find("{", idx)
    if brace_start == -1:
        return set()
    depth = 0
    end = -1
    for i in range(brace_start, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                end = i
                break
    if end == -1:
        return set()
    block = text[brace_start + 1 : end]
    keys: Set[str] = set()
    # Extract only depth-1 keys
    d = 0
    i = 0
    while i < len(block):
        ch = block[i]
        if ch in "{[":
            d += 1
        elif ch in "}]":
            d -= 1
        elif d == 0:
            m = re.match(r"([A-Za-z_][A-Za-z0-9_]*)\s*:", block[i:])
            if m and (i == 0 or block[i - 1] in " \t\n\r,{"):
                keys.add(m.group(1))
                i += m.end()
                continue
        i += 1
    return keys


def load_plugin_spec(repo: Path) -> Dict[str, object]:
    host_ops = (repo / "plugin" / "host-operations.mts").read_text(encoding="utf-8", errors="replace")
    host_tools = (repo / "plugin" / "host-tools.mts").read_text(encoding="utf-8", errors="replace")

    tool_names = set(re.findall(r"name:\s*['\"](autoskill_[a-z0-9_]+)['\"]", host_tools))
    read_resources = _extract_js_string_array(host_ops, "READ_RESOURCES")
    allowed_browser = _extract_js_string_array(host_ops, "ALLOWED_BROWSER_COMMANDS")
    coverage_ops = _extract_js_string_array(host_ops, "COVERAGE_OPERATIONS")
    task_ops = _extract_js_string_array(host_ops, "TASK_OPERATIONS") | coverage_ops
    # MODEL_TASK_OPERATIONS excludes plan.*
    model_task_ops = {op for op in task_ops if not op.startswith("plan.")}

    read_query_props = _extract_object_keys_block(
        host_tools[host_tools.find("name: 'autoskill_read'") :], "query: {"
    )
    # Find nested properties inside query
    read_slice = host_tools[host_tools.find("name: 'autoskill_read'") : host_tools.find("name: 'autoskill_task'")]
    read_query_keys = _extract_object_keys_block(read_slice[read_slice.find("query:") :], "properties:")

    task_slice = host_tools[host_tools.find("name: 'autoskill_task'") : host_tools.find("name: 'autoskill_browser'")]
    task_payload_keys = _extract_object_keys_block(task_slice[task_slice.find("payload:") :], "properties:")

    browser_slice = host_tools[host_tools.find("name: 'autoskill_browser'") :]
    browser_top_keys = _extract_object_keys_block(browser_slice[browser_slice.find("parameters:") :], "properties:")

    return {
        "tool_names": tool_names,
        "read_resources": read_resources,
        "allowed_browser": allowed_browser,
        "task_ops": task_ops,
        "model_task_ops": model_task_ops,
        "read_query_keys": read_query_keys,
        "task_payload_keys": task_payload_keys,
        "browser_top_keys": browser_top_keys,
    }


def check_plugin_contract(repo: Path, docs: List[Path]) -> CheckResult:
    spec = load_plugin_spec(repo)
    tool_names: Set[str] = spec["tool_names"]  # type: ignore[assignment]
    read_resources: Set[str] = spec["read_resources"]  # type: ignore[assignment]
    allowed_browser: Set[str] = spec["allowed_browser"]  # type: ignore[assignment]
    model_task_ops: Set[str] = spec["model_task_ops"]  # type: ignore[assignment]
    task_ops: Set[str] = spec["task_ops"]  # type: ignore[assignment]
    read_query_keys: Set[str] = spec["read_query_keys"]  # type: ignore[assignment]
    task_payload_keys: Set[str] = spec["task_payload_keys"]  # type: ignore[assignment]
    browser_top_keys: Set[str] = spec["browser_top_keys"]  # type: ignore[assignment]

    issues: List[Issue] = []
    checked = 0

    for doc in docs:
        rp = rel_path(repo, doc)
        lines = doc.read_text(encoding="utf-8", errors="replace").splitlines()
        for line_idx, line in enumerate(lines, start=1):
            # 1) Tool names autoskill_*
            for m in re.finditer(r"\b(autoskill_[a-z0-9_]+)\b", line):
                checked += 1
                tname = m.group(1)
                if tname not in tool_names:
                    issues.append(
                        Issue(
                            "5_plugin_contract",
                            "FAIL",
                            f"{rp}:{line_idx}",
                            f"Unknown plugin tool '{tname}' (declared: {sorted(tool_names)})",
                        )
                    )

            # 2) autoskill_read resource + query keys
            for m in re.finditer(r"autoskill_read\(\{([^}]+(?:\{[^}]*\}[^}]*)?)\}\)", line):
                call_body = m.group(1)
                rm = re.search(r'resource\s*:\s*["\']([a-z0-9_.\-]+)["\']', call_body)
                if rm:
                    checked += 1
                    res_val = rm.group(1)
                    if res_val not in read_resources:
                        issues.append(
                            Issue(
                                "5_plugin_contract",
                                "FAIL",
                                f"{rp}:{line_idx}",
                                f"Unknown autoskill_read resource '{res_val}' (declared: {sorted(read_resources)})",
                            )
                        )
                qm = re.search(r"query\s*:\s*\{([^}]*)\}", call_body)
                if qm:
                    for km in re.finditer(r"([a-z_][a-z0-9_]*)\s*(?::|,|$)", qm.group(1)):
                        # Extract keys only at start or after comma
                        pass
                    for km in re.finditer(r"(?:^|,)\s*([a-z_][a-z0-9_]*)\s*(?::|,|$)", qm.group(1)):
                        checked += 1
                        qk = km.group(1)
                        if qk not in read_query_keys:
                            issues.append(
                                Issue(
                                    "5_plugin_contract",
                                    "FAIL",
                                    f"{rp}:{line_idx}",
                                    f"Undocumented autoskill_read query key '{qk}' (declared: {sorted(read_query_keys)})",
                                )
                            )

            # 3) autoskill_task operation + payload keys
            for m in re.finditer(r"autoskill_task\(\{([^;]*?)\}\)", line):
                call_body = m.group(1)
                om = re.search(r'operation\s*:\s*["\']([a-z0-9_.\-]+)["\']', call_body)
                if om:
                    checked += 1
                    op_val = om.group(1)
                    if op_val not in model_task_ops:
                        if op_val in task_ops:
                            issues.append(
                                Issue(
                                    "5_plugin_contract",
                                    "FAIL",
                                    f"{rp}:{line_idx}",
                                    f"Operation '{op_val}' is internal-only (excluded from MODEL_TASK_OPERATIONS)",
                                )
                            )
                        else:
                            issues.append(
                                Issue(
                                    "5_plugin_contract",
                                    "FAIL",
                                    f"{rp}:{line_idx}",
                                    f"Unknown autoskill_task operation '{op_val}' (declared: {sorted(model_task_ops)})",
                                )
                            )
                # Extract top-level payload keys inside payload:{...}
                pidx = call_body.find("payload:")
                if pidx != -1:
                    bstart = call_body.find("{", pidx)
                    if bstart != -1:
                        depth = 0
                        bend = -1
                        for i in range(bstart, len(call_body)):
                            if call_body[i] == "{":
                                depth += 1
                            elif call_body[i] == "}":
                                depth -= 1
                                if depth == 0:
                                    bend = i
                                    break
                        if bend != -1:
                            pblock = call_body[bstart + 1 : bend]
                            d = 0
                            i = 0
                            while i < len(pblock):
                                c = pblock[i]
                                if c in "{[":
                                    d += 1
                                elif c in "}]":
                                    d -= 1
                                elif d == 0:
                                    km = re.match(r"([a-z_][a-z0-9_]*)\s*:", pblock[i:])
                                    if km and (i == 0 or pblock[i - 1] in " \t,{"):
                                        checked += 1
                                        pk = km.group(1)
                                        if pk not in task_payload_keys:
                                            issues.append(
                                                Issue(
                                                    "5_plugin_contract",
                                                    "FAIL",
                                                    f"{rp}:{line_idx}",
                                                    f"Undocumented autoskill_task payload key '{pk}'",
                                                )
                                            )
                                        i += km.end()
                                        continue
                                i += 1

            # 4) autoskill_browser top-level keys and args[0] command
            for m in re.finditer(r"autoskill_browser\(\{([^;]*?)\}\)", line):
                call_body = m.group(1)
                am = re.search(r'args\s*:\s*\[\s*["\']([a-z0-9_\-]+)["\']', call_body)
                if am:
                    checked += 1
                    bcmd = am.group(1)
                    if bcmd not in allowed_browser:
                        issues.append(
                            Issue(
                                "5_plugin_contract",
                                "FAIL",
                                f"{rp}:{line_idx}",
                                f"Browser command '{bcmd}' not in ALLOWED_BROWSER_COMMANDS",
                            )
                        )
                # Top-level parameter keys
                d = 0
                i = 0
                while i < len(call_body):
                    c = call_body[i]
                    if c in "{[":
                        d += 1
                    elif c in "}]":
                        d -= 1
                    elif d == 0:
                        km = re.match(r"([a-z_][a-z0-9_]*)\s*:", call_body[i:])
                        if km and (i == 0 or call_body[i - 1] in " \t,{"):
                            checked += 1
                            bk = km.group(1)
                            if bk not in browser_top_keys:
                                issues.append(
                                    Issue(
                                        "5_plugin_contract",
                                        "FAIL",
                                        f"{rp}:{line_idx}",
                                        f"Undocumented autoskill_browser param '{bk}' (declared: {sorted(browser_top_keys)})",
                                    )
                                )
                            i += km.end()
                            continue
                    i += 1

            # 5) Check explicit pipe-lists in environments-and-accounts.md
            if "autoskill_read" in line and "`" in line:
                for seg in re.findall(r"`([a-z]+(?:\|[a-z]+)+)`", line):
                    vals = seg.split("|")
                    if "context" in vals and "knowledge" in vals:
                        for v in vals:
                            checked += 1
                            if v not in read_resources:
                                issues.append(Issue("5_plugin_contract", "FAIL", f"{rp}:{line_idx}", f"Listed read resource '{v}' not in READ_RESOURCES"))
            if "autoskill_task" in line and "`" in line:
                for seg in re.findall(r"`([a-z]+\.[a-z]+(?:\|[a-z]+\.[a-z]+)+)`", line):
                    for v in seg.split("|"):
                        checked += 1
                        if v not in model_task_ops:
                            issues.append(Issue("5_plugin_contract", "FAIL", f"{rp}:{line_idx}", f"Listed task operation '{v}' not in MODEL_TASK_OPERATIONS"))
            if "DSH 浏览器" in line and "`" in line:
                for seg in re.findall(r"`([a-z][a-z0-9\-]*(?:\|[a-z][a-z0-9\-]*)+)`", line):
                    for v in seg.split("|"):
                        checked += 1
                        if v not in allowed_browser:
                            issues.append(Issue("5_plugin_contract", "FAIL", f"{rp}:{line_idx}", f"Listed browser action '{v}' not in ALLOWED_BROWSER_COMMANDS"))

            # 6) Check bare dotted operation refs like `binding.put` / `inventory.scan`
            # Skip known response field paths (e.g., `scope.remaining`, verified in plugin/host-tools.mts).
            known_response_fields = {"scope.remaining"}
            for m in re.finditer(r"`((?:binding|inventory|design|coverage|regression|report|run|scope|knowledge)\.[a-z_]+)`", line):
                op_val = m.group(1)
                if op_val in known_response_fields:
                    continue
                checked += 1
                if op_val not in model_task_ops:
                    issues.append(
                        Issue(
                            "5_plugin_contract",
                            "FAIL",
                            f"{rp}:{line_idx}",
                            f"Operation '{op_val}' not found in MODEL_TASK_OPERATIONS",
                        )
                    )

    return CheckResult("5_plugin_contract", "PASS" if not issues else "FAIL", checked, issues)


# ---------------------------------------------------------------------------
# Check 6: HTTP API Routes Cross-Check
# ---------------------------------------------------------------------------
def load_server_routes(repo: Path) -> List[Tuple[str, str, re.Pattern[str]]]:
    server_dir = repo / "skills" / "autoskill" / "app" / "autoskill" / "server"
    routes: List[Tuple[str, str, re.Pattern[str]]] = []
    if not server_dir.is_dir():
        return routes

    route_re = re.compile(
        r"app\.(get|post|put|patch|delete)\(\s*(?:\n\s*)?['\"`](/api/[^'\"`]+)['\"`]",
        re.M,
    )
    for mjs in sorted(server_dir.glob("*.mts")):
        text = mjs.read_text(encoding="utf-8", errors="replace")
        for m in route_re.finditer(text):
            method = m.group(1).upper()
            raw_path = m.group(2)
            # Expand known template literal `${subpath}` in task-reports
            if raw_path == "/api/task-reports/{report_id}/${subpath}":
                for sub in ("excel", "markdown", "bugs"):
                    p = f"/api/task-reports/{{report_id}}/{sub}"
                    pat = re.compile("^" + re.sub(r"\{[^}]+\}", r"[^/]+", re.escape(p).replace(r"\{", "{").replace(r"\}", "}")) + "$")
                    routes.append((method, p, pat))
                continue
            if "{rest:path}" in raw_path:
                # Ignore catch-all 404 handler
                continue
            escaped = re.escape(raw_path).replace(r"\{", "{").replace(r"\}", "}")
            pat = re.compile("^" + re.sub(r"\{[^}]+\}", r"[^/]+", escaped) + "$")
            routes.append((method, raw_path, pat))
    return routes


def check_http_routes(repo: Path, docs: List[Path]) -> CheckResult:
    server_routes = load_server_routes(repo)
    issues: List[Issue] = []
    checked = 0

    mention_re = re.compile(r"\b(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(/api/[A-Za-z0-9._/\-{}:]+)")
    for doc in docs:
        rp = rel_path(repo, doc)
        lines = doc.read_text(encoding="utf-8", errors="replace").splitlines()
        for line_idx, line in enumerate(lines, start=1):
            for m in mention_re.finditer(line):
                method = m.group(1)
                route_path = m.group(2).rstrip(".,;)`'\"")
                # Normalize `{foo}` placeholder
                test_path = re.sub(r"\{[^}]+\}", "PLACEHOLDER", route_path)
                checked += 1
                if method:
                    matched = any(rm == method and pat.match(test_path) for rm, _, pat in server_routes)
                    if not matched:
                        issues.append(
                            Issue(
                                "6_http_routes",
                                "FAIL",
                                f"{rp}:{line_idx}",
                                f"HTTP route '{method} {route_path}' not found in server/*.mts",
                            )
                        )
                else:
                    matched = any(pat.match(test_path) for _, _, pat in server_routes)
                    if not matched:
                        issues.append(
                            Issue(
                                "6_http_routes",
                                "FAIL",
                                f"{rp}:{line_idx}",
                                f"HTTP route '{route_path}' not found in server/*.mts",
                            )
                        )
    return CheckResult("6_http_routes", "PASS" if not issues else "FAIL", checked, issues)


# ---------------------------------------------------------------------------
# Check 7: Read-Only Subprocess Smoke Checks (Node 24)
# ---------------------------------------------------------------------------
def resolve_node24() -> Tuple[Optional[str], Dict[str, str]]:
    env = os.environ.copy()
    if NODE24_BIN.is_dir():
        env["PATH"] = f"{NODE24_BIN}:{env.get('PATH', '')}"
    node = shutil.which("node", path=env.get("PATH"))
    return node, env


def check_cli_smoke(repo: Path) -> CheckResult:
    issues: List[Issue] = []
    checked = 0
    node, env = resolve_node24()
    if not node:
        return CheckResult(
            "7_cli_smoke",
            "FAIL",
            1,
            [Issue("7_cli_smoke", "FAIL", "node", "Node executable not found (checked ~/.local/node24/bin and PATH)")],
        )

    cli_mjs = repo / "skills" / "autoskill" / "app" / "autoskill" / "cli.mts"
    checked += 1
    proc = subprocess.run(
        [node, str(cli_mjs), "--help"],
        cwd=str(repo),
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
    )
    if proc.returncode != 0:
        issues.append(
            Issue(
                "7_cli_smoke",
                "FAIL",
                "skills/autoskill/app/autoskill/cli.mts",
                f"cli.mts --help exited with code {proc.returncode}: {(proc.stderr or proc.stdout).strip()[:240]}",
            )
        )
        return CheckResult("7_cli_smoke", "FAIL", checked, issues)

    help_text = proc.stdout + "\n" + proc.stderr
    expected_cmds = [
        "project", "context", "cases", "knowledge", "failure-context", "case",
        "schedule", "data", "delete", "sync", "secret", "login", "record",
        "browser", "captcha", "check", "run", "run-status", "export", "report",
        "task-report", "pack", "import", "demo", "dashboard", "doctor", "verify",
        "logs", "settings", "plan", "qa",
    ]
    for cmd in expected_cmds:
        checked += 1
        if not re.search(rf"\b{re.escape(cmd)}\b", help_text):
            issues.append(
                Issue(
                    "7_cli_smoke",
                    "FAIL",
                    "skills/autoskill/app/autoskill/cli.mts",
                    f"Command '{cmd}' missing from `cli.mts --help` output",
                )
            )

    # Lightweight per-command --help smoke checks
    for subcmd in ("project", "plan", "qa", "knowledge", "case", "record", "run", "schedule"):
        checked += 1
        sp = subprocess.run(
            [node, str(cli_mjs), subcmd, "--help"],
            cwd=str(repo),
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        if sp.returncode != 0:
            issues.append(
                Issue(
                    "7_cli_smoke",
                    "FAIL",
                    f"skills/autoskill/app/autoskill/cli.mts:{subcmd}",
                    f"cli.mts {subcmd} --help exited with code {sp.returncode}: {(sp.stderr or sp.stdout).strip()[:200]}",
                )
            )

    # Verify Node version is 24.x
    checked += 1
    vp = subprocess.run([node, "-v"], env=env, capture_output=True, text=True, timeout=10)
    node_ver = vp.stdout.strip()
    if not node_ver.startswith("v24."):
        issues.append(
            Issue(
                "7_cli_smoke",
                "FAIL",
                node,
                f"Expected Node 24.x, got {node_ver!r}",
            )
        )

    return CheckResult("7_cli_smoke", "PASS" if not issues else "FAIL", checked, issues)


def main() -> int:
    parser = argparse.ArgumentParser(description="Blind QA validator for autoSkill skills vs code.")
    parser.add_argument("--repo", type=Path, default=DEFAULT_REPO, help="Path to autoSkill repository")
    parser.add_argument("--json", action="store_true", help="Emit JSON output")
    args = parser.parse_args()

    repo = args.repo.resolve()
    if not repo.is_dir():
        print(f"ERROR: repository path does not exist: {repo}", file=sys.stderr)
        return 1

    skill_files, other_docs, ref_examples = discover_markdown_docs(repo)
    all_docs = sorted(set(skill_files + other_docs + ref_examples))

    results: List[CheckResult] = [
        check_discovery(repo, skill_files, all_docs),
        check_frontmatter(repo, skill_files),
        check_local_paths(repo, all_docs),
        check_cli_contract(repo, all_docs),
        check_plugin_contract(repo, all_docs),
        check_http_routes(repo, all_docs),
        check_cli_smoke(repo),
    ]

    total_issues = sum(len(r.issues) for r in results)
    all_passed = all(r.status == "PASS" for r in results)

    if args.json:
        payload = {
            "repo": str(repo),
            "overall": "PASS" if all_passed else "FAIL",
            "discovered": {
                "skill_files": [rel_path(repo, p) for p in skill_files],
                "other_docs": [rel_path(repo, p) for p in other_docs],
                "referenced_examples": [rel_path(repo, p) for p in ref_examples],
            },
            "total_issues": total_issues,
            "categories": [
                {
                    "category": r.category,
                    "status": r.status,
                    "checked": r.checked,
                    "issue_count": len(r.issues),
                    "issues": [asdict(i) for i in r.issues],
                }
                for r in results
            ],
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0 if all_passed else 1

    print(f"autoSkill Blind QA Report — repo: {repo}")
    print(f"Discovered: {len(skill_files)} SKILL.md, {len(other_docs)} reference/other md, {len(ref_examples)} referenced example md")
    print()
    print(f"{'Category':<20} {'Status':<8} {'Checked':>8} {'Issues':>8}")
    print("-" * 48)
    for r in results:
        print(f"{r.category:<20} {r.status:<8} {r.checked:>8} {len(r.issues):>8}")
    print("-" * 48)
    print(f"{'OVERALL':<20} {'PASS' if all_passed else 'FAIL':<8} {sum(r.checked for r in results):>8} {total_issues:>8}")

    if total_issues > 0:
        print("\nMismatches:")
        for r in results:
            for iss in r.issues:
                print(f"  [{iss.severity}] {iss.category} {iss.location} — {iss.message}")

    return 0 if all_passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
