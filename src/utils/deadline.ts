interface Deadline {
  signal?: AbortSignal;
  timeoutMs?: number;
  unref?: boolean;
}

// For callback-based bridges: owner checks pre-abort before registering work.
export function watchDeadline({ signal, timeoutMs, unref }: Deadline, stop: (why: "abort" | "timeout") => void) {
  const abort = () => stop("abort");
  signal?.addEventListener("abort", abort, { once: true });
  const timer = timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => stop("timeout"), timeoutMs) : undefined;
  if (unref) timer?.unref?.();
  return () => {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  };
}

export async function withDeadline<T>(
  options: Deadline,
  start: () => Promise<T>,
  stop: (why: "abort" | "timeout") => Error,
): Promise<T> {
  if (options.signal?.aborted) throw stop("abort");
  if (!options.signal && !options.timeoutMs) return start();
  let dispose!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    dispose = watchDeadline(options, why => {
      dispose();
      try { reject(stop(why)); } catch (error) { reject(error); }
    });
  });
  try {
    const work = Promise.resolve().then(() => {
      options.signal?.throwIfAborted();
      return start();
    });
    return await Promise.race([interrupted, work]);
  } finally {
    dispose();
  }
}
