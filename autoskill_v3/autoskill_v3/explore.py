"""Lightweight Playwright explorer returning compact DOM controls and captured API calls."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from playwright.sync_api import sync_playwright

from .config import load_project_config


def explore_page(project_dir: str | Path, target_url: str = "", env_name: str | None = None) -> dict[str, Any]:
    cfg = load_project_config(project_dir)
    env = cfg.get_env(env_name)
    url = target_url or env.ui_base_url
    if url.startswith("/"):
        url = f"{env.ui_base_url}{url}"

    chromium_path = os.environ.get("AUTOSKILL_CHROMIUM") or "/usr/bin/chromium"
    api_calls: list[dict[str, Any]] = []

    with sync_playwright() as p:
        launch_kwargs: dict[str, Any] = {"headless": True, "args": ["--no-sandbox"]}
        if Path(chromium_path).exists():
            launch_kwargs["executable_path"] = chromium_path
        browser = p.chromium.launch(**launch_kwargs)
        ctx = browser.new_context(ignore_https_errors=env.insecure_tls, viewport={"width": 1920, "height": 1080})
        page = ctx.new_page()

        def on_response(resp):
            if resp.request.resource_type in ("xhr", "fetch"):
                api_calls.append({"method": resp.request.method, "url": resp.url, "status": resp.status})

        page.on("response", on_response)
        page.goto(url, timeout=env.timeout_ms, wait_until="domcontentloaded")
        page.wait_for_timeout(1200)

        title = page.title()
        controls = page.evaluate(
            """() => {
                const items = [];
                const els = document.querySelectorAll('a, button, input, select, textarea, [role="button"]');
                for (const el of els) {
                    if (items.length >= 80) break;
                    const rect = el.getBoundingClientRect();
                    items.push({
                        tag: el.tagName.toLowerCase(),
                        type: el.getAttribute('type') || '',
                        id: el.id || '',
                        name: el.getAttribute('name') || '',
                        text: (el.innerText || el.value || el.getAttribute('placeholder') || '').trim().slice(0, 60),
                        href: el.getAttribute('href') || '',
                        visible: rect.width > 0 && rect.height > 0
                    });
                }
                return items;
            }"""
        )
        browser.close()

    return {
        "url": page.url if "page" in locals() else url,
        "title": title,
        "controls_count": len(controls),
        "controls": controls,
        "api_calls": api_calls[:40],
    }
