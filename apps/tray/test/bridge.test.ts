import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveTray } from "../src/bridge.js";
import { openSystemConsole } from "../src/console.js";
import { observeWorkbench } from "../src/observe.js";
import { bindScope } from "../src/scope.js";

vi.mock("../src/scope.js");
vi.mock("../src/observe.js");
vi.mock("../src/console.js");

const dir = "/isolated/state";
const identity = {
  stateDir: dir,
  canonicalDir: dir,
  stateHash: "state-hash",
  endpoint: "never-dialled",
};
const check = vi.fn<Awaited<ReturnType<typeof bindScope>>["check"]>();
const diagnostic = vi.fn<Awaited<ReturnType<typeof bindScope>>["diagnostic"]>();
const observe = vi.mocked(observeWorkbench);
const open = vi.mocked(openSystemConsole);

function fixture() {
  const input = new PassThrough();
  const frames: Record<string, unknown>[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      frames.push(
        JSON.parse(chunk.toString("utf8")) as Record<string, unknown>,
      );
      done();
    },
  });
  let seq = 0;
  const send = (frame: Record<string, unknown>) => {
    input.write(JSON.stringify({ v: 1, seq: ++seq, ...frame }) + "\n");
  };
  const finished = serveTray(dir, input, output);
  return {
    send,
    finished,
    input,
    wait: (matcher: Record<string, unknown>) =>
      vi.waitFor(() => {
        expect(frames).toContainEqual(expect.objectContaining(matcher));
      }),
  };
}

afterEach(() => {
  vi.resetAllMocks();
});

describe("private tray bridge", { tags: ["mock"] }, () => {
  it("binds permissions to a stable revision, rejects managed operations and acknowledges one launch", async () => {
    vi.mocked(bindScope).mockResolvedValue({ identity, check, diagnostic });
    diagnostic.mockResolvedValue(dir);
    observe.mockResolvedValue({
      kind: "sample",
      health: { host: "online", kernel: "healthy" },
      runId: "first",
      running: 0,
    });
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        host: "online",
        revision: 2,
        running: 0,
      });
      bridge.send({
        kind: "request",
        id: 1,
        action: "stop",
        revision: 2,
        confirmed: true,
      });
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      bridge.send({
        kind: "request",
        id: 2,
        action: "state",
        revision: 1,
        confirmed: false,
      });
      await bridge.wait({ kind: "reply", id: 2, result: "denied" });
      bridge.send({
        kind: "request",
        id: 3,
        action: "state",
        revision: 2,
        confirmed: false,
      });
      await bridge.wait({
        kind: "launch",
        id: 3,
        target: "directory",
        value: dir,
      });
      bridge.send({
        kind: "request",
        id: 4,
        action: "openConsole",
        revision: 2,
        confirmed: false,
      });
      await bridge.wait({ kind: "reply", id: 4, result: "busy" });
      bridge.send({ kind: "ack", id: 3, launched: false });
      await bridge.wait({
        kind: "reply",
        id: 3,
        result: "failed",
        code: "DISPATCH_FAILED",
      });
      expect(open).not.toHaveBeenCalled();
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith("state");
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("clears the menu when the workbench changes without attempting an open", async () => {
    vi.mocked(bindScope).mockResolvedValue({ identity, check, diagnostic });
    observe.mockResolvedValue({
      kind: "sample",
      health: { host: "online", kernel: "healthy" },
      runId: "first",
      running: 4,
    });
    const bridge = fixture();
    try {
      await bridge.wait({ kind: "snapshot", host: "online" });
      check.mockRejectedValueOnce(new Error("details never forwarded"));
      bridge.send({ kind: "refresh" });
      await bridge.wait({
        kind: "snapshot",
        host: "fault",
        reason: "scope-mismatch",
        allowed: [],
        running: null,
      });
      bridge.send({
        kind: "request",
        id: 1,
        action: "openConsole",
        revision: 3,
        confirmed: false,
      });
      await bridge.wait({ kind: "reply", id: 1, result: "denied" });
      expect(open).not.toHaveBeenCalled();
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });

  it("fails closed and sanitizes an unavailable workbench", async () => {
    vi.mocked(bindScope).mockRejectedValue(new Error("internal ACL details"));
    const bridge = fixture();
    try {
      await bridge.wait({
        kind: "snapshot",
        host: "fault",
        reason: "STATE_UNAVAILABLE",
        allowed: [],
      });
      expect(observe).not.toHaveBeenCalled();
    } finally {
      bridge.input.end();
      await bridge.finished;
    }
  });
});
