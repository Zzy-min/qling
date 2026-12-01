import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  auditClaimsAgainstEvidence,
  classifyTaskDomain,
  evaluateTaskResult,
} from "../../dist/session/outcome-evidence.js";
import {
  requiresProjectVerificationForPaths,
  verifyDeliverableArtifact,
} from "../../dist/execution/verification-loop.js";
import { RunEfficiencyGuard } from "../../dist/agent/run-efficiency.js";
import {
  buildFactLedger,
  unresolvedVerifications,
} from "../../dist/context-compactor.js";
import { SessionGoalController } from "../../dist/session/goal-controller.js";
import { SessionGoalManager } from "../../dist/session/session-goal-manager.js";

/** Build a valid uncompressed (STORE) ZIP buffer with exact local headers, Central Directory, and EOCD. */
function makeMinimalZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(content ?? "", "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local header sig
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(0, 8); // compression = STORE
    localHeader.writeUInt32LE(0, 14); // crc32 (unused by entry scanner)
    localHeader.writeUInt32LE(dataBuf.length, 18); // comp size
    localHeader.writeUInt32LE(dataBuf.length, 22); // uncomp size
    localHeader.writeUInt16LE(nameBuf.length, 26); // name len
    localHeader.writeUInt16LE(0, 28); // extra len
    localParts.push(localHeader, nameBuf, dataBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0); // central dir sig
    cdHeader.writeUInt16LE(20, 4); // version made by
    cdHeader.writeUInt16LE(20, 6); // version needed
    cdHeader.writeUInt16LE(0, 8); // flags
    cdHeader.writeUInt16LE(0, 10); // compression
    cdHeader.writeUInt32LE(0, 16); // crc32
    cdHeader.writeUInt32LE(dataBuf.length, 20); // comp size
    cdHeader.writeUInt32LE(dataBuf.length, 24); // uncomp size
    cdHeader.writeUInt16LE(nameBuf.length, 28); // name len
    cdHeader.writeUInt16LE(0, 30); // extra len
    cdHeader.writeUInt16LE(0, 32); // comment len
    cdHeader.writeUInt32LE(offset, 42); // relative offset of local header
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD sig
  eocd.writeUInt16LE(entries.length, 8); // entries on disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(cdBuf.length, 12); // cd size
  eocd.writeUInt32LE(offset, 16); // cd offset

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const NODE_PROFILE = {
  revision: "rev1",
  dirtyFingerprint: "fp1",
  parserVersion: "test",
  ecosystems: ["node"],
  manifests: ["package.json"],
  lockfiles: [],
  testCommands: [
    { id: "project:node:test", stage: "targeted", command: "npm test", reason: "node test" },
    { id: "project:node:build", stage: "affected", command: "npm run build", reason: "node build" },
  ],
  runtime: "native",
  environmentStatus: "ready",
  blockers: [],
};

test("RJ-01: PPT/document task in Node repo classifies as document_artifact and skips host project verification", () => {
  const prompt = "生成PPT，先查看本地的PPT，要求图文并茂、内容充实、逻辑顺序符合参考PPT的";
  const tools = ["read", "write", "patch", "bash"];
  const paths = ["pptwork/build_ppt.py", "pptwork/manifest.json", "pptwork/出海智察AI_路演.pptx"];

  const domain = classifyTaskDomain(prompt, tools, paths);
  assert.equal(domain, "document_artifact");

  // Even with manifest.json (which is in NODE_VERIFICATION_EXTS), document_artifact skips host npm test
  assert.equal(
    requiresProjectVerificationForPaths({
      verificationCommand: null,
      projectProfile: NODE_PROFILE,
      changedPaths: paths,
      taskDomain: domain,
    }),
    false
  );

  // If the same prompt ALSO modifies repo source code (src/...), it DOES require project verification
  assert.equal(
    classifyTaskDomain(prompt, tools, ["src/documents/pptx.ts", "pptwork/out.pptx"]),
    "code_development"
  );
  assert.equal(
    requiresProjectVerificationForPaths({
      verificationCommand: null,
      projectProfile: NODE_PROFILE,
      changedPaths: ["src/documents/pptx.ts"],
      taskDomain: "document_artifact",
    }),
    true
  );

  // Task-native verify_deck.py exitCode 0 counts as deterministic deliverable verification
  const report = evaluateTaskResult({
    userPrompt: prompt,
    finalText: "已完成 PPT 生成并通过校验。",
    toolExecutions: [
      { tool: "write", targetPath: "pptwork/build_ppt.py", mutation: "created", failed: false },
      { tool: "bash", command: "python pptwork/verify_deck.py", exitCode: 0, output: "RESULT: ALL PASS", failed: false },
    ],
  });
  assert.equal(report.domain, "document_artifact");
  assert.equal(report.completionStatus, "completed_verified");
  assert.equal(report.allowFinish, true);
  assert.equal(report.evidenceTier, "deterministic");
});

test("RJ-02: TOOL_TIMEOUT on verify does not poison unresolvedVerificationFamilies or compaction fact ledger", () => {
  const guard = new RunEfficiencyGuard();
  guard.recordTools([
    {
      tool: "write",
      failed: false,
      mutation: "updated",
      mutationId: "write:mut1",
      targetPath: "src/app.ts",
      changedPaths: ["src/app.ts"],
      workspaceFingerprint: "rev1:dirty1",
    },
  ]);

  // Simulate project:node:test timing out after 120s (session-1795836547226)
  guard.recordTools([
    {
      tool: "verify",
      failed: true,
      progressKind: "verification_delta",
      verifierId: "project:node:test",
      command: "npm test",
      verificationKind: "test",
      failureCode: "TOOL_TIMEOUT",
      failureFingerprint: "verify:runtime:tool_timeout",
    },
  ]);

  assert.deepEqual(guard.getProgressState().unresolvedVerificationFamilies, []);

  // Subsequent project:node:build pass succeeds and transitions to finalize
  const passSignal = guard.recordObservationProgress([
    {
      tool: "verify",
      failed: false,
      progressKind: "verification_delta",
      verifierId: "project:node:build",
      command: "npm run build",
      verificationKind: "build",
      verificationVerdict: "pass",
      exitCode: 0,
      mutationId: "write:mut1",
      evidenceFingerprint: "verify:build:pass1",
      verificationBaseFingerprint: "rev1:dirty1",
      workspaceFingerprint: "rev1:dirty1",
    },
  ]);
  assert.equal(passSignal?.phase, "finalize");
  assert.equal(guard.getProgressState().latestVerificationVerdict, "pass");

  // Compaction fact ledger also ignores TOOL_TIMEOUT as non-deterministic ("unknown", not "fail")
  const ledger = buildFactLedger([
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_timeout",
          type: "function",
          function: { name: "verify", arguments: JSON.stringify({ commandId: "project:node:test" }) },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call_timeout",
      content: JSON.stringify({
        is_error: true,
        error: { code: "TOOL_TIMEOUT", message: "Tool 'verify' timed out after 120000ms" },
      }),
    },
  ]);
  assert.deepEqual(unresolvedVerifications(ledger), []);
});

