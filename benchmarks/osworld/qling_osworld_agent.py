"""Phase D: OSWorld 2.0 (osworld-v2.1) Qling Agent Wrapper.

Implements `reset()` and `predict(instruction, obs)` compatible with OSWorld `run_multienv.py`.
Supports screenshot persistence + vision_analyze grounding, `--resume` session reuse,
action loop detection, and real telemetry parsing.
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


def compact_a11y_tree(ax_xml: str, max_chars: int = 6000) -> str:
    """Compact an OSWorld XML accessibility tree into interactive element lines with center coordinates."""
    if not ax_xml or not isinstance(ax_xml, str):
        return ""
    stripped = ax_xml.strip()
    if not stripped.startswith("<"):
        return stripped[:max_chars]

    try:
        root = ET.fromstring(stripped)
    except ET.ParseError:
        return stripped[:max_chars]

    lines: List[str] = []
    for elem in root.iter():
        tag = elem.tag.split("}")[-1]
        name = (elem.attrib.get("name") or "").strip()
        text = (elem.text or "").strip()
        coord_raw = None
        size_raw = None
        for k, v in elem.attrib.items():
            lk = k.lower().split("}")[-1]
            if lk == "screencoord":
                coord_raw = v
            elif lk == "size":
                size_raw = v

        showing = True
        for k, v in elem.attrib.items():
            lk = k.lower().split("}")[-1]
            if lk in ("showing", "visible") and v.lower() == "false":
                showing = False
                break
        if not showing:
            continue

        label = name or text
        if not label and tag in ("panel", "filler", "frame", "scroll-pane", "viewport"):
            continue

        center_str = ""
        if coord_raw and size_raw:
            nums_c = re.findall(r"-?\d+", coord_raw)
            nums_s = re.findall(r"-?\d+", size_raw)
            if len(nums_c) >= 2 and len(nums_s) >= 2:
                x, y = int(nums_c[0]), int(nums_c[1])
                w, h = int(nums_s[0]), int(nums_s[1])
                if w > 0 and h > 0:
                    cx, cy = x + w // 2, y + h // 2
                    center_str = f" @({cx},{cy}) [{w}x{h}]"

        if label or center_str:
            snippet = f"{tag}: {label[:80]}{center_str}".strip()
            lines.append(snippet)

        if sum(len(l) + 1 for l in lines) >= max_chars:
            break

    compacted = "\n".join(lines)
    return compacted[:max_chars] if compacted else stripped[:max_chars]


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
            "Do NOT repeat them. Inspect the screenshot with `vision_analyze` or use keyboard shortcuts "
            "(`pyautogui.hotkey(...)`) / a different UI element."
        )
    return None


def _resolve_qling_cmd(qling_bin: str, qling_cmd: Optional[List[str]]) -> List[str]:
    if qling_cmd:
        return list(qling_cmd)
    if shutil.which(qling_bin):
        return [qling_bin]
    win_node = "/mnt/c/nvm4w/nodejs/node.exe"
    win_entry = r"D:\Projects\Active\AI\qling\dist\index.js"
    if os.path.exists(win_node):
        return [win_node, win_entry]
    return [qling_bin]


class QlingOSWorldAgent:
    """Bridges OSWorld 2.0 multi-env observations to Qling Computer Use v3 + batch macros."""

    def __init__(
        self,
        model: str = "deepseek-v4.1-flash",
        qling_bin: str = "qling",
        qling_cmd: Optional[List[str]] = None,
        screenshot_dir: Optional[str] = None,
        screen_size: Tuple[int, int] = (1920, 1080),
        executor: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        self.model = model
        self.qling_bin = qling_bin
        self.qling_cmd = _resolve_qling_cmd(qling_bin, qling_cmd)
        self.is_windows_cli = any(part.endswith("node.exe") for part in self.qling_cmd)
        self.screenshot_dir = Path(screenshot_dir) if screenshot_dir else Path(tempfile.gettempdir()) / "qling_osworld_obs"
        self.screen_size = screen_size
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
            ax = compact_a11y_tree(str(obs.get("accessibility_tree", "")), max_chars=5000)
            shot_path = save_observation_screenshot(obs, self.screenshot_dir, self.steps)
            shot_hint = (
                f"Current desktop screenshot saved at: {to_host_path(shot_path, self.is_windows_cli)}\n"
                "If visual layout, icons, or coordinates are unclear, call `vision_analyze` on this screenshot first.\n"
                if shot_path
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
                f"[OSWorld Step {self.steps}] Ubuntu Desktop ({self.screen_size[0]}x{self.screen_size[1]}).\n"
                f"Task: {instruction}\n"
                f"{shot_hint}"
                f"Recent actions:\n{recent_summary}\n"
                f"{loop_block}"
                f"Accessibility Tree (interactive elements with center @(x,y)):\n{ax}\n\n"
                "Respond with ONLY a JSON object {\"actions\": [...]} where each item is either:\n"
                "- A single-line Python pyautogui call (e.g. \"pyautogui.click(960, 540)\", "
                "\"pyautogui.write('hello', interval=0.02)\", \"pyautogui.hotkey('ctrl', 's')\", "
                "\"pyautogui.press('enter')\", \"WAIT\"), OR\n"
                "- \"DONE\" if the task is already complete, or \"FAIL\" if impossible.\n"
                "Keep actions concise (1-3 actions per step)."
            )
            cmd = [*self.qling_cmd, "run", "--json"]
            if self.session_id:
                cmd.extend(["--resume", self.session_id])
            if self.model and self.model != "default":
                cmd.extend(["--model", self.model])
            cmd.append(prompt)

            env = {
                **os.environ,
                "QLING_PERMISSIONS_MODE": "allow",
                "QLING_TRUST_ALL_WORKSPACES": "true",
            }
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                check=False,
                timeout=120,
                env=env,
            )
            _, sid, cost_usd, cache_hit = extract_qling_result_meta(proc.stdout)
            if sid:
                self.session_id = sid
            parsed_actions = parse_qling_osworld_actions(proc.stdout, self.screen_size)
            result = {
                "actions": parsed_actions,
                "cost_usd": cost_usd,
                "cache_hit_rate": cache_hit,
                "raw_stdout": proc.stdout,
                "returncode": proc.returncode,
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
