// ============================================================
// 有界工具调度：只读并发，写入形成屏障
// 对照 Grok tool_calls.rs：资源冲突先声明，再决定并发
// ============================================================

import { TaskRunner } from "../utils/task-graph.js";

export interface SchedulableTool<T> {
  value: T;
  readOnly: boolean;
  concurrencySafe: boolean;
  sideEffect: string;
}

export interface ToolScheduleOptions {
  /** 只读并发上限，默认 4。 */
  limit?: number;
  orderedDispatch?: boolean;
  signal?: AbortSignal;
}

/**
 * 保持原始调用顺序返回结果；只读且可并发的调用成组并行，
 * 其它调用（写、网络、进程、不可并发）各自成为屏障并顺序执行。
 */
export async function runBoundedToolBatch<T, R>(
  items: SchedulableTool<T>[],
  run: (item: T, index: number, dispatched?: () => void, previous?: Promise<void>) => Promise<R>,
  options: ToolScheduleOptions = {}
): Promise<R[]> {
  const results = new Array<R>(items.length);
  await TaskRunner.bounded(items.map((_, i) => i), {
    limit: options.limit ?? 4,
    orderedDispatch: options.orderedDispatch,
    stop: () => Boolean(options.signal?.aborted),
    reserve: () => true,
    unavailable: () => {},
    exclusive: index => {
      const item = items[index];
      return !item.readOnly || !item.concurrencySafe || item.sideEffect !== "none";
    },
    execute: async (index, _, dispatched, previous) => {
      results[index] = await run(items[index].value, index, dispatched, previous);
    },
  });
  return results;
}