test("RJ-03: Genuine test failure blocks build-only pass AND emits explicit unresolved family diagnostic", () => {
  const guard = new RunEfficiencyGuard();
  guard.recordTools([
    {
      tool: "write",
      failed: false,
      mutation: "updated",
      mutationId: "write:mut2",
      targetPath: "src/app.ts",
      changedPaths: ["src/app.ts"],
      workspaceFingerprint: "rev1:dirty2",
    },
  ]);

  guard.recordTools([
    {
      tool: "verify",
      failed: true,
      progressKind: "verification_delta",
      verifierId: "project:node:test",
      command: "npm test",
      verificationKind: "test",
      failureCode: "VERIFY_FAILED",
      failureFingerprint: "verify:validation:failed",
    },
  ]);

  assert.deepEqual(guard.getProgressState().unresolvedVerificationFamilies, ["test"]);

  const signal = guard.recordObservationProgress([
    {
      tool: "verify",
      failed: false,
      progressKind: "verification_delta",
      verifierId: "project:node:build",
      command: "npm run build",
      verificationKind: "build",
      verificationVerdict: "pass",
      exitCode: 0,
      mutationId: "write:mut2",
      evidenceFingerprint: "verify:build:pass2",
      verificationBaseFingerprint: "rev1:dirty2",
      workspaceFingerprint: "rev1:dirty2",
    },
  ]);
  assert.ok(signal, "should emit explicit diagnostic instead of silently ignoring pass");
  assert.equal(signal.phase, "repair");
  assert.match(signal.reason, /test/);
  assert.notEqual(guard.getProgressState().latestVerificationVerdict, "pass");
});

