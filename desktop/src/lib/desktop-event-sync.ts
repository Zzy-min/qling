import type { DesktopEventCursor, DesktopEventFrame } from "@protocol";

type SequencedFrame = DesktopEventFrame & { cursor: DesktopEventCursor };
type EventDecision = "apply" | "drop" | "resync" | "incompatible";
type SnapshotDecision =
  | { status: "ready"; replay: DesktopEventFrame[] }
  | { status: "retry" | "stale" | "incompatible" };

function isCursor(value: unknown, minimumSequence: number): value is DesktopEventCursor {
  if (typeof value !== "object" || value === null) return false;
  const cursor = value as Partial<DesktopEventCursor>;
  return cursor.schemaVersion === 1 &&
    typeof cursor.hostId === "string" && cursor.hostId.trim().length > 0 &&
    typeof cursor.sequence === "number" && Number.isSafeInteger(cursor.sequence) &&
    cursor.sequence >= minimumSequence;
}

/** Gates one window's event projection behind an authoritative Host snapshot. */
export class DesktopEventSync {
  private phase: "buffering" | "ready" | "disconnected" = "buffering";
  private appliedCursor: DesktopEventCursor | undefined;
  private readonly retiredHosts = new Set<string>();
  private readonly buffered = new Map<string, SequencedFrame>();
  private tokenCounter = 0;
  private snapshotToken: number | null = null;
  private overflowed = false;

  constructor(private readonly maxBuffered = 512) {
    if (!Number.isSafeInteger(maxBuffered) || maxBuffered < 1) {
      throw new RangeError("Event buffer capacity must be a positive integer");
    }
  }

  beginSnapshot(): number {
    this.phase = "buffering";
    this.overflowed = false;
    this.snapshotToken = ++this.tokenCounter;
    return this.snapshotToken;
  }

  disconnect(): void {
    this.phase = "disconnected";
    this.snapshotToken = null;
    this.buffered.clear();
    this.overflowed = false;
  }

  receive(frame: DesktopEventFrame): EventDecision {
    const cursor = frame.cursor;
    if (frame.type === "host.disconnected" && cursor === undefined) {
      this.disconnect();
      return "apply";
    }
    if (this.phase === "disconnected") return "drop";
    if (cursor === undefined) {
      if (this.phase !== "ready") return "drop";
      if (this.appliedCursor === undefined) return "apply";
      this.disconnect();
      return "incompatible";
    }
    if (!isCursor(cursor, 1) || frame.type === "host.disconnected") {
      this.disconnect();
      return "incompatible";
    }
    if (this.retiredHosts.has(cursor.hostId)) return "drop";

    const previous = this.appliedCursor;
    const sameHost = previous?.hostId === cursor.hostId;
    if (sameHost && cursor.sequence <= previous.sequence) return "drop";
    if (this.phase === "ready" && sameHost && cursor.sequence === previous.sequence + 1) {
      this.appliedCursor = cursor;
      return "apply";
    }

    const needsSnapshot = this.phase === "ready";
    this.phase = "buffering";
    this.buffer({ ...frame, cursor });
    return needsSnapshot ? "resync" : "drop";
  }

  acceptSnapshot(token: number, cursor: DesktopEventCursor | undefined): SnapshotDecision {
    if (token !== this.snapshotToken) return { status: "stale" };
    this.snapshotToken = null;

    if (cursor === undefined) {
      if (this.appliedCursor || this.buffered.size > 0) return { status: "incompatible" };
      this.phase = "ready";
      return { status: "ready", replay: [] };
    }
    if (!isCursor(cursor, 0)) return { status: "incompatible" };
    const previous = this.appliedCursor;
    if (this.retiredHosts.has(cursor.hostId) ||
      (previous?.hostId === cursor.hostId && cursor.sequence < previous.sequence) ||
      this.overflowed) return { status: "retry" };

    const replay: SequencedFrame[] = [];
    for (const frame of this.buffered.values()) {
      if (frame.cursor.hostId !== cursor.hostId) {
        if (frame.cursor.hostId === previous?.hostId) continue;
        // The next read must follow an unexplained generation change.
        if (cursor.hostId !== previous?.hostId) this.buffered.clear();
        return { status: "retry" };
      }
      if (frame.cursor.sequence > cursor.sequence) replay.push(frame);
    }
    replay.sort((left, right) => left.cursor.sequence - right.cursor.sequence);
    let contiguous = cursor;
    for (const frame of replay) {
      if (frame.cursor.sequence !== contiguous.sequence + 1) return { status: "retry" };
      contiguous = frame.cursor;
    }

    if (previous && previous.hostId !== cursor.hostId) this.retiredHosts.add(previous.hostId);
    this.appliedCursor = contiguous;
    this.buffered.clear();
    this.phase = "ready";
    return { status: "ready", replay };
  }

  private buffer(frame: SequencedFrame): void {
    const key = `${frame.cursor.hostId}:${frame.cursor.sequence}`;
    if (this.buffered.has(key)) return;
    if (this.buffered.size >= this.maxBuffered) {
      this.buffered.clear();
      this.overflowed = true;
    }
    this.buffered.set(key, frame);
  }
}
