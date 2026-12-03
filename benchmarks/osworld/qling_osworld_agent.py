"""Phase D: OSWorld 2.0 (osworld-v2.1) Qling Agent Wrapper.

Implements `reset()`, `predict(instruction, obs)`, and `close()` compatible with OSWorld `run_multienv.py`.
Uses persistent `qling gui-worker` stdio NDJSON for zero cold-start native multimodal vision,
interactive-first AT-SPI element extraction, coordinate-ruler JPEG grounding, pixel-diff
`SCREEN_UNCHANGED` guard, and deterministic `click_mark`/`double_click_mark`/`right_click_mark`/`hover_mark` macros.
"""

from __future__ import annotations

import json
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

_SHELL_APPS = {
    "gnome-shell",
    "gsd-wacom",
    "gsd-power",
    "gsd-keyboard",
    "gsd-color",
    "gsd-xsettings",
    "gsd-media-keys",
    "ibus-x11",
    "ibus-extension-gtk3",
    "evolution-alarm-notify",
    "xdg-desktop-portal-gtk",
}
_INTERACTIVE_ROLES = {
    "push-button",
    "toggle-button",
    "menu-item",
    "menu",
    "check-box",
    "radio-button",
    "entry",
    "text",
    "combo-box",
    "page-tab",
    "list-item",
    "table-cell",
    "link",
    "icon",
    "tree-item",
    "spin-button",
    "slider",
    "switch",
    "password-text",
    "document-frame",
}
_SKIP_CONTAINER_ROLES = {
    "panel",
    "filler",
    "frame",
    "scroll-pane",
    "viewport",
    "grouping",
    "section",
    "separator",
    "document-web",
    "canvas",
}
_WSLENV_VARS = (
    "QLING_PERMISSIONS_MODE",
    "QLING_TRUST_ALL_WORKSPACES",
    "QLING_RUN_DEADLINE_MS",
    "QLING_VISION_PROVIDER",
    "QLING_VISION_MODEL",
    "QLING_VISION_ENDPOINT",
)

OSWORLD_SYSTEM_PROMPT = """You are Qling Desktop Agent controlling a remote Ubuntu 22.04 desktop (1920x1080).

On each step you receive:
1. The current 1920x1080 screenshot with subtle cyan X/Y coordinate ruler labels along the edges (200..1800, 200..1000).
2. A compact Accessibility Tree list of interactive elements `[id] (app) role: label @(cx,cy) [WxH]`.
3. Recent action history and pixel-change percentage since the previous step.

Output ONLY a single JSON object (no markdown outside JSON):
{"thought": "<brief visual observation + next step>", "actions": ["..."]}

Allowed items in "actions":
- Grounded SoM macros (preferred when an exact matching element [id] is listed):
  - "click_mark(id)"
  - "double_click_mark(id)"
  - "right_click_mark(id)"
  - "hover_mark(id)"
- Exact pyautogui calls (read coordinates from the screenshot X/Y ruler grid when no mark matches):
  - "pyautogui.click(x, y)" / "pyautogui.doubleClick(x, y)" / "pyautogui.rightClick(x, y)" / "pyautogui.moveTo(x, y)"
  - "pyautogui.write('text', interval=0.02)" (ASCII text; follow with pyautogui.press('enter') when needed)
  - "pyautogui.hotkey('ctrl', 's')" / "pyautogui.hotkey('ctrl', 'h')" / "pyautogui.hotkey('ctrl', 'shift', 't')" / "pyautogui.hotkey('ctrl', 'l')"
  - "pyautogui.press('enter')" / "pyautogui.press('tab')" / "pyautogui.press('escape')"
  - "pyautogui.scroll(-5)" (negative=down, positive=up; move cursor over scrollable pane first if needed)
- Control tokens:
  - "WAIT" (wait for loading/animation)
  - "DONE" (ONLY when the current screenshot visibly confirms the task is 100% finished AND any edited file is saved)
  - "FAIL" (only if genuinely impossible)

Rules:
- Never output local bash/edit/read/write/vision_analyze tool calls; you ONLY act via the JSON "actions" array.
- Prefer reliable keyboard shortcuts when deterministic: Ctrl+S (save), Ctrl+H (find/replace), Ctrl+Shift+T (reopen closed tab), Ctrl+L (browser address bar), Ctrl+A (select all), LibreOffice Calc Name Box (top-left cell box) to jump directly to exact cells like E3.
- When a modal dialog (Open Folder, Save As, Paragraph Format) is open, interact with controls INSIDE the dialog first.
- In spreadsheets (LibreOffice Calc), read column/row headers carefully. Time values (e.g. 07:40) are stored as fractions of 24 hours, so multiply time*24*rate to get earned amount, verify there are no #VALUE!/#REF! errors, and press Ctrl+S.
- Emit 1-3 tightly coupled actions when deterministic, or 1 action when opening menus/dialogs so you can observe the updated UI.
- If SCREEN_UNCHANGED is reported, do NOT repeat the same action; inspect the screenshot grid and choose a different coordinate, mark, or keyboard shortcut.
- Visual verification gate: NEVER output "DONE" until the CURRENT screenshot proves the goal is complete and saved."""


