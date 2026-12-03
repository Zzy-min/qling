"""Phase D: Windows Agent Arena (WAA) Qling Agent Wrapper.

Implements `reset()` and `predict(instruction, obs)` compatible with
`src/win-arena-container/client/mm_agents/`.
Supports screenshot persistence + vision_analyze grounding, `--resume` session reuse,
action loop detection, and real JSON action parsing.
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


class QlingWaaAgent:
    """Bridges WAA Win11 desktop observations to Qling Computer Use v3 + HCU AX."""

    def __init__(
        self,
        model: str = "deepseek-v4.1-flash",
        qling_bin: str = "qling",
        qling_cmd: Optional[List[str]] = None,
        screenshot_dir: Optional[str] = None,
        executor: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        self.model = model
        self.qling_bin = qling_bin
        self.qling_cmd = _resolve_qling_cmd(qling_bin, qling_cmd)
        self.screenshot_dir = Path(screenshot_dir) if screenshot_dir else Path(tempfile.gettempdir()) / "qling_waa_obs"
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
            if isinstance(raw_shot, (bytes, bytearray)) and len(raw_shot) > 0:
                self.screenshot_dir.mkdir(parents=True, exist_ok=True)
                shot_path = self.screenshot_dir / f"step_{self.step_count:03d}.png"
                shot_path.write_bytes(bytes(raw_shot))
                shot_hint = (
                    f"Screenshot saved at: {shot_path}\n"
                    "Use `vision_analyze` if element coordinates are ambiguous.\n"
                )
            loop_hint = ""
            if len(self.history) >= 2 and self.history[-1]["action"] == self.history[-2]["action"]:
                loop_hint = (
                    f"LOOP GUARD: Repeated action `{self.history[-1]['action']}` twice. "
                    "Choose a different action or keyboard shortcut.\n"
                )
            prompt = (
                f"[WAA Step {self.step_count}] Instruction: {instruction}\n"
                f"{shot_hint}{loop_hint}"
                f"AXTree summary: {str(ax_tree)[:4000]}\n"
                "Return ONLY JSON {\"action\": str, \"coordinates\": [x, y] | null, \"text\": str, \"done\": bool}."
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
            _, sid, _, _ = _extract_qling_result_meta(proc.stdout)
            if sid:
                self.session_id = sid
            result = parse_qling_waa_action(proc.stdout)
            result["raw_stdout"] = proc.stdout
            result["returncode"] = proc.returncode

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
