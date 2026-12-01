// ============================================================
// Qling 9.0 — Unified Document Mission Workflow (Track A + Track B)
// Combines Immutable TaskContract, TaskDAG, GoalIntegrityChecker,
// Structure-Aware Parsing, Hybrid Retrieval, Contradiction Detection,
// Surgical Editing & Export Validation.
// ============================================================

import {
  assembleTieredContext,
  checkGoalIntegrity,
  createTaskContract,
  saveTaskContract,
  type GoalIntegrityReport,
  type TaskContract,
} from "../plan/task-contract.js";
import { TaskDag } from "../plan/task-dag.js";
import { executeSurgicalDocxEdit, validateDocumentExport } from "./editor.js";
import { detectCrossSectionContradictions, EvidenceRegistry } from "./evidence.js";
import { HierarchicalDocumentIndex } from "./indexer.js";
import { parseDocument } from "./parser.js";
import type {
  ContradictionFinding,
  DocumentAST,
  DocumentEditResult,
  DocumentEditSpec,
  ExportValidationResult,
  GlobalDocumentMap,
} from "./types.js";

export interface DocumentMissionInput {
  missionId: string;
  stateDir: string;
  originalGoal: string;
  sourceFile: string;
  userConstraints: string[];
  protectedRegions?: string[];
  queries?: string[];
  editSpec?: Omit<DocumentEditSpec, "sourceFile">;
}

export interface DocumentMissionResult {
  ok: boolean;
  contract: TaskContract;
  ast: DocumentAST;
  documentMap: GlobalDocumentMap;
  contradictions: ContradictionFinding[];
  evidenceCount: number;
  citationAccuracy: number;
  editResult?: DocumentEditResult;
  exportValidation?: ExportValidationResult;
  integrityReports: GoalIntegrityReport[];
  dagVerifiedNodes: string[];
  tieredContextChars: number;
}

/**
 * Runs a full Track A + Track B Document Mission with persistent contract/DAG checkpoints,
 * SHA-256 AST caching, evidence grounding, surgical editing, and pre-delivery integrity gating.
 */
