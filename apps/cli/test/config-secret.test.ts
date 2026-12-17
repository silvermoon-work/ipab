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
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import {
  prepareStateStorage,
  STATE_STORAGE_DIRECTORIES,
  verifyStateStorage,
} from "../src/state-storage.js";
import {
  resolveWindowsSystemRoot,
  windowsStateAccess,
} from "../src/state-storage-windows.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
describe("state storage preflight", { tags: ["mock"] }, () => {
  let base: string;
  beforeEach(() => {
    vi.mocked(execFileSync).mockReturnValue("");
    const root = resolve(".test-work");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    base = mkdtempSync(join(root, "privacy-"));
  });
  afterEach(() => {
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
      expect(execFileSync).not.toHaveBeenCalled();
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
    expect(execFileSync).not.toHaveBeenCalled();
  });
  it("batches Windows ACL inspection and keeps paths out of command text", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    try {
      const state = join(base, "state [a] 'x'");
      windowsStateAccess(
        state,
        ["state.sqlite", "state.sqlite-wal", "state.sqlite-shm"],
        "verify",
        true,
      );
      expect(execFileSync).toHaveBeenCalledTimes(1);
      expect(vi.mocked(execFileSync).mock.calls[0]?.[2]).toMatchObject({
        env: {
          IPAB_SYSTEM_ROOT: "C:\\Windows",
          IPAB_STATE_ROOT: state,
          IPAB_STATE_ENTRIES: "state.sqlite|state.sqlite-wal|state.sqlite-shm",
          IPAB_STATE_DIRS: STATE_STORAGE_DIRECTORIES.join("|"),
          IPAB_STATE_ACTION: "verify",
        },
      });
      const encodedArg = vi.mocked(execFileSync).mock.calls[0]?.[1]?.[4];
      expect(typeof encodedArg).toBe("string");
      const decodedScript = Buffer.from(encodedArg!, "base64").toString(
        "utf16le",
      );
      expect(decodedScript).toContain(
        "(?:state|console-diagnostics)\\.sqlite-(?:wal|shm|journal)$",
      );
      expect(decodedScript).not.toContain("Add-Type");
      expect(decodedScript).not.toContain("kubo-bin");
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
      vi.mocked(execFileSync).mockImplementation(() => {
        throw new Error("ACL failed");
      });
      expect(() => {
        windowsStateAccess(state, [], "verify", true);
      }).toThrow("ACL failed");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
