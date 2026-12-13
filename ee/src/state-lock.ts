import * as fs from "node:fs";
import * as path from "node:path";

export function withStateLock<T>(file: string, action: (dir: string) => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Never take over an existing lock: a stale lock requires operator inspection.
  const lock = file + ".lock";
  const deadline = Date.now() + 2000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { fs.mkdirSync(lock); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw error;
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  try { return action(lock); }
  finally { fs.rmdirSync(lock); }
}