export async function runDocumentMissionWorkflow(
  input: DocumentMissionInput
): Promise<DocumentMissionResult> {
  const contract = createTaskContract({
    missionId: input.missionId,
    originalGoal: input.originalGoal,
    userConstraints: input.userConstraints,
    requiredInputs: [input.sourceFile],
    protectedRegions: input.protectedRegions ?? [],
    deliverables: [
      { id: "deliv_ast", description: "Parsed Document AST & Global Map", required: true },
      ...(input.editSpec
        ? [{ id: "deliv_edit", description: "Validated Edited Document", targetPath: input.editSpec.outputFile, required: true }]
        : []),
    ],
    acceptanceCriteria: [
      "Document parsed with full structural metadata",
      ...(input.editSpec ? ["Protected regions verified intact", "Exported file openable and validated"] : []),
    ],
  });
  await saveTaskContract(input.stateDir, contract);

  const dag = new TaskDag(input.missionId);
  dag.addNode({ id: "m_parse", level: "milestone", objective: "Parse document into AST & build hierarchical index", sideEffect: "none" });
  dag.addNode({ id: "m_analyze", level: "milestone", dependsOn: ["m_parse"], objective: "Run retrieval, evidence grounding & contradiction detection", sideEffect: "none" });
  if (input.editSpec) {
    dag.addNode({
      id: "m_edit",
      level: "milestone",
      dependsOn: ["m_analyze"],
      objective: "Execute surgical edit preserving protected regions",
      sideEffect: "workspace",
      idempotent: false,
      resourceKeys: [input.editSpec.outputFile],
    });
    dag.addNode({
      id: "m_validate",
      level: "milestone",
      dependsOn: ["m_edit"],
      objective: "Validate exported artifact integrity",
      sideEffect: "none",
    });
  }
  await dag.save(input.stateDir);

  const integrityReports: GoalIntegrityReport[] = [];
  const verifiedDeliverableIds: string[] = [];
  const satisfiedCriteria: string[] = [];

  // Milestone 1: Parse & Index
  dag.markRunning("m_parse");
  const ast = await parseDocument(input.sourceFile, { cacheDir: input.stateDir });
  const index = new HierarchicalDocumentIndex(ast);
  dag.markVerified("m_parse", `parsed ${ast.nodes.length} nodes (${ast.documentKind})`);
  verifiedDeliverableIds.push("deliv_ast");
  satisfiedCriteria.push("Document parsed with full structural metadata");
  await dag.save(input.stateDir);

  // Milestone 2: Retrieval, Evidence Registry & Contradiction Detection
  dag.markRunning("m_analyze");
  const registry = new EvidenceRegistry();
  const retrievedHistory: Array<{ id: string; source: string; text: string }> = [];
  for (const q of input.queries ?? []) {
    const hits = index.hybridSearch(q, { topK: 2 });
    for (const h of hits) {
      const rec = registry.register(q, h.citation, ast, "hybrid");
      retrievedHistory.push({
        id: rec.evidenceId,
        source: `${h.citation.sectionPath.join(" > ")} (p.${h.citation.page ?? "?"})`,
        text: h.citation.quote,
      });
    }
  }
  const contradictions = detectCrossSectionContradictions(ast);
  dag.markVerified("m_analyze", `registered ${registry.list().length} grounded evidence spans, ${contradictions.length} metric findings`);
  await dag.save(input.stateDir);

  integrityReports.push(
    checkGoalIntegrity(contract, {
      checkpoint: "post_milestone",
      activeGoalText: contract.originalGoal,
      retainedConstraints: [...contract.userConstraints],
      completedNodeIds: ["m_parse", "m_analyze"],
    })
  );

  // Milestone 3 & 4: Optional Surgical Edit & Export Validation
  let editResult: DocumentEditResult | undefined;
  let exportValidation: ExportValidationResult | undefined;
  if (input.editSpec) {
    dag.markRunning("m_edit");
    editResult = await executeSurgicalDocxEdit({
      sourceFile: input.sourceFile,
      ...input.editSpec,
      protectedRegions: input.editSpec.protectedRegions.length > 0
        ? input.editSpec.protectedRegions
        : contract.protectedRegions,
    });
    if (!editResult.ok) {
      dag.markFailed("m_edit", editResult.error ?? `Protected region violation: ${editResult.violatedProtectedRegions.join(", ")}`);
    } else {
      dag.markVerified("m_edit", `applied ${editResult.appliedOperations.length} surgical edit(s) with 0 protected violations`);
      satisfiedCriteria.push("Protected regions verified intact");
    }
    await dag.save(input.stateDir);

    if (editResult.ok) {
      dag.markRunning("m_validate");
      exportValidation = await validateDocumentExport(input.editSpec.outputFile);
      if (exportValidation.ok) {
        dag.markVerified("m_validate", `validated export (${exportValidation.bytes} bytes, openable=${exportValidation.openable})`);
        verifiedDeliverableIds.push("deliv_edit");
        satisfiedCriteria.push("Exported file openable and validated");
      } else {
        dag.markFailed("m_validate", exportValidation.issues.join("; "));
      }
      await dag.save(input.stateDir);
    }
  }

  const tiered = assembleTieredContext({
    contract,
    activeWorking: {
      currentStep: "pre_delivery",
      activeFiles: [input.sourceFile, ...(input.editSpec ? [input.editSpec.outputFile] : [])],
    },
    missionState: {
      completedWork: dag.listNodes().filter((n) => n.status === "verified").map((n) => n.id),
      pendingWork: dag.listNodes().filter((n) => n.status !== "verified").map((n) => n.id),
      knownFailures: dag.listNodes().filter((n) => n.status === "failed").map((n) => `${n.id}: ${n.failureReason}`),
    },
    retrievedHistory,
  });

  const preDeliveryReport = checkGoalIntegrity(contract, {
    checkpoint: "pre_delivery",
    activeGoalText: tiered.tier0ContractBlock,
    retainedConstraints: contract.userConstraints.filter((c) => tiered.tier0ContractBlock.includes(c)),
    verifiedDeliverableIds,
    satisfiedCriteria,
  });
  integrityReports.push(preDeliveryReport);

  return {
    ok: preDeliveryReport.ok && (!editResult || editResult.ok) && (!exportValidation || exportValidation.ok),
    contract,
    ast,
    documentMap: index.map,
    contradictions,
    evidenceCount: registry.list().length,
    citationAccuracy: registry.citationAccuracy(),
    editResult,
    exportValidation,
    integrityReports,
    dagVerifiedNodes: dag.listNodes().filter((n) => n.status === "verified").map((n) => n.id),
    tieredContextChars: tiered.totalChars,
  };
}
