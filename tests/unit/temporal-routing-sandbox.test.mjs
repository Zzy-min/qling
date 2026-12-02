import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import { resolveTemporalTierSelection } from "../../dist/providers/resolve-llm.js";
import {
  resolveSandboxDriver,
  SoftPathSandboxDriver,
} from "../../dist/guard/sandbox-driver.js";

describe("Batch 5 Step 1: Temporal Tier Routing & SandboxDriver Contract", () => {
  it("routes initial exploration turns to explorerModel and forks cleanly on escalation without mid-session downgrade", () => {
    const policy = {
      primaryModel: "claude-3-7-sonnet",
      explorerModel: "claude-3-5-haiku",
      explorerMaxTurns: 2,
    };

    const turn1 = resolveTemporalTierSelection(policy, { turnIndex: 1 });
    assert.equal(turn1.tier, "explorer");
    assert.equal(turn1.model, "claude-3-5-haiku");
    assert.equal(turn1.lockedTier, "explorer");
    assert.equal(turn1.cacheBoundaryAction, "keep_prefix");

    const turn2 = resolveTemporalTierSelection(policy, {
      turnIndex: 2,
      lockedTier: turn1.lockedTier,
    });
    assert.equal(turn2.tier, "explorer");
    assert.equal(turn2.cacheBoundaryAction, "keep_prefix");

    // Escalation at turn 3 or high complexity forks clean subtask instead of breaking KV-Cache
    const turn3 = resolveTemporalTierSelection(policy, {
      turnIndex: 3,
      lockedTier: turn2.lockedTier,
    });
    assert.equal(turn3.tier, "flagship");
    assert.equal(turn3.model, "claude-3-7-sonnet");
    assert.equal(turn3.lockedTier, "flagship");
    assert.equal(turn3.cacheBoundaryAction, "fork_clean_subtask");

    // Once locked on flagship, never downgrade even on low complexity
    const turn4 = resolveTemporalTierSelection(policy, {
      turnIndex: 1,
      lockedTier: "flagship",
      complexity: "low",
    });
    assert.equal(turn4.tier, "flagship");
    assert.equal(turn4.model, "claude-3-7-sonnet");
    assert.equal(turn4.cacheBoundaryAction, "keep_prefix");

    // Mutation immediately escalates from explorer
    const mutEscalate = resolveTemporalTierSelection(policy, {
      turnIndex: 1,
      lockedTier: "explorer",
      hasMutations: true,
    });
    assert.equal(mutEscalate.tier, "flagship");
    assert.equal(mutEscalate.cacheBoundaryAction, "fork_clean_subtask");

    // Missing explorer model defaults to primaryModel
    const noExplorer = resolveTemporalTierSelection(
      { primaryModel: "gpt-5" },
      { turnIndex: 1 }
    );
    assert.equal(noExplorer.tier, "flagship");
    assert.equal(noExplorer.model, "gpt-5");
  });

  it("SoftPathSandboxDriver enforces workspace containment & .env protection and falls back cleanly for v2.0 drivers", () => {
    const driver = new SoftPathSandboxDriver();
    const workspace = path.join(os.tmpdir(), "qling-sandbox-ws");

    assert.equal(driver.capabilities().available, true);
    assert.equal(driver.checkWritePath("src/app.ts", workspace).allowed, true);
    assert.equal(driver.checkWritePath("../escape.txt", workspace).allowed, false);
    assert.equal(driver.checkWritePath(".env", workspace).allowed, false);
    assert.equal(driver.checkWritePath(".env.production", workspace).allowed, false);

    const soft = resolveSandboxDriver("soft-path");
    assert.equal(soft.fallbackApplied, false);
    assert.equal(soft.driver.kind, "soft-path");

    const mxc = resolveSandboxDriver("mxc-process");
    assert.equal(mxc.requestedKind, "mxc-process");
    assert.equal(mxc.fallbackApplied, true);
    assert.equal(mxc.driver.kind, "soft-path");
  });
});
