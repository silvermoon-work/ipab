import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ActivityEventLogError,
  L1ActivityEventLog,
  MAX_ACTIVITY_EVENT_PAYLOAD_BYTES,
} from "../src/l1-activity-event-log.js";
import { L1Store } from "../src/l1-store.js";

describe("L1ActivityEventLog", { tags: ["unit"] }, () => {
  let dir: string;
  let store: L1Store;
  let log: L1ActivityEventLog;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ipab-event-log-"));
    store = new L1Store(join(dir, "state.db"));
    store.createActivity({
      activityId: "act-1",
      appCid: "bafyapp1",
      targetId: "ipab://local/doc",
      lifecycle: "active",
      processState: "running",
      linkState: "detached",
    });
    log = new L1ActivityEventLog({ store });
  });

  afterEach(() => {
    log.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns existing events immediately when seq > afterSeq", async () => {
    const first = log.appendEvent({
      activityId: "act-1",
      kind: "message",
      payload: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    expect(first.idempotentReplay).toBe(false);
    expect(first.event.seq).toBe(1);

    const res = await log.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 5_000,
    });
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.seq).toBe(1);
    expect(res.nextSeq).toBe(1);
    expect(res.snapshotTail).toBe(1);
    expect(res.hasMore).toBe(false);
    expect(res.timedOut).toBe(false);
    expect(res.terminated).toBe(false);
    expect(res.reason).toBeNull();
  });

  it("blocks until a new event is appended and wakes immediately", async () => {
    const pending = log.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 5_000,
    });
    setTimeout(() => {
      log.appendEvent({
        activityId: "act-1",
        kind: "context",
        payload: { content: [{ type: "text", text: "ctx" }] },
      });
    }, 25);

    const res = await pending;
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.kind).toBe("context");
    expect(res.nextSeq).toBe(1);
    expect(res.timedOut).toBe(false);
  });

  it("returns timedOut=true on timeout and supports timeoutMs=0 immediate poll", async () => {
    const immediate = await log.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 0,
    });
    expect(immediate.events).toEqual([]);
    expect(immediate.timedOut).toBe(true);
    expect(immediate.terminated).toBe(false);

    const timed = await log.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 30,
    });
    expect(timed.events).toEqual([]);
    expect(timed.timedOut).toBe(true);
  });

  it("rejects cursors ahead of tail with INVALID_CURSOR", async () => {
    await expect(
      log.wait({ activityId: "act-1", afterSeq: 5, timeoutMs: 0 }),
    ).rejects.toMatchObject({
      name: "ActivityEventLogError",
      code: "INVALID_CURSOR",
    });
  });

  it("rejects unknown activities with ACTIVITY_NOT_FOUND", async () => {
    await expect(
      log.wait({ activityId: "missing", afterSeq: 0, timeoutMs: 0 }),
    ).rejects.toBeInstanceOf(ActivityEventLogError);
    await expect(
      log.wait({ activityId: "missing", afterSeq: 0, timeoutMs: 0 }),
    ).rejects.toMatchObject({ code: "ACTIVITY_NOT_FOUND" });
  });

  it("enforces the 64 KiB payload cap with PAYLOAD_TOO_LARGE", () => {
    const big = "x".repeat(MAX_ACTIVITY_EVENT_PAYLOAD_BYTES + 1);
    expect(() =>
      log.appendEvent({
        activityId: "act-1",
        kind: "message",
        payload: { text: big },
      }),
    ).toThrowError(expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }));
  });

  it("deduplicates submissions by submissionId", () => {
    const a = log.appendEvent({
      activityId: "act-1",
      kind: "message",
      payload: { text: "once" },
      submissionId: "sub-123",
    });
    const b = log.appendEvent({
      activityId: "act-1",
      kind: "message",
      payload: { text: "once" },
      submissionId: "sub-123",
    });
    expect(a.idempotentReplay).toBe(false);
    expect(b.idempotentReplay).toBe(true);
    expect(b.event.seq).toBe(a.event.seq);
  });

  it("drains multi-page results bounded by maxBytes using snapshotTail", async () => {
    for (let i = 0; i < 4; i += 1) {
      log.appendEvent({
        activityId: "act-1",
        kind: "message",
        payload: { index: i, body: "a".repeat(200) },
      });
    }

    const page1 = await log.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 0,
      maxBytes: 450,
    });
    expect(page1.events.length).toBeGreaterThan(0);
    expect(page1.events.length).toBeLessThan(4);
    expect(page1.hasMore).toBe(true);
    expect(page1.snapshotTail).toBe(4);

    // Append another event after snapshotTail; draining page 2 up to snapshotTail
    // should stop at 4 before seeing seq 5.
    log.appendEvent({
      activityId: "act-1",
      kind: "message",
      payload: { index: 4, body: "b".repeat(50) },
    });

    const collected = [...page1.events];
    let cursor = page1.nextSeq;
    let hasMore = page1.hasMore;
    while (hasMore) {
      const next = await log.wait({
        activityId: "act-1",
        afterSeq: cursor,
        snapshotTail: page1.snapshotTail,
        timeoutMs: 0,
        maxBytes: 450,
      });
      collected.push(...next.events);
      cursor = next.nextSeq;
      hasMore = next.hasMore;
    }
    expect(collected.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it("wakes pending waiters when a terminal event seals the activity", async () => {
    const pending = log.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 5_000,
    });
    setTimeout(() => {
      const sealed = store.appendTerminalActivityEvent({
        activityId: "act-1",
        reason: "host_shutdown",
        at: new Date(2_000).toISOString(),
      });
      if (sealed.inserted) {
        log.notifyEvent(sealed.event);
      }
    }, 20);

    const res = await pending;
    expect(res.terminated).toBe(true);
    expect(res.reason).toBe("host_shutdown");
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.kind).toBe("terminal");
    expect(res.timedOut).toBe(false);

    // Subsequent waits after terminal seq return immediately with terminated=true.
    const after = await log.wait({
      activityId: "act-1",
      afterSeq: res.nextSeq,
      timeoutMs: 5_000,
    });
    expect(after.events).toEqual([]);
    expect(after.terminated).toBe(true);
    expect(after.reason).toBe("host_shutdown");
    expect(after.timedOut).toBe(false);
  });

  it("wakes pending waiters cleanly on dispose()", async () => {
    const pending = log.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 5_000,
    });
    setTimeout(() => {
      log.dispose();
    }, 20);
    const res = await pending;
    expect(res.timedOut).toBe(true);
  });
});
