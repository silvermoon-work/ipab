import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  prepareStateStorage,
  STATE_STORAGE_DIRECTORIES,
  verifyStateStorage,
} from "../src/state-storage.js";
import {
  closeWindowsStateWorker,
  resolveWindowsSystemRoot,
  windowsStateAccess,
} from "../src/state-storage-windows.js";

interface MockWorkerMessage {
  frame: string;
  sab: SharedArrayBuffer;
}

interface MockWorkerData {
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  aliveSab: SharedArrayBuffer;
  idleTimeoutMs: number;
}

const workerMock = vi.hoisted(() => {
  const instances: {
    url: unknown;
    workerData: MockWorkerData;
    frames: string[];
    unref: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
    emitExit: () => void;
  }[] = [];
  let responder: (msg: MockWorkerMessage, alive: Int32Array) => void = (
    msg,
  ) => {
    const ctrl = new Int32Array(msg.sab, 0, 2);
    const out = new Uint8Array(msg.sab, 8);
    const bytes = Buffer.from("OK\t0\t", "utf8");
    out.set(bytes);
    Atomics.store(ctrl, 1, bytes.length);
    Atomics.store(ctrl, 0, 1);
  };
  return {
    instances,
    setResponder(fn: typeof responder) {
      responder = fn;
    },
    getResponder() {
      return responder;
    },
  };
});

vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  class MockWorker extends EventEmitter {
    readonly unref = vi.fn();
    readonly terminate = vi.fn(() => Promise.resolve(0));
    readonly frames: string[] = [];
    readonly alive: Int32Array;
    constructor(url: unknown, options?: { workerData: MockWorkerData }) {
      super();
      const workerData = options!.workerData;
      this.alive = new Int32Array(workerData.aliveSab, 0, 2);
      workerMock.instances.push({
        url,
        workerData,
        frames: this.frames,
        unref: this.unref,
        terminate: this.terminate,
        emitExit: () => {
          this.emit("exit", 0);
        },
      });
    }
    postMessage(msg: MockWorkerMessage): void {
      this.frames.push(msg.frame);
      workerMock.getResponder()(msg, this.alive);
    }
  }
  return { Worker: MockWorker };
});

function writeWorkerResponse(
  sab: SharedArrayBuffer,
  status: number,
  text: string,
): void {
  const ctrl = new Int32Array(sab, 0, 2);
  const out = new Uint8Array(sab, 8);
  const bytes = Buffer.from(text, "utf8");
  out.set(bytes);
  Atomics.store(ctrl, 1, bytes.length);
  Atomics.store(ctrl, 0, status);
}

