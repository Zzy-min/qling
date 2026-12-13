interface Task {
  id: string;
  dependsOn?: readonly string[];
}

/** The graph owns ordering; adapters own state, permissions and side effects. */
export class TaskGraph<T extends Task> {
  private readonly edges = new Map<string, T[]>();
  constructor(private readonly nodes: readonly T[], private readonly swarm = false) {
    for (const { id } of nodes) {
      if (!id?.trim()) throw Error("Step ID cannot be empty");
      if (this.edges.has(id)) throw Error(swarm ? `Duplicate swarm node id: ${id}` : `Duplicate step ID: ${id}`);
      this.edges.set(id, []);
    }
    for (const node of nodes) {
      for (const dep of node.dependsOn ?? []) {
        const children = this.edges.get(dep);
        if (!children) throw Error(swarm
          ? `Swarm node '${node.id}' depends on missing node '${dep}'`
          : `Step "${node.id}" depends on unknown step "${dep}"`);
        if (!swarm && dep === node.id) throw Error(`Step "${node.id}" cannot depend on itself`);
        children.push(node);
      }
    }
  }

  ordered(): T[] {
    const result: T[] = [];
    this.visit(wave => { for (const node of wave) result.push(node); });
    return result;
  }

  visit(consume: (wave: T[]) => void): void {
    const degree = new Map<string, number>();
    let ready = this.nodes.filter(node => {
      const count = node.dependsOn?.length ?? 0;
      degree.set(node.id, count);
      return !count;
    });
    let seen = 0;
    while (ready.length) {
      if (this.swarm) ready.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      seen += ready.length;
      const next: T[] = [];
      for (const node of ready) {
        for (const child of this.edges.get(node.id)!) {
          const left = degree.get(child.id)! - 1;
          degree.set(child.id, left);
          if (!left) next.push(child);
        }
      }
      consume(ready);
      ready = next;
    }
    if (seen !== this.nodes.length) throw Error(this.swarm
      ? "Swarm dependency graph contains a cycle" : "Circular dependency detected in task plan steps");
  }
}

export class TaskRunner {
  static unmet(node: Task, nodes: ReadonlyMap<string, { status: string }>, verified: string | readonly string[]): string[] {
    return node.dependsOn?.filter(id => !satisfied(nodes.get(id)?.status, verified)) ?? [];
  }

  static ready<N extends Task & { status: string }>(nodes: ReadonlyMap<string, N>, options: {
    maxConcurrent?: number;
    pending: (node: N) => boolean;
    verified: string | readonly string[];
    compare?: (a: N, b: N) => number;
    locks?: (node: N) => readonly string[];
  }): N[] {
    const cap = options.maxConcurrent ?? 4;
    let slots = Number.isFinite(cap) ? Math.max(1, Math.floor(cap)) : 4;
    const locked = new Set<string>();
    const pending: N[] = [];
    for (const node of nodes.values()) {
      if (node.status === "running") {
        if (--slots === 0) return [];
        options.locks?.(node).forEach(key => locked.add(key));
      } else if (options.pending(node)) pending.push(node);
    }
    if (options.compare) pending.sort(options.compare);
    const ready: N[] = [];
    for (const node of pending) {
      if (node.dependsOn?.some(id => !satisfied(nodes.get(id)?.status, options.verified))) continue;
      const keys = options.locks?.(node);
      if (keys?.some(key => locked.has(key))) continue;
      keys?.forEach(key => locked.add(key));
      ready.push(node);
      if (ready.length === slots) break;
    }
    return ready;
  }

  /** Reserve before starting the next job. A busy resource is retried only
   * after a batch has drained; no capacity with an empty batch is terminal. */
  static async bounded<N, R>(jobs: readonly N[], options: {
    limit: number;
    stop: () => boolean;
    reserve: (node: N) => R | null;
    unavailable: (node: N) => void;
    exclusive?: (node: N) => boolean;
    orderedDispatch?: boolean;
    execute: (node: N, reservation: R, dispatched?: () => void, previous?: Promise<void>) => Promise<void>;
  }): Promise<void> {
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : 1;
    let cursor = 0;
    while (cursor < jobs.length && !options.stop()) {
      const batch: Promise<void>[] = [];
      let halted = false;
      try {
        while (!halted && cursor < jobs.length && batch.length < limit && !options.stop()) {
          const node = jobs[cursor];
          const exclusive = options.exclusive?.(node);
          if (exclusive && batch.length) break;
          const reservation = options.reserve(node);
          if (reservation === null && batch.length) break;
          cursor++;
          if (reservation === null) options.unavailable(node);
          else if (options.orderedDispatch && !exclusive) {
            // Only release the next preflight after dispatch. Denials may settle without dispatch.
            let release!: () => void;
            const started = new Promise<void>(resolve => { release = resolve; });
            const work = options.execute(node, reservation, release, batch.at(-1));
            batch.push(work);
            work.then(release, () => { halted = true; release(); });
            await started;
          } else batch.push(options.execute(node, reservation));
          if (exclusive) break;
        }
      } catch (error) {
        await Promise.allSettled(batch);
        throw error;
      }
      const failed = (await Promise.allSettled(batch)).find(item => item.status === "rejected");
      if (failed) throw failed.reason;
    }
  }

  /** A chain is an implicit graph: never start a successor after a stop or exception. */
  static async serial<N, R>(nodes: readonly N[], run: (node: N) => Promise<R | undefined>, signal?: AbortSignal): Promise<R | undefined> {
    let result: R | undefined;
    await this.bounded(nodes, {
      limit: 1, reserve: () => true, unavailable: () => {},
      stop: () => signal?.aborted || result !== undefined,
      execute: async node => { result = await run(node); },
    });
    signal?.throwIfAborted();
    return result;
  }
}

function satisfied(status: string | undefined, allowed: string | readonly string[]): boolean {
  return status !== undefined && (typeof allowed === "string" ? status === allowed : allowed.includes(status));
}
