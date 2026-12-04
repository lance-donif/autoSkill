"""Unified UI + API RunContext for autoSkill v3."""
from __future__ import annotations

import uuid
from typing import Any

from playwright.sync_api import APIRequestContext, BrowserContext, Page

from .config import EnvConfig, ProjectConfig


class RunContext:
    """Injected into every test function so UI and API share session, env, and data."""

    def __init__(
        self,
        project: ProjectConfig,
        env: EnvConfig,
        browser_context: BrowserContext,
        page: Page,
        shared_store: dict[str, Any],
    ) -> None:
        self.project = project
        self.env = env
        self.browser_context = browser_context
        self.page = page
        self.api: APIRequestContext = browser_context.request
        self._shared = shared_store
        self.rand = uuid.uuid4().hex[:8]

    def ui_url(self, path: str = "") -> str:
        if path.startswith("http://") or path.startswith("https://"):
            return path
        if not path:
            return self.env.ui_base_url
        if not path.startswith("/"):
            path = "/" + path
        return f"{self.env.ui_base_url}{path}"

    def api_url(self, path: str = "") -> str:
        if path.startswith("http://") or path.startswith("https://"):
            return path
        if not path:
            return self.env.api_base_url
        if not path.startswith("/"):
            path = "/" + path
        return f"{self.env.api_base_url}{path}"

    def var(self, key: str, default: Any = None) -> Any:
        if key in self.env.vars:
            return self.env.vars[key]
        return default

    def secret(self, key: str) -> str:
        if key not in self.project.secrets:
            raise KeyError(f"Missing secret '{key}' in .env.local or AUTOSKILL_SECRET_{key}")
        return self.project.secrets[key]

    def share(self, key: str, value: Any) -> None:
        self._shared[key] = value

    def get(self, key: str) -> Any:
        if key not in self._shared:
            raise KeyError(f"Missing shared variable '{key}' from upstream step/case")
        return self._shared[key]

    def inject_cookie(self, name: str, value: str, domain: str | None = None, path: str = "/") -> None:
        url = self.env.ui_base_url or "http://localhost"
        cookie: dict[str, Any] = {"name": name, "value": value, "path": path}
        if domain:
            cookie["domain"] = domain
        else:
            cookie["url"] = url
        self.browser_context.add_cookies([cookie])

    def inject_local_storage(self, key: str, value: str) -> None:
        self.page.evaluate("([k, v]) => localStorage.setItem(k, v)", [key, value])
