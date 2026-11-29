import { describe, expect, it } from "vitest";
import type { DesktopEventCursor, DesktopEventFrame } from "@protocol";
import { DesktopEventSync } from "./desktop-event-sync";

function cursor(sequence: number, hostId = "host-a"): DesktopEventCursor {
  return { schemaVersion: 1, hostId, sequence };
}

function frame(sequence: number, hostId = "host-a"): DesktopEventFrame {
  return {
    type: "chat.delta",
    sessionId: "session-a",
    runId: "run-a",
    assistantMessageId: "message-a",
    delta: String(sequence),
    timestamp: 0,
    cursor: cursor(sequence, hostId),
  };
}

describe("DesktopEventSync", () => {
  it("validates a snapshot cut and replays only the events strictly after it", () => {
    const sync = new DesktopEventSync();
    const token = sync.beginSnapshot();
    expect(sync.receive(frame(3))).toBe("drop");
    expect(sync.receive(frame(1))).toBe("drop");
    expect(sync.receive(frame(2))).toBe("drop");
    expect(sync.receive(frame(3))).toBe("drop");

    expect(sync.acceptSnapshot(token, cursor(1))).toEqual({
      status: "ready",
      replay: [frame(2), frame(3)],
    });
    expect(sync.receive(frame(3))).toBe("drop");
    expect(sync.receive(frame(4))).toBe("apply");
    expect(sync.receive(frame(2))).toBe("drop");
    expect(sync.acceptSnapshot(token, cursor(4))).toEqual({ status: "stale" });
  });

  it("does not advance past a gap and replays buffered events in sequence", () => {
    const sync = new DesktopEventSync();
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(4))).toEqual({ status: "ready", replay: [] });
    expect(sync.receive(frame(6))).toBe("resync");
    const token = sync.beginSnapshot();
    expect(sync.receive(frame(5))).toBe("drop");
    expect(sync.receive(frame(7))).toBe("drop");
    expect(sync.acceptSnapshot(token, cursor(4))).toEqual({
      status: "ready",
      replay: [frame(5), frame(6), frame(7)],
    });
    expect(sync.receive(frame(8))).toBe("apply");
  });

  it("asks for another snapshot when a gap persists", () => {
    const sync = new DesktopEventSync();
    sync.acceptSnapshot(sync.beginSnapshot(), cursor(2));
    expect(sync.receive(frame(5))).toBe("resync");
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(3))).toEqual({ status: "retry" });
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(4))).toEqual({
      status: "ready",
      replay: [frame(5)],
    });
  });

  it("requires a new snapshot after buffer overflow and keeps only bounded events", () => {
    const sync = new DesktopEventSync(2);
    const token = sync.beginSnapshot();
    sync.receive(frame(1));
    sync.receive(frame(2));
    sync.receive(frame(3));
    expect(sync.acceptSnapshot(token, cursor(2))).toEqual({ status: "retry" });
    const retry = sync.beginSnapshot();
    sync.receive(frame(4));
    expect(sync.acceptSnapshot(retry, cursor(3))).toEqual({
      status: "ready",
      replay: [frame(4)],
    });
  });

  it("rejects disconnect-invalidated snapshots and old Host deliveries after an epoch change", () => {
    const sync = new DesktopEventSync();
    sync.acceptSnapshot(sync.beginSnapshot(), cursor(8));
    const interrupted = sync.beginSnapshot();
    expect(sync.receive({ type: "host.disconnected" })).toBe("apply");
    expect(sync.acceptSnapshot(interrupted, cursor(8))).toEqual({ status: "stale" });
    expect(sync.receive(frame(9))).toBe("drop");

    const reconnect = sync.beginSnapshot();
    sync.receive(frame(1, "host-b"));
    sync.receive(frame(9));
    expect(sync.acceptSnapshot(reconnect, cursor(0, "host-b"))).toEqual({
      status: "ready",
      replay: [frame(1, "host-b")],
    });
    expect(sync.receive(frame(10))).toBe("drop");
    expect(sync.receive(frame(2, "host-b"))).toBe("apply");
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(99))).toEqual({ status: "retry" });
  });

  it("does not accept an unchanged Host snapshot after receiving a new Host's events", () => {
    const sync = new DesktopEventSync();
    sync.acceptSnapshot(sync.beginSnapshot(), cursor(1));
    expect(sync.receive(frame(2, "host-b"))).toBe("resync");
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(5))).toEqual({ status: "retry" });
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(6))).toEqual({ status: "retry" });
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(1, "host-b"))).toEqual({
      status: "ready",
      replay: [frame(2, "host-b")],
    });
  });

  it("requires a new read when a first snapshot races an unexplained Host", () => {
    const sync = new DesktopEventSync();
    const initial = sync.beginSnapshot();
    sync.receive(frame(1, "host-b"));
    expect(sync.acceptSnapshot(initial, cursor(5))).toEqual({ status: "retry" });
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(1, "host-b"))).toEqual({
      status: "ready",
      replay: [],
    });
  });

  it("rejects stale snapshot requests and a regressing authoritative sequence", () => {
    const sync = new DesktopEventSync();
    sync.acceptSnapshot(sync.beginSnapshot(), cursor(4));
    const earlier = sync.beginSnapshot();
    const later = sync.beginSnapshot();
    expect(sync.acceptSnapshot(earlier, cursor(6))).toEqual({ status: "stale" });
    expect(sync.acceptSnapshot(later, cursor(3))).toEqual({ status: "retry" });
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(4))).toEqual({
      status: "ready",
      replay: [],
    });
  });

  it("keeps old unversioned fixtures compatible without allowing a versioned downgrade", () => {
    const sync = new DesktopEventSync();
    const legacy = { ...frame(1), cursor: undefined };
    expect(sync.receive(legacy)).toBe("drop");
    expect(sync.acceptSnapshot(sync.beginSnapshot(), undefined)).toEqual({ status: "ready", replay: [] });
    expect(sync.receive(legacy)).toBe("apply");
    expect(sync.receive(frame(1))).toBe("resync");
    expect(sync.acceptSnapshot(sync.beginSnapshot(), undefined)).toEqual({ status: "incompatible" });
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(1))).toEqual({ status: "ready", replay: [] });
    expect(sync.receive(legacy)).toBe("incompatible");
    expect(sync.receive(frame(2))).toBe("drop");
  });

  it("does not apply a malformed or unsupported cursor", () => {
    const malformed = { schemaVersion: 2, hostId: "host-a", sequence: 1 } as unknown as DesktopEventCursor;
    const sync = new DesktopEventSync();
    const request = sync.beginSnapshot();
    expect(sync.receive({ ...frame(1), cursor: malformed })).toBe("incompatible");
    expect(sync.acceptSnapshot(request, cursor(1))).toEqual({ status: "stale" });
    expect(sync.acceptSnapshot(sync.beginSnapshot(), malformed)).toEqual({ status: "incompatible" });
    expect(sync.acceptSnapshot(sync.beginSnapshot(), cursor(0))).toEqual({ status: "ready", replay: [] });
    expect(sync.receive(frame(0))).toBe("incompatible");
    expect(sync.receive(frame(1))).toBe("drop");
  });
});
