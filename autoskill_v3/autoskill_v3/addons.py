"""autoSkill v3 addons: ONNX offline captcha, Postman/Selenium exporters, and Locust/HTTP load testing."""
from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


from .core import StateDB, _load_yaml_or_json, load_project_config

_CAPTCHA_SESSION: Any = None
_CAPTCHA_META: dict[str, Any] | None = None


def _default_captcha_dir() -> Path:
    return Path(__file__).resolve().parent.parent / "models" / "captcha"


def solve_captcha(image_input: bytes | str | Path, model_dir: str | Path | None = None) -> dict[str, Any]:
    import numpy as np
    import onnxruntime as ort
    from PIL import Image
    """Recognize alphanumeric captcha offline via bundled PP-OCRv6 CTC ONNX model."""
    global _CAPTCHA_SESSION, _CAPTCHA_META
    mdir = Path(model_dir) if model_dir else _default_captcha_dir()
    if _CAPTCHA_SESSION is None or _CAPTCHA_META is None:
        meta = json.loads((mdir / "captcha-ctc.json").read_text(encoding="utf-8"))
        sess = ort.InferenceSession(str(mdir / "captcha-ctc.onnx"), providers=["CPUExecutionProvider"])
        _CAPTCHA_META, _CAPTCHA_SESSION = meta, sess

    raw = image_input if isinstance(image_input, (bytes, bytearray)) else Path(image_input).read_bytes()
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    _, target_h, max_w = _CAPTCHA_META["imageShape"]
    new_w = max(1, min(max_w, int(round(img.width * (target_h / max(1, img.height))))))
    resized = img.resize((new_w, target_h), Image.Resampling.BILINEAR)

    arr = (np.asarray(resized, dtype=np.float32) / 255.0 - 0.5) / 0.5
    padded = np.zeros((target_h, max_w, 3), dtype=np.float32)
    padded[:, :new_w, :] = arr
    chw = np.transpose(padded, (2, 0, 1))[None, ...]

    input_name = _CAPTCHA_SESSION.get_inputs()[0].name
    logits = _CAPTCHA_SESSION.run(None, {input_name: chw})[0][0]
    preds = np.argmax(logits, axis=-1).tolist()

    charset = _CAPTCHA_META["charset"]
    chars, prev = [], -1
    for idx in preds:
        if idx != 0 and idx != prev and idx < len(charset):
            chars.append(charset[idx])
        prev = idx
    return {"text": "".join(chars), "model": _CAPTCHA_META["modelName"]}


def export_postman(project_dir: str | Path, out_file: str | Path, env_name: str | None = None) -> dict[str, Any]:
    """Export project specs & API endpoints as a Postman Collection v2.1 JSON."""
    root = Path(project_dir).resolve()
    cfg = load_project_config(root)
    env = cfg.get_env(env_name)
    items: list[dict[str, Any]] = []
    for sf in sorted((root / "specs").glob("*.yaml")):
        data = _load_yaml_or_json(sf.read_text(encoding="utf-8")) or {}
        folder_items = []
        for c in data.get("cases") or []:
            raw_url = str(c.get("url") or "/")
            full_url = raw_url if raw_url.startswith(("http://", "https://")) else f"{{{{base_url}}}}/{raw_url.lstrip('/')}"
            folder_items.append({
                "name": f"{c.get('id', '')} {c.get('title', '')}".strip(),
                "request": {
                    "method": str(c.get("method") or "GET").upper(),
                    "header": [{"key": "Content-Type", "value": "application/json"}],
                    "url": {"raw": full_url, "host": ["{{base_url}}"], "path": [p for p in raw_url.split("/") if p]},
                    "description": f"Expected: {c.get('expected', '')}",
                },
            })
        items.append({"name": data.get("module", sf.stem), "item": folder_items})

    collection = {
        "info": {
            "name": f"{cfg.project} ({env.name})",
            "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
        },
        "variable": [{"key": "base_url", "value": env.api_base_url or env.ui_base_url}],
        "item": items,
    }
    out = Path(out_file).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(collection, indent=2, ensure_ascii=False), encoding="utf-8")
    return {"ok": True, "format": "postman", "output": str(out), "folders": len(items)}


