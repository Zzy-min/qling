#!/usr/bin/env python3
"""Deterministic random stratified sampler & bare-mirror checkout tool for SWE-bench."""

from __future__ import annotations

import argparse
import json
import math
import random
import subprocess
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List


def run(cmd: List[str], cwd: str | None = None) -> None:
    subprocess.run(cmd, cwd=cwd, check=True)


def stratified_sample(
    rows: List[Dict[str, Any]],
    count: int,
    seed: int = 42,
    stratify_by: str = "auto",
) -> List[Dict[str, Any]]:
    """Proportional random stratified sampling across repo or language strata."""
    if count <= 0 or not rows:
        return []
    if count >= len(rows):
        rng = random.Random(seed)
        copied = list(rows)
        rng.shuffle(copied)
        return copied

    def _stratum_key(row: Dict[str, Any]) -> str:
        if stratify_by == "language":
            return str(row.get("language") or row.get("repo") or "default")
        if stratify_by == "repo":
            return str(row.get("repo") or "default")
        return str(row.get("language") or row.get("repo") or "default")

    buckets: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for row in rows:
        buckets[_stratum_key(row)].append(row)

    rng = random.Random(seed)
    strata = sorted(buckets.keys())
    for k in strata:
        rng.shuffle(buckets[k])

    total = len(rows)
    quotas: Dict[str, int] = {}
    if count >= len(strata):
        for k in strata:
            quotas[k] = max(1, min(len(buckets[k]), int(math.floor(count * len(buckets[k]) / total))))
    else:
        for k in strata:
            quotas[k] = 0

    assigned = sum(quotas.values())
    # Trim if floor+min1 exceeded count
    if assigned > count:
        for k in sorted(strata, key=lambda s: quotas[s], reverse=True):
            while assigned > count and quotas[k] > 1:
                quotas[k] -= 1
                assigned -= 1

    # Distribute remaining slots by largest fractional remainder
    remainders = sorted(
        strata,
        key=lambda s: (count * len(buckets[s]) / total) - quotas[s],
        reverse=True,
    )
    idx = 0
    while assigned < count and idx < len(remainders) * 4:
        k = remainders[idx % len(remainders)]
        if quotas[k] < len(buckets[k]):
            quotas[k] += 1
            assigned += 1
        idx += 1

    selected: List[Dict[str, Any]] = []
    for k in strata:
        q = quotas[k]
        if q <= 0:
            continue
        # Within a language stratum (e.g. Multilingual), round-robin across repos for breadth
        by_repo: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        for r in buckets[k]:
            by_repo[str(r.get("repo") or "default")].append(r)
        repo_keys = sorted(by_repo.keys())
        rng.shuffle(repo_keys)
        taken = 0
        r_idx = 0
        while taken < q:
            added_in_round = False
            for rk in repo_keys:
                if r_idx < len(by_repo[rk]):
                    selected.append(by_repo[rk][r_idx])
                    taken += 1
                    added_in_round = True
                    if taken >= q:
                        break
            if not added_in_round:
                break
            r_idx += 1

    rng.shuffle(selected)
    return selected[:count]


def ensure_bare_mirror(repo: str, cache_root: Path) -> Path:
    mirror_dir = cache_root / f"{repo.replace('/', '__')}.git"
    if not mirror_dir.exists():
        mirror_dir.parent.mkdir(parents=True, exist_ok=True)
        run(["git", "clone", "--bare", f"https://github.com/{repo}.git", str(mirror_dir)])
    return mirror_dir


def checkout_instance_repo(
    repo: str,
    base_commit: str,
    work_dir: Path,
    cache_root: Path,
) -> None:
    if work_dir.exists():
        run(["git", "reset", "--hard", "HEAD"], cwd=str(work_dir))
        run(["git", "clean", "-fd"], cwd=str(work_dir))
        return

    work_dir.mkdir(parents=True, exist_ok=True)
    run(["git", "init"], cwd=str(work_dir))
    run(["git", "remote", "add", "origin", f"https://github.com/{repo}.git"], cwd=str(work_dir))
    try:
        run(["git", "fetch", "--depth=1", "origin", base_commit], cwd=str(work_dir))
        run(["git", "checkout", "--force", "FETCH_HEAD"], cwd=str(work_dir))
    except subprocess.CalledProcessError:
        mirror = ensure_bare_mirror(repo, cache_root)
        run(["git", "fetch", str(mirror), base_commit], cwd=str(work_dir))
        run(["git", "checkout", "--force", base_commit], cwd=str(work_dir))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--split", default="test")
    parser.add_argument("--count", type=int, default=50)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--stratify-by", choices=["auto", "repo", "language"], default="auto")
    parser.add_argument("--suite-dir", required=True)
    parser.add_argument("--out-tasks", required=True)
    parser.add_argument("--skip-clone", action="store_true")
    args = parser.parse_args()

    from datasets import load_dataset  # type: ignore

    ds = load_dataset(args.dataset, split=args.split)
    rows = [dict(r) for r in ds]
    selected = stratified_sample(rows, args.count, seed=args.seed, stratify_by=args.stratify_by)

    cache_root = Path("/mnt/e/qling-benchmarks/repo-cache")
    repos_root = Path(f"/mnt/e/qling-benchmarks/repos/{args.suite_dir}")
    tasks: List[Dict[str, Any]] = []

    for i, row in enumerate(selected, 1):
        instance_id = row["instance_id"]
        repo = row["repo"]
        base_commit = row["base_commit"]
        language = row.get("language") or "python"
        if not args.skip_clone:
            work_dir = repos_root / instance_id
            print(f"[{i}/{len(selected)}] Preparing {instance_id} ({repo}) @ {base_commit[:8]} ...", flush=True)
            checkout_instance_repo(repo, base_commit, work_dir, cache_root)

        win_repo_dir = f"E:\\qling-benchmarks\\repos\\{args.suite_dir}\\{instance_id}"
        prompt = (
            "You are solving a real SWE-bench issue in this repository.\n"
            "Requirements:\n"
            "1. Inspect the relevant source files and tests in the workspace.\n"
            "2. Implement the minimal, clean fix directly in the repository files.\n"
            "3. Run focused tests (using the container verification bridge if provided) to verify your fix.\n"
            "4. Do NOT run `git commit` (leave your changes in the working tree so `git diff HEAD` captures them).\n\n"
            f"Repository: {repo}\n"
            f"Instance ID: {instance_id}\n\n"
            f"Issue description:\n{row['problem_statement']}"
        )
        tasks.append({
            "instance_id": instance_id,
            "repo": repo,
            "language": language,
            "base_commit": base_commit,
            "repo_dir": win_repo_dir,
            "problem_statement": prompt,
        })

    out_path = Path(args.out_tasks)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(tasks, ensure_ascii=False, indent=2), encoding="utf-8")

    strata_counts = Counter(
        f"{t['language']}::{t['repo']}" if args.stratify_by != "repo" else t["repo"]
        for t in tasks
    )
    print(f"Prepared {len(tasks)} stratified tasks (seed={args.seed}) -> {out_path}")
    for key, cnt in sorted(strata_counts.items()):
        print(f"  {key}: {cnt}")


if __name__ == "__main__":
    main()
