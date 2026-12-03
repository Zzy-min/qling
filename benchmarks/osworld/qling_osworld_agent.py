"""Phase D: OSWorld 2.0 (osworld-v2.1) Qling Agent Wrapper.

Implements `reset()` and `predict(instruction, obs)` compatible with OSWorld `run_multienv.py`.
Supports WSL2->Win32 `WSLENV` permission propagation, foreground-first accessibility tree
extraction, Set-of-Mark (SoM) screenshot annotation + `vision_analyze`, `--resume` session
rotation, action loop detection, and graceful timeout handling.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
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
_WSLENV_VARS = (
    "QLING_PERMISSIONS_MODE",
    "QLING_TRUST_ALL_WORKSPACES",
    "QLING_RUN_DEADLINE_MS",
    "QLING_VISION_PROVIDER",
    "QLING_VISION_MODEL",
    "QLING_VISION_ENDPOINT",
)


def _is_wsl() -> bool:
    try:
        with open("/proc/version", "r", encoding="utf-8", errors="ignore") as f:
            return "microsoft" in f.read().lower()
    except OSError:
        return False


def build_wsl_env(base_env: Optional[Dict[str, str]] = None, deadline_ms: int = 75000) -> Dict[str, str]:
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


def extract_a11y_elements(ax_xml: str, max_chars: int = 6000) -> Tuple[str, List[Dict[str, Any]]]:
    """Extract visible UI elements prioritizing foreground non-shell apps, returning (text, boxes)."""
    if not ax_xml or not isinstance(ax_xml, str):
        return "", []
    stripped = ax_xml.strip()
    if not stripped.startswith("<"):
        return stripped[:max_chars], []

    try:
        root = ET.fromstring(stripped)
    except ET.ParseError:
        return stripped[:max_chars], []

    fg_items: List[Dict[str, Any]] = []
    shell_items: List[Dict[str, Any]] = []

    top_children = [el for el in root] if root.tag.split("}")[-1] != "application" else [root]
    for app in top_children:
        app_tag = app.tag.split("}")[-1]
        app_name = (app.attrib.get("name") or app_tag).strip()
        is_shell = app_name.lower() in _SHELL_APPS
        target = shell_items if is_shell else fg_items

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
            # Skip full-screen container frames or tiny 1px dividers without labels
            name = (elem.attrib.get("name") or "").strip()
            text = (elem.text or "").strip()
            label = name or text
            if not label and tag in ("panel", "filler", "frame", "scroll-pane", "viewport"):
                continue
            if w >= 1900 and h >= 1060 and not label:
                continue

            target.append({
                "app": app_name,
                "tag": tag,
                "label": label[:80],
                "x": x,
                "y": y,
                "w": w,
                "h": h,
                "cx": cx,
                "cy": cy,
            })

    fg_budget = int(max_chars * 0.80) if fg_items else 0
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

    _append_group(fg_items, "--- Foreground Applications ---", fg_budget)
    _append_group(shell_items, "--- Desktop Shell / Dock ---", shell_budget)

    compacted = "\n".join(lines)
    if not compacted:
        return stripped[:max_chars], []
    return compacted[:max_chars], boxes


def compact_a11y_tree(ax_xml: str, max_chars: int = 6000) -> str:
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


def save_annotated_screenshot(
    obs: Dict[str, Any],
    work_dir: Path,
    step: int,
    boxes: List[Dict[str, Any]],
) -> Optional[str]:
    """Save raw screenshot and (if PIL + boxes exist) render Set-of-Mark numbered overlay PNG."""
    raw_path = save_observation_screenshot(obs, work_dir, step)
    if raw_path is None or not boxes:
        return raw_path
    try:
        from PIL import Image, ImageDraw  # type: ignore
    except ImportError:
        return raw_path

    try:
        som_path = work_dir / f"step_{step:03d}_som.png"
        with Image.open(raw_path) as im:
            rgb = im.convert("RGB")
            draw = ImageDraw.Draw(rgb)
            for box in boxes[:60]:
                x1, y1 = int(box["x"]), int(box["y"])
                x2, y2 = x1 + int(box["w"]), y1 + int(box["h"])
                label = str(box["id"])
                draw.rectangle([x1, y1, x2, y2], outline=(255, 64, 64), width=2)
                tag_w = max(18, len(label) * 8 + 6)
                draw.rectangle([x1, max(0, y1 - 14), x1 + tag_w, max(14, y1)], fill=(255, 64, 64))
                draw.text((x1 + 3, max(0, y1 - 13)), label, fill=(255, 255, 255))
            rgb.save(som_path, format="PNG")
        return str(som_path)
    except Exception:
        return raw_path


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
    m = re.match(r"^(pyautogui\.(?:click|moveTo|doubleClick|rightClick|dragTo)\()\s*(-?\d+)\s*,\s*(-?\d+)([\s\S]*\))$", action)
    if not m:
        return action
    x = max(0, min(width - 1, int(m.group(2))))
    y = max(0, min(height - 1, int(m.group(3))))
    return f"{m.group(1)}{x}, {y}{m.group(4)}"


def parse_qling_osworld_actions(raw_stdout: str, screen_size: Tuple[int, int] = (1920, 1080)) -> List[str]:
    """Parse OSWorld pyautogui / DONE / FAIL / WAIT actions from Qling stdout."""
    result_text, _, _, _ = extract_qling_result_meta(raw_stdout)
    text = result_text.strip()
    if not text:
        return ["WAIT"]

    candidates: List[str] = [text]
    for m in re.finditer(r"```(?:json|python)?\s*([\s\S]*?)```", text):
        candidates.insert(0, m.group(1).strip())
    brace_match = re.search(r"\{[\s\S]*\}", text)
    if brace_match:
        candidates.append(brace_match.group(0))

    w, h = screen_size
    for cand in candidates:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict) and isinstance(obj.get("actions"), list):
                cleaned = [_clamp_pyautogui_coords(str(a).strip(), w, h) for a in obj["actions"] if str(a).strip()]
                if cleaned:
                    return cleaned
        except Exception:
            pass

    py_actions = re.findall(r"pyautogui\.[A-Za-z_]+\([^\n\r]*?\)", text)
    if py_actions:
        return [_clamp_pyautogui_coords(a.strip(), w, h) for a in py_actions]

    upper = text.upper()
    if re.search(r"\bDONE\b", upper):
        return ["DONE"]
    if re.search(r"\bFAIL\b", upper):
        return ["FAIL"]
    return ["WAIT"]


def detect_action_loop(trajectory: List[Dict[str, Any]], window: int = 2) -> Optional[str]:
    """Return a corrective hint if the last `window` steps repeated the exact same actions or WAIT."""
    if len(trajectory) < window:
        return None
    recent = [tuple(step.get("actions") or []) for step in trajectory[-window:]]
    if len(set(recent)) == 1 and recent[0]:
        return (
            f"LOOP GUARD: Your last {window} steps repeated identical actions {list(recent[0])}. "
            "Do NOT repeat them. Inspect the annotated screenshot with `vision_analyze` or use keyboard shortcuts "
            "(`pyautogui.hotkey(...)`) / a different UI element."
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


class QlingOSWorldAgent:
    """Bridges OSWorld 2.0 multi-env observations to Qling Computer Use v3 + batch macros."""

    def __init__(
        self,
        model: str = "deepseek-v4.1-flash",
        qling_bin: str = "qling",
        qling_cmd: Optional[List[str]] = None,
        screenshot_dir: Optional[str] = None,
        screen_size: Tuple[int, int] = (1920, 1080),
        session_rotate_steps: int = 6,
        executor: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        self.model = model
        self.qling_bin = qling_bin
        self.qling_cmd, self.is_windows_cli = _resolve_qling_cmd(qling_bin, qling_cmd)
        self.screenshot_dir = Path(screenshot_dir) if screenshot_dir else Path(tempfile.gettempdir()) / "qling_osworld_obs"
        self.screen_size = screen_size
        self.session_rotate_steps = max(1, session_rotate_steps)
        self.executor = executor
        self.steps = 0
        self.session_id: Optional[str] = None
        self.trajectory: List[Dict[str, Any]] = []
        self.total_cost_usd = 0.0

    def reset(self, runtime_logger: Any = None) -> None:
        self.steps = 0
        self.session_id = None
        self.trajectory = []
        self.total_cost_usd = 0.0
        if runtime_logger is not None and hasattr(runtime_logger, "info"):
            runtime_logger.info("QlingOSWorldAgent reset")

    def predict(self, instruction: str, obs: Dict[str, Any]) -> Dict[str, Any]:
        self.steps += 1
        started = time.monotonic()
        if self.executor is not None:
            result = self.executor(instruction, obs)
        else:
            ax, boxes = extract_a11y_elements(str(obs.get("accessibility_tree", "")), max_chars=5500)
            shot_path = save_annotated_screenshot(obs, self.screenshot_dir, self.steps, boxes)
            host_shot = to_host_path(shot_path, self.is_windows_cli) if shot_path else ""
            shot_hint = (
                f"Current Set-of-Mark desktop screenshot saved at: {host_shot}\n"
                "Call `vision_analyze` on this image if UI layout, icons, or exact coordinates are unclear.\n"
                if host_shot
                else ""
            )
            recent = self.trajectory[-5:]
            recent_summary = (
                "\n".join(f"Step {r['step']}: {r['actions']}" for r in recent)
                if recent
                else "(none yet)"
            )
            loop_warning = detect_action_loop(self.trajectory)
            loop_block = f"\nWARNING: {loop_warning}\n" if loop_warning else ""

            prompt = (
                f"[OSWorld Step {self.steps}] Remote Ubuntu Desktop ({self.screen_size[0]}x{self.screen_size[1]}).\n"
                f"Task: {instruction}\n"
                "CRITICAL RULES:\n"
                "- You control the REMOTE Ubuntu VM exclusively via your JSON `{\"actions\": [...]}` output.\n"
                "- Do NOT invoke `bash`, `edit`, `read`, `write`, `computer_use`, or MCP tools on the local host.\n"
                "- You MAY call `vision_analyze` on the provided screenshot file path to inspect the VM desktop.\n"
                f"{shot_hint}"
                f"Recent actions:\n{recent_summary}\n"
                f"{loop_block}"
                f"Accessibility Tree (Set-of-Mark IDs & center @(x,y)):\n{ax}\n\n"
                "Respond with ONLY a JSON object {\"actions\": [...]} where each item is either:\n"
                "- A single-line Python pyautogui call (e.g. \"pyautogui.click(960, 540)\", "
                "\"pyautogui.write('hello', interval=0.02)\", \"pyautogui.hotkey('ctrl', 's')\", "
                "\"pyautogui.press('enter')\", \"WAIT\"), OR\n"
                "- \"DONE\" if the task is already complete, or \"FAIL\" if impossible.\n"
                "Keep actions concise (1-3 actions per step)."
            )

            self.screenshot_dir.mkdir(parents=True, exist_ok=True)
            workspace_arg = to_host_path(str(self.screenshot_dir), self.is_windows_cli)
            cmd = [*self.qling_cmd, "run", "--json", "--workspace", workspace_arg]
            if self.session_id and (self.steps - 1) % self.session_rotate_steps != 0:
                cmd.extend(["--resume", self.session_id])
            if self.model and self.model != "default":
                cmd.extend(["--model", self.model])
            cmd.append(prompt)

            env = build_wsl_env(deadline_ms=75000)
            try:
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=90,
                    env=env,
                )
                stdout_text = proc.stdout
                rc = proc.returncode
            except subprocess.TimeoutExpired as exc:
                stdout_text = exc.stdout.decode("utf-8", errors="ignore") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
                rc = -1

            _, sid, cost_usd, cache_hit = extract_qling_result_meta(stdout_text)
            if sid:
                self.session_id = sid
            parsed_actions = parse_qling_osworld_actions(stdout_text, self.screen_size)
            result = {
                "actions": parsed_actions,
                "cost_usd": cost_usd,
                "cache_hit_rate": cache_hit,
                "raw_stdout": stdout_text,
                "returncode": rc,
            }

        duration_ms = int((time.monotonic() - started) * 1000)
        self.total_cost_usd += float(result.get("cost_usd", 0.0))
        actions = result.get("actions") or ["WAIT"]
        record = {
            "step": self.steps,
            "duration_ms": duration_ms,
            "actions": actions,
            "cache_hit_rate": float(result.get("cache_hit_rate", 0.0)),
        }
        self.trajectory.append(record)
        return {
            "actions": actions,
            "telemetry": record,
        }
