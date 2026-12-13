import * as fs from "node:fs/promises";
import { mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, rmSync, statSync } from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

export interface AtomicJsonWriteOptions {
  backup?: boolean;
}

export interface JsonReadResult<T> {
  value: T;
  source: "primary" | "backup";
  primaryError?: Error;
}

const fileQueues = new Map<string, Promise<unknown>>();

/** Cache key for atomically published state; distinguish replacements even with identical mtimes. */
export function stateFileStamp(file: string): string | undefined {
  const s = statSync(file, { bigint: true, throwIfNoEntry: false });
  return s && [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

export async function atomicWriteJson(
  filePath: string,
  value: unknown,
  options: AtomicJsonWriteOptions = {}
): Promise<void> {
  return atomicWriteText(filePath, JSON.stringify(value, null, 2), options);
}

export function atomicWriteText(filePath: string, serialized: string, options: AtomicJsonWriteOptions = {}) {
  return enqueueFileOperation(filePath, () => atomicWriteSerialized(filePath, serialized, options));
}

export async function readJsonWithBackup<T>(filePath: string): Promise<JsonReadResult<T> | null> {
  try {
    return { value: JSON.parse(await fs.readFile(filePath, "utf8")) as T, source: "primary" };
  } catch (error) {
    const primaryError = error as Error;
    try {
      return {
        value: JSON.parse(await fs.readFile(`${filePath}.bak`, "utf8")) as T,
        source: "backup",
        primaryError,
      };
    } catch {
      return null;
    }
  }
}

export function enqueueFileOperation<T>(filePath: string, operation: () => T | Promise<T>): Promise<T> {
  const key = path.resolve(filePath);
  const previous = fileQueues.get(key) ?? Promise.resolve();
  const current = previous.then(() => operation(), () => operation());
  fileQueues.set(key, current);
  return current.finally(() => {
    if (fileQueues.get(key) === current) fileQueues.delete(key);
  });
}

function temporaryPath(filePath: string): string {
  return path.join(path.dirname(filePath), `.${process.pid}.${crypto.randomUUID()}.tmp`);
}

// Synchronous state stores hold their own lock or run the whole transaction in one turn.
export function atomicWriteTextSync(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = temporaryPath(filePath);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, filePath);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* preserve original write error */ }
    throw error;
  }
}

async function atomicWriteSerialized(
  filePath: string,
  serialized: string | Buffer,
  options: AtomicJsonWriteOptions
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = temporaryPath(filePath);
  const handle = await fs.open(tempPath, "wx", 0o600);
  try {
    try {
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (options.backup) {
      const previous = await fs.readFile(filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (previous) await atomicWriteSerialized(`${filePath}.bak`, previous, {});
    }
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
