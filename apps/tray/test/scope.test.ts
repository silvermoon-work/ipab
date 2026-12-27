import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as hostClient from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { bindScope, selectStateDir } from "../src/scope.js";

vi.mock("@ipab/host-client", async (importOriginal) => {
  const original = await importOriginal<typeof hostClient>();
  return {
    ...original,
    defaultVerifyWindowsDirectoryAcl: vi.fn().mockResolvedValue(undefined),
    deriveL1Endpoint: (dir: string) => ({
      stateDir: dir,
      canonicalDir: dir,
      stateHash: "fixture",
      endpoint: "fixture",
    }),
  };
});

describe("workbench filesystem binding", { tags: ["mock"] }, () => {
  it("opens only existing scoped diagnostics and invalidates a replaced directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-tray-"));
    try {
      const state = join(root, "workbench");
      await expect(bindScope(state)).rejects.toMatchObject({ code: "ENOENT" });
      await mkdir(state, { mode: 0o700 });
      const scope = await bindScope(state);
      await expect(scope.diagnostic("state")).resolves.toBeTruthy();
      await expect(scope.diagnostic("logs")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await writeFile(join(state, "logs"), "");
      await expect(scope.diagnostic("logs")).rejects.toThrow(
        "UNSAFE_LOG_DIRECTORY",
      );
      await rm(join(state, "logs"));
      await mkdir(join(state, "logs"));
      await expect(scope.diagnostic("logs")).resolves.toMatch(/[/\\]logs$/u);
      await rename(state, join(root, "before"));
      await mkdir(state, { mode: 0o700 });
      await expect(scope.check(false)).rejects.toThrow("SCOPE_CHANGED");
      await expect(scope.diagnostic("state")).rejects.toThrow("SCOPE_CHANGED");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("validates CLI and environment stateDir arguments", () => {
    const abs = tmpdir();
    expect(selectStateDir(["--state-dir", abs], {})).toBeTruthy();
    expect(selectStateDir([], { IPAB_STATE_DIR: abs })).toBeTruthy();
    expect(() => selectStateDir(["--bad"], {})).toThrow("INVALID_ARGUMENTS");
    expect(() => selectStateDir(["--state-dir", "relative"], {})).toThrow(
      "INVALID_STATE_PATH",
    );
    expect(() => selectStateDir(["--state-dir", `${abs}\n`], {})).toThrow(
      "INVALID_STATE_PATH",
    );
  });
});