def export_selenium(project_dir: str | Path, out_file: str | Path, env_name: str | None = None) -> dict[str, Any]:
    """Export standalone Selenium Python test script from specs."""
    root = Path(project_dir).resolve()
    cfg = load_project_config(root)
    env = cfg.get_env(env_name)
    lines = [
        '"""Standalone Selenium regression script exported by autoSkill v3."""',
        "import os",
        "from selenium import webdriver",
        "from selenium.webdriver.chrome.options import Options",
        "",
        f'BASE_URL = os.environ.get("AUTOSKILL_UI_URL", "{env.ui_base_url}")',
        "",
        "def create_driver():",
        "    opts = Options()",
        '    opts.add_argument("--headless=new")',
        '    opts.add_argument("--no-sandbox")',
        "    if os.path.exists('/usr/bin/chromium'):",
        "        opts.binary_location = '/usr/bin/chromium'",
        "    return webdriver.Chrome(options=opts)",
        "",
    ]
    count = 0
    for sf in sorted((root / "specs").glob("*.yaml")):
        data = _load_yaml_or_json(sf.read_text(encoding="utf-8")) or {}
        for c in data.get("cases") or []:
            count += 1
            cid = "".join(ch if ch.isalnum() else "_" for ch in str(c.get("id", f"tc_{count}"))).lower()
            path = str(c.get("url") or "/")
            target = path if path.startswith(("http://", "https://")) else f'f"{{BASE_URL}}/{path.lstrip("/")}"'
            url_expr = f'"{path}"' if path.startswith(("http://", "https://")) else target
            lines.extend([
                f"def test_{cid}(driver):",
                f"    # {c.get('title', '')} | Expected: {c.get('expected', '')}",
                f"    driver.get({url_expr})",
                "    assert driver.title is not None",
                "",
            ])
    lines.extend([
        'if __name__ == "__main__":',
        "    drv = create_driver()",
        "    try:",
        "        for name, fn in list(globals().items()):",
        '            if name.startswith("test_") and callable(fn):',
        "                fn(drv)",
        '                print("PASS:", name)',
        "    finally:",
        "        drv.quit()",
    ])
    out = Path(out_file).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(lines), encoding="utf-8")
    return {"ok": True, "format": "selenium", "output": str(out), "cases": count}


def run_load_test(
    project_dir: str | Path,
    *,
    target_path: str = "/",
    users: int = 10,
    duration_s: int = 5,
    env_name: str | None = None,
) -> dict[str, Any]:
    """Run HTTP load test (Locust if available, else concurrent httpx worker) and persist metrics."""
    root = Path(project_dir).resolve()
    cfg = load_project_config(root)
    env = cfg.get_env(env_name)
    base = env.api_base_url or env.ui_base_url
    url = target_path if target_path.startswith(("http://", "https://")) else f"{base}/{target_path.lstrip('/')}"
    load_id = f"load-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:6]}"
    engine_used = "locust" if shutil.which("locust") else "httpx-pool"

    latencies: list[float] = []
    errors = 0
    t_end = time.perf_counter() + max(1, duration_s)

    if engine_used == "locust":
        with tempfile.TemporaryDirectory() as td:
            locustfile = Path(td) / "locustfile.py"
            csv_prefix = Path(td) / "stats"
            locustfile.write_text(
                "from locust import HttpUser, task\n"
                "class User(HttpUser):\n"
                "    @task\n"
                f"    def hit(self):\n        self.client.get('{target_path}', verify={not env.insecure_tls})\n",
                encoding="utf-8",
            )
            subprocess.run(
                ["locust", "-f", str(locustfile), "--headless", "-u", str(users), "-r", str(max(1, users)),
                 "-t", f"{duration_s}s", "--host", base, "--csv", str(csv_prefix)],
                capture_output=True, text=True, timeout=max(30, duration_s + 20),
            )
            stats_csv = Path(f"{csv_prefix}_stats.csv")
            if stats_csv.exists():
                rows = stats_csv.read_text(encoding="utf-8").splitlines()
                if len(rows) > 1:
                    cols = rows[-1].split(",")
                    total_req = int(cols[2])
                    fail_req = int(cols[3])
                    p50 = float(cols[4])
                    p95 = float(cols[11]) if len(cols) > 11 else p50
                    rps = float(cols[9]) if len(cols) > 9 else round(total_req / max(1, duration_s), 2)
                    summary = {"load_id": load_id, "engine": "locust", "url": url, "users": users, "duration_s": duration_s,
                               "requests": total_req, "failures": fail_req, "rps": rps, "p50_ms": p50, "p95_ms": p95}
                    StateDB(root / ".autoskill" / "state.db").record_load_run(cfg.project, env.name, summary)
                    return {"ok": True, **summary}
            engine_used = "httpx-pool"

    def worker() -> tuple[list[float], int]:
        import httpx
        lats, errs = [], 0
        with httpx.Client(verify=not env.insecure_tls, timeout=10.0) as client:
            while time.perf_counter() < t_end:
                t0 = time.perf_counter()
                try:
                    resp = client.get(url)
                    if resp.status_code >= 400:
                        errs += 1
                except Exception:
                    errs += 1
                lats.append((time.perf_counter() - t0) * 1000.0)
        return lats, errs

    with ThreadPoolExecutor(max_workers=min(64, max(1, users))) as pool:
        for lats, errs in pool.map(lambda _: worker(), range(max(1, users))):
            latencies.extend(lats)
            errors += errs

    total_req = len(latencies)
    lat_sorted = sorted(latencies) or [0.0]
    p50 = round(lat_sorted[int(0.50 * (len(lat_sorted) - 1))], 2)
    p95 = round(lat_sorted[int(0.95 * (len(lat_sorted) - 1))], 2)
    rps = round(total_req / max(1, duration_s), 2)
    summary = {"load_id": load_id, "engine": engine_used, "url": url, "users": users, "duration_s": duration_s,
               "requests": total_req, "failures": errors, "rps": rps, "p50_ms": p50, "p95_ms": p95}
    db = StateDB(root / ".autoskill" / "state.db")
    db.record_load_run(cfg.project, env.name, summary)
    db.close()
    return {"ok": True, **summary}
