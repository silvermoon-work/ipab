import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  lstat,
  writeFile,
} from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { State } from "../src/state.js";
import { doctorDevice } from "../src/doctor.js";

vi.mock("../src/bundled-skills.js", () => ({
  inspectBundledSkills: () =>
    Promise.resolve({
      status: "not-checked",
      repairable: false,
      message: "No fixture Agents.",
      guidance: "",
    }),
  installBundledSkills: vi.fn(),
}));

describe("snapshot doctor state inspection", { tags: ["release-e2e"] }, () => {
  let root: string,
    stateDir: string,
    env: NodeJS.ProcessEnv,
    state: State | undefined;
  const confirm = vi.fn();
  const options = () => ({ tty: false, confirm });
  beforeEach(async () => {
    confirm.mockReset();
    root = resolve(".test-work", `doctor-storage-${randomUUID()}`);
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    stateDir = join(root, "state");
    env = { HOME: home, USERPROFILE: home };
    state = new State(stateDir, [], env);
  });
  afterEach(async () => {
    state?.close();
    state = undefined;
    await rm(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });
  async function snapshot() {
    const files: Record<string, unknown> = {};
    const visit = async (directory: string) => {
      for (const name of await readdir(directory)) {
        const file = join(directory, name),
          info = await lstat(file);
        files[file] = {
          mtime: info.mtimeMs,
          mode: info.mode,
          size: info.size,
          hash: info.isFile()
            ? createHash("sha256")
                .update(await readFile(file))
                .digest("hex")
            : "",
        };
        if (info.isDirectory()) await visit(file);
      }
    };
    await visit(root);
    return files;
  }
  it("validates configuration/registry with no DB, HOME, cache or lock changes", async () => {
    state!.setConfig("history.limit", 123);
    state!.close();
    state = undefined;
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.ready).toBe(true);
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("missing");
    expect(await snapshot()).toEqual(before);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("reads committed WAL configuration without changing the source database or sidecars", async () => {
    state!.setConfig(
      "swarm.default",
      "https://example.com/v1/0123456789abcdef/0123456789abcdef",
    );
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("invalid");
    expect(report.ready).toBe(false);
    expect(await snapshot()).toEqual(before);
  });
  it("does not treat an unchanged WAL as an active writer or block safe inspection", async () => {
    state!.setConfig("history.limit", 456);
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(report.ready).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("reads leftover committed WAL without an open connection or creating source SHM", async () => {
    state!.setConfig("history.limit", 789);
    const file = join(stateDir, "state.sqlite");
    const main = await readFile(file);
    const wal = await readFile(`${file}-wal`);
    state!.close();
    state = undefined;
    await writeFile(file, main);
    await writeFile(`${file}-wal`, wal, { mode: 0o600 });
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(report.ready).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");
  });
  it("does not read a stale immutable snapshot or modify a pending rollback journal", async () => {
    state!.close();
    state = undefined;
    await writeFile(
      join(stateDir, "state.sqlite-journal"),
      "pending rollback journal",
      { mode: 0o600 },
    );
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.ready).toBe(false);
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "blocked",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("not-checked");
    expect(await snapshot()).toEqual(before);
  });
  it("reports malformed saved configuration and registry independently without exposing their values", async () => {
    state!.db
      .prepare("INSERT INTO config VALUES (?,?)")
      .run("doctor.scope", JSON.stringify("SECRET"));
    state!.db
      .prepare("INSERT INTO swarms VALUES (?,?)")
      .run("bad-secret-url", "bad alias");
    state!.close();
    state = undefined;
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "invalid",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("invalid");
    expect(JSON.stringify(report)).not.toMatch(/SECRET|bad-secret-url/);
    expect(
      report.checks.find((item) => item.id === "state")?.message,
    ).toContain("Malformed user configuration");
    expect(await snapshot()).toEqual(before);
  });
  it("identifies unexpected state entries without modifying files or attempting repairs", async () => {
    state!.close();
    state = undefined;
    await writeFile(join(stateDir, "silvermoon-injected.json"), "{}", {
      mode: 0o600,
    });
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, {
      ...options(),
      fix: true,
      yes: true,
    });
    expect(report.ready).toBe(false);
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        id: "state",
        status: "invalid",
        message: expect.stringContaining(
          'Unexpected entry "silvermoon-injected.json"',
        ) as unknown,
        repairable: false,
      }),
    );
    expect(report.repairs).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("detects an unregistered default without removing registrations or changing configuration", async () => {
    state!.setConfig(
      "swarm.default",
      "https://example.com/v1/0123456789abcdef/abcdef0123456789",
    );
    state!.close();
    state = undefined;
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("invalid");
    expect(await snapshot()).toEqual(before);
  });
});