test("RJ-04: staleVerification preserves activeMutationPaths instead of wiping to empty array", () => {
  const guard = new RunEfficiencyGuard();
  guard.recordTools([
    {
      tool: "write",
      failed: false,
      mutation: "created",
      mutationId: "write:ppt1",
      targetPath: "pptwork/build_ppt.py",
      changedPaths: ["pptwork/build_ppt.py"],
      workspaceFingerprint: "rev1:dirtyA",
    },
  ]);

  guard.recordObservationProgress([
    {
      tool: "verify",
      failed: false,
      progressKind: "verification_delta",
      verifierId: "project:node:build",
      verificationVerdict: "pass",
      exitCode: 0,
      mutationId: "write:ppt1",
      evidenceFingerprint: "verify:stale",
      verificationBaseFingerprint: "rev1:dirtyB",
      workspaceFingerprint: "rev1:dirtyB",
    },
  ]);

  assert.deepEqual(guard.getActiveMutationPaths(), ["pptwork/build_ppt.py"]);
  assert.deepEqual(guard.getProgressState().activeMutationPaths, ["pptwork/build_ppt.py"]);
});

test("RJ-05: verifyDeliverableArtifact performs structural validation for OOXML, PDF, and images", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-rj-v3-"));
  try {
    // Valid PPTX
    const goodPptx = path.join(tmpDir, "good.pptx");
    await fs.writeFile(
      goodPptx,
      makeMinimalZip([
        { name: "[Content_Types].xml", content: "<Types/>" },
        { name: "ppt/presentation.xml", content: "<p:presentation/>" },
        { name: "ppt/slides/slide1.xml", content: "<p:sld/>" },
        { name: "ppt/slides/slide2.xml", content: "<p:sld/>" },
      ])
    );
    const goodPptxRes = await verifyDeliverableArtifact(goodPptx);
    assert.equal(goodPptxRes.ok, true);
    assert.equal(goodPptxRes.kind, "ooxml");
    assert.equal(goodPptxRes.details?.slideCount, 2);

    // Corrupt 10-byte PPTX
    const badPptx = path.join(tmpDir, "corrupt.pptx");
    await fs.writeFile(badPptx, "not-a-zip!");
    const badPptxRes = await verifyDeliverableArtifact(badPptx);
    assert.equal(badPptxRes.ok, false);
    assert.ok(badPptxRes.issues.some((i) => /ZIP\/OOXML/i.test(i)));

    // 0-slide PPTX
    const emptySlidesPptx = path.join(tmpDir, "noslides.pptx");
    await fs.writeFile(
      emptySlidesPptx,
      makeMinimalZip([
        { name: "[Content_Types].xml", content: "<Types/>" },
        { name: "ppt/presentation.xml", content: "<p:presentation/>" },
      ])
    );
    const emptySlidesRes = await verifyDeliverableArtifact(emptySlidesPptx);
    assert.equal(emptySlidesRes.ok, false);
    assert.ok(emptySlidesRes.issues.some((i) => /0 slides/i.test(i)));

    // Valid DOCX & XLSX
    const goodDocx = path.join(tmpDir, "report.docx");
    await fs.writeFile(
      goodDocx,
      makeMinimalZip([
        { name: "[Content_Types].xml", content: "<Types/>" },
        { name: "word/document.xml", content: "<w:document/>" },
      ])
    );
    assert.equal((await verifyDeliverableArtifact(goodDocx)).ok, true);

    const goodXlsx = path.join(tmpDir, "sheet.xlsx");
    await fs.writeFile(
      goodXlsx,
      makeMinimalZip([
        { name: "[Content_Types].xml", content: "<Types/>" },
        { name: "xl/workbook.xml", content: "<workbook/>" },
        { name: "xl/worksheets/sheet1.xml", content: "<worksheet/>" },
      ])
    );
    assert.equal((await verifyDeliverableArtifact(goodXlsx)).ok, true);

    // Valid & truncated PDF
    const goodPdf = path.join(tmpDir, "good.pdf");
    await fs.writeFile(goodPdf, "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    assert.equal((await verifyDeliverableArtifact(goodPdf)).ok, true);

    const truncPdf = path.join(tmpDir, "trunc.pdf");
    await fs.writeFile(truncPdf, "%PDF-1.7\n1 0 obj\n");
    assert.equal((await verifyDeliverableArtifact(truncPdf)).ok, false);

    // Valid & fake PNG
    const goodPng = path.join(tmpDir, "good.png");
    await fs.writeFile(goodPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    assert.equal((await verifyDeliverableArtifact(goodPng)).ok, true);

    const fakePng = path.join(tmpDir, "fake.png");
    await fs.writeFile(fakePng, "not a png image");
    assert.equal((await verifyDeliverableArtifact(fakePng)).ok, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("RJ-06: CUA trace replay (4/4 failed input dispatches + passing captures) blocks false-positive succeeded", () => {
  const report = evaluateTaskResult({
    userPrompt: "用 computer use 在画图中画一个红色爱心",
    finalText: "已尝试操作画图窗口。",
    toolExecutions: [
      { tool: "computer_use", actionKind: "observe", inputDispatchAttempted: false, failed: false },
      { tool: "computer_use", actionKind: "mutate", inputDispatchAttempted: true, failed: true },
      { tool: "computer_use", actionKind: "observe", inputDispatchAttempted: false, failed: false },
      { tool: "computer_use", actionKind: "mutate", inputDispatchAttempted: true, failed: true },
      { tool: "computer_use", actionKind: "mutate", inputDispatchAttempted: true, failed: true },
      { tool: "bash", command: "tasklist", exitCode: 0, failed: false },
      { tool: "computer_use", actionKind: "mutate", inputDispatchAttempted: true, failed: true },
    ],
  });

  assert.equal(report.domain, "gui_automation");
  assert.ok(
    report.claimAuditFindings.some((f) => f.kind === "unresolved_gui_action_failure"),
    "must flag unresolved_gui_action_failure"
  );
  assert.equal(report.completionStatus, "failed");
  assert.equal(report.allowFinish, false);
});

test("RJ-07: CUA recovery followed by visual verification pass succeeds as completed_verified", () => {
  const report = evaluateTaskResult({
    userPrompt: "用 computer use 在画图中画一个红色爱心",
    finalText: "已在画图中画出红色爱心并截图确认。",
    toolExecutions: [
      { tool: "computer_use", actionKind: "mutate", inputDispatchAttempted: true, failed: true },
      { tool: "computer_use", actionKind: "mutate", inputDispatchAttempted: true, failed: false, stateChanged: true },
      { tool: "computer_use", actionKind: "verify", inputDispatchAttempted: false, failed: false, verificationVerdict: "pass" },
    ],
  });

  assert.equal(report.domain, "gui_automation");
  assert.equal(report.claimAuditFindings.length, 0);
  assert.equal(report.completionStatus, "completed_verified");
  assert.equal(report.allowFinish, true);
});

test("RJ-08: Unicode/CJK claimed filenames are extracted and verified on disk", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-cjk-claim-"));
  try {
    const findings = auditClaimsAgainstEvidence({
      userPrompt: "请生成 出海智察AI_路演.pptx",
      finalText: "我已生成 `出海智察AI_路演.pptx`，请查收。",
      workspaceDir: tmpDir,
      toolExecutions: [
        { tool: "write", targetPath: "出海智察AI_路演.pptx", mutation: "created", failed: false },
      ],
    });
    assert.ok(
      findings.some((f) => f.kind === "missing_target_file_on_disk" && f.claim.includes("出海智察AI_路演.pptx")),
      `expected missing_target_file_on_disk for CJK filename, got: ${JSON.stringify(findings)}`
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("RJ-09: SessionGoalController vetoes false-positive LLM-judge achieved when deterministic resultReport fails", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qling-goal-veto-"));
  try {
    const manager = new SessionGoalManager({ sessionId: "goal-veto-test", stateDir: tmpDir });
    const controller = new SessionGoalController({
      manager,
      evaluator: {
        evaluate: async () => ({
          done: true,
          decision: "candidate_complete",
          reason: "model says task is done",
        }),
      },
      stallThreshold: 3,
    });
    await controller.init();
    await controller.setGoal("生成有效 PPTX 并确认落盘", { turnCount: 0, tokens: 0 });

    const failingReport = evaluateTaskResult({
      userPrompt: "请生成 deck.pptx",
      finalText: "已生成 deck.pptx",
      workspaceDir: tmpDir,
      toolExecutions: [],
    });
    assert.equal(failingReport.allowFinish, false);

    const res = await controller.afterTurn({
      transcript: "[agent_message]: 已生成 deck.pptx",
      stats: { turnCount: 1, tokens: 100 },
      resultReport: failingReport,
    });
    assert.equal(res.status, "continue");
    assert.match(res.reason ?? "", /确定性结果校验未通过/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
