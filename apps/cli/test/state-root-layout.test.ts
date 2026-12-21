import { describe, expect, it } from "vitest";
import { classifyStateRootEntryName } from "../src/state-storage.js";

describe("state root top-level name classifier", { tags: ["unit"] }, () => {
  it("accepts exact allowlisted managed files and directories", () => {
    for (const file of [
      ".ipab-state-v1",
      "state.sqlite",
      "state.sqlite-journal",
      "state.sqlite-wal",
      "state.sqlite-shm",
      "console-diagnostics.sqlite",
      "console-diagnostics.sqlite-journal",
      "console-diagnostics.sqlite-wal",
      "console-diagnostics.sqlite-shm",
      "hub-swarms.json",
    ]) {
      expect(classifyStateRootEntryName(file)).toBe("file");
    }

    for (const dir of ["runtime", "logs", "swarm-daemon", "hub", "hub-cache"]) {
      expect(classifyStateRootEntryName(dir)).toBe("directory");
    }
  });

  it("classifies exact transient Hub registry writer artifacts separately", () => {
    expect(classifyStateRootEntryName("hub-swarms.json.lock")).toBe(
      "transient-hub-write",
    );
    expect(
      classifyStateRootEntryName(
        "hub-swarms.json.123e4567-e89b-42d3-a456-426614174000.tmp",
      ),
    ).toBe("transient-hub-write");
  });

  it("rejects unknown files, lookalikes, wildcard tmps, and Windows reserved device names", () => {
    for (const name of [
      "unknown-child",
      "backup",
      "NUL",
      "nul",
      "NUL.txt",
      "CON",
      "PRN",
      "AUX",
      "COM1",
      "LPT1",
      "state.sqlite.bak",
      "state.sqlite-wal2",
      "state.sqlite.tmp",
      ".ipab-state-v2",
      "STATE.SQLITE",
      "SWARM-DAEMON",
      "swarm-daemon-old",
      "hub-swarms.json.tmp",
      "hub-swarms.json.not-a-uuid.tmp",
      "hub-swarms.json.123E4567-E89B-42D3-A456-426614174000.tmp",
      "hub-swarms.json.123e4567-e89b-42d3-a456-426614174000.tmp.extra",
      "hub-swarms.json.lock.tmp",
      "foo.tmp",
      ".",
      "..",
      "runtime/child",
    ]) {
      expect(classifyStateRootEntryName(name)).toBe("unexpected");
    }
  });
});
