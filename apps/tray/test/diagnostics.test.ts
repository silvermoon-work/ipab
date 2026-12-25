import {
  lstat,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  diagnosticLimit,
  isDegradedCode,
  openDiagnostics,
} from "../src/diagnostics.js";

const key = "ab".repeat(16);
function environment(root: string) {
  return { LOCALAPPDATA: root, XDG_STATE_HOME: root, HOME: root };
}
async function withDiagnostics(
  run: (
    root: string,
    logs: Awaited<ReturnType<typeof openDiagnostics>>,
  ) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "ipab-tray-diagnostic-")),
  );
  try {
    const logs = await openDiagnostics(key, environment(root));
    await run(root, logs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("private tray logs", { tags: ["unit"] }, () => {
  it("creates a distinct private directory and retains only two bounded files", async () => {
    await withDiagnostics(async (root, logs) => {
      expect(await logs.reveal()).toBe(logs.directory);
      expect(logs.directory).toContain(join("ipab", "tray", key, "logs"));
      expect(logs.directory.startsWith(root)).toBe(true);
      await logs.write({ event: "startup" });
      const active = join(logs.directory, "tray.log");
      const retained = join(logs.directory, "tray.log.1");
      expect(await readFile(active, "utf8")).toContain('"event":"startup"');
      for (const fill of ["A", "B"]) {
        await writeFile(active, fill.repeat(diagnosticLimit - 1));
        await logs.write({
          event: "action",
          action: "openConsole",
          result: "failed",
          code: "CONSOLE_NOT_INSTALLED",
        });
        expect((await lstat(active)).size).toBeLessThan(diagnosticLimit);
        expect((await lstat(retained)).size).toBe(diagnosticLimit - 1);
      }
      expect((await readFile(retained, "utf8")).slice(0, 2)).toBe("BB");
      expect((await readFile(active, "utf8")).trim()).toMatch(
        /^\{"time":"[^"]+","event":"action","action":"openConsole","result":"failed","code":"CONSOLE_NOT_INSTALLED"\}$/,
      );
      expect((await readdir(logs.directory)).sort()).toEqual([
        "tray.log",
        "tray.log.1",
      ]);
    });
  });

  it("refuses linked log files and a replaced diagnostic directory", async () => {
    await withDiagnostics(async (root, logs) => {
      const other = join(root, "outside");
      await writeFile(other, "untouched", { mode: 0o600 });
      const current = join(logs.directory, "tray.log");
      await link(other, current);
      await expect(logs.write({ event: "startup" })).rejects.toThrow(
        "UNSAFE_TRAY_LOG",
      );
      expect(await readFile(other, "utf8")).toBe("untouched");
      await rename(logs.directory, `${logs.directory}.old`);
      await expect(logs.reveal()).rejects.toThrow();
      await expect(lstat(logs.directory)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await mkdir(logs.directory, { mode: 0o700 });
      await expect(logs.write({ event: "startup" })).rejects.toThrow(
        "UNSAFE_TRAY_LOG_DIRECTORY",
      );
    });
  });

  it("serializes concurrent tray sessions across a rotation boundary", async () => {
    await withDiagnostics(async (root, logs) => {
      const other = await openDiagnostics(key, environment(root));
      await logs.write({ event: "startup" });
      const current = join(logs.directory, "tray.log");
      await writeFile(current, "X".repeat(diagnosticLimit - 1));
      await Promise.all([
        logs.write({ event: "status", host: "online", generation: 1 }),
        other.write({ event: "status", host: "off" }),
      ]);
      expect((await lstat(join(logs.directory, "tray.log.1"))).size).toBe(
        diagnosticLimit - 1,
      );
      const text = await readFile(current, "utf8");
      expect(text).toContain('"host":"online","generation":1');
      expect(text).toContain('"host":"off"');
      expect(text.trim().split("\n")).toHaveLength(2);
    });
  });

  it("rejects arbitrary directory keys and only accepts fixed degradation codes", async () => {
    await expect(openDiagnostics("../outside")).rejects.toThrow(
      "INVALID_TRAY_LOG_LOCATION",
    );
    expect(isDegradedCode("LINUX_NO_GRAPHICS")).toBe("LINUX_NO_GRAPHICS");
    expect(isDegradedCode("private exception")).toBeUndefined();
    await expect(openDiagnostics(key, environment("relative"))).rejects.toThrow(
      "INVALID_TRAY_LOG_LOCATION",
    );
  });
});
