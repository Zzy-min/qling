import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface StateLockOptions {
  timeoutMs?: number;
  orphanGraceMs?: number;
}

interface LockOwnerMeta {
  pid: number;
  token: string;
  startedAt: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isStaleLock(lockDir: string, orphanGraceMs: number): boolean {
  const ownerFile = path.join(lockDir, "owner.json");
  try {
    const raw = fs.readFileSync(ownerFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockOwnerMeta>;
    if (typeof parsed.pid === "number") {
      return !isProcessAlive(parsed.pid);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && code !== "ENOENT") {
      return false;
    }
  }
  try {
    const stat = fs.statSync(lockDir);
    return Date.now() - stat.mtimeMs >= orphanGraceMs;
  } catch {
    return false;
  }
}

function tryReclaimStaleLock(lockDir: string, orphanGraceMs: number): boolean {
  const reclaimLock = `${lockDir}.reclaim`;
  try {
    fs.mkdirSync(reclaimLock);
  } catch {
    try {
      const st = fs.statSync(reclaimLock);
      if (Date.now() - st.mtimeMs >= Math.max(200, orphanGraceMs)) {
        fs.rmSync(reclaimLock, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
    return false;
  }
  try {
    let beforeIno: number | bigint;
    try {
      beforeIno = fs.statSync(lockDir).ino;
    } catch {
      return false;
    }
    if (!isStaleLock(lockDir, orphanGraceMs)) {
      return false;
    }
    try {
      if (fs.statSync(lockDir).ino !== beforeIno) {
        return false;
      }
    } catch {
      return false;
    }
    const tombstone = `${lockDir}.stale.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.renameSync(lockDir, tombstone);
    } catch {
      return false;
    }
    try {
      fs.rmSync(tombstone, { recursive: true, force: true });
    } catch {
      // Best effort cleanup of tombstone; original lock slot is already freed.
    }
    return true;
  } finally {
    try {
      fs.rmSync(reclaimLock, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export function withStateLock<T>(
  file: string,
  action: (dir: string) => T,
  options: StateLockOptions = {}
): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + ".lock";
  const timeoutMs = options.timeoutMs ?? 2000;
  const orphanGraceMs = options.orphanGraceMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const token = randomUUID();
  const ownerFile = path.join(lock, "owner.json");

  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      if (isStaleLock(lock, orphanGraceMs) && tryReclaimStaleLock(lock, orphanGraceMs)) {
        continue;
      }
      if (Date.now() >= deadline) throw error;
      Atomics.wait(wait, 0, 0, 10);
    }
  }

  let acquiredIno: number | bigint | undefined;
  try {
    acquiredIno = fs.statSync(lock).ino;
  } catch {
    acquiredIno = undefined;
  }

  let ownerWritten = false;
  try {
    const tmpOwner = path.join(lock, `owner.${token}.tmp`);
    fs.writeFileSync(
      tmpOwner,
      JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }),
      "utf8"
    );
    fs.renameSync(tmpOwner, ownerFile);
    ownerWritten = true;
    return action(lock);
  } finally {
    let stillOwned = false;
    if (ownerWritten) {
      try {
        const meta = JSON.parse(fs.readFileSync(ownerFile, "utf8")) as Partial<LockOwnerMeta>;
        stillOwned = meta.token === token;
      } catch {
        stillOwned = false;
      }
    } else if (acquiredIno !== undefined) {
      try {
        stillOwned = fs.statSync(lock).ino === acquiredIno;
      } catch {
        stillOwned = false;
      }
    }
    if (stillOwned) {
      try {
        fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }
}
