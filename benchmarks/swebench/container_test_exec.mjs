#!/usr/bin/env node
/**
 * Host-to-container test bridge for Qling SWE-bench runs.
 * Usage:
 *   node benchmarks/swebench/container_test_exec.mjs --container <name> --repo <dir> [--timeout-ms 120000] -- "<cmd>"
 */
import { syncAndExecInContainer } from "../../dist/eval/swebench-container.js";

function parseArgs(argv) {
  let container = "";
  let repo = process.cwd();
  let timeoutMs = 120_000;
  const cmdParts = [];
  let afterDashDash = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (afterDashDash) {
      cmdParts.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (arg === "--container" && argv[i + 1]) {
      container = argv[++i];
      continue;
    }
    if (arg === "--repo" && argv[i + 1]) {
      repo = argv[++i];
      continue;
    }
    if (arg === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Number(argv[++i]) || timeoutMs;
      continue;
    }
    cmdParts.push(arg);
  }

  return {
    container,
    repo,
    timeoutMs,
    command: cmdParts.join(" ").trim(),
  };
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.container || !opts.command) {
  console.error(
    "Usage: node container_test_exec.mjs --container <name> --repo <dir> [--timeout-ms 120000] -- \"<command>\"",
  );
  process.exit(2);
}

const result = await syncAndExecInContainer({
  containerName: opts.container,
  repoDir: opts.repo,
  command: opts.command,
  timeoutMs: opts.timeoutMs,
});

if (result.stdout) process.stdout.write(result.stdout + (result.stdout.endsWith("\n") ? "" : "\n"));
if (result.stderr) process.stderr.write(result.stderr + (result.stderr.endsWith("\n") ? "" : "\n"));
process.exit(result.exitCode);
