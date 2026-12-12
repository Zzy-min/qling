/** Terminal cancellation survives restart; retry requires a new task identity. */
export function canceled(status?: string, signal?: AbortSignal): boolean {
  return status === "canceled" || signal?.aborted === true;
}

export function assertActive(status?: string, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (canceled(status)) throw new Error("Task canceled; start a new task to retry");
}

/** Unknown outcomes are not equivalent to failed actions. */
export function afterInterruption<T extends "paused" | "pending">(unconfirmedWrite: boolean, fallback: T) {
  return unconfirmedWrite ? "blocked" : fallback;
}
