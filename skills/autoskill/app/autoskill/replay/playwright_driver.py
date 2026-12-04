"""Playwright driver for the shared UI replay loop."""
from __future__ import annotations

import json
import os
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

from .. import browser_temp, paths, sessions
from . import ir
from .tabs import playwright_tabs

DOM_JS = Path(__file__).with_name("dom.js").read_text(encoding="utf-8")

SCROLL_INTO_VIEW_JS = """el => {
  const rect = el.getBoundingClientRect();
  if (!rect.width && !rect.height) return false;
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const vw = win ? win.innerWidth : doc.documentElement.clientWidth;
  const vh = win ? win.innerHeight : doc.documentElement.clientHeight;
  const outside = rect.top < 0 || rect.bottom > vh || rect.left < 0 || rect.right > vw;
  let covered = false;
  if (!outside) {
    const cx = Math.min(Math.max(rect.left + rect.width / 2, 0), Math.max(vw - 1, 0));
    const cy = Math.min(Math.max(rect.top + rect.height / 2, 0), Math.max(vh - 1, 0));
    const root = el.getRootNode && el.getRootNode();
    const hit = (root && typeof root.elementFromPoint === 'function' ? root.elementFromPoint(cx, cy) : null)
      || doc.elementFromPoint(cx, cy);
    const related = (a, b) => {
      if (!a || !b) return true;
      if (a === b || a.contains(b) || b.contains(a)) return true;
      let cur = a;
      while (cur) {
        const r = cur.getRootNode && cur.getRootNode();
        if (!r || !r.host) break;
        cur = r.host;
        if (cur === b || cur.contains(b) || b.contains(cur)) return true;
      }
      return false;
    };
    if (hit && !related(el, hit)) {
      let cur = hit;
      while (cur && cur.nodeType === 1) {
        const pos = win ? win.getComputedStyle(cur).position : '';
        if (pos === 'fixed' || pos === 'sticky') {
          covered = true;
          break;
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
    }
  }
  if (outside || covered) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return true;
  }
  return false;
}"""


def scroll_target_into_view(node) -> bool:
    """Center an element when outside the viewport or under a fixed/sticky bar, without forcing clicks."""
    from playwright.sync_api import Error as PlaywrightError

    try:
        return bool(node.evaluate(SCROLL_INTO_VIEW_JS))
    except PlaywrightError:
        return False


class PlaywrightAction:
    """Let a recorded self-close reach tab synchronization and the surviving page's assertions."""

    def __init__(self, page, tabs, change):
        self.page, self.tabs, self.change = page, tabs, change or {}

    def __enter__(self):
        return self

    def __exit__(self, _kind, error, _traceback):
        from playwright.sync_api import Error as PlaywrightError

        if not isinstance(error, PlaywrightError) or type(error).__name__ != "TargetClosedError":
            return False
        closed = [self.tabs.known.get(tab) for tab in self.change.get("closed", [])]
        active = self.tabs.known.get(self.change.get("active"))
        browser = self.page.context.browser
        return (self.page in closed and self.page.is_closed() and browser is not None and browser.is_connected()
                and active is not None and active is not self.page and active in self.page.context.pages and not active.is_closed())


