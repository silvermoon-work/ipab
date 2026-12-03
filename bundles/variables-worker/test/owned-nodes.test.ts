import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ownedNodes, waitOwnedPid } from "./owned-nodes.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("owned-node cleanup inventory", { tags: ["unit"] }, () => {
  it("permits an absent registry only before any managed node has been discovered", async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const state = await mkdtemp(join(base, "owned-records-"));
    try {
      expect(await ownedNodes(state, true)).toEqual([]);
      await expect(ownedNodes(state, false)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  });
  it("never converts missing or corrupt individual records into an empty cleanup list", async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const state = await mkdtemp(join(base, "owned-records-"));
    const directory = join(state, "swarm-nodes", "scope");
    try {
      await mkdir(directory, { recursive: true });
      await expect(ownedNodes(state, true)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await writeFile(join(directory, "node.json"), "{");
      await expect(ownedNodes(state, true)).rejects.toThrow();
      await writeFile(
        join(directory, "node.json"),
        JSON.stringify({
          api: "bad",
          peerId: "peer",
          auth: "secret",
          swarm: 4001,
        }),
      );
      await expect(ownedNodes(state, true)).rejects.toThrow(
        "Invalid owned node record",
      );
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  });
  it("escalates to SIGKILL when an owned PID survives the graceful wait", async () => {
    vi.useFakeTimers();
    let killed = false;
    const signals: unknown[] = [];
    vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      signals.push(signal);
      if (signal === "SIGKILL") {
        killed = true;
        return true;
      }
      if (killed) {
        const error = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        throw error;
      }
      return true;
    });
    const waiting = waitOwnedPid(999999);
    await vi.advanceTimersByTimeAsync(15_000);
    await waiting;
    expect(signals).toContain("SIGKILL");
  });
  it("throws if an owned PID still does not exit after SIGKILL", async () => {
    vi.useFakeTimers();
    vi.spyOn(process, "kill").mockImplementation(() => true);
    const waiting = waitOwnedPid(999999);
    const rejection = expect(waiting).rejects.toThrow(
      "Owned PID 999999 did not exit",
    );
    await vi.advanceTimersByTimeAsync(20_000);
    await rejection;
  });
});
