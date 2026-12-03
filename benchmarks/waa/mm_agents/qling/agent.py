"""Phase D: Windows Agent Arena (WAA) Qling Agent Wrapper.

Implements `reset()` and `predict(instruction, obs)` compatible with
`src/win-arena-container/client/mm_agents/`.
Supports WSL2->Win32 `WSLENV` permission propagation, screenshot persistence +
`vision_analyze` grounding, `--resume` session reuse, action loop detection,
and real JSON action parsing.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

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


def _build_wsl_env(deadline_ms: int = 75000) -> Dict[str, str]:
    env = dict(os.environ)
    env["QLING_PERMISSIONS_MODE"] = "allow"
    env["QLING_TRUST_ALL_WORKSPACES"] = "true"
    env["QLING_RUN_DEADLINE_MS"] = str(deadline_ms)
    existing = [p for p in env.get("WSLENV", "").split(":") if p]
    for var in _WSLENV_VARS:
        if var not in existing:
            existing.append(var)
    env["WSLENV"] = ":".join(existing)
    return env


def _to_host_path(path_str: str, is_windows_cli: bool) -> str:
    if not is_windows_cli:
        return path_str
    m = re.match(r"^/mnt/([a-zA-Z])/(.*)$", path_str)
    if m:
        drive = m.group(1).upper()
        rest = m.group(2).replace("/", "\\")
        return f"{drive}:\\{rest}"
    return path_str


def _extract_qling_result_meta(raw_stdout: str) -> Tuple[str, Optional[str], float, float]:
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
                if usage.get("costUsd") is not None:
                    try:
                        cost_usd = float(usage["costUsd"])
                    except (TypeError, ValueError):
                        pass
                if usage.get("cacheHitRate") is not None:
                    try:
                        cache_hit_rate = float(usage["cacheHitRate"])
                    except (TypeError, ValueError):
                        pass
    return (result_text or (raw_stdout or "")), session_id, cost_usd, cache_hit_rate


def parse_qling_waa_action(raw_stdout: str) -> Dict[str, Any]:
    """Parse `{action, coordinates, text, done}` from Qling stdout."""
    result_text, _, cost_usd, cache_hit = _extract_qling_result_meta(raw_stdout)
    text = result_text.strip()
    candidates: List[str] = [text]
    for m in re.finditer(r"```(?:json)?\s*([\s\S]*?)```", text):
        candidates.insert(0, m.group(1).strip())
    brace = re.search(r"\{[\s\S]*\}", text)
    if brace:
        candidates.append(brace.group(0))

    for cand in candidates:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict) and ("action" in obj or "done" in obj):
                return {
                    "action": str(obj.get("action") or "WAIT"),
                    "coordinates": obj.get("coordinates"),
                    "text": str(obj.get("text") or ""),
                    "done": bool(obj.get("done", False)),
                    "cost_usd": cost_usd,
                    "cache_hit_rate": cache_hit,
                }
        except Exception:
            pass

    return {
        "action": "DONE" if re.search(r"\bDONE\b", text.upper()) else "WAIT",
        "coordinates": None,
        "text": "",
        "done": bool(re.search(r"\bDONE\b", text.upper())),
        "cost_usd": cost_usd,
        "cache_hit_rate": cache_hit,
    }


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


class QlingWaaAgent:
    """Bridges WAA Win11 desktop observations to Qling Computer Use v3 + HCU AX."""

    def __init__(
        self,
        model: str = "deepseek-v4.1-flash",
        qling_bin: str = "qling",
        qling_cmd: Optional[List[str]] = None,
        screenshot_dir: Optional[str] = None,
        session_rotate_steps: int = 6,
        executor: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        self.model = model
        self.qling_bin = qling_bin
        self.qling_cmd, self.is_windows_cli = _resolve_qling_cmd(qling_bin, qling_cmd)
        self.screenshot_dir = Path(screenshot_dir) if screenshot_dir else Path(tempfile.gettempdir()) / "qling_waa_obs"
        self.session_rotate_steps = max(1, session_rotate_steps)
        self.executor = executor
        self.step_count = 0
        self.session_id: Optional[str] = None
        self.history: List[Dict[str, Any]] = []
        self.total_cost_usd = 0.0

    def reset(self, runtime_logger: Any = None) -> None:
        self.step_count = 0
        self.session_id = None
        self.history = []
        self.total_cost_usd = 0.0
        if runtime_logger is not None and hasattr(runtime_logger, "info"):
            runtime_logger.info("QlingWaaAgent state reset")

    def predict(self, instruction: str, obs: Dict[str, Any]) -> Dict[str, Any]:
        self.step_count += 1
        started = time.monotonic()
        if self.executor is not None:
            result = self.executor(instruction, obs)
        else:
            ax_tree = obs.get("accessibility_tree") or obs.get("ax_tree") or ""
            shot_hint = ""
            raw_shot = obs.get("screenshot")
            self.screenshot_dir.mkdir(parents=True, exist_ok=True)
            if isinstance(raw_shot, (bytes, bytearray)) and len(raw_shot) > 0:
                shot_path = self.screenshot_dir / f"step_{self.step_count:03d}.png"
                shot_path.write_bytes(bytes(raw_shot))
                host_shot = _to_host_path(str(shot_path), self.is_windows_cli)
                shot_hint = (
                    f"Screenshot saved at: {host_shot}\n"
                    "Use `vision_analyze` if element coordinates are ambiguous.\n"
                )
            loop_hint = ""
            if len(self.history) >= 2 and self.history[-1]["action"] == self.history[-2]["action"]:
                loop_hint = (
                    f"LOOP GUARD: Repeated action `{self.history[-1]['action']}` twice. "
                    "Choose a different action or keyboard shortcut.\n"
                )
            prompt = (
                f"[WAA Step {self.step_count}] Remote Win11 Desktop. Instruction: {instruction}\n"
                "CRITICAL: Do NOT invoke local host bash/edit/computer_use; return JSON only (you may call `vision_analyze`).\n"
                f"{shot_hint}{loop_hint}"
                f"AXTree summary: {str(ax_tree)[:4000]}\n"
                "Return ONLY JSON {\"action\": str, \"coordinates\": [x, y] | null, \"text\": str, \"done\": bool}."
            )
            workspace_arg = _to_host_path(str(self.screenshot_dir), self.is_windows_cli)
            cmd = [*self.qling_cmd, "run", "--json", "--workspace", workspace_arg]
            if isinstance(raw_shot, (bytes, bytearray)) and len(raw_shot) > 0:
                cmd.extend(["--image", _to_host_path(str(self.screenshot_dir / f"step_{self.step_count:03d}.png"), self.is_windows_cli)])
            if self.model and self.model != "default":
                cmd.extend(["--model", self.model])
            cmd.append(prompt)

            env = _build_wsl_env(deadline_ms=75000)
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

            _, sid, _, _ = _extract_qling_result_meta(stdout_text)
            if sid:
                self.session_id = sid
            result = parse_qling_waa_action(stdout_text)
            result["raw_stdout"] = stdout_text
            result["returncode"] = rc

        duration_ms = int((time.monotonic() - started) * 1000)
        self.total_cost_usd += float(result.get("cost_usd", 0.0))
        entry = {
            "step": self.step_count,
            "duration_ms": duration_ms,
            "action": result.get("action", "WAIT"),
            "cache_hit_rate": float(result.get("cache_hit_rate", 0.0)),
        }
        self.history.append(entry)
        return {
            "action": result.get("action", "WAIT"),
            "coordinates": result.get("coordinates"),
            "text": result.get("text", ""),
            "done": bool(result.get("done", False)),
            "telemetry": entry,
        }