class PlaywrightDriver:
    name = "playwright"

    def __init__(self, config: dict, headless: bool | None = None):
        from playwright.sync_api import Error as PlaywrightError
        from playwright.sync_api import sync_playwright

        headless = not paths.headed() if headless is None else headless
        if problem := paths.browser_display_problem(headed=not headless):
            raise ValueError(problem)
        self.config = config
        self.allowed = list(config.get("allowed_origins", []))
        self.timeout_ms = int(float(config.get("timeout_seconds", 20)) * 1000)
        self.load_ms = int(float(config.get("page_load_seconds", 90)) * 1000)
        self.headless = headless
        options = {"headless": headless, "args": [*paths.QUIET_CHROME_ARGS, *([] if headless else ["--start-maximized"])]}
        runtime = config.get("_execution_runtime")
        chosen, ours = ((runtime.get("browser"), runtime.get("fallback_browser")) if runtime is not None
                        else (paths.chrome(), paths.chrome(bundled=True)))
        if not (chosen or ours):
            raise ValueError(paths.missing_chrome_message())
        options["executable_path"] = chosen or ours
        self._pw = sync_playwright().start()
        self._temp_folder = None
        try:
            environment = dict(os.environ)
            self._temp_folder = browser_temp.prepare(environment)
            if self._temp_folder:
                options["env"] = environment
            try:
                self.browser = self._pw.chromium.launch(**options)
            except PlaywrightError:
                if not ours or ours == options["executable_path"]:
                    raise
                self.browser = self._pw.chromium.launch(**{**options, "executable_path": ours})  # the user's Chrome would not start
        except Exception:
            try:
                self._pw.stop()
            finally:
                browser_temp.release(self._temp_folder)
            raise
        self.context = None
        self.page = None
        self.blocked: list[str] = []

    @classmethod
    def attached(cls, page, config: dict):
        """Use the recording's owned page without taking ownership of the browser."""
        driver = cls.__new__(cls)
        driver.config = config
        driver.timeout_ms = int(float(config.get("timeout_seconds", 20)) * 1000)
        driver.load_ms = int(float(config.get("page_load_seconds", 90)) * 1000)
        driver.page = page
        page.set_default_timeout(driver.timeout_ms)
        page.on("dialog", lambda dialog: dialog.accept())
        driver.tabs = playwright_tabs(page)
        driver.blocked = []
        return driver

    # --- lifecycle ---------------------------------------------------
    def reset(self, state: dict | None = None, *, target_url: str | None = None) -> None:
        """Start a clean browser context, optionally with a saved login state."""
        if self.context:
            self.context.close()
        resolved_target = target_url or self.config.get("base_url")
        prepared = state
        if isinstance(state, dict) and isinstance(resolved_target, str) and resolved_target.startswith(("http://", "https://")):
            parsed = urlsplit(resolved_target)
            if parsed.scheme in ("http", "https") and parsed.netloc:
                target_origin = f"{parsed.scheme}://{parsed.netloc}"
                existing_origins = {
                    entry.get("origin") for entry in state.get("origins", []) if isinstance(entry, dict)
                }
                existing_ss = state.get("_session_storage") if isinstance(state.get("_session_storage"), dict) else {}
                if target_origin not in existing_origins or (existing_ss and target_origin not in existing_ss):
                    prepared = sessions.clone_state_for_origin(state, resolved_target)
        session_storage_map = None
        clean_state = prepared
        if isinstance(prepared, dict) and "_session_storage" in prepared:
            session_storage_map = prepared.get("_session_storage")
            clean_state = {key: value for key, value in prepared.items() if key != "_session_storage"}
        # a visible window is maximised and the page fills it; without a window the page is a full-size screen
        size = {"viewport": {"width": 1920, "height": 1080}} if self.headless else {"no_viewport": True}
        self.context = self.browser.new_context(
            storage_state=clean_state, ignore_https_errors=ir.ignore_https_errors(self.config, resolved_target), **size)
        if isinstance(session_storage_map, dict) and session_storage_map:
            payload = json.dumps(session_storage_map, ensure_ascii=False)
            self.context.add_init_script(
                "(() => {"
                f" const data = {payload};"
                " const items = data[window.location.origin];"
                " if (!items) return;"
                " for (const [k, v] of Object.entries(items)) {"
                "   if (window.sessionStorage.getItem(k) === null) window.sessionStorage.setItem(k, String(v));"
                " }"
                "})();"
            )
        self.context.on("dialog", lambda dialog: dialog.accept())  # confirm() before a delete must not cancel it
        self.context.set_default_timeout(self.timeout_ms)
        self.page = self.context.new_page()
        self.tabs = playwright_tabs(self.page)
        self.blocked = []

    def storage_state(self) -> dict:
        state = self.context.storage_state()
        if self.page is not None:
            with suppress(Exception):
                captured = self.page.evaluate(
                    "() => ({origin: window.location.origin, items: Object.fromEntries(Object.entries(window.sessionStorage))})"
                )
                if (
                    isinstance(captured, dict)
                    and isinstance(captured.get("origin"), str)
                    and captured["origin"].startswith(("http://", "https://"))
                    and isinstance(captured.get("items"), dict)
                    and captured["items"]
                ):
                    state["_session_storage"] = {
                        captured["origin"]: {str(k): str(v) for k, v in captured["items"].items()}
                    }
        return state

    def close(self) -> None:
        try:
            if self.context:
                self.context.close()
            self.browser.close()
        finally:
            try:
                self._pw.stop()
            finally:
                browser_temp.release(self._temp_folder)

    # --- page --------------------------------------------------------
    def tab_action(self, step: dict, timeout: float) -> None:
        self.page = self.tabs.action(step, timeout)

    def sync_tabs(self, change: dict, timeout: float) -> None:
        self.page = self.tabs.sync(change, timeout)

    def action_scope(self, step: dict):
        return PlaywrightAction(self.page, self.tabs, step.get("tabs"))

    def goto(self, url: str) -> None:
        self.page.goto(url, wait_until="domcontentloaded", timeout=self.load_ms)

    def reload(self) -> None:
        self.page.reload(wait_until="domcontentloaded", timeout=self.load_ms)

    def url(self) -> str:
        return self.page.url

    def title(self) -> str:
        return self.page.title()

    def screenshot(self, path: Path) -> None:
        masks = [self.page.locator("input[type=password]")]
        masks += [self.page.locator(css) for css in self.config.get("screenshot_masks", [])]
        self.page.screenshot(path=str(path), full_page=True, mask=masks)

    # --- elements ----------------------------------------------------
    @staticmethod
    def _query(root, locator: dict):
        from .ui import LOCATOR, StepError

        try:
            result = root.evaluate_handle("(root, locator) => (" + DOM_JS + ")(root).find(locator)", locator)
            try:
                return [handle.as_element() for handle in result.get_properties().values()]
            finally:
                result.dispose()
        except Exception as error:
            message = str(error).splitlines()[0]
            if "业务目标不唯一：" in message:
                message = message[message.index("业务目标不唯一："):]
            raise StepError(LOCATOR, "定位读取失败：" + message) from error

    def _root(self, path: list):
        """Re-enter every frame/root from the active tab, never reusing a stale element."""
        from .ui import LOCATOR, StepError

        frame = self.page.main_frame
        root = frame.evaluate_handle("document")
        try:
            for index, segment in enumerate(path, 1):
                node = None
                for candidate in segment["locators"]:
                    matches = self._query(root, candidate)
                    wanted = candidate.get("nth", 0)
                    node = matches[wanted] if len(matches) > wanted else None
                    for match in matches:
                        if match is not node:
                            match.dispose()
                    if node is not None:
                        break
                if node is None:
                    raise StepError(LOCATOR, f"第 {index} 层 {segment['kind']} 上下文未找到，不能判断目标元素不存在")
                try:
                    if segment["kind"] == "frame":
                        frame = node.content_frame()
                        if frame is None:
                            raise StepError(LOCATOR, f"第 {index} 层上下文不是已加载的 iframe")
                        next_root = frame.evaluate_handle("document")
                    else:
                        next_root = node.evaluate_handle("el => el.shadowRoot")
                        if next_root.evaluate("root => root === null"):
                            next_root.dispose()
                            raise StepError(LOCATOR, f"第 {index} 层没有开放的 Shadow DOM；不支持 closed 模式")
                finally:
                    node.dispose()
                root.dispose()
                root = next_root
            return frame, root
        except Exception as error:
            root.dispose()
            if isinstance(error, StepError):
                raise
            raise StepError(LOCATOR, "定位上下文读取失败：" + type(error).__name__) from error

    def _all(self, locator: dict):
        _, root = self._root(locator.get("context", []))
        try:
            return self._query(root, locator)
        finally:
            root.dispose()

    def _one(self, locator: dict):
        from .ui import LOCATOR, StepError

        found = self._all(locator)
        index = locator.get("nth", 0)
        node = found[index] if len(found) > index else None
        for item in found:
            if item is not node:
                item.dispose()
        if node is None:
            raise StepError(LOCATOR, "页面上找不到：" + ir.describe_locator(locator))
        return node

    def count(self, locator: dict) -> int:
        found = self._all(locator)
        try:
            return len(found)
        finally:
            for node in found:
                node.dispose()

    def read(self, locator: dict, what: str, arg: str | None = None):
        node = self._one(locator)
        try:
            if what == "visible":
                return node.is_visible()
            if what == "checked":
                return node.is_checked()
            if what == "value":
                return node.input_value()
            if what == "attribute":
                return node.get_attribute(arg)
            return node.evaluate("el => el.innerText ?? el.textContent ?? ''")
        finally:
            node.dispose()

    def image(self, locator: dict) -> bytes:
        """The element as the user sees it (PNG), for reading a captcha."""
        node = self._one(locator)
        try:
            return node.screenshot()
        finally:
            node.dispose()

    def act(self, locator: dict, op: str, value) -> None:
        node = self._one(locator)
        try:
            scroll_target_into_view(node)
            if op == "fill":
                node.fill(value)
            elif op == "type":
                node.type(value)
            elif op == "select":
                node.select_option(value)
            else:
                getattr(node, op)()  # click, dblclick, hover, check, uncheck
        finally:
            node.dispose()

    def focus_hint(self):
        from playwright.sync_api import Error

        try:
            return self.page.evaluate("() => (" + DOM_JS + ")().focusHint()")
        except Error:  # Navigation may temporarily replace the document being observed.
            return None

    def press(self, locator: dict | None, key: str) -> None:
        if locator:
            node = self._one(locator)
            try:
                node.press(key)
            finally:
                node.dispose()
        else:
            self.page.keyboard.press(key)