describe("state storage preflight", { tags: ["mock"] }, () => {
  let base: string;
  beforeEach(() => {
    closeWindowsStateWorker();
    workerMock.instances.length = 0;
    workerMock.setResponder((msg) => {
      writeWorkerResponse(msg.sab, 1, "OK\t0\t");
    });
    const root = resolve(".test-work");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    base = mkdtempSync(join(root, "privacy-"));
  });
  afterEach(() => {
    closeWindowsStateWorker();
    rmSync(base, { recursive: true, force: true });
    vi.resetAllMocks();
  });
  it("does not adopt a shared directory, a HOME directory or an unrelated database", () => {
    const state = join(base, "state");
    mkdirSync(state);
    expect(() => prepareStateStorage(state, { HOME: state })).toThrow(
      "dedicated",
    );
    writeFileSync(join(state, "unrelated"), "unchanged");
    expect(() => prepareStateStorage(state)).toThrow("dedicated");
    expect(readdirSync(state)).toEqual(["unrelated"]);
    rmSync(join(state, "unrelated"));
    writeFileSync(join(state, "state.sqlite"), "not IPAB");
    expect(() => prepareStateStorage(state)).toThrow("dedicated");
    expect(readFileSync(join(state, "state.sqlite"), "utf8")).toBe("not IPAB");
  });
  it.each([prepareStateStorage, verifyStateStorage])(
    "identifies unexpected backups without altering state during preflight %#",
    (check) => {
      const state = join(base, "state");
      mkdirSync(state, { mode: 0o700 });
      writeFileSync(join(state, ".ipab-state-v1"), "", { mode: 0o600 });
      writeFileSync(join(state, "state.sqlite"), "database sentinel", {
        mode: 0o600,
      });
      const backup = "state.before-cleanup [old].sqlite";
      writeFileSync(join(state, backup), "backup sentinel");
      expect(() => {
        check(state);
      }).toThrow(`Unexpected entry ${JSON.stringify(backup)}`);
      expect(() => {
        check(state);
      }).toThrow("Move backups");
      expect(() => {
        check(state);
      }).toThrowError(
        expect.objectContaining({ code: "UNSAFE_STATE_STORAGE" }),
      );
      expect(readFileSync(join(state, backup), "utf8")).toBe("backup sentinel");
      expect(readFileSync(join(state, "state.sqlite"), "utf8")).toBe(
        "database sentinel",
      );
      expect(workerMock.instances).toHaveLength(0);
    },
  );
  it("rejects linked or mistyped targets before creating a DB or fixing another path", () => {
    const state = join(base, "state"),
      target = join(base, "target");
    mkdirSync(state);
    symlinkSync(state, join(base, "link"), "junction");
    expect(() => prepareStateStorage(join(base, "link", "child"))).toThrow(
      "account-only",
    );
    expect(existsSync(join(state, "child"))).toBe(false);
    writeFileSync(target, "original");
    linkSync(target, join(state, "state.sqlite-shm"));
    expect(() => prepareStateStorage(state)).toThrow("account-only");
    expect(readFileSync(target, "utf8")).toBe("original");
    rmSync(join(state, "state.sqlite-shm"));
    mkdirSync(join(state, "state.sqlite-wal"));
    expect(() => prepareStateStorage(state)).toThrow("account-only");
    expect(existsSync(join(state, "state.sqlite"))).toBe(false);
    expect(workerMock.instances).toHaveLength(0);
  });
  it("reuses one persistent Windows ACL worker, keeps paths out of command text, and handles responses and failures", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.stubEnv("PSModulePath", "C:\\bad");
    try {
      const state = join(base, "state [a] 'x'");
      const verified: string[] = [];
      const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
      workerMock.setResponder((msg) => {
        writeWorkerResponse(
          msg.sab,
          1,
          `OK\t0\t${b64("swarm-daemon")},${b64("runtime")}`,
        );
      });
      expect(
        windowsStateAccess(
          state,
          ["state.sqlite", "state.sqlite-wal", "state.sqlite-shm"],
          "verify",
          true,
          (dirs) => {
            verified.push(...dirs);
          },
        ),
      ).toBe(false);
      expect(verified).toEqual(["swarm-daemon", "runtime"]);
      expect(workerMock.instances).toHaveLength(1);
      const worker = workerMock.instances[0]!;
      expect(worker.unref).toHaveBeenCalledTimes(1);
      expect(worker.workerData.cwd).toBe("C:\\Windows");
      expect(
        Object.keys(worker.workerData.env).some(
          (key) => key.toLowerCase() === "psmodulepath",
        ),
      ).toBe(false);
      const decodedFrame = worker.frames[0]!.split("\t");
      expect(decodedFrame).toEqual([
        b64("C:\\Windows"),
        b64(state),
        b64("state.sqlite|state.sqlite-wal|state.sqlite-shm"),
        b64(STATE_STORAGE_DIRECTORIES.join("|")),
        "verify",
        "1",
      ]);
      const encodedArg = worker.workerData.args[4];
      expect(typeof encodedArg).toBe("string");
      const decodedScript = Buffer.from(encodedArg!, "base64").toString(
        "utf16le",
      );
      expect(decodedScript).toContain(
        "(?:state|console-diagnostics)\\.sqlite-(?:wal|shm|journal)$",
      );
      expect(decodedScript).not.toContain("Add-Type");
      expect(decodedScript).not.toContain("kubo-bin");

      // Subsequent call reuses the same worker instance and reports sealed=true.
      workerMock.setResponder((msg) => {
        writeWorkerResponse(msg.sab, 1, "OK\t1\t");
      });
      expect(windowsStateAccess(state, [], "prepare", false)).toBe(true);
      expect(workerMock.instances).toHaveLength(1);

      // Worker exit clears active handle and respawns cleanly on next call.
      worker.emitExit();
      workerMock.setResponder((msg, alive) => {
        Atomics.store(alive, 1, 987654);
        writeWorkerResponse(msg.sab, 1, "OK\t0\t");
      });
      expect(windowsStateAccess(state, [], "owners", false)).toBe(false);
      expect(workerMock.instances).toHaveLength(2);
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
        throw new Error("ESRCH");
      });
      try {
        closeWindowsStateWorker();
        expect(killSpy).toHaveBeenCalledWith(987654);
      } finally {
        killSpy.mockRestore();
      }
      // Late exit on an already-closed worker is a safe no-op.
      workerMock.instances[1]!.emitExit();

      // Retry status respawns once cleanly.
      let retried = false;
      workerMock.setResponder((msg) => {
        if (!retried) {
          retried = true;
          writeWorkerResponse(msg.sab, 3, "");
          return;
        }
        writeWorkerResponse(msg.sab, 1, "OK\t0\t");
      });
      expect(windowsStateAccess(state, [], "verify", true)).toBe(false);
      expect(workerMock.instances).toHaveLength(4);

      // Persistent retry exhaustion fails closed.
      workerMock.setResponder((msg) => {
        writeWorkerResponse(msg.sab, 3, "");
      });
      expect(() => {
        windowsStateAccess(state, [], "verify", true);
      }).toThrow("unavailable");

      // Worker timeout closes the handle and fails closed.
      const waitSpy = vi
        .spyOn(Atomics, "wait")
        .mockReturnValueOnce("timed-out");
      try {
        expect(() => {
          windowsStateAccess(state, [], "verify", true);
        }).toThrow("timed out");
      } finally {
        waitSpy.mockRestore();
      }

      // ACL error frames propagate their decoded message (or fallback) without killing the worker.
      const beforeErrCount = workerMock.instances.length;
      workerMock.setResponder((msg) => {
        writeWorkerResponse(msg.sab, 1, `ERR\t${b64("ACL failed")}`);
      });
      expect(() => {
        windowsStateAccess(state, [], "verify", true);
      }).toThrow("ACL failed");
      expect(workerMock.instances.length).toBe(beforeErrCount + 1);
      workerMock.setResponder((msg) => {
        writeWorkerResponse(msg.sab, 1, "ERR\t");
      });
      expect(() => {
        windowsStateAccess(state, [], "verify", true);
      }).toThrow("Windows state ACL check failed");

      // Unexpected protocol response and transport error (with/without message) both fail closed.
      workerMock.setResponder((msg) => {
        writeWorkerResponse(msg.sab, 1, "GARBAGE");
      });
      expect(() => {
        windowsStateAccess(state, [], "verify", true);
      }).toThrow("Unexpected Windows state ACL worker response");

      workerMock.setResponder((msg) => {
        writeWorkerResponse(msg.sab, 2, "worker crashed");
      });
      expect(() => {
        windowsStateAccess(state, [], "verify", true);
      }).toThrow("worker crashed");

      workerMock.setResponder((msg) => {
        writeWorkerResponse(msg.sab, 2, "");
      });
      expect(() => {
        windowsStateAccess(state, [], "verify", true);
      }).toThrow("Windows state ACL worker failed");

      // Empty verified dirs callback is not invoked when decoded list is empty.
      const emptyVerified: string[] = [];
      workerMock.setResponder((msg) => {
        writeWorkerResponse(msg.sab, 1, "OK\t0\t,");
      });
      expect(
        windowsStateAccess(state, [], "verify", true, (dirs) => {
          emptyVerified.push(...dirs);
        }),
      ).toBe(false);
      expect(emptyVerified).toEqual([]);

      expect(resolveWindowsSystemRoot({ SystemRoot: "D:\\Win" })).toBe(
        "D:\\Win",
      );
      expect(resolveWindowsSystemRoot({ windir: "E:\\Windows" })).toBe(
        "E:\\Windows",
      );
      expect(resolveWindowsSystemRoot({ SystemRoot: "relative\\path" })).toBe(
        "C:\\Windows",
      );
      expect(resolveWindowsSystemRoot({})).toBe("C:\\Windows");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
