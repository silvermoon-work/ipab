import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, rm, writeFile, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import * as rawCodec from "multiformats/codecs/raw";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { valueCid } from "../src/local-head.js";
import { IpfsStore } from "@ipab/ipfs-store";
import { doctorDevice, doctorText } from "../src/doctor.js";
import { State } from "../src/state.js";
import { LOCAL_SWARM_HOLD_OWNER } from "../src/swarm.js";
import { processIO, runCli } from "../src/cli.js";
import type * as Identities from "../src/identity.js";
import type * as StateStorage from "../src/state-storage.js";
import type * as Protection from "@ipab/hub-protocol/node/protected-files";
import type * as BundledSkills from "../src/bundled-skills.js";

vi.mock("../src/bundled-skills.js", () => ({
  inspectBundledSkills: ports.inspectSkill,
  installBundledSkills: ports.installSkill,
}));

const ports = vi.hoisted(() => ({
  identity: vi.fn(),
  verify: vi.fn(),
  prepare: vi.fn(),
  diagnose: vi.fn<typeof StateStorage.diagnoseStateStorageForDoctor>(),
  tighten: vi.fn<typeof StateStorage.tightenStateStoragePermissions>(),
  inspectSkill: vi.fn<typeof BundledSkills.inspectBundledSkills>(),
  installSkill: vi.fn<typeof BundledSkills.installBundledSkills>(),
}));
vi.mock("../src/identity.js", async (original) => ({
  ...(await original<typeof Identities>()),
  accountIdentity: ports.identity,
}));
vi.mock("../src/state-storage.js", async (original) => {
  const actual = await original<typeof StateStorage>();
  return {
    ...actual,
    verifyStateStorage: ports.verify,
    verifyStateStorageForDoctor: (
      directory: string,
      env?: NodeJS.ProcessEnv,
    ) => {
      ports.verify(directory, env);
      return "marked" as const;
    },
    diagnoseStateStorageForDoctor: (
      directory: string,
      env?: NodeJS.ProcessEnv,
    ) =>
      ports.diagnose.getMockImplementation()
        ? ports.diagnose(directory, env)
        : actual.diagnoseStateStorageForDoctor(directory, env),
    tightenStateStoragePermissions: (
      directory: string,
      plan: readonly StateStorage.PosixPermissionTightenItem[],
      env?: NodeJS.ProcessEnv,
    ) =>
      ports.tighten.getMockImplementation()
        ? ports.tighten(directory, plan, env)
        : actual.tightenStateStoragePermissions(directory, plan, env),
    prepareStateStorage: ports.prepare,
    openStateStorage: ports.prepare,
  };
});
vi.mock("@ipab/hub-protocol/node/protected-files", async (original) => ({
  ...(await original<typeof Protection>()),
  requireAccountOnlyMany: () => Promise.resolve(),
}));

