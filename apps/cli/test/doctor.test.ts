import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, rm, writeFile, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { doctorDevice, doctorText } from "../src/doctor.js";
import { processIO, runCli } from "../src/cli.js";
import type * as Identities from "../src/identity.js";
import type * as StateStorage from "../src/state-storage.js";
import type * as Protection from "@ipab/bundle/pointer/protected-files";
import type * as BundledSkills from "../src/bundled-skills.js";

vi.mock("../src/bundled-skills.js", () => ({
  inspectBundledSkills: ports.inspectSkill,
  installBundledSkills: ports.installSkill,
}));

const ports = vi.hoisted(() => ({
  identity: vi.fn(),
  verify: vi.fn(),
  prepare: vi.fn(),
  inspectSkill: vi.fn<typeof BundledSkills.inspectBundledSkills>(),
  installSkill: vi.fn<typeof BundledSkills.installBundledSkills>(),
}));
vi.mock("../src/identity.js", async (original) => ({
  ...(await original<typeof Identities>()),
  accountIdentity: ports.identity,
}));
vi.mock("../src/state-storage.js", async (original) => ({
  ...(await original<typeof StateStorage>()),
  verifyStateStorage: ports.verify,
  prepareStateStorage: ports.prepare,
}));
vi.mock("@ipab/bundle/pointer/protected-files", async (original) => ({
  ...(await original<typeof Protection>()),
  requireAccountOnlyMany: () => Promise.resolve(),
}));