def _is_wsl() -> bool:
    try:
        with open("/proc/version", "r", encoding="utf-8", errors="ignore") as f:
            return "microsoft" in f.read().lower()
    except OSError:
        return False


def build_wsl_env(base_env: Optional[Dict[str, str]] = None, deadline_ms: int = 60000) -> Dict[str, str]:
    """Build subprocess env with Qling permissions and WSLENV propagation for Win32 processes."""
    env = dict(base_env if base_env is not None else os.environ)
    env["QLING_PERMISSIONS_MODE"] = "allow"
    env["QLING_TRUST_ALL_WORKSPACES"] = "true"
    env["QLING_RUN_DEADLINE_MS"] = str(deadline_ms)

    existing = [p for p in env.get("WSLENV", "").split(":") if p]
    for var in _WSLENV_VARS:
        if var not in existing:
            existing.append(var)
    env["WSLENV"] = ":".join(existing)
    return env


def _parse_bounds(elem: ET.Element) -> Optional[Tuple[int, int, int, int, int, int]]:
    coord_raw = None
    size_raw = None
    for k, v in elem.attrib.items():
        lk = k.lower().split("}")[-1]
        if lk == "screencoord":
            coord_raw = v
        elif lk == "size":
            size_raw = v
    if not coord_raw or not size_raw:
        return None
    nums_c = re.findall(r"-?\d+", coord_raw)
    nums_s = re.findall(r"-?\d+", size_raw)
    if len(nums_c) < 2 or len(nums_s) < 2:
        return None
    x, y = int(nums_c[0]), int(nums_c[1])
    w, h = int(nums_s[0]), int(nums_s[1])
    if x < 0 or y < 0 or w <= 0 or h <= 0:
        return None
    return (x, y, w, h, x + w // 2, y + h // 2)


def _is_visible_elem(elem: ET.Element) -> bool:
    for k, v in elem.attrib.items():
        lk = k.lower().split("}")[-1]
        if lk in ("showing", "visible") and v.lower() == "false":
            return False
    return True


def extract_a11y_elements(
    ax_xml: str,
    max_chars: int = 7500,
    max_elements: int = 120,
) -> Tuple[str, List[Dict[str, Any]]]:
    """Extract interactive-first UI elements prioritizing foreground main-content/dialog items."""
    if not ax_xml or not isinstance(ax_xml, str):
        return "", []
    stripped = ax_xml.strip()
    if not stripped.startswith("<"):
        return stripped[:max_chars], []

    try:
        root = ET.fromstring(stripped)
    except ET.ParseError:
        return stripped[:max_chars], []

    fg_main: List[Dict[str, Any]] = []
    fg_chrome: List[Dict[str, Any]] = []
    shell_items: List[Dict[str, Any]] = []
    seen_points: List[Tuple[int, int, str]] = []

    top_children = [el for el in root] if root.tag.split("}")[-1] != "application" else [root]
    for app in top_children:
        app_tag = app.tag.split("}")[-1]
        app_name = (app.attrib.get("name") or app_tag).strip()
        is_shell = app_name.lower() in _SHELL_APPS

        for elem in app.iter():
            tag = elem.tag.split("}")[-1]
            if tag == "application":
                continue
            if not _is_visible_elem(elem):
                continue
            bounds = _parse_bounds(elem)
            if bounds is None:
                continue
            x, y, w, h, cx, cy = bounds
            name = (elem.attrib.get("name") or "").strip()
            text = (elem.text or "").strip()
            label = name or text
            if w >= 1800 and h >= 980:
                continue
            if tag in _SKIP_CONTAINER_ROLES and not label:
                continue
            if tag not in _INTERACTIVE_ROLES and not label:
                continue
            # Deduplicate near-identical overlapping elements within 4px
            if any(abs(cx - sx) <= 4 and abs(cy - sy) <= 4 and sl == label[:80] for sx, sy, sl in seen_points):
                continue
            seen_points.append((cx, cy, label[:80]))

            item = {
                "app": app_name,
                "tag": tag,
                "label": label[:80],
                "x": x,
                "y": y,
                "w": w,
                "h": h,
                "cx": cx,
                "cy": cy,
                "interactive": tag in _INTERACTIVE_ROLES,
            }
            if is_shell:
                shell_items.append(item)
            elif cx >= 180 and cy >= 110:
                fg_main.append(item)
            else:
                fg_chrome.append(item)

    fg_main.sort(key=lambda it: (0 if it["interactive"] else 1, it["y"], it["x"]))
    fg_chrome.sort(key=lambda it: (0 if it["interactive"] else 1, it["y"], it["x"]))
    shell_items.sort(key=lambda it: (0 if it["interactive"] else 1, it["y"], it["x"]))

    # Allocate foreground slots so main content/dialogs get >= 65% of foreground capacity
    fg_ordered: List[Dict[str, Any]] = []
    if fg_main or fg_chrome:
        main_cap = max(int(max_elements * 0.65), max_elements - len(fg_chrome) - 10)
        chrome_cap = max(12, int(max_elements * 0.25))
        fg_ordered.extend(fg_main[:main_cap])
        fg_ordered.extend(fg_chrome[:chrome_cap])

    has_fg = len(fg_ordered) > 0
    fg_budget = int(max_chars * 0.85) if has_fg else 0
    shell_budget = max_chars - fg_budget

    lines: List[str] = []
    boxes: List[Dict[str, Any]] = []
    mark_id = 1

    def _append_group(items: List[Dict[str, Any]], header: str, char_limit: int) -> None:
        nonlocal mark_id
        if not items or char_limit <= 0:
            return
        group_lines: List[str] = [header]
        used = len(header) + 1
        for item in items:
            if len(boxes) >= max_elements:
                break
            line = (
                f"[{mark_id}] ({item['app']}) {item['tag']}: "
                f"{item['label']} @({item['cx']},{item['cy']}) [{item['w']}x{item['h']}]"
            )
            if used + len(line) + 1 > char_limit:
                break
            group_lines.append(line)
            used += len(line) + 1
            boxes.append({**item, "id": mark_id})
            mark_id += 1
        if len(group_lines) > 1:
            lines.extend(group_lines)

    _append_group(fg_ordered, "--- Foreground Applications ---", fg_budget)
    _append_group(shell_items, "--- Desktop Shell / Dock ---", shell_budget)

    compacted = "\n".join(lines)
    if not compacted:
        return stripped[:max_chars], []
    return compacted[:max_chars], boxes


def compact_a11y_tree(ax_xml: str, max_chars: int = 7500) -> str:
    """Compact an OSWorld XML accessibility tree prioritizing foreground visible elements."""
    text, _ = extract_a11y_elements(ax_xml, max_chars=max_chars)
    return text


def to_host_path(path_str: str, is_windows_cli: bool) -> str:
    """Convert WSL `/mnt/<drive>/...` paths to `<DRIVE>:\\...` when invoking Windows node.exe."""
    if not is_windows_cli:
        return path_str
    m = re.match(r"^/mnt/([a-zA-Z])/(.*)$", path_str)
    if m:
        drive = m.group(1).upper()
        rest = m.group(2).replace("/", "\\")
        return f"{drive}:\\{rest}"
    return path_str


def save_observation_screenshot(obs: Dict[str, Any], work_dir: Path, step: int) -> Optional[str]:
    """Persist `obs['screenshot']` bytes to a PNG file if available."""
    raw = obs.get("screenshot")
    if not isinstance(raw, (bytes, bytearray)) or len(raw) == 0:
        return None
    work_dir.mkdir(parents=True, exist_ok=True)
    out_file = work_dir / f"step_{step:03d}.png"
    out_file.write_bytes(bytes(raw))
    return str(out_file)


def save_grounded_screenshot(
    obs: Dict[str, Any],
    work_dir: Path,
    step: int,
    boxes: Optional[List[Dict[str, Any]]] = None,
) -> Optional[str]:
    """Save lossless PNG and render a clean 1920x1080 JPEG with subtle 200px X/Y coordinate rulers."""
    raw_path = save_observation_screenshot(obs, work_dir, step)
    if raw_path is None:
        return None
    try:
        from PIL import Image, ImageDraw  # type: ignore
    except ImportError:
        return raw_path

    try:
        grid_path = work_dir / f"step_{step:03d}_grid.jpg"
        with Image.open(raw_path) as im:
            base = im.convert("RGBA")
            w, h = base.size
            overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            draw = ImageDraw.Draw(overlay)

            # Subtle dashed 200px coordinate lines so UI text remains crisp and readable
            for x in range(200, w, 200):
                for y_seg in range(0, h, 24):
                    draw.line([(x, y_seg), (x, min(h, y_seg + 10))], fill=(0, 210, 255, 65), width=1)
                lbl = str(x)
                pill_w = len(lbl) * 7 + 8
                draw.rectangle([x - pill_w // 2, 2, x + pill_w // 2, 16], fill=(12, 18, 28, 190))
                draw.text((x - pill_w // 2 + 4, 3), lbl, fill=(130, 240, 255, 240))
                draw.rectangle([x - pill_w // 2, h - 18, x + pill_w // 2, h - 4], fill=(12, 18, 28, 190))
                draw.text((x - pill_w // 2 + 4, h - 17), lbl, fill=(130, 240, 255, 240))

            for y in range(200, h, 200):
                for x_seg in range(0, w, 24):
                    draw.line([(x_seg, y), (min(w, x_seg + 10), y)], fill=(0, 210, 255, 65), width=1)
                lbl = str(y)
                pill_w = len(lbl) * 7 + 8
                draw.rectangle([2, y - 7, 2 + pill_w, y + 7], fill=(12, 18, 28, 190))
                draw.text((6, y - 6), lbl, fill=(130, 240, 255, 240))
                draw.rectangle([w - pill_w - 2, y - 7, w - 2, y + 7], fill=(12, 18, 28, 190))
                draw.text((w - pill_w + 2, y - 6), lbl, fill=(130, 240, 255, 240))

            composited = Image.alpha_composite(base, overlay).convert("RGB")
            composited.save(grid_path, format="JPEG", quality=85, optimize=True)
        return str(grid_path)
    except Exception:
        return raw_path


def save_annotated_screenshot(
    obs: Dict[str, Any],
    work_dir: Path,
    step: int,
    boxes: List[Dict[str, Any]],
) -> Optional[str]:
    """Backwards-compatible alias for `save_grounded_screenshot`."""
    return save_grounded_screenshot(obs, work_dir, step, boxes)


def compute_screen_diff_ratio(prev_path: Optional[str], curr_path: Optional[str]) -> Optional[float]:
    """Return ratio [0.0..1.0] of changed pixels between two screenshots (downsampled 320x180)."""
    if not prev_path or not curr_path:
        return None
    try:
        from PIL import Image, ImageChops  # type: ignore
    except ImportError:
        return None
    try:
        with Image.open(prev_path) as im1, Image.open(curr_path) as im2:
            g1 = im1.convert("L").resize((320, 180))
            g2 = im2.convert("L").resize((320, 180))
            diff = ImageChops.difference(g1, g2)
            pixels = list(diff.getdata())
            if not pixels:
                return None
            changed = sum(1 for p in pixels if p > 8)
            return changed / len(pixels)
    except Exception:
        return None


def extract_qling_result_meta(raw_stdout: str) -> Tuple[str, Optional[str], float, float]:
    """Extract (result_text, session_id, cost_usd, cache_hit_rate) from Qling `--json` NDJSON stdout."""
    result_text = ""
    session_id: Optional[str] = None
    cost_usd = 0.0
    cache_hit_rate = 0.0
    for line in (raw_stdout or "").splitlines():
        s = line.strip()
        if not s.startswith("{"):
            continue
        try:
            obj = json.loads(s)
        except json.JSONDecodeError:
            continue
        if isinstance(obj.get("sessionId"), str) and obj["sessionId"]:
            session_id = obj["sessionId"]
        if obj.get("type") == "result":
            if isinstance(obj.get("result"), str):
                result_text = obj["result"]
            sess = obj.get("session")
            if isinstance(sess, dict) and isinstance(sess.get("id"), str) and sess["id"]:
                session_id = sess["id"]
            usage = obj.get("usage")
            if isinstance(usage, dict):
                raw_cost = usage.get("costUsd")
                if raw_cost is not None:
                    try:
                        cost_usd = float(raw_cost)
                    except (TypeError, ValueError):
                        pass
                raw_cache = usage.get("cacheHitRate")
                if raw_cache is not None:
                    try:
                        cache_hit_rate = float(raw_cache)
                    except (TypeError, ValueError):
                        pass
    return (result_text or (raw_stdout or "")), session_id, cost_usd, cache_hit_rate


def _clamp_pyautogui_coords(action: str, width: int = 1920, height: int = 1080) -> str:
    """Clamp numeric (x, y) arguments in `pyautogui.click/moveTo/dragTo` within screen bounds."""
    m = re.match(
        r"^(pyautogui\.(?:click|moveTo|doubleClick|rightClick|dragTo)\()\s*(-?\d+)\s*,\s*(-?\d+)([\s\S]*\))$",
        action,
    )
    if not m:
        return action
    x = max(0, min(width - 1, int(m.group(2))))
    y = max(0, min(height - 1, int(m.group(3))))
    return f"{m.group(1)}{x}, {y}{m.group(4)}"


def resolve_som_action(
    action: str,
    boxes_by_id: Optional[Dict[int, Dict[str, Any]]] = None,
    screen_size: Tuple[int, int] = (1920, 1080),
) -> str:
    """Resolve `click_mark(id)` / `double_click_mark(id)` / `right_click_mark(id)` / `hover_mark(id)` deterministically."""
    w, h = screen_size
    s = str(action).strip()
    m = re.match(r"^(click_mark|double_click_mark|right_click_mark|hover_mark)\(\s*(\d+)\s*\)$", s)
    if m and boxes_by_id:
        op, mark_id = m.group(1), int(m.group(2))
        box = boxes_by_id.get(mark_id)
        if box is not None:
            cx = max(0, min(w - 1, int(box["cx"])))
            cy = max(0, min(h - 1, int(box["cy"])))
            fn = {
                "click_mark": "click",
                "double_click_mark": "doubleClick",
                "right_click_mark": "rightClick",
                "hover_mark": "moveTo",
            }[op]
            return f"pyautogui.{fn}({cx}, {cy})"
    return _clamp_pyautogui_coords(s, w, h)


def parse_qling_osworld_response(
    raw_text: str,
    screen_size: Tuple[int, int] = (1920, 1080),
    boxes_by_id: Optional[Dict[int, Dict[str, Any]]] = None,
) -> Tuple[List[str], str]:
    """Parse `(actions, thought)` from either gui-worker response text or `qling run --json` stdout."""
    text = raw_text.strip()
    if any(
        line.strip().startswith('{"schemaVersion"')
        or '"type":"result"' in line
        or '"type": "result"' in line
        for line in text.splitlines()
    ):
        extracted, _, _, _ = extract_qling_result_meta(text)
        if extracted:
            text = extracted.strip()
    if not text:
        return ["WAIT"], ""

    candidates: List[str] = [text]
    for m in re.finditer(r"```(?:json|python)?\s*([\s\S]*?)```", text):
        candidates.insert(0, m.group(1).strip())
    brace_match = re.search(r"\{[\s\S]*\}", text)
    if brace_match:
        candidates.append(brace_match.group(0))

    for cand in candidates:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict) and isinstance(obj.get("actions"), list):
                thought = str(obj.get("thought") or "").strip()
                cleaned = [
                    resolve_som_action(str(a), boxes_by_id, screen_size)
                    for a in obj["actions"]
                    if str(a).strip()
                ]
                if cleaned:
                    return cleaned, thought
        except Exception:
            pass

    mark_actions = re.findall(r"(?:click_mark|double_click_mark|right_click_mark|hover_mark)\(\s*\d+\s*\)", text)
    if mark_actions:
        return [resolve_som_action(a, boxes_by_id, screen_size) for a in mark_actions], ""

    py_actions = re.findall(r"pyautogui\.[A-Za-z_]+\([^\n\r]*?\)", text)
    if py_actions:
        return [resolve_som_action(a, boxes_by_id, screen_size) for a in py_actions], ""

    upper = text.upper()
    if re.search(r"\bDONE\b", upper):
        return ["DONE"], ""
    if re.search(r"\bFAIL\b", upper):
        return ["FAIL"], ""
    return ["WAIT"], ""


def parse_qling_osworld_actions(
    raw_stdout: str,
    screen_size: Tuple[int, int] = (1920, 1080),
    boxes_by_id: Optional[Dict[int, Dict[str, Any]]] = None,
) -> List[str]:
    """Parse OSWorld pyautogui / SoM / DONE / FAIL / WAIT actions from Qling output."""
    actions, _ = parse_qling_osworld_response(raw_stdout, screen_size, boxes_by_id)
    return actions


def detect_action_loop(trajectory: List[Dict[str, Any]], window: int = 2) -> Optional[str]:
    """Return a corrective hint if the last `window` steps repeated the exact same actions."""
    if len(trajectory) < window:
        return None
    recent = [tuple(step.get("actions") or []) for step in trajectory[-window:]]
    if len(set(recent)) == 1 and recent[0]:
        return (
            f"LOOP GUARD: Your last {window} steps repeated identical actions {list(recent[0])}. "
            "Do NOT repeat them. Inspect the screenshot grid, choose a different element/coordinate, "
            "or use keyboard shortcuts (`pyautogui.hotkey(...)`)."
        )
    return None


def _resolve_qling_cmd(qling_bin: str, qling_cmd: Optional[List[str]]) -> Tuple[List[str], bool]:
    if qling_cmd:
        cmd = list(qling_cmd)
        is_win = any(part.endswith(".exe") or part.startswith("/mnt/") for part in cmd)
        return cmd, is_win
    win_node = "/mnt/c/nvm4w/nodejs/node.exe"
    win_entry = r"D:\Projects\Active\AI\qling\dist\index.js"
    if _is_wsl() and os.path.exists(win_node):
        return [win_node, win_entry], True
    found = shutil.which(qling_bin)
    if found:
        return [found], found.startswith("/mnt/") or found.endswith(".exe")
    if os.path.exists(win_node):
        return [win_node, win_entry], True
    return [qling_bin], False


class _QlingGuiWorkerClient:
    """Manages a persistent `qling gui-worker` stdio NDJSON subprocess."""

    def __init__(self, qling_cmd: List[str], model: str = "default") -> None:
        self.qling_cmd = list(qling_cmd)
        self.model = model
        self._proc: Optional[subprocess.Popen[str]] = None
        self._stdout_queue: queue.Queue[Optional[str]] = queue.Queue()
        self._reader_thread: Optional[threading.Thread] = None
        self._seq = 0

    def _start(self) -> None:
        self.close()
        cmd = [*self.qling_cmd, "gui-worker"]
        if self.model and self.model != "default":
            cmd.extend(["--model", self.model])
        env = build_wsl_env(deadline_ms=120000)
        self._stdout_queue = queue.Queue()
        self._proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=env,
        )

        def _pump() -> None:
            assert self._proc is not None and self._proc.stdout is not None
            try:
                for line in self._proc.stdout:
                    self._stdout_queue.put(line)
            finally:
                self._stdout_queue.put(None)

        self._reader_thread = threading.Thread(target=_pump, daemon=True)
        self._reader_thread.start()
        ready = self._read_json_line(timeout=30.0)
        if not ready or ready.get("type") != "ready":
            raise RuntimeError(f"qling gui-worker failed to become ready: {ready}")

    def _ensure_alive(self) -> None:
        if self._proc is None or self._proc.poll() is not None:
            self._start()

    def _read_json_line(self, timeout: float) -> Optional[Dict[str, Any]]:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            remaining = max(0.05, deadline - time.monotonic())
            try:
                line = self._stdout_queue.get(timeout=remaining)
            except queue.Empty:
                return None
            if line is None:
                return None
            s = line.strip()
            if not s.startswith("{"):
                continue
            try:
                return json.loads(s)
            except json.JSONDecodeError:
                continue
        return None

    def _request(self, payload: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        self._ensure_alive()
        assert self._proc is not None and self._proc.stdin is not None
        self._seq += 1
        req_id = f"req-{self._seq}"
        payload_with_id = {"id": req_id, **payload}
        self._proc.stdin.write(json.dumps(payload_with_id, ensure_ascii=False) + "\n")
        self._proc.stdin.flush()
        resp = self._read_json_line(timeout=timeout)
        if resp is None:
            self.close()
            raise TimeoutError(f"qling gui-worker timed out after {timeout}s for op={payload.get('op')}")
        return resp

    def reset(self, system_prompt: str, max_recent_images: int = 2) -> Dict[str, Any]:
        return self._request(
            {"op": "reset", "systemPrompt": system_prompt, "maxRecentImages": max_recent_images},
            timeout=20.0,
        )

    def step(self, text: str, image_paths: Optional[List[str]] = None, timeout: float = 150.0) -> Dict[str, Any]:
        images = [{"path": p, "detail": "high"} for p in (image_paths or []) if p]
        return self._request({"op": "step", "text": text, "images": images}, timeout=timeout)

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        try:
            if proc.poll() is None and proc.stdin is not None:
                proc.stdin.write('{"op":"shutdown"}\n')
                proc.stdin.flush()
                proc.stdin.close()
                proc.wait(timeout=3.0)
        except Exception:
            try:
                proc.terminate()
                proc.wait(timeout=2.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass


class QlingOSWorldAgent:
    """Bridges OSWorld 2.0 multi-env observations to Qling native multimodal gui-worker."""

    def __init__(
        self,
        model: str = "default",
        qling_bin: str = "qling",
        qling_cmd: Optional[List[str]] = None,
        screenshot_dir: Optional[str] = None,
        screen_size: Tuple[int, int] = (1920, 1080),
        max_recent_images: int = 2,
        executor: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        self.model = model
        self.qling_bin = qling_bin
        self.qling_cmd, self.is_windows_cli = _resolve_qling_cmd(qling_bin, qling_cmd)
        self.screenshot_dir = Path(screenshot_dir) if screenshot_dir else Path(tempfile.gettempdir()) / "qling_osworld_obs"
        self.screen_size = screen_size
        self.max_recent_images = max(1, max_recent_images)
        self.executor = executor
        self.steps = 0
        self.session_id: Optional[str] = None
        self.trajectory: List[Dict[str, Any]] = []
        self.total_cost_usd = 0.0
        self._prev_raw_shot_path: Optional[str] = None
        self._worker: Optional[_QlingGuiWorkerClient] = (
            None if executor is not None else _QlingGuiWorkerClient(self.qling_cmd, model=self.model)
        )

    def reset(self, runtime_logger: Any = None) -> None:
        self.steps = 0
        self.session_id = None
        self.trajectory = []
        self.total_cost_usd = 0.0
        self._prev_raw_shot_path = None
        if self._worker is not None:
            res = self._worker.reset(OSWORLD_SYSTEM_PROMPT, max_recent_images=self.max_recent_images)
            self.session_id = res.get("sessionId")
        if runtime_logger is not None and hasattr(runtime_logger, "info"):
            runtime_logger.info("QlingOSWorldAgent reset")

    def close(self) -> None:
        if self._worker is not None:
            self._worker.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    def predict(self, instruction: str, obs: Dict[str, Any]) -> Dict[str, Any]:
        self.steps += 1
        started = time.monotonic()
        screen_diff_pct: Optional[float] = None
        thought = ""

        if self.executor is not None:
            result = self.executor(instruction, obs)
        else:
            assert self._worker is not None
            ax, boxes = extract_a11y_elements(
                str(obs.get("accessibility_tree", "")),
                max_chars=7500,
                max_elements=120,
            )
            boxes_by_id = {int(b["id"]): b for b in boxes}
            shot_path = save_grounded_screenshot(obs, self.screenshot_dir, self.steps, boxes)
            raw_shot_path = str(self.screenshot_dir / f"step_{self.steps:03d}.png")
            diff_ratio = compute_screen_diff_ratio(
                self._prev_raw_shot_path,
                raw_shot_path if os.path.exists(raw_shot_path) else None,
            )
            if os.path.exists(raw_shot_path):
                self._prev_raw_shot_path = raw_shot_path
            if diff_ratio is not None:
                screen_diff_pct = round(diff_ratio * 100.0, 2)

            host_shot = to_host_path(shot_path, self.is_windows_cli) if shot_path else ""
            recent = self.trajectory[-5:]
            recent_summary = (
                "\n".join(f"Step {r['step']}: {r['actions']}" for r in recent)
                if recent
                else "(none yet)"
            )
            diff_line = (
                f"Screen change since previous step: {screen_diff_pct:.2f}% pixels changed.\n"
                if screen_diff_pct is not None
                else ""
            )
            unchanged_warning = ""
            if (
                screen_diff_pct is not None
                and screen_diff_pct < 0.15
                and recent
                and recent[-1].get("actions") != ["WAIT"]
            ):
                unchanged_warning = (
                    "WARNING: SCREEN_UNCHANGED (<0.15% pixels changed after your last action). "
                    "Your previous click/key did not visibly alter the UI. Check exact coordinates on the grid, "
                    "ensure the target window/dialog is focused, or use a keyboard shortcut.\n"
                )
            loop_warning = detect_action_loop(self.trajectory)
            loop_block = f"WARNING: {loop_warning}\n" if loop_warning else ""

            step_text = (
                f"[OSWorld Step {self.steps}] Task: {instruction}\n"
                f"{diff_line}{unchanged_warning}{loop_block}"
                f"Recent actions:\n{recent_summary}\n"
                f"Accessibility Elements ({len(boxes)} marks):\n{ax}\n\n"
                'Respond with ONLY JSON: {"thought": "...", "actions": [...]}.'
            )

            img_arg = [host_shot] if host_shot else None
            try:
                resp = self._worker.step(step_text, img_arg, timeout=150.0)
            except TimeoutError:
                # Re-initialize worker once on a single slow LLM response instead of failing the task
                self._worker.reset(OSWORLD_SYSTEM_PROMPT, max_recent_images=self.max_recent_images)
                resp = self._worker.step(step_text, img_arg, timeout=150.0)
            if resp.get("sessionId"):
                self.session_id = str(resp["sessionId"])
            raw_text = str(resp.get("text") or "")
            if not resp.get("ok"):
                err_msg = str(resp.get("error") or raw_text or "worker error")
                status = resp.get("status")
                if status in (401, 403) or any(
                    tok in err_msg for tok in ("needs_login", "重新授权", "401", "403", "QLING_API_KEY_MISSING")
                ):
                    raise RuntimeError(f"Auth error from qling gui-worker: {err_msg}")
            if not resp.get("ok") and not raw_text:
                parsed_actions, thought = ["WAIT"], f"worker error: {resp.get('error') or 'worker error'}"
            else:
                parsed_actions, thought = parse_qling_osworld_response(
                    raw_text, self.screen_size, boxes_by_id
                )

            usage = resp.get("usage") if isinstance(resp.get("usage"), dict) else {}
            cost_usd = float(usage.get("costUsd") or 0.0)
            cache_hit = float(usage.get("cacheHitRate") or 0.0)
            result = {
                "actions": parsed_actions,
                "thought": thought,
                "cost_usd": cost_usd,
                "cache_hit_rate": cache_hit,
                "raw_stdout": raw_text,
                "returncode": 0 if resp.get("ok") else 1,
            }

        duration_ms = int((time.monotonic() - started) * 1000)
        self.total_cost_usd += float(result.get("cost_usd", 0.0))
        actions = result.get("actions") or ["WAIT"]
        record = {
            "step": self.steps,
            "duration_ms": duration_ms,
            "actions": actions,
            "thought": result.get("thought", thought),
            "screen_diff_pct": screen_diff_pct,
            "cache_hit_rate": float(result.get("cache_hit_rate", 0.0)),
        }
        self.trajectory.append(record)
        return {
            "actions": actions,
            "telemetry": record,
        }
