"""Phase D: Windows Agent Arena (WAA) Qling Agent Wrapper.

Implements `reset()` and `predict(instruction, obs)` compatible with
`src/win-arena-container/client/mm_agents/`.
"""

from __future__ import annotations

import json
import subprocess
import time
from typing import Any, Callable, Dict, List, Optional


class QlingWaaAgent:
    """Bridges WAA Win11 desktop observations to Qling Computer Use v3 + HCU AX."""

    def __init__(
        self,
        model: str = "deepseek-v4.1-flash",
        qling_bin: str = "qling",
        executor: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        self.model = model
        self.qling_bin = qling_bin
        self.executor = executor
        self.step_count = 0
        self.history: List[Dict[str, Any]] = []
        self.total_cost_usd = 0.0

    def reset(self, runtime_logger: Any = None) -> None:
        self.step_count = 0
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
            prompt = (
                f"[WAA Step {self.step_count}] Instruction: {instruction}\n"
                f"AXTree summary: {str(ax_tree)[:2000]}\n"
                "Return JSON {action, coordinates, text, done}."
            )
            proc = subprocess.run(
                [self.qling_bin, "run", "--json", "--model", self.model, prompt],
                capture_output=True,
                text=True,
                check=False,
                timeout=120,
            )
            result = {"raw_stdout": proc.stdout, "returncode": proc.returncode, "action": "WAIT"}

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