describe("doctor command", { tags: ["mock"] }, () => {
  let root: string, state: string, home: string;
  const confirm =
    vi.fn<(text: string, signal?: AbortSignal) => Promise<boolean>>();
  const diagnostic = vi.fn();

  beforeEach(async () => {
    vi.resetAllMocks();
    ports.inspectSkill.mockResolvedValue({
      status: "not-checked",
      repairable: false,
      message: "No fixture Agents.",
      guidance: "",
    });
    root = resolve(".test-work", `doctor-${randomUUID()}`);
    state = join(root, "state");
    home = join(root, "home");
    await mkdir(home, { recursive: true });
    ports.identity.mockImplementation(async (_env, initialize: boolean) => {
      if (initialize) {
        await mkdir(join(home, ".ipab", "identity"), { recursive: true });
        await writeFile(join(home, ".ipab", "identity", "key.json"), "fixture");
      }
      return { publicKey: "A".repeat(43), privateKey: "NEVER-OUTPUT" };
    });
    ports.prepare.mockImplementation((path: string) => {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "state.sqlite"), "");
      return join(path, "state.sqlite");
    });
    confirm.mockResolvedValue(true);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const options = () => ({
    tty: false,
    confirm,
    diagnostic,
    fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error("offline")),
  });

  async function healthy() {
    ports.prepare(state);
    await mkdir(join(home, ".ipab", "identity"), { recursive: true });
  }

  it("checks bundled Skills without installation and repairs only after consent", async () => {
    await healthy();
    const missing = {
      status: "missing" as const,
      repairable: true,
      message: "IPAB Skill CID -> Agent path; skills@1.9.1",
      guidance: "Run ipab doctor --fix.",
    };
    ports.inspectSkill.mockResolvedValue(missing);
    await doctorDevice(state, { HOME: home }, options());
    expect(ports.installSkill).not.toHaveBeenCalled();
    const denied = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true },
    );
    expect(denied.repairs).toContainEqual(
      expect.objectContaining({ id: "ipab-skill", status: "skipped" }),
    );
    ports.installSkill.mockImplementation(() => {
      ports.inspectSkill.mockResolvedValue({
        ...missing,
        status: "ok",
        repairable: false,
      });
      return Promise.resolve();
    });
    const result = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(result.repairs).toContainEqual(
      expect.objectContaining({ id: "ipab-skill", status: "completed" }),
    );
    expect(ports.installSkill).toHaveBeenCalledTimes(1);
    expect(diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("IPAB Skill CID -> Agent path"),
    );
  });

  it("surfaces Skill inspection and installer failures without claiming readiness", async () => {
    await healthy();
    ports.inspectSkill.mockRejectedValue(new Error("unsafe Agent symlink"));
    const invalid = await doctorDevice(state, { HOME: home }, options());
    expect(invalid.checks).toContainEqual(
      expect.objectContaining({
        id: "ipab-skill",
        status: "invalid",
      }),
    );
    expect(
      invalid.checks.find((item) => item.id === "ipab-skill")?.message,
    ).toContain("unsafe Agent symlink");
    expect(invalid.ready).toBe(false);
    ports.inspectSkill.mockResolvedValue({
      status: "missing",
      repairable: true,
      message: "Bundled IPAB Skill",
      guidance: "",
    });
    ports.installSkill.mockRejectedValue(new Error("installer failed"));
    const failed = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(failed.repairs).toContainEqual(
      expect.objectContaining({ id: "ipab-skill", status: "failed" }),
    );
    expect(failed.ready).toBe(false);
    expect(diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("installer failed"),
    );
  });

  it("renders readiness, actionable guidance and actual repair outcomes", async () => {
    const missing = await doctorDevice(state, { HOME: home }, options());
    expect(doctorText(missing)).toContain("Run ipab doctor --fix.");
    expect(doctorText(missing)).toContain("Not ready");
    let skillInstalled = false;
    ports.inspectSkill.mockImplementation(() =>
      Promise.resolve(
        skillInstalled
          ? {
              status: "ok" as const,
              repairable: false,
              message:
                "Bundled IPAB Skill bafybeitestcid, installer skills@1.9.1: copilot (/tmp/skills/ipab).",
              guidance: "",
            }
          : {
              status: "missing" as const,
              repairable: true,
              message:
                "Bundled IPAB Skill bafybeitestcid, installer skills@1.9.1: copilot (/tmp/skills/ipab).",
              guidance: "Run ipab doctor --fix.",
            },
      ),
    );
    ports.installSkill.mockImplementation(() => {
      skillInstalled = true;
      return Promise.resolve();
    });
    const repaired = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(diagnostic).toHaveBeenCalledWith(
      "Planned repair: Install/update bundled IPAB Skill: bafybeitestcid, installer skills@1.9.1: copilot (/tmp/skills/ipab).",
    );
    expect(
      diagnostic.mock.calls.some(([text]) =>
        String(text).includes("Bundled IPAB Skill: Bundled IPAB Skill"),
      ),
    ).toBe(false);
    expect(
      diagnostic.mock.calls.some(([text]) => String(text).endsWith("..")),
    ).toBe(false);
    expect(doctorText(repaired)).toContain("COMPLETED");
    expect(doctorText(repaired)).toContain(
      "Local operations are ready. Optional Swarm and System Console readiness is shown above.",
    );
  });

  it.each(["schema", "config", "budget"] as const)(
    "preserves an unreadable %s snapshot and reports why diagnosis is blocked",
    async (scenario) => {
      await healthy();
      ports.prepare.mockClear();
      const file = join(state, "state.sqlite");
      await rm(file);
      const db = new DatabaseSync(file);
      try {
        db.exec("CREATE TABLE config(key,value)");
        if (scenario !== "schema") db.exec("CREATE TABLE swarms(cid,alias)");
        if (scenario === "config")
          db.prepare("INSERT INTO config VALUES(?,?)").run("swarm.default", 1);
      } finally {
        db.close();
      }
      if (scenario === "budget") {
        const handle = await open(file, "r+");
        try {
          await handle.truncate(256 * 1024 * 1024 + 1);
        } finally {
          await handle.close();
        }
      }
      const report = await doctorDevice(state, { HOME: home }, options());
      const check = report.checks.find((item) => item.id === "state");
      expect(check?.status).toBe(scenario === "budget" ? "blocked" : "invalid");
      if (scenario === "budget") expect(check?.message).toContain("256 MiB");
      expect(report.repairs).toEqual([]);
      expect(ports.prepare).not.toHaveBeenCalled();
    },
  );

  it("safely ignores retired pointers.* configuration entries in existing state.sqlite", async () => {
    await healthy();
    const file = join(state, "state.sqlite");
    await rm(file);
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TABLE config(key,value); CREATE TABLE swarms(cid,alias)");
      db.prepare("INSERT INTO config VALUES(?,?)").run(
        "pointers.service",
        JSON.stringify("https://legacy.example"),
      );
      db.prepare("INSERT INTO config VALUES(?,?)").run(
        "pointers.apiKey",
        JSON.stringify("A".repeat(43)),
      );
    } finally {
      db.close();
    }
    const report = await doctorDevice(state, { HOME: home }, options());
    expect(report.ready).toBe(true);
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
  });

  it("rejects cancellation with a non-Error reason while awaiting authorization", async () => {
    const controller = new AbortController();
    confirm.mockImplementation(() => {
      controller.abort("cancel");
      return new Promise<boolean>(() => {});
    });
    await expect(
      doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix: true, tty: true, signal: controller.signal },
      ),
    ).rejects.toThrow("Doctor cancelled");
  });

  it("inspects all missing resources without creating state, locks, cache or HOME credentials and reports zero Kubo checks", async () => {
    const before = await readdir(root);
    const report = await doctorDevice(state, { HOME: home }, options());
    expect(report.ready).toBe(false);
    expect(report.checks.map((item) => item.id)).toEqual([
      "state",
      "identity",
      "swarm-registry",
      "ipab-skill",
      "system-console",
    ]);
    expect(
      report.checks.some((item) => item.id.toLowerCase().includes("kubo")),
    ).toBe(false);
    expect(report.checks.slice(0, 2).map((item) => item.status)).toEqual([
      "missing",
      "missing",
    ]);
    expect(await readdir(root)).toEqual(before);
    expect(await readdir(home)).toEqual([]);
    expect(ports.prepare).not.toHaveBeenCalled();
    expect(ports.identity).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("reports optional sharing absence without failing local readiness", async () => {
    ports.prepare(state);
    const report = await doctorDevice(state, { HOME: home }, options());
    expect(report.ready).toBe(true);
    expect(report.checks.find((item) => item.id === "identity")?.required).toBe(
      false,
    );
  });

  it("prompts only after inspection, and decline/non-TTY refuses actual repairs", async () => {
    for (const tty of [false, true]) {
      confirm.mockImplementation(() => Promise.resolve(false));
      const report = await doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix: true, tty },
      );
      expect(report.ready).toBe(false);
      expect(report.repairs.every((item) => item.status === "skipped")).toBe(
        true,
      );
      expect(ports.prepare).not.toHaveBeenCalled();
    }
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("never repairs damaged credentials or exposes key material", async () => {
    await healthy();
    ports.identity.mockRejectedValue(new Error("NEVER-OUTPUT"));
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(false);
    expect(report.checks.find((item) => item.id === "identity")?.status).toBe(
      "invalid",
    );
    expect(report.repairs).toEqual([]);
    expect(JSON.stringify(report)).not.toContain("NEVER-OUTPUT");
  });

  it("cancels a pending repair prompt promptly without invoking repairs", async () => {
    const controller = new AbortController();
    const cancelled = new Error("cancelled");
    confirm.mockImplementation(() => {
      controller.abort(cancelled);
      return new Promise<boolean>(() => {});
    });
    await expect(
      doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix: true, tty: true, signal: controller.signal },
      ),
    ).rejects.toBe(cancelled);
  });

  it.each([
    { argv: ["setup"] },
    { argv: ["doctor", "--yes"] },
    { argv: ["doctor", "--scope", "base"] },
    { argv: ["doctor", "--kubo-archive", "fixture.zip"] },
  ])(
    "rejects removed or invalid invocation $argv with exit 2 and no inspection",
    async ({ argv }) => {
      const err = vi.fn();
      expect(
        await runCli(
          argv,
          { tty: false, out: () => {}, err, confirm },
          { HOME: home },
        ),
      ).toBe(2);
    },
  );

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "cancels on %s and removes signal listeners",
    async (signal, code) => {
      const count = process.listenerCount(signal);
      ports.inspectSkill.mockImplementation(() => {
        process.emit(signal);
        return Promise.reject(new Error("interrupted"));
      });
      const out = vi.fn();
      expect(
        await runCli(
          ["--state-dir", state, "doctor", "--fix", "--yes"],
          { tty: false, out, err: () => {}, confirm },
          { HOME: home },
        ),
      ).toBe(code);
      expect(out).not.toHaveBeenCalled();
      expect(process.listenerCount(signal)).toBe(count);
    },
  );

  it("writes one stable JSON report with zero Kubo checks and only diagnostics to stderr", async () => {
    await healthy();
    const out = vi.fn(),
      err = vi.fn();
    expect(
      await runCli(
        ["--json", "--state-dir", state, "doctor"],
        { tty: false, out, err, confirm },
        { HOME: home },
      ),
    ).toBe(0);
    expect(out).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(String(out.mock.calls[0]?.[0])) as {
      ready: boolean;
      checks: { id: string; message: string }[];
      repairs: unknown[];
    };
    expect(parsed).toMatchObject({
      ready: true,
      checks: expect.any(Array) as unknown,
      repairs: [],
    });
    expect(parsed.checks.map((c) => c.id)).toEqual([
      "state",
      "identity",
      "swarm-registry",
      "ipab-skill",
      "system-console",
    ]);
    expect(
      parsed.checks.every(
        (c) =>
          !c.id.toLowerCase().includes("kubo") &&
          !c.message.toLowerCase().includes("kubo"),
      ),
    ).toBe(true);
  });

  it.each([
    [true, 80],
    [true, 12],
    [true, 0],
    [false, 80],
  ] as const)("renders stderr progress on TTY=%s width=%s", (tty, columns) => {
    const original = process,
      write = vi.fn();
    vi.stubGlobal(
      "process",
      new Proxy(original, {
        get(target, property, receiver) {
          if (property === "stderr") return { isTTY: tty, columns, write };
          return Reflect.get(target, property, receiver) as unknown;
        },
      }),
    );
    try {
      processIO.err("Syncing: 1.0/2.0 MiB (50.0%); ETA ~1s", true);
      processIO.err("Verifying checksum...");
      const output = write.mock.calls.map((call) => String(call[0]));
      expect(output[0]?.startsWith("\r\x1b[2K")).toBe(tty);
      expect(output[1]?.startsWith("\n")).toBe(tty);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("blocks state snapshot when a non-empty rollback journal is present and rejects missing schema tables", async () => {
    await healthy();
    const stateFile = join(state, "state.sqlite");
    await writeFile(`${stateFile}-journal`, "active-rollback-journal");
    const blocked = await doctorDevice(state, { HOME: home }, options());
    expect(blocked.checks.find((c) => c.id === "state")?.status).toBe(
      "blocked",
    );
    expect(blocked.checks.find((c) => c.id === "swarm-registry")?.status).toBe(
      "not-checked",
    );

    await rm(`${stateFile}-journal`, { force: true });
    const db = new DatabaseSync(stateFile);
    try {
      db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    } finally {
      db.close();
    }
    const invalidSchema = await doctorDevice(state, { HOME: home }, options());
    expect(invalidSchema.checks.find((c) => c.id === "state")?.status).toBe(
      "invalid",
    );
  });

  it("flags invalid swarm registry entries and missing HOME directory", async () => {
    await healthy();
    const stateFile = join(state, "state.sqlite");
    const writeStateDb = (sql: string) => {
      const db = new DatabaseSync(stateFile);
      try {
        db.exec("DROP TABLE IF EXISTS config; DROP TABLE IF EXISTS swarms;");
        db.exec(
          "CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        );
        db.exec("CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT);");
        db.exec(sql);
      } finally {
        db.close();
      }
    };

    const url1 = "https://hub.example/v1/0123456789abcdef/0123456789abcdef";
    const url2 = "https://hub.example/v1/0123456789abcdef/fedcba9876543210";

    // Reserved local alias
    writeStateDb(
      `INSERT INTO swarms (cid, alias) VALUES ('${url1}', 'local');`,
    );
    let report = await doctorDevice(state, { HOME: home }, options());
    expect(report.checks.find((c) => c.id === "swarm-registry")?.status).toBe(
      "invalid",
    );

    // Duplicate alias across two swarms
    writeStateDb(
      `INSERT INTO swarms (cid, alias) VALUES ('${url1}', 'team'), ('${url2}', 'team');`,
    );
    report = await doctorDevice(state, { HOME: home }, options());
    expect(report.checks.find((c) => c.id === "swarm-registry")?.status).toBe(
      "invalid",
    );

    // Unregistered swarm.default
    writeStateDb(
      `INSERT INTO config (key, value) VALUES ('swarm.default', '"${url1}"');`,
    );
    report = await doctorDevice(state, { HOME: home }, options());
    expect(report.checks.find((c) => c.id === "swarm-registry")?.status).toBe(
      "invalid",
    );

    // Missing HOME directory
    const missingHome = join(root, "does-not-exist-home");
    report = await doctorDevice(state, { HOME: missingHome }, options());
    expect(report.checks.find((c) => c.id === "identity")?.status).toBe(
      "invalid",
    );

    // Valid registered swarm in state.sqlite (exercises totalSwarms > 0 branches L363-369)
    writeStateDb(
      `INSERT INTO swarms (cid, alias) VALUES ('${url1}', 'team-ok');`,
    );
    report = await doctorDevice(state, { HOME: home }, options());
    expect(report.checks.find((c) => c.id === "swarm-registry")?.status).toBe(
      "ok",
    );

    // Repair skipped when resource becomes ok during confirm (L474), and fails when resource becomes non-repairable (L478)
    const freshState = join(root, "fresh-state-race");
    confirm.mockImplementationOnce(() => {
      ports.prepare(freshState);
      return Promise.resolve(true);
    });
    const raceOk = await doctorDevice(
      freshState,
      { HOME: home },
      { ...options(), fix: true, tty: true },
    );
    expect(
      raceOk.repairs.some((r) => r.id === "state" && r.status === "skipped"),
    ).toBe(true);

    const blockedState = join(root, "blocked-state-race");
    confirm.mockImplementationOnce(async () => {
      await writeFile(blockedState, "now-a-file-not-dir");
      return true;
    });
    const raceFail = await doctorDevice(
      blockedState,
      { HOME: home },
      { ...options(), fix: true, tty: true },
    );
    expect(
      raceFail.repairs.some((r) => r.id === "state" && r.status === "failed"),
    ).toBe(true);
  });

  it("reports system-console warning with install hint when unconfigured, ok when block is present, and warning when block is missing", async () => {
    const storeConfigPath = join(root, "store-config.json");
    const blocksDir = join(root, "store-data", "blocks");
    await mkdir(blocksDir, { recursive: true });
    await writeFile(
      storeConfigPath,
      JSON.stringify({ backend: "local", dataDir: join(root, "store-data") }),
    );
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: home,
      TASK_CONTENT_CONFIG: storeConfigPath,
    };
    ports.prepare(state);

    // 1. Unconfigured console.cid -> non-blocking warning with install hint, ready remains true
    const unconfigured = await doctorDevice(state, baseEnv, options());
    expect(unconfigured.ready).toBe(true);
    const unconfiguredCheck = unconfigured.checks.find(
      (c) => c.id === "system-console",
    );
    expect(unconfiguredCheck).toMatchObject({
      id: "system-console",
      capability: "base",
      required: false,
      status: "warning",
      repairable: false,
    });
    expect(unconfiguredCheck?.guidance).toContain("ipab-apps/releases");
    expect(unconfiguredCheck?.guidance).toContain("console.cid");

    // 2. Configured console.cid with missing root block -> non-blocking warning with re-import hint
    const consoleCid =
      "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
    const missingBlock = await doctorDevice(
      state,
      { ...baseEnv, IPAB_CONSOLE_CID: consoleCid },
      options(),
    );
    expect(missingBlock.ready).toBe(true);
    const missingCheck = missingBlock.checks.find(
      (c) => c.id === "system-console",
    );
    expect(missingCheck).toMatchObject({
      id: "system-console",
      capability: "base",
      required: false,
      status: "warning",
      repairable: false,
    });
    expect(missingCheck?.message).toContain(consoleCid);
    expect(missingCheck?.guidance).toContain("app.console.car");

    // 3. Configured console.cid with root block present in local store -> ok
    await writeFile(join(blocksDir, consoleCid), new Uint8Array([1, 2, 3]));
    const presentBlock = await doctorDevice(
      state,
      { ...baseEnv, IPAB_CONSOLE_CID: consoleCid },
      options(),
    );
    expect(presentBlock.ready).toBe(true);
    expect(
      presentBlock.checks.find((c) => c.id === "system-console"),
    ).toMatchObject({
      id: "system-console",
      capability: "base",
      required: false,
      status: "ok",
    });
  });
});
