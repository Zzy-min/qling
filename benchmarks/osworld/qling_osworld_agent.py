"""Phase D: OSWorld 2.0 (osworld-v2.1) Qling Agent Wrapper.

Implements `reset()` and `predict(instruction, obs)` compatible with OSWorld `run_multienv.py`.
"""

from __future__ import annotations

import subprocess
import time
from typing import Any, Callable, Dict, List, Optional


class QlingOSWorldAgent:
    """Bridges OSWorld 2.0 multi-env observations to Qling Computer Use v3 + batch macros."""

    def __init__(
        self,
        model: str = "deepseek-v4.1-flash",
        qling_bin: str = "qling",
        executor: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        self.model = model
        self.qling_bin = qling_bin
        self.executor = executor
        self.steps = 0
        self.trajectory: List[Dict[str, Any]] = []
        self.total_cost_usd = 0.0

    def reset(self, runtime_logger: Any = None) -> None:
        self.steps = 0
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
            ax = str(obs.get("accessibility_tree", ""))[:2000]
            prompt = (
                f"[OSWorld-v2 Step {self.steps}] Task: {instruction}\n"
                f"AXTree: {ax}\n"
                "Return pyautogui actions list."
            )
            proc = subprocess.run(
                [self.qling_bin, "run", "--json", "--model", self.model, prompt],
                capture_output=True,
                text=True,
                check=False,
                timeout=120,
            )
            result = {"actions": ["WAIT"], "raw_stdout": proc.stdout, "returncode": proc.returncode}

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
