import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  assembleTieredContext,
  checkGoalIntegrity,
  createTaskContract,
  loadTaskContract,
  saveTaskContract,
} from "../../dist/plan/task-contract.js";
import { TaskDag } from "../../dist/plan/task-dag.js";
import { parseDocument } from "../../dist/documents/parser.js";
import { HierarchicalDocumentIndex } from "../../dist/documents/indexer.js";
import {
  detectCrossSectionContradictions,
  EvidenceRegistry,
  validateCitation,
} from "../../dist/documents/evidence.js";
import { executeSurgicalDocxEdit, validateDocumentExport } from "../../dist/documents/editor.js";
import { runDocumentMissionWorkflow } from "../../dist/documents/workflow.js";

const execFileAsync = promisify(execFile);
// Resolve through the environment so the fixtures work on any machine and on CI runners.
const PYTHON = (() => {
  for (const candidate of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    try {
      execFileSync(candidate, ["-c", "import sys"], { stdio: "ignore" });
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  return process.platform === "win32" ? "python" : "python3";
})();

async function generateSyntheticFixtures(dir) {
  const pdfPath = path.join(dir, "long-bp-60p.pdf");
  const docxPath = path.join(dir, "business-plan.docx");
  const pyCode = `
import pymupdf
from docx import Document

# 1. Generate a real 60-page multi-chapter PDF with tables & cross-section metrics
doc = pymupdf.open()
for i in range(1, 61):
    page = doc.new_page()
    chapter = (i - 1) // 10 + 1
    if (i - 1) % 10 == 0:
        page.insert_text((50, 70), f"Chapter {chapter} Section Overview", fontsize=18)
    page.insert_text((50, 110), f"Page {i} body content for Chapter {chapter}.", fontsize=11)
    if i == 12:
        page.insert_text((50, 150), "2026 market size 120 million USD in APAC region.", fontsize=11)
        page.insert_text((50, 180), "2025 revenue 30 million USD baseline.", fontsize=11)
    if i == 42:
        page.insert_text((50, 150), "2026 market size 185 million USD in financial projection.", fontsize=11)
        page.insert_text((50, 180), "2026 revenue 52 million USD forecast.", fontsize=11)
    if i == 55:
        page.insert_text((50, 150), "Key needle fact: QuantumWidget-9000 latency is 4.2ms.", fontsize=11)
doc.save(${JSON.stringify(pdfPath)})
doc.close()

# 2. Generate a real multi-section DOCX with Cover, Header/Footer, Headings, Table
w = Document()
sec = w.sections[0]
sec.header.paragraphs[0].text = "CONFIDENTIAL - QL9 HEADER"
sec.footer.paragraphs[0].text = "COPYRIGHT 2026 QL9"
w.add_paragraph("PROJECT TITAN BUSINESS PLAN")
w.add_paragraph("Prepared by Team Alpha")
w.add_heading("Chapter 1 Executive Summary", level=1)
w.add_paragraph("Original executive summary paragraph for surgical edit.")
w.add_heading("Chapter 2 Financial Plan", level=1)
w.add_paragraph("Financial assumptions paragraph.")
tbl = w.add_table(rows=2, cols=2)
tbl.cell(0, 0).text = "Year"
tbl.cell(0, 1).text = "Revenue"
tbl.cell(1, 0).text = "2026"
tbl.cell(1, 1).text = "100M"
w.save(${JSON.stringify(docxPath)})
`;
  await execFileAsync(PYTHON, ["-c", pyCode], { windowsHide: true });
  return { pdfPath, docxPath };
}

test("Qling 9.0 Track A: TaskContract persistence, GoalIntegrityChecker & Tier-0 immutability under tight budget", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling9-contract-"));
  try {
    const contract = createTaskContract({
      missionId: "msn_9_1",
      originalGoal: "Review 60-page business plan and surgically update Chapter 1 without changing the cover",
      userConstraints: ["Cover must remain untouched", "Cite exact page numbers"],
      protectedRegions: ["cover", "header_footer"],
      deliverables: [{ id: "d1", description: "Edited DOCX", required: true }],
      acceptanceCriteria: ["Protected regions verified intact"],
    });
    await saveTaskContract(dir, contract);
    const loaded = await loadTaskContract(dir, "msn_9_1");
    assert.equal(loaded?.goalHash, contract.goalHash);

    // Goal drift + constraint drop + duplicate work + unverified deliverable all caught
    const badReport = checkGoalIntegrity(contract, {
      checkpoint: "pre_delivery",
      activeGoalText: "Summarize a random blog post instead",
      retainedConstraints: ["Cover must remain untouched"],
      completedNodeIds: ["n1"],
      attemptedReexecuteNodeIds: ["n1"],
      verifiedDeliverableIds: [],
      satisfiedCriteria: [],
    });
    assert.equal(badReport.ok, false);
    const codes = new Set(badReport.issues.map((i) => i.code));
    assert.ok(codes.has("GOAL_DRIFT"));
    assert.ok(codes.has("CONSTRAINT_DROPPED"));
    assert.ok(codes.has("DUPLICATE_COMPLETED_WORK"));
    assert.ok(codes.has("UNVERIFIED_DELIVERABLE"));
    assert.ok(codes.has("UNSATISFIED_ACCEPTANCE_CRITERIA"));

    // Tiered context preserves Tier 0 intact even when body budget is tiny
    const assembled = assembleTieredContext({
      contract,
      activeWorking: { currentStep: "edit", recentToolResults: ["x".repeat(2000)] },
      missionState: { completedWork: ["parse"], pendingWork: ["edit"], knownFailures: [] },
      maxBodyChars: 500,
    });
    assert.ok(assembled.fullPromptBlock.includes(contract.originalGoal));
    assert.ok(assembled.fullPromptBlock.includes("Cover must remain untouched"));
    assert.ok(assembled.truncatedTiers.length > 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Qling 9.0 Track A: 50-step TaskDAG dependency gating, failure propagation, replan preservation & crash reconciliation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling9-dag-"));
  try {
    const dag = new TaskDag("msn_9_dag");
    dag.addNode({ id: "s1", level: "milestone", objective: "Parse", sideEffect: "none" });
    dag.addNode({ id: "s2a", level: "subtask", dependsOn: ["s1"], objective: "Write A", sideEffect: "workspace", resourceKeys: ["doc.docx"] });
    dag.addNode({ id: "s2b", level: "subtask", dependsOn: ["s1"], objective: "Write B same file", sideEffect: "workspace", resourceKeys: ["doc.docx"] });
    dag.addNode({ id: "s2c", level: "subtask", dependsOn: ["s1"], objective: "Read-only analyze", sideEffect: "none" });
    dag.addNode({ id: "s3", level: "action", dependsOn: ["s2a"], objective: "Export", sideEffect: "external", idempotent: false });

    // Only s1 runnable initially
    assert.deepEqual(dag.getRunnableNodes(4).map((n) => n.id), ["s1"]);
    dag.markRunning("s1");
    dag.markVerified("s1", "parsed ok");

    // s2a and s2b share resourceKey 'doc.docx', so only s2a + read-only s2c can run concurrently
    const runnable = dag.getRunnableNodes(4).map((n) => n.id);
    assert.deepEqual(runnable, ["s2a", "s2c"]);

    // Simulate crash while s2a (non-idempotent workspace write) and s2c (read-only) are running
    dag.markRunning("s2a");
    dag.markRunning("s2c");
    await dag.save(dir);

    const restored = await TaskDag.load(dir, "msn_9_dag");
    assert.ok(restored);
    const recon = restored.reconcileAfterInterruption();
    assert.deepEqual(recon.verifiedNodeIds, ["s1"]);
    assert.deepEqual(recon.requiresExternalReconciliationIds, ["s2a"]);
    assert.ok(recon.safeToResumeNodeIds.includes("s2c"));
    assert.ok(recon.blockedByDependencyIds.includes("s3"));

    // Adaptive replan MUST preserve verified s1 and unknown side-effect s2a
    const replan = restored.replanPreservingVerified("adjust downstream", [
      { id: "s1", level: "milestone", objective: "OVERWRITE ATTEMPT" },
      { id: "s2a", level: "subtask", objective: "OVERWRITE UNKNOWN ATTEMPT" },
      { id: "s2c", level: "subtask", dependsOn: ["s1"], objective: "Updated read-only analysis" },
    ]);
    assert.ok(replan.preservedVerifiedIds.includes("s1"));
    assert.ok(replan.preservedUnknownSideEffectIds.includes("s2a"));
    assert.equal(restored.getNode("s1")?.objective, "Parse");
    assert.equal(restored.getNode("s2c")?.objective, "Updated read-only analysis");

    // Acknowledge reconciled node and verify s3 unblocks
    restored.acknowledgeReconciledNode("s2a", true, "verified file on disk");
    assert.equal(restored.getNode("s2a")?.status, "verified");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Qling 9.0 Track B: 60-page PDF parsing, SHA-256 cache invalidation, hybrid search, citation grounding & contradiction detection", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling9-pdf-"));
  try {
    const { pdfPath } = await generateSyntheticFixtures(dir);
    const cacheDir = path.join(dir, "cache");

    const ast1 = await parseDocument(pdfPath, { cacheDir });
    assert.equal(ast1.pageCount, 60);
    assert.equal(ast1.pageCountRendered, true);
    assert.equal(ast1.cached, false);

    // Second parse hits SHA-256 cache
    const ast2 = await parseDocument(pdfPath, { cacheDir });
    assert.equal(ast2.cached, true);
    assert.equal(ast2.fileHash, ast1.fileHash);

    // Hierarchical index & hybrid search finds needle on page 55
    const index = new HierarchicalDocumentIndex(ast1);
    assert.equal(index.map.chapters.length, 6);
    const hits = index.hybridSearch("QuantumWidget-9000 latency 4.2ms", { topK: 3 });
    assert.ok(hits.length > 0);
    assert.equal(hits[0].citation.page, 55);

    // Evidence grounding accepts valid citation and rejects fabricated page/quote
    const reg = new EvidenceRegistry();
    const validRec = reg.register("QuantumWidget latency", hits[0].citation, ast1);
    assert.equal(validRec.verified, true);
    const fakeCheck = validateCitation(
      { ...hits[0].citation, page: 999, quote: "Fabricated quote" },
      ast1
    );
    assert.equal(fakeCheck.valid, false);

    // Cross-section contradiction detection distinguishes direct conflict (2026 market size 120M vs 185M)
    // from scope difference (2025 revenue 30M vs 2026 revenue 52M)
    const findings = detectCrossSectionContradictions(ast1);
    const direct = findings.find((f) => f.metric === "market_size" && f.kind === "direct_conflict");
    const scopeDiff = findings.find((f) => f.metric === "revenue" && f.kind === "scope_difference");
    assert.ok(direct, "must detect direct conflict on 2026 market size");
    assert.ok(scopeDiff, "must classify 2025 vs 2026 revenue as scope_difference, not direct conflict");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Qling 9.0 Track B + Joint Workflow: Surgical DOCX editing, protected-region hash enforcement & export validation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qling9-docx-"));
  try {
    const { docxPath } = await generateSyntheticFixtures(dir);
    const backupFile = path.join(dir, "backup", "business-plan.bak.docx");
    const outputFile = path.join(dir, "out", "business-plan.edited.docx");

    // 1. Refuses in-place overwrite
    const inPlace = await executeSurgicalDocxEdit({
      sourceFile: docxPath,
      backupFile,
      outputFile: docxPath,
      protectedRegions: ["cover"],
      operations: [],
    });
    assert.equal(inPlace.ok, false);

    // 2. Full Joint Document Mission Workflow (Track A + Track B)
    const missionRes = await runDocumentMissionWorkflow({
      missionId: "msn_doc_9",
      stateDir: path.join(dir, "state"),
      originalGoal: "Update executive summary and 2026 revenue cell while preserving cover and headers",
      sourceFile: docxPath,
      userConstraints: ["Keep cover unchanged", "Keep header/footer unchanged"],
      protectedRegions: ["cover", "header_footer"],
      queries: ["Executive Summary", "Revenue 100M"],
      editSpec: {
        backupFile,
        outputFile,
        protectedRegions: ["cover", "header_footer"],
        operations: [
          { type: "replace_paragraph", paragraphIndex: 3, newText: "Updated executive summary verified by Qling 9.0." },
          { type: "update_table_cell", tableIndex: 0, rowIndex: 1, colIndex: 1, newText: "125M" },
          { type: "append_to_section", sectionHeading: "Chapter 2 Financial Plan", newText: "Added audited financial note." },
        ],
      },
    });
    assert.equal(missionRes.ok, true);
    assert.equal(missionRes.editResult?.violatedProtectedRegions.length, 0);
    assert.equal(missionRes.exportValidation?.ok, true);
    assert.equal(missionRes.exportValidation?.openable, true);
    assert.equal(missionRes.exportValidation?.pageCountRendered, false);
    assert.equal(missionRes.citationAccuracy, 1);

    // 3. Negative test: attempting to edit paragraph 0 (inside protected 'cover') MUST be caught
    const violated = await executeSurgicalDocxEdit({
      sourceFile: docxPath,
      backupFile: path.join(dir, "backup", "bad.bak.docx"),
      outputFile: path.join(dir, "out", "bad.docx"),
      protectedRegions: ["cover"],
      operations: [{ type: "replace_paragraph", paragraphIndex: 0, newText: "TAMPERED COVER" }],
    });
    assert.equal(violated.ok, false);
    assert.deepEqual(violated.violatedProtectedRegions, ["cover"]);

    const exported = await validateDocumentExport(outputFile);
    assert.equal(exported.ok, true);
    assert.equal(exported.tableCount, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
