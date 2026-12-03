import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createAuditEvidenceBundle,
  validateOoxmlIntegrity,
  verifyAuditEvidenceBundle,
} from "../../dist/computer-use/controller.js";
import {
  importExternalSession,
  parseClaudeCodeTranscript,
  parseCodexSession,
} from "../../dist/session/session-importer.js";
import { importCommand } from "../../dist/commands/import.js";
import {
  buildSignedApprovalCard,
  CardCallbackStore,
  verifyAndConsumeCardCallback,
} from "../../dist/channels/interactive-card.js";
import { handleDaemonControlPlaneRoute } from "../../dist/daemon.js";
import { KillSwitchController } from "../../dist/guard/kill-switch.js";
import { DurableEventLog } from "../../dist/session/durable-event-log.js";
import { MissionManager } from "../../dist/mission/manager.js";

describe("Phase E Killer Production Workflows", () => {
  it("E1. Creates & verifies Windows isolation_session audit bundle with OOXML integrity check and tamper detection", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-e1-audit-"));
    try {
      const shotPath = path.join(tmpDir, "step1.png");
      await fs.writeFile(shotPath, Buffer.from("89504e470d0a1a0a", "hex"));

      const docxPath = path.join(tmpDir, "report.docx");
      // Minimal ZIP local header + [Content_Types].xml + word/document.xml + EOCD signature
      const fakeOoxml = Buffer.concat([
        Buffer.from("504b0304", "hex"),
        Buffer.from("[Content_Types].xml word/document.xml <w:document/>"),
        Buffer.from("504b0506000000000000000000000000000000000000", "hex"),
      ]);
      await fs.writeFile(docxPath, fakeOoxml);

      const ooxmlRes = await validateOoxmlIntegrity(docxPath);
      assert.equal(ooxmlRes.valid, true);
      assert.equal(ooxmlRes.format, "docx");

      const bundleDir = path.join(tmpDir, "bundle");
      const { manifest } = await createAuditEvidenceBundle({
        outputDir: bundleDir,
        taskSummary: "Quarterly Finance Reconciliation",
        sessionId: "iso-win-01",
        backend: "wxc-exec",
        screenshots: [shotPath],
        deliverables: [docxPath],
        actionLog: [{ step: 1, action: "click", target: "Export" }],
      });
      assert.equal(manifest.isolationSession.nonIntrusive, true);
      assert.equal(manifest.artifacts.length, 3);

      const verified = await verifyAuditEvidenceBundle(bundleDir);
      assert.equal(verified.valid, true);

      // Tamper deliverable -> verification must fail
      await fs.writeFile(docxPath, Buffer.from("tampered"));
      const tampered = await verifyAuditEvidenceBundle(bundleDir);
      assert.equal(tampered.valid, false);
      assert.ok(tampered.mismatches.some((m) => m.includes("sha256 mismatch")));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("E2. Imports Claude Code & Codex transcripts into Qling SessionRegistry with target model handoff", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-e2-import-"));
    try {
      const claudeFile = path.join(tmpDir, "claude.jsonl");
      await fs.writeFile(
        claudeFile,
        [
          JSON.stringify({ type: "user", message: { role: "user", content: "Fix auth bug" } }),
          JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Inspecting auth.ts" }] } }),
        ].join("\n"),
        "utf8"
      );
      assert.equal(parseClaudeCodeTranscript(await fs.readFile(claudeFile, "utf8")).length, 2);

      const codexFile = path.join(tmpDir, "codex.jsonl");
      await fs.writeFile(
        codexFile,
        [
          JSON.stringify({ payload: { role: "user", content: "Add unit test" } }),
          JSON.stringify({ payload: { role: "assistant", content: "Writing test..." } }),
        ].join("\n"),
        "utf8"
      );
      assert.equal(parseCodexSession(await fs.readFile(codexFile, "utf8")).length, 2);

      const imported = await importExternalSession({
        source: "claude-code",
        filePath: claudeFile,
        stateDir: tmpDir,
        targetModel: "deepseek-v4.1-flash",
        name: "handoff-auth",
      });
      assert.equal(imported.importedMessages, 2);
      assert.equal(imported.targetModel, "deepseek-v4.1-flash");
      assert.ok(imported.resumeCommand.includes("--resume handoff-auth"));

      const prevState = process.env.QLING_FILE_STATE_DIR;
      process.env.QLING_FILE_STATE_DIR = tmpDir;
      const lines = [];
      try {
        await importCommand.execute(["--from", "codex", codexFile, "--model", "qwen3-coder"], {
          writeLine: (l) => lines.push(l),
          writeError: (e) => assert.fail(e),
        });
      } finally {
        if (prevState === undefined) delete process.env.QLING_FILE_STATE_DIR;
        else process.env.QLING_FILE_STATE_DIR = prevState;
      }
      assert.ok(lines.some((l) => l.includes("codex") && l.includes("qwen3-coder")));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("E3. Signed interactive IM cards verify once, block replay, and drive daemon KillSwitch callback", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-e3-card-"));
    const durableLog = new DurableEventLog(path.join(tmpDir, "durable.sqlite"));
    try {
      const store = new CardCallbackStore();
      const secret = "im-callback-secret";
      const { card, callbacks } = buildSignedApprovalCard({
        platform: "feishu",
        title: "CI 失败告警审批",
        summary: "请确认是否执行自动修复或急停",
        requestId: "req-101",
        secret,
        store,
      });
      assert.equal(card.msg_type, "interactive");

      // Direct verification + anti-replay
      assert.equal(verifyAndConsumeCardCallback(callbacks.approve, secret, store), true);
      assert.equal(verifyAndConsumeCardCallback(callbacks.approve, secret, store), false);

      // Daemon route kill_switch execution
      const killSwitch = new KillSwitchController({ stateDir: tmpDir });
      const manager = new MissionManager(tmpDir);
      await durableLog.startRun("req-101", "s1", {});
      const routeRes = await handleDaemonControlPlaneRoute(
        "POST",
        "/channels/card-callback",
        new URLSearchParams(),
        async () => callbacks.kill_switch,
        {
          manager,
          missionScheduler: {},
          activeMissionAgents: new Map(),
          killSwitch,
          durableLog,
          cardCallbackStore: store,
          cardCallbackSecret: secret,
        }
      );
      assert.equal(routeRes?.status, 200);
      assert.equal(killSwitch.isActive(), true);

      // Replaying same kill_switch callback must return 403
      const replayRes = await handleDaemonControlPlaneRoute(
        "POST",
        "/channels/card-callback",
        new URLSearchParams(),
        async () => callbacks.kill_switch,
        {
          manager,
          missionScheduler: {},
          activeMissionAgents: new Map(),
          killSwitch,
          durableLog,
          cardCallbackStore: store,
          cardCallbackSecret: secret,
        }
      );
      assert.equal(replayRes?.status, 403);
    } finally {
      durableLog.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
