import { withDeadline } from "../utils/deadline.js";

export function canceledRequestError(): Error {
  return Object.assign(new Error("LLM request canceled"), { name: "AgentRunCanceledError" });
}

/** Parse only newly decoded bytes. Keep one cancellation hook and idle timer per response. */
export async function* sseFrames(
  stream: AsyncIterable<Uint8Array> & { destroy?: () => void },
  idleMs: number, signal?: AbortSignal, provider = "", onBytes?: (size: number) => void,
) {
  const reader = stream[Symbol.asyncIterator]();
  const decoder = new TextDecoder();
  let interrupt: ((err: Error) => void) | undefined;
  const abort = () => interrupt?.(canceledRequestError());
  const timer = idleMs > 0 && Number.isFinite(idleMs) ? setTimeout(() => {
    interrupt?.(Object.assign(new Error((provider ? provider + " " : "") + "stream idle timeout"), {
      code: "stream_interrupted",
    }));
  }, idleMs) : undefined;
  if (!provider) timer?.unref();
  signal?.addEventListener("abort", abort, { once: true });
  let frame = "", afterCR = false, afterLF = false;
  try {
    for (;;) {
      if (signal?.aborted) throw canceledRequestError();
      timer?.refresh();
      const next = await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
        interrupt = reject;
        reader.next().then(resolve, reject);
      });
      interrupt = undefined;
      if (signal?.aborted) throw canceledRequestError();
      if (!next.done) onBytes?.(next.value.byteLength);
      const text = next.done ? decoder.decode() : decoder.decode(next.value, { stream: true });
      if (frame.length + text.length > 8 * 1024 * 1024) {
        throw Error((provider ? provider + " " : "") + "stream exceeds limit");
      }
      let start = afterCR && text.startsWith("\n") ? 1 : 0;
      if (text) afterCR = text.endsWith("\r");
      for (let i = start; i < text.length; i++) {
        if (text[i] !== "\r" && text[i] !== "\n") continue;
        if (i === start && afterLF) {
          if (frame) yield frame;
          frame = "";
          afterLF = false;
        } else {
          frame += (afterLF ? "\n" : "") + text.slice(start, i);
          afterLF = true;
        }
        if (text[i] === "\r" && text[i + 1] === "\n") i++;
        start = i + 1;
      }
      if (start < text.length) {
        frame += (afterLF ? "\n" : "") + text.slice(start);
        afterLF = false;
      }
      if (next.done) {
        if (frame.trim()) yield frame;
        break;
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    try {
      void reader.return?.().catch(() => {});
    } catch {
      /* preserve primary stream error */
    }
    stream.destroy?.();
  }
}

export function readNextStreamChunk(
  iterator: AsyncIterator<Uint8Array>,
  idleMs: number,
  signal: AbortSignal | undefined,
  stream: { destroy?: () => void },
  provider = "",
): Promise<IteratorResult<Uint8Array>> {
  let pendingNext: Promise<IteratorResult<Uint8Array>> | null = null;
  return withDeadline(
    { signal, timeoutMs: idleMs, unref: !provider },
    () => (pendingNext = iterator.next()),
    (why) => {
      pendingNext?.catch(() => {});
      try { void iterator.return?.().catch(() => {}); } catch { /* preserve the original interruption */ }
      try { stream.destroy?.(); } catch { /* preserve the original interruption */ }
      return why === "abort" ? canceledRequestError() :
        Object.assign(new Error((provider ? provider + " " : "") + "stream idle timeout"), { code: "stream_interrupted" });
    },
  );
}