describe("doctor command", { tags: ["mock"], timeout: 30_000 }, () => {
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
      const dbPath = join(path, "state.sqlite");
      if (!existsSync(dbPath)) writeFileSync(dbPath, "");
      return dbPath;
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
      "daemon",
      "sessions",
      "console-diagnostics",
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
        ["--state-dir", state, "doctor", "--json"],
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
      "daemon",
      "sessions",
      "console-diagnostics",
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
        db.exec(`
          BEGIN IMMEDIATE;
          DROP TABLE IF EXISTS config;
          DROP TABLE IF EXISTS swarms;
          CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT);
          ${sql}
          COMMIT;
        `);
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
  }, 15_000);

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

    // 3. Configured console.cid with valid block closure in local store -> ok
    await writeFile(join(blocksDir, consoleCid), dagPb.encode({ Links: [] }));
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

  async function encodeRawBlock(text: string): Promise<{
    cid: CID;
    bytes: Uint8Array;
  }> {
    const bytes = new TextEncoder().encode(text);
    const hash = await sha256.digest(bytes);
    return { cid: CID.createV1(rawCodec.code, hash), bytes };
  }

  async function encodeDagPbBlock(
    links: { Name: string; Tsize: number; Hash: CID }[],
  ): Promise<{ cid: CID; bytes: Uint8Array }> {
    const sorted = [...links].sort((a, b) =>
      Buffer.compare(Buffer.from(a.Name), Buffer.from(b.Name)),
    );
    const bytes = dagPb.encode({
      Data: new Uint8Array([0x08, 0x01]),
      Links: sorted,
    });
    const hash = await sha256.digest(bytes);
    return { cid: CID.createV1(dagPb.code, hash), bytes };
  }

  async function encodeDagCborBlock(
    value: unknown,
  ): Promise<{ cid: CID; bytes: Uint8Array }> {
    const bytes = dagCbor.encode(value);
    const hash = await sha256.digest(bytes);
    return { cid: CID.createV1(dagCbor.code, hash), bytes };
  }

  async function setupLocalSwarmFixture() {
    const storeDataDir = join(root, "local-swarm-store");
    const blocksDir = join(storeDataDir, "blocks");
    await mkdir(blocksDir, { recursive: true });
    const storeConfigPath = join(root, "local-swarm-store-config.json");
    await writeFile(
      storeConfigPath,
      JSON.stringify({ backend: "local", dataDir: storeDataDir }),
    );
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: home,
      TASK_CONTENT_CONFIG: storeConfigPath,
    };
    ports.prepare(state);
    return { storeDataDir, blocksDir, storeConfigPath, baseEnv };
  }

  async function setLocalSwarmHead(
    baseEnv: NodeJS.ProcessEnv,
    headCid: string,
  ): Promise<void> {
    const valCid = await valueCid({ root: headCid });
    const now = new Date().toISOString();
    const st = new State(state, baseEnv);
    try {
      const existing = st.localSwarmHead();
      if (existing) {
        st.compareAndSwapLocalSwarmHead(existing.valueCid, {
          headCid,
          valueCid: valCid,
          updatedAt: now,
        });
      } else {
        st.initLocalSwarmHead({
          headCid,
          valueCid: valCid,
          createdAt: now,
          updatedAt: now,
        });
      }
    } finally {
      st.close();
    }
  }

  it("reports non-repairable local-swarm invalid status when root block, root dag-pb, or root metadata is broken", async () => {
    const { blocksDir, baseEnv } = await setupLocalSwarmFixture();
    const meta = await encodeRawBlock("title: Local\n");
    const rootNode = await encodeDagPbBlock([
      { Name: ".bundle.yaml", Tsize: meta.bytes.length, Hash: meta.cid },
    ]);
    await writeFile(join(blocksDir, meta.cid.toString()), meta.bytes);
    await writeFile(join(blocksDir, rootNode.cid.toString()), rootNode.bytes);
    await setLocalSwarmHead(baseEnv, rootNode.cid.toString());

    // 1. Missing root block
    await rm(join(blocksDir, rootNode.cid.toString()));
    const missingRoot = await doctorDevice(state, baseEnv, options());
    expect(
      missingRoot.checks.find((c) => c.id === "local-swarm"),
    ).toMatchObject({
      status: "invalid",
      repairable: false,
    });
    expect(missingRoot.ready).toBe(false);

    // 2. Corrupt root dag-pb bytes
    await writeFile(
      join(blocksDir, rootNode.cid.toString()),
      new Uint8Array([0xff, 0xff, 0xff]),
    );
    const corruptRoot = await doctorDevice(state, baseEnv, options());
    expect(
      corruptRoot.checks.find((c) => c.id === "local-swarm"),
    ).toMatchObject({
      status: "invalid",
      repairable: false,
    });

    // 3. Intact root block but missing .bundle.yaml root metadata block
    await writeFile(join(blocksDir, rootNode.cid.toString()), rootNode.bytes);
    await rm(join(blocksDir, meta.cid.toString()));
    const missingMeta = await doctorDevice(state, baseEnv, options());
    expect(
      missingMeta.checks.find((c) => c.id === "local-swarm"),
    ).toMatchObject({
      status: "invalid",
      repairable: false,
    });
  });

  it(
    "inspects and repairs nested UnixFS directories, dag-cbor closures, corrupt blocks, and broken bundles in local-swarm",
    { timeout: 30_000 },
    async () => {
      const { blocksDir, baseEnv } = await setupLocalSwarmFixture();
      const meta = await encodeRawBlock("title: Local\n");
      const leaf = await encodeRawBlock("intact leaf");
      const missingLeaf = await encodeRawBlock("missing leaf");

      const intactCbor = await encodeDagCborBlock({
        list: [leaf.cid],
        nested: { ref: leaf.cid },
        label: "ok",
        empty: null,
      });
      const brokenCbor = await encodeDagCborBlock({ missing: missingLeaf.cid });
      const corruptCbor = await encodeDagCborBlock({ corrupt: true });
      const corruptPb = await encodeDagPbBlock([]);

      const brokenBundle = await encodeDagPbBlock([
        { Name: ".bundle.yaml", Tsize: meta.bytes.length, Hash: meta.cid },
        {
          Name: "entry.txt",
          Tsize: missingLeaf.bytes.length,
          Hash: missingLeaf.cid,
        },
      ]);
      const brokenChunked = await encodeDagPbBlock([
        { Name: "", Tsize: missingLeaf.bytes.length, Hash: missingLeaf.cid },
      ]);
      const nestedDir = await encodeDagPbBlock([
        { Name: "ok-child", Tsize: leaf.bytes.length, Hash: leaf.cid },
        {
          Name: "missing-child",
          Tsize: missingLeaf.bytes.length,
          Hash: missingLeaf.cid,
        },
        {
          Name: "broken-bundle",
          Tsize: brokenBundle.bytes.length,
          Hash: brokenBundle.cid,
        },
        {
          Name: "broken-chunked",
          Tsize: brokenChunked.bytes.length,
          Hash: brokenChunked.cid,
        },
      ]);

      const rootNode = await encodeDagPbBlock([
        { Name: "", Tsize: leaf.bytes.length, Hash: leaf.cid },
        { Name: ".bundle.yaml", Tsize: meta.bytes.length, Hash: meta.cid },
        {
          Name: "intact-cbor",
          Tsize: intactCbor.bytes.length,
          Hash: intactCbor.cid,
        },
        {
          Name: "broken-cbor",
          Tsize: brokenCbor.bytes.length,
          Hash: brokenCbor.cid,
        },
        {
          Name: "corrupt-cbor",
          Tsize: corruptCbor.bytes.length,
          Hash: corruptCbor.cid,
        },
        {
          Name: "corrupt-pb",
          Tsize: corruptPb.bytes.length,
          Hash: corruptPb.cid,
        },
        {
          Name: "nested",
          Tsize: nestedDir.bytes.length,
          Hash: nestedDir.cid,
        },
      ]);

      for (const block of [
        meta,
        leaf,
        intactCbor,
        brokenCbor,
        brokenBundle,
        brokenChunked,
        nestedDir,
        rootNode,
      ]) {
        await writeFile(join(blocksDir, block.cid.toString()), block.bytes);
      }
      await writeFile(
        join(blocksDir, corruptCbor.cid.toString()),
        new Uint8Array([0xff, 0xff]),
      );
      await writeFile(
        join(blocksDir, corruptPb.cid.toString()),
        new Uint8Array([0xff, 0xff, 0xff]),
      );

      await setLocalSwarmHead(baseEnv, rootNode.cid.toString());

      const inspected = await doctorDevice(state, baseEnv, options());
      const check = inspected.checks.find((c) => c.id === "local-swarm");
      expect(check).toMatchObject({ status: "invalid", repairable: true });
      expect(check?.message).toContain("broken-cbor");
      expect(check?.message).toContain("corrupt-cbor");
      expect(check?.message).toContain("corrupt-pb");
      expect(check?.message).toContain("nested/missing-child");
      expect(check?.message).toContain("nested/broken-bundle");
      expect(check?.message).toContain("nested/broken-chunked");
      expect(check?.message).not.toContain("intact-cbor");
      expect(check?.message).not.toContain("nested/ok-child");

      const controller = new AbortController();
      const repaired = await doctorDevice(state, baseEnv, {
        ...options(),
        fix: true,
        yes: true,
        signal: controller.signal,
      });
      expect(repaired.checks.find((c) => c.id === "local-swarm")?.status).toBe(
        "ok",
      );
      expect(repaired.repairs).toContainEqual(
        expect.objectContaining({ id: "local-swarm", status: "completed" }),
      );
    },
  );

  it(
    "inspects and repairs missing local-swarm retention and legacy owner roots without mutating intact DAG",
    { timeout: 30_000 },
    async () => {
      const { storeDataDir, blocksDir, baseEnv } =
        await setupLocalSwarmFixture();
      const meta = await encodeRawBlock("title: Local\n");
      const intact = await encodeRawBlock("intact-legacy");
      const missing = await encodeRawBlock("missing-legacy");
      const rootNode = await encodeDagPbBlock([
        { Name: ".bundle.yaml", Tsize: meta.bytes.length, Hash: meta.cid },
        { Name: "intact", Tsize: intact.bytes.length, Hash: intact.cid },
      ]);
      for (const block of [meta, intact, rootNode]) {
        await writeFile(join(blocksDir, block.cid.toString()), block.bytes);
      }
      await setLocalSwarmHead(baseEnv, rootNode.cid.toString());

      // 1. Missing retention.sqlite -> invalid + repairable (missingHeadProtection)
      const missingRetention = await doctorDevice(state, baseEnv, options());
      const missingCheck = missingRetention.checks.find(
        (c) => c.id === "local-swarm",
      );
      expect(missingCheck).toMatchObject({
        status: "invalid",
        repairable: true,
      });
      expect(missingCheck?.message).toContain("not protected by its scoped");

      // 2. Repair without DAG mutation (with AbortSignal)
      const controller = new AbortController();
      const fixedRetention = await doctorDevice(state, baseEnv, {
        ...options(),
        fix: true,
        yes: true,
        signal: controller.signal,
      });
      expect(
        fixedRetention.checks.find((c) => c.id === "local-swarm")?.status,
      ).toBe("ok");

      // 3. Seed legacy owner with both an intact root and a broken root -> doctor --fix preserves intact and cleans broken
      const retentionFile = join(storeDataDir, "retention", "retention.sqlite");
      const seedLegacy = (rootsJson: string) => {
        const db = new DatabaseSync(retentionFile);
        try {
          db.prepare(
            "INSERT OR REPLACE INTO owners (id, roots) VALUES (?, ?)",
          ).run(LOCAL_SWARM_HOLD_OWNER, rootsJson);
        } finally {
          db.close();
        }
      };
      seedLegacy(
        JSON.stringify([intact.cid.toString(), missing.cid.toString()]),
      );

      const legacyBroken = await doctorDevice(state, baseEnv, options());
      expect(
        legacyBroken.checks.find((c) => c.id === "local-swarm"),
      ).toMatchObject({ status: "invalid", repairable: true });

      const legacyFixed = await doctorDevice(state, baseEnv, {
        ...options(),
        fix: true,
        yes: true,
        signal: controller.signal,
      });
      expect(
        legacyFixed.checks.find((c) => c.id === "local-swarm")?.status,
      ).toBe("ok");

      // 4. Intact legacy owner root alone remains ok
      const store = new IpfsStore({ dataDir: storeDataDir });
      try {
        await store.confirmRetained(LOCAL_SWARM_HOLD_OWNER, [
          intact.cid.toString(),
        ]);
      } finally {
        await store.close();
      }
      const legacyOk = await doctorDevice(state, baseEnv, options());
      expect(legacyOk.checks.find((c) => c.id === "local-swarm")?.status).toBe(
        "ok",
      );

      // 5. Non-array JSON in legacy owner roots is safely treated as empty
      seedLegacy(JSON.stringify({ unexpected: true }));
      const nonArrayOk = await doctorDevice(state, baseEnv, options());
      expect(
        nonArrayOk.checks.find((c) => c.id === "local-swarm")?.status,
      ).toBe("ok");
    },
  );

  it("handles store configuration errors gracefully in system-console and local-swarm checks", async () => {
    const { storeConfigPath, baseEnv } = await setupLocalSwarmFixture();
    const meta = await encodeRawBlock("title: Local\n");
    const rootNode = await encodeDagPbBlock([
      { Name: ".bundle.yaml", Tsize: meta.bytes.length, Hash: meta.cid },
    ]);
    await setLocalSwarmHead(baseEnv, rootNode.cid.toString());
    await writeFile(storeConfigPath, "{not-valid-json");

    const consoleCid =
      "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
    const report = await doctorDevice(
      state,
      { ...baseEnv, IPAB_CONSOLE_CID: consoleCid },
      options(),
    );
    expect(report.checks.find((c) => c.id === "system-console")).toMatchObject({
      status: "warning",
      repairable: false,
    });
    expect(
      report.checks.find((c) => c.id === "system-console")?.message,
    ).toContain("Could not verify System Console configuration");
    expect(report.checks.find((c) => c.id === "local-swarm")).toMatchObject({
      status: "invalid",
      repairable: false,
    });
    expect(
      report.checks.find((c) => c.id === "local-swarm")?.message,
    ).toContain("Could not verify Local Swarm integrity");
  });

  it("handles local-swarm repair race when root becomes missing or HEAD changes concurrently during confirm", async () => {
    const { blocksDir, baseEnv } = await setupLocalSwarmFixture();
    const meta = await encodeRawBlock("title: Local\n");
    const missingLeaf = await encodeRawBlock("missing");
    const rootNode = await encodeDagPbBlock([
      { Name: ".bundle.yaml", Tsize: meta.bytes.length, Hash: meta.cid },
      { Name: "bad", Tsize: missingLeaf.bytes.length, Hash: missingLeaf.cid },
    ]);
    await writeFile(join(blocksDir, meta.cid.toString()), meta.bytes);
    await writeFile(join(blocksDir, rootNode.cid.toString()), rootNode.bytes);
    await setLocalSwarmHead(baseEnv, rootNode.cid.toString());

    // Delete root block during confirm -> repair fails safely because re-inspection sees non-repairable
    confirm.mockImplementationOnce(async () => {
      await rm(join(blocksDir, rootNode.cid.toString()));
      return true;
    });
    const failed = await doctorDevice(state, baseEnv, {
      ...options(),
      fix: true,
      tty: true,
    });
    expect(failed.repairs).toContainEqual(
      expect.objectContaining({ id: "local-swarm", status: "failed" }),
    );
  });

  it("DR-01–DR-06: evaluates all 8 system-console matrix states accurately", async () => {
    const { blocksDir, storeConfigPath, baseEnv } =
      await setupLocalSwarmFixture();
    const meta = await encodeRawBlock("title: Local\n");
    const consoleBlockA = await encodeRawBlock("console-app-a");
    const consoleBlockB = await encodeRawBlock("console-app-b");
    const consoleCidA = consoleBlockA.cid.toString();
    const consoleCidB = consoleBlockB.cid.toString();

    const writeLocalSwarm = async (installedConsoleCid: string | null) => {
      await writeFile(join(blocksDir, meta.cid.toString()), meta.bytes);
      const rootLinks: Array<{ Name: string; Tsize: number; Hash: CID }> = [
        { Name: ".bundle.yaml", Tsize: meta.bytes.length, Hash: meta.cid },
      ];
      if (installedConsoleCid) {
        const appsDir = await encodeDagPbBlock([
          {
            Name: "console",
            Tsize: 13,
            Hash: CID.parse(installedConsoleCid),
          },
        ]);
        const ipabDir = await encodeDagPbBlock([
          { Name: "apps", Tsize: appsDir.bytes.length, Hash: appsDir.cid },
        ]);
        await writeFile(join(blocksDir, appsDir.cid.toString()), appsDir.bytes);
        await writeFile(join(blocksDir, ipabDir.cid.toString()), ipabDir.bytes);
        rootLinks.push({
          Name: "ipab",
          Tsize: ipabDir.bytes.length,
          Hash: ipabDir.cid,
        });
      }
      const rootNode = await encodeDagPbBlock(rootLinks);
      await writeFile(join(blocksDir, rootNode.cid.toString()), rootNode.bytes);
      await setLocalSwarmHead(baseEnv, rootNode.cid.toString());
    };

    const setConsoleCid = (cid: string | null) => {
      const st = new State(state, baseEnv);
      try {
        if (cid === null) st.resetConfig("console.cid");
        else st.setConfig("console.cid", cid);
      } finally {
        st.close();
      }
    };

    // State 1 (DR-01): console.cid unset & ipab/apps/console not installed -> warning
    await writeLocalSwarm(null);
    setConsoleCid(null);
    const s1 = await doctorDevice(state, baseEnv, options());
    const c1 = s1.checks.find((c) => c.id === "system-console");
    expect(c1).toMatchObject({
      status: "warning",
      required: false,
      repairable: false,
    });
    expect(c1?.guidance).toContain(
      "ipab app set console ./app.console.car --swarm local",
    );

    // State 2 (DR-02): console.cid unset & ipab/apps/console installed -> warning with authorize guidance
    await writeFile(join(blocksDir, consoleCidA), consoleBlockA.bytes);
    await writeLocalSwarm(consoleCidA);
    setConsoleCid(null);
    const s2 = await doctorDevice(state, baseEnv, options());
    const c2 = s2.checks.find((c) => c.id === "system-console");
    expect(c2).toMatchObject({
      status: "warning",
      required: false,
      repairable: false,
    });
    expect(c2?.message).toContain(consoleCidA);
    expect(c2?.guidance).toContain(
      `ipab config set console.cid ${consoleCidA}`,
    );

    // State 3 (DR-03): console.cid set & root block missing from local store -> warning
    await rm(join(blocksDir, consoleCidA), { force: true });
    setConsoleCid(consoleCidA);
    const s3 = await doctorDevice(state, baseEnv, options());
    const c3 = s3.checks.find((c) => c.id === "system-console");
    expect(c3).toMatchObject({
      status: "warning",
      required: false,
      repairable: false,
    });
    expect(c3?.message).toContain("missing from the local store");
    expect(c3?.guidance).toContain("--replace");

    // State 4 (DR-04): console.cid set & root block present & local ipab/apps/console === console.cid -> ok, empty guidance
    await writeFile(join(blocksDir, consoleCidA), consoleBlockA.bytes);
    await writeLocalSwarm(consoleCidA);
    setConsoleCid(consoleCidA);
    const s4 = await doctorDevice(state, baseEnv, options());
    expect(s4.checks.find((c) => c.id === "system-console")).toMatchObject({
      status: "ok",
      required: false,
      repairable: false,
      guidance: "",
    });

    // State 5 (DR-06): console.cid set & root block present & ipab/apps/console NOT registered -> ok with short-name guidance
    await writeLocalSwarm(null);
    setConsoleCid(consoleCidA);
    const s5 = await doctorDevice(state, baseEnv, options());
    const c5 = s5.checks.find((c) => c.id === "system-console");
    expect(c5).toMatchObject({
      status: "ok",
      required: false,
      repairable: false,
    });
    expect(c5?.guidance).toContain(
      `ipab app set console ${consoleCidA} --swarm local`,
    );

    // State 6 (DR-05): console.cid set & root block present & ipab/apps/console !== console.cid -> warning with alignment guidance
    await writeFile(join(blocksDir, consoleCidB), consoleBlockB.bytes);
    await writeLocalSwarm(consoleCidB);
    setConsoleCid(consoleCidA);
    const s6 = await doctorDevice(state, baseEnv, options());
    const c6 = s6.checks.find((c) => c.id === "system-console");
    expect(c6).toMatchObject({
      status: "warning",
      required: false,
      repairable: false,
    });
    expect(c6?.message).toContain("without System Console privileges");
    expect(c6?.guidance).toContain(
      `ipab config set console.cid ${consoleCidB}`,
    );
    expect(c6?.guidance).toContain(
      `ipab app set console ${consoleCidA} --swarm local --replace`,
    );

    // State 7: Non-abort exception during check (corrupt store config JSON) -> warning
    await writeFile(storeConfigPath, "{bad-json");
    const s7 = await doctorDevice(state, baseEnv, options());
    const c7 = s7.checks.find((c) => c.id === "system-console");
    expect(c7).toMatchObject({
      status: "warning",
      required: false,
      repairable: false,
    });
    expect(c7?.message).toContain(
      "Could not verify System Console configuration",
    );

    // State 8: Local state unavailable (invalid state file) -> not-checked
    const badStateDir = join(root, "corrupt-state-dir");
    await mkdir(badStateDir, { recursive: true });
    await writeFile(join(badStateDir, "state.sqlite"), "not-a-sqlite-db");
    const s8 = await doctorDevice(badStateDir, baseEnv, options());
    expect(s8.checks.find((c) => c.id === "system-console")).toMatchObject({
      status: "not-checked",
      required: false,
      repairable: false,
      guidance: "Resolve local state issues first.",
    });
  });

  it("accepts a registered Hub Swarm as swarm.default, checks Hub health, and rejects Hub alias collisions (ARCH-053)", async () => {
    await healthy();
    const stateFile = join(state, "state.sqlite");
    const db = new DatabaseSync(stateFile);
    try {
      db.exec(
        "CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT);",
      );
      db.prepare("INSERT INTO config VALUES (?, ?)").run(
        "swarm.default",
        JSON.stringify("https://hub.example.test"),
      );
    } finally {
      db.close();
    }
    await writeFile(
      join(state, "hub-swarms.json"),
      JSON.stringify({
        v: 1,
        defaultAlias: "work",
        swarms: [
          {
            alias: "work",
            url: "https://hub.example.test",
            owner: "A".repeat(43),
            knownAuthorityEpoch: 1,
          },
        ],
      }),
    );

    const healthyFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    const okReport = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fetch: healthyFetch },
    );
    expect(okReport.ready).toBe(true);
    expect(okReport.checks.find((c) => c.id === "swarm-registry")?.status).toBe(
      "ok",
    );
    expect(okReport.checks.find((c) => c.id === "hub-health")?.status).toBe(
      "ok",
    );
    expect(healthyFetch).toHaveBeenCalledWith(
      "https://hub.example.test/v1/info",
      expect.objectContaining({ method: "GET" }),
    );

    // Offline Hub degrades hub-health to warning without failing ready
    const offlineReport = await doctorDevice(state, { HOME: home }, options());
    expect(offlineReport.ready).toBe(true);
    expect(
      offlineReport.checks.find((c) => c.id === "hub-health")?.status,
    ).toBe("warning");

    // Duplicate alias across hub-swarms.json and state.sqlite swarms table is caught
    const db2 = new DatabaseSync(stateFile);
    try {
      db2
        .prepare("INSERT INTO swarms (cid, alias) VALUES (?, ?)")
        .run(
          "https://legacy.example/v1/0123456789abcdef/0123456789abcdef",
          "work",
        );
    } finally {
      db2.close();
    }
    const dupReport = await doctorDevice(state, { HOME: home }, options());
    expect(
      dupReport.checks.find((c) => c.id === "swarm-registry")?.status,
    ).toBe("invalid");
    expect(dupReport.ready).toBe(false);
  });

  it("verifies system-console DAG closure, stale daemon endpoint, sessions.json, and console-diagnostics (ARCH-053)", async () => {
    const { blocksDir, baseEnv } = await setupLocalSwarmFixture();
    const missingChild = await encodeRawBlock("missing-console-child");
    const rootWithMissingChild = await encodeDagPbBlock([
      {
        Name: "app.js",
        Tsize: missingChild.bytes.length,
        Hash: missingChild.cid,
      },
    ]);
    // Write ONLY root block, omit child -> closure is incomplete
    await writeFile(
      join(blocksDir, rootWithMissingChild.cid.toString()),
      rootWithMissingChild.bytes,
    );

    // Seed stale/invalid daemon endpoint, malformed sessions.json, and corrupt console-diagnostics.sqlite
    await mkdir(join(state, "swarm-daemon"), { recursive: true });
    await writeFile(
      join(state, "swarm-daemon", "endpoint.json"),
      JSON.stringify({ pid: 999999, port: 1, token: "bad" }),
    );
    await writeFile(join(state, "sessions.json"), "{broken-json");
    await writeFile(
      join(state, "console-diagnostics.sqlite"),
      "not-a-valid-sqlite-db",
    );

    const report = await doctorDevice(
      state,
      { ...baseEnv, IPAB_CONSOLE_CID: rootWithMissingChild.cid.toString() },
      options(),
    );
    expect(report.checks.find((c) => c.id === "system-console")).toMatchObject({
      status: "warning",
    });
    expect(
      report.checks.find((c) => c.id === "system-console")?.message,
    ).toContain("closure is incomplete");
    expect(report.checks.find((c) => c.id === "daemon")?.status).toBe(
      "warning",
    );
    expect(report.checks.find((c) => c.id === "sessions")?.status).toBe(
      "warning",
    );
    expect(
      report.checks.find((c) => c.id === "console-diagnostics")?.status,
    ).toBe("warning");

    // Once child block is present and sessions.json + console-diagnostics are valid, checks report ok
    await writeFile(
      join(blocksDir, missingChild.cid.toString()),
      missingChild.bytes,
    );
    await rm(join(state, "swarm-daemon", "endpoint.json"));
    await writeFile(
      join(state, "sessions.json"),
      JSON.stringify({ sessions: [] }),
    );
    await rm(join(state, "console-diagnostics.sqlite"));
    const diagDb = new DatabaseSync(join(state, "console-diagnostics.sqlite"));
    try {
      diagDb.exec("CREATE TABLE events (id INTEGER PRIMARY KEY);");
    } finally {
      diagDb.close();
    }

    const cleanReport = await doctorDevice(
      state,
      { ...baseEnv, IPAB_CONSOLE_CID: rootWithMissingChild.cid.toString() },
      options(),
    );
    expect(
      cleanReport.checks.find((c) => c.id === "system-console")?.status,
    ).toBe("ok");
    expect(cleanReport.checks.find((c) => c.id === "daemon")?.status).toBe(
      "ok",
    );
    expect(cleanReport.checks.find((c) => c.id === "sessions")?.status).toBe(
      "ok",
    );
    expect(
      cleanReport.checks.find((c) => c.id === "console-diagnostics")?.status,
    ).toBe("ok");
  });

  it("enforces explicit confirmation for POSIX state permission tightening without mixing skill/identity repairs (GA-01X)", async () => {
    await mkdir(state, { recursive: true });
    await writeFile(join(state, ".ipab-state-v1"), "");
    await writeFile(join(state, "state.sqlite"), "");
    const items: StateStorage.PosixPermissionTightenItem[] = [
      {
        name: "console-diagnostics.sqlite",
        path: join(state, "console-diagnostics.sqlite"),
        directory: false,
        currentMode: 0o644,
        targetMode: 0o600,
        dev: 1,
        ino: 11,
      },
      {
        name: "hub-cache",
        path: join(state, "hub-cache"),
        directory: true,
        currentMode: 0o775,
        targetMode: 0o700,
        dev: 1,
        ino: 12,
      },
      {
        name: "hub-swarms.json",
        path: join(state, "hub-swarms.json"),
        directory: false,
        currentMode: 0o664,
        targetMode: 0o600,
        dev: 1,
        ino: 13,
      },
    ];
    let tightened = false;
    const { HostError } = await import("../src/host-error.js");
    ports.verify.mockImplementation(() => {
      if (!tightened) {
        throw new HostError("unsafe", 1, "UNSAFE_STATE_STORAGE");
      }
    });
    ports.diagnose.mockImplementation(() =>
      tightened
        ? { kind: "ok", storageKind: "marked" }
        : {
            kind: "posix-permissions",
            root: state,
            marked: true,
            items,
            message:
              "State storage has overly permissive POSIX permissions: console-diagnostics.sqlite (0644 -> 0600), hub-cache/ (0775 -> 0700), hub-swarms.json (0664 -> 0600). Tightening permissions does not undo prior exposure.",
            guidance: "Run ipab doctor --fix to tighten these permissions.",
          },
    );
    // Also mark bundled skill as missing/repairable to prove it is NOT mixed into chmod plan.
    ports.inspectSkill.mockResolvedValue({
      status: "missing",
      repairable: true,
      message: "Bundled IPAB Skill is missing.",
      guidance: "Run ipab doctor --fix.",
    });
    ports.tighten.mockImplementation((_dir, plan) => {
      tightened = true;
      return plan.map((item) => ({ item, status: "completed" as const }));
    });

    // 1. Read-only doctor reports invalid + repairable with zero mutations.
    const readOnly = await doctorDevice(
      state,
      { HOME: home },
      { tty: false, confirm },
    );
    expect(readOnly.ready).toBe(false);
    expect(readOnly.checks.find((c) => c.id === "state")).toMatchObject({
      status: "invalid",
      repairable: true,
    });
    expect(ports.tighten).not.toHaveBeenCalled();

    // 2. Non-TTY --fix without --yes skips all items with zero mutations.
    const noTty = await doctorDevice(
      state,
      { HOME: home },
      { fix: true, tty: false, confirm },
    );
    expect(noTty.ready).toBe(false);
    expect(noTty.repairs).toHaveLength(3);
    expect(noTty.repairs.every((r) => r.status === "skipped")).toBe(true);
    expect(ports.tighten).not.toHaveBeenCalled();
    expect(ports.installSkill).not.toHaveBeenCalled();

    // 3. TTY refusal skips all items with zero mutations and does not mention skill install.
    confirm.mockResolvedValueOnce(false);
    const refused = await doctorDevice(
      state,
      { HOME: home },
      { fix: true, tty: true, confirm },
    );
    expect(refused.ready).toBe(false);
    expect(refused.repairs.every((r) => r.status === "skipped")).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    const promptText = confirm.mock.calls[0]![0];
    expect(promptText).toContain("0644 -> 0600");
    expect(promptText).toContain("0775 -> 0700");
    expect(promptText).toContain("0664 -> 0600");
    expect(promptText).toContain("does not undo prior exposure");
    expect(promptText).not.toContain("Skill");
    expect(ports.tighten).not.toHaveBeenCalled();

    // 4. Partial failure returns ready:false and per-item failure status.
    ports.tighten.mockImplementationOnce((_dir, plan) => [
      { item: plan[0]!, status: "completed" },
      { item: plan[1]!, status: "failed", error: "identity changed" },
      { item: plan[2]!, status: "completed" },
    ]);
    confirm.mockResolvedValueOnce(true);
    const partial = await doctorDevice(
      state,
      { HOME: home },
      { fix: true, tty: true, confirm, diagnostic },
    );
    expect(partial.ready).toBe(false);
    expect(partial.repairs.map((r) => r.status)).toEqual([
      "completed",
      "failed",
      "completed",
    ]);

    // 5. Explicit TTY confirmation tightens all items and does not call installSkill/prepareStateStorage.
    confirm.mockResolvedValueOnce(true);
    const fixed = await doctorDevice(
      state,
      { HOME: home },
      { fix: true, tty: true, confirm },
    );
    expect(fixed.ready).toBe(true);
    expect(fixed.checks.find((c) => c.id === "state")?.status).toBe("ok");
    expect(fixed.repairs.every((r) => r.status === "completed")).toBe(true);
    expect(ports.prepare).not.toHaveBeenCalled();
    expect(ports.installSkill).not.toHaveBeenCalled();

    // 6. Second run after tightening has no state permission repairs left.
    ports.inspectSkill.mockResolvedValue({
      status: "ok",
      repairable: false,
      message: "Bundled IPAB Skill is up to date.",
      guidance: "",
    });
    await mkdir(join(home, ".ipab", "identity"), { recursive: true });
    confirm.mockClear();
    const second = await doctorDevice(
      state,
      { HOME: home },
      { fix: true, yes: true, tty: false, confirm },
    );
    expect(second.ready).toBe(true);
    expect(second.repairs).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  });
});
