"""Multi-environment configuration and secret management for autoSkill v3."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml


@dataclass
class EnvConfig:
    name: str
    ui_base_url: str
    api_base_url: str = ""
    insecure_tls: bool = False
    headless: bool = True
    timeout_ms: int = 10000
    vars: dict[str, Any] = field(default_factory=dict)


@dataclass
class ProjectConfig:
    project: str
    root_dir: Path
    default_env: str = "default"
    environments: dict[str, EnvConfig] = field(default_factory=dict)
    secrets: dict[str, str] = field(default_factory=dict)

    def get_env(self, env_name: str | None = None) -> EnvConfig:
        name = env_name or self.default_env
        if name not in self.environments:
            available = ", ".join(self.environments.keys()) or "(none)"
            raise KeyError(f"Environment '{name}' not found in autoskill.yaml. Available: {available}")
        return self.environments[name]


def _load_dotenv(env_file: Path) -> dict[str, str]:
    secrets: dict[str, str] = {}
    if not env_file.exists():
        return secrets
    for raw_line in env_file.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        secrets[k.strip()] = v.strip().strip('"').strip("'")
    return secrets


def load_project_config(project_dir: str | Path) -> ProjectConfig:
    root = Path(project_dir).resolve()
    cfg_path = root / "autoskill.yaml"
    if not cfg_path.exists():
        raise FileNotFoundError(f"Missing autoskill.yaml in {root}")

    raw = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
    project_name = str(raw.get("project") or root.name)
    default_env = str(raw.get("default_env") or "default")
    raw_envs = raw.get("environments") or {}

    envs: dict[str, EnvConfig] = {}
    for env_name, env_data in raw_envs.items():
        d = env_data or {}
        envs[env_name] = EnvConfig(
            name=env_name,
            ui_base_url=str(d.get("ui_base_url") or "").rstrip("/"),
            api_base_url=str(d.get("api_base_url") or d.get("ui_base_url") or "").rstrip("/"),
            insecure_tls=bool(d.get("insecure_tls", False)),
            headless=bool(d.get("headless", True)),
            timeout_ms=int(d.get("timeout_ms", 10000)),
            vars=dict(d.get("vars") or {}),
        )
    if default_env not in envs and envs:
        default_env = next(iter(envs))

    secrets = _load_dotenv(root / ".env.local")
    for k, v in os.environ.items():
        if k.startswith("AUTOSKILL_SECRET_"):
            secrets[k[len("AUTOSKILL_SECRET_"):]] = v

    return ProjectConfig(
        project=project_name,
        root_dir=root,
        default_env=default_env,
        environments=envs,
        secrets=secrets,
    )


def init_project_files(project_dir: str | Path, project_name: str, ui_url: str, api_url: str = "", insecure_tls: bool = False) -> Path:
    root = Path(project_dir).resolve()
    for sub in ("specs", "cases/draft", "cases/verified", "bugs", ".autoskill/evidence"):
        (root / sub).mkdir(parents=True, exist_ok=True)
    cfg_path = root / "autoskill.yaml"
    if not cfg_path.exists():
        data = {
            "project": project_name,
            "default_env": "default",
            "environments": {
                "default": {
                    "ui_base_url": ui_url.rstrip("/"),
                    "api_base_url": (api_url or ui_url).rstrip("/"),
                    "insecure_tls": insecure_tls,
                    "headless": True,
                    "timeout_ms": 15000,
                    "vars": {},
                }
            },
        }
        cfg_path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")
    return cfg_path
