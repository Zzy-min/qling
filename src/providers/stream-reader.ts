import { withDeadline } from "../utils/deadline.js";

export function canceledRequestError(): Error {
  return Object.assign(new Error("LLM request canceled"), { name: "AgentRunCanceledError" });
}

export function readNextStreamChunk(
  iterator: AsyncIterator<Uint8Array>,
  idleMs: number,
  signal: AbortSignal | undefined,
  stream: { destroy?: () => void },
  provider = "",
): Promise<IteratorResult<Uint8Array>> {
  return withDeadline({ signal, timeoutMs: idleMs, unref: !provider }, () => iterator.next(), why => {
    try { stream.destroy?.(); } catch { /* preserve the original interruption */ }
    return why === "abort" ? canceledRequestError() :
      Object.assign(new Error((provider ? provider + " " : "") + "stream idle timeout"), { code: "stream_interrupted" });
  });
}
