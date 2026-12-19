export interface MemoryOperation {
  action: "ADD" | "UPDATE" | "DELETE" | "NOOP";
  fact?: string;
  targetId?: string;
  reason?: string;
}

export const MEMORY_OPERATION_LIMITS = {
  maxOperations: 100,
  maxUpdatesAndDeletes: 50,
  maxFactLength: 4000,
  maxTargetIdLength: 128,
  maxReasonLength: 500,
} as const;

const MEMORY_ACTIONS = new Set<MemoryOperation["action"]>(["ADD", "UPDATE", "DELETE", "NOOP"]);

/** Validate and normalize untrusted LLM/SDK operations before they reach the store. */
export function parseMemoryOperations(raw: unknown): MemoryOperation[] {
  if (!Array.isArray(raw)) return [];
  const operations: MemoryOperation[] = [];
  let updatesAndDeletes = 0;

  for (const candidate of raw.slice(0, MEMORY_OPERATION_LIMITS.maxOperations)) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const entry = candidate as Record<string, unknown>;
    if (typeof entry.action !== "string" || !MEMORY_ACTIONS.has(entry.action as MemoryOperation["action"])) {
      continue;
    }
    const action = entry.action as MemoryOperation["action"];
    if (entry.fact !== undefined && typeof entry.fact !== "string") continue;
    if (
      entry.targetId !== undefined &&
      (typeof entry.targetId !== "string" ||
        !entry.targetId.trim() ||
        entry.targetId.trim().length > MEMORY_OPERATION_LIMITS.maxTargetIdLength)
    ) {
      continue;
    }
    if (
      entry.reason !== undefined &&
      (typeof entry.reason !== "string" ||
        entry.reason.trim().length > MEMORY_OPERATION_LIMITS.maxReasonLength)
    ) {
      continue;
    }

    const fact = typeof entry.fact === "string" ? entry.fact.trim() : "";
    const targetId = typeof entry.targetId === "string" ? entry.targetId.trim() : "";
    const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
    if (fact.length > MEMORY_OPERATION_LIMITS.maxFactLength) continue;
    if ((action === "ADD" || action === "UPDATE") && !fact) continue;
    if ((action === "UPDATE" || action === "DELETE") && !targetId) continue;
    if (
      (action === "UPDATE" || action === "DELETE") &&
      updatesAndDeletes >= MEMORY_OPERATION_LIMITS.maxUpdatesAndDeletes
    ) {
      continue;
    }

    const operation: MemoryOperation = { action };
    if (fact) operation.fact = fact;
    if (targetId && (action === "UPDATE" || action === "DELETE")) operation.targetId = targetId;
    if (reason) operation.reason = reason;
    operations.push(operation);
    if (action === "UPDATE" || action === "DELETE") updatesAndDeletes += 1;
  }
  return operations;
}
