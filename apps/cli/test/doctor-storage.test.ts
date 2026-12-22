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
import { DatabaseSync } from "node:sqlite";
import * as dagPb from "@ipld/dag-pb";
import * as rawCodec from "multiformats/codecs/raw";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { State } from "../src/state.js";
import { doctorDevice } from "../src/doctor.js";
import { runCli } from "../src/cli.js";
import { valueCid } from "../src/local-head.js";
import { localSwarmHoldOwner } from "../src/swarm.js";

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
    state = new State(stateDir, env);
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
    expect(await snapshot()).toEqual(before);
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

  async function buildSplitSchemaWalBytes(
    walConsoleCid: string,
    checkpointMode: "TRUNCATE" | "PASSIVE" = "TRUNCATE",
  ): Promise<{ main: Buffer; wal: Buffer }> {
    const sourceDir = join(root, `wal-src-${randomUUID()}`);
    await mkdir(sourceDir, { recursive: true });
    const sourceFile = join(sourceDir, "state.sqlite");
    const writer = new DatabaseSync(sourceFile);
    try {
      writer.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA wal_autocheckpoint=0;
        CREATE TABLE identity (id TEXT NOT NULL);
        CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);
      `);
      for (let i = 0; i < 256; i++) {
        writer.exec(`CREATE TABLE qa_legacy_${String(i)} (value TEXT)`);
      }
      writer
        .prepare("INSERT INTO config VALUES (?, ?)")
        .run("console.cid", "null");
      writer.exec(`PRAGMA wal_checkpoint(${checkpointMode})`);
      const baseCheck = await readFile(sourceFile);
      expect(baseCheck[100]).toBe(5);
      writer
        .prepare("UPDATE config SET value = ? WHERE key = ?")
        .run(JSON.stringify(walConsoleCid), "console.cid");
      const main = await readFile(sourceFile);
      const wal = await readFile(`${sourceFile}-wal`);
      return { main, wal };
    } finally {
      writer.close();
      await rm(sourceDir, { recursive: true, force: true });
    }
  }

  it("validates WAL snapshots and rejects header salt, checksum, frame, empty-DB, and journal corruptions without mutating source (BUG-032)", async () => {
    const walCid =
      "bafkreibg7uyxcdgugewau4t26m4cym3stwxcehdkxnksp4ajtx4ksjizhq";
    state!.close();
    state = undefined;
    const { main, wal } = await buildSplitSchemaWalBytes(walCid, "TRUNCATE");
    const dbFile = join(stateDir, "state.sqlite");
    const walFile = `${dbFile}-wal`;
    const shmFile = `${dbFile}-shm`;
    const journalFile = `${dbFile}-journal`;

    const installPristine = async () => {
      await rm(shmFile, { force: true });
      await rm(journalFile, { force: true });
      await writeFile(dbFile, main, { mode: 0o600 });
      await writeFile(walFile, wal, { mode: 0o600 });
    };

    // Valid marked WAL-only Console CID control
    await installPristine();
    const validBefore = await snapshot();
    const validReport = await doctorDevice(stateDir, env, options());
    expect(validReport.checks.find((c) => c.id === "state")?.status).toBe("ok");
    expect(
      validReport.checks.find((c) => c.id === "system-console")?.message,
    ).toContain(walCid);
    expect(await snapshot()).toEqual(validBefore);
    expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");

    // Three WAL corruption vectors + nonempty WAL with empty main DB + nonempty rollback journal
    for (const fault of [
      "salt",
      "checksum",
      "frame",
      "empty-main",
      "journal",
    ] as const) {
      await installPristine();
      const corrupted = Buffer.from(wal);
      if (fault === "salt") corrupted[16]! ^= 0xff;
      else if (fault === "checksum") corrupted[24]! ^= 0xff;
      else if (fault === "frame") corrupted[corrupted.length - 10]! ^= 0xff;

      if (fault === "empty-main") {
        await writeFile(dbFile, Buffer.alloc(0), { mode: 0o600 });
      } else if (fault === "journal") {
        await writeFile(journalFile, "nonempty rollback journal", {
          mode: 0o600,
        });
      } else {
        await writeFile(walFile, corrupted, { mode: 0o600 });
      }

      const before = await snapshot();
      const report = await doctorDevice(stateDir, env, options());
      expect(report.ready).toBe(false);
      const stateCheck = report.checks.find((c) => c.id === "state");
      expect(stateCheck?.status).toBe(
        fault === "journal" ? "blocked" : "invalid",
      );
      expect(stateCheck?.repairable).toBe(false);
      const consoleCheck = report.checks.find((c) => c.id === "system-console");
      expect(consoleCheck?.status).toBe("not-checked");
      expect(consoleCheck?.message).not.toContain(
        "System Console is not configured",
      );
      expect(await snapshot()).toEqual(before);
      expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");
    }
  });

  it("handles real PASSIVE checkpoint WAL reuse cycles and rejects corruption inside recycled prior-generation tails (BUG-032)", async () => {
    const walCid =
      "bafkreibg7uyxcdgugewau4t26m4cym3stwxcehdkxnksp4ajtx4ksjizhq";
    state!.close();
    state = undefined;
    const { main, wal } = await buildSplitSchemaWalBytes(walCid, "PASSIVE");
    expect(wal.readUInt32BE(12)).toBeGreaterThanOrEqual(1);
    const dbFile = join(stateDir, "state.sqlite");
    const walFile = `${dbFile}-wal`;
    await rm(`${dbFile}-shm`, { force: true });
    await writeFile(dbFile, main, { mode: 0o600 });
    await writeFile(walFile, wal, { mode: 0o600 });

    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((c) => c.id === "state")?.status).toBe("ok");
    expect(
      report.checks.find((c) => c.id === "system-console")?.message,
    ).toContain(walCid);
    expect(await snapshot()).toEqual(before);
    expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");

    // Corrupting the last byte in the recycled prior-generation tail must fail closed.
    const damagedTail = Buffer.from(wal);
    damagedTail[damagedTail.length - 10]! ^= 0xff;
    await writeFile(walFile, damagedTail, { mode: 0o600 });
    const tailBefore = await snapshot();
    const tailReport = await doctorDevice(stateDir, env, options());
    expect(tailReport.ready).toBe(false);
    expect(tailReport.checks.find((c) => c.id === "state")?.status).toBe(
      "invalid",
    );
    expect(
      tailReport.checks.find((c) => c.id === "system-console")?.status,
    ).toBe("not-checked");
    expect(await snapshot()).toEqual(tailBefore);
    expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");

    // Corrupting byte +100 of the FIRST recycled prior-generation frame (stored checksum unchanged) must also fail closed (BUG-032 R2).
    const pageSize = wal.readUInt32BE(8);
    const frameSize = 24 + pageSize;
    const headerSalt1 = wal.readUInt32BE(16);
    const headerSalt2 = wal.readUInt32BE(20);
    let firstRecycledOffset = -1;
    for (let offset = 32; offset < wal.length; offset += frameSize) {
      if (
        wal.readUInt32BE(offset + 8) !== headerSalt1 ||
        wal.readUInt32BE(offset + 12) !== headerSalt2
      ) {
        firstRecycledOffset = offset;
        break;
      }
    }
    expect(firstRecycledOffset).toBeGreaterThan(32);
    const damagedFirstTail = Buffer.from(wal);
    damagedFirstTail[firstRecycledOffset + 24 + 100]! ^= 0xff;
    await writeFile(walFile, damagedFirstTail, { mode: 0o600 });
    const firstTailBefore = await snapshot();
    const firstTailReport = await doctorDevice(stateDir, env, options());
    expect(firstTailReport.ready).toBe(false);
    expect(firstTailReport.checks.find((c) => c.id === "state")?.status).toBe(
      "invalid",
    );
    expect(
      firstTailReport.checks.find((c) => c.id === "system-console")?.status,
    ).toBe("not-checked");
    expect(await snapshot()).toEqual(firstTailBefore);
    expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");
  });

  it("diagnoses qualified unmarked legacy split-schema WAL snapshots read-only without adopting or repairing on --fix (BUG-031)", async () => {
    const walCid =
      "bafkreibg7uyxcdgugewau4t26m4cym3stwxcehdkxnksp4ajtx4ksjizhq";
    state!.close();
    state = undefined;
    const { main, wal } = await buildSplitSchemaWalBytes(walCid, "TRUNCATE");
    const dbFile = join(stateDir, "state.sqlite");
    const walFile = `${dbFile}-wal`;
    await rm(`${dbFile}-shm`, { force: true });
    await writeFile(dbFile, main, { mode: 0o600 });
    await writeFile(walFile, wal, { mode: 0o600 });
    // Remove only the empty managed-state marker while keeping private ACL/modes intact.
    await rm(join(stateDir, ".ipab-state-v1"), { force: true });

    const before = await snapshot();
    const roReport = await doctorDevice(stateDir, env, options());
    expect(roReport.ready).toBe(true);
    const roState = roReport.checks.find((c) => c.id === "state");
    expect(roState?.status).toBe("ok");
    expect(roState?.message).toMatch(/legacy|read-only/i);
    expect(
      roReport.checks.find((c) => c.id === "system-console")?.message,
    ).toContain(walCid);
    expect(await readdir(stateDir)).not.toContain(".ipab-state-v1");
    expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");
    expect(await snapshot()).toEqual(before);

    // doctor --fix --yes MUST route through strict marked verification and decline adoption and all other repairs.
    const fixReport = await doctorDevice(stateDir, env, {
      ...options(),
      fix: true,
      yes: true,
    });
    expect(fixReport.ready).toBe(false);
    expect(fixReport.checks.find((c) => c.id === "state")?.status).toBe(
      "invalid",
    );
    expect(fixReport.repairs).toEqual([]);
    expect(await readdir(stateDir)).not.toContain(".ipab-state-v1");
    expect(await snapshot()).toEqual(before);

    // Base-only (no WAL) and WAL-only legacy schemas also qualify read-only when unmarked.
    const walOnlySrc = join(root, `wal-only-${randomUUID()}`);
    await mkdir(walOnlySrc, { recursive: true });
    const walOnlyWriter = new DatabaseSync(join(walOnlySrc, "state.sqlite"));
    let walOnlyMain: Buffer;
    let walOnlyWal: Buffer;
    try {
      walOnlyWriter.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA wal_autocheckpoint=0;
        CREATE TABLE identity (id TEXT NOT NULL);
        CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);
      `);
      walOnlyWriter
        .prepare("INSERT INTO config VALUES (?, ?)")
        .run("console.cid", JSON.stringify(walCid));
      walOnlyMain = await readFile(join(walOnlySrc, "state.sqlite"));
      walOnlyWal = await readFile(join(walOnlySrc, "state.sqlite-wal"));
    } finally {
      walOnlyWriter.close();
      await rm(walOnlySrc, { recursive: true, force: true });
    }
    await writeFile(dbFile, walOnlyMain, { mode: 0o600 });
    await writeFile(walFile, walOnlyWal, { mode: 0o600 });
    const walOnlyBefore = await snapshot();
    const walOnlyReport = await doctorDevice(stateDir, env, options());
    expect(walOnlyReport.checks.find((c) => c.id === "state")?.status).toBe(
      "ok",
    );
    expect(
      walOnlyReport.checks.find((c) => c.id === "system-console")?.message,
    ).toContain(walCid);
    expect(await snapshot()).toEqual(walOnlyBefore);
  });

  it("rejects unqualified, view-spoofed, empty, corrupt, or invalid-WAL unmarked roots (BUG-031)", async () => {
    state!.close();
    state = undefined;
    const dbFile = join(stateDir, "state.sqlite");
    const walFile = `${dbFile}-wal`;
    const shmFile = `${dbFile}-shm`;
    const journalFile = `${dbFile}-journal`;
    await rm(join(stateDir, ".ipab-state-v1"), { force: true });
    await rm(walFile, { force: true });
    await rm(shmFile, { force: true });
    await rm(journalFile, { force: true });

    const writeUnmarkedDb = async (ddl: string) => {
      const tmp = join(root, `neg-${randomUUID()}`);
      await mkdir(tmp, { recursive: true });
      const file = join(tmp, "state.sqlite");
      const db = new DatabaseSync(file);
      try {
        db.exec(ddl);
      } finally {
        db.close();
      }
      const bytes = await readFile(file);
      await rm(tmp, { recursive: true, force: true });
      await rm(walFile, { force: true });
      await rm(shmFile, { force: true });
      await rm(journalFile, { force: true });
      await writeFile(dbFile, bytes, { mode: 0o600 });
    };

    for (const ddl of [
      // Missing identity
      `CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
       CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
       CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);`,
      // Missing holds
      `CREATE TABLE identity (id TEXT NOT NULL);
       CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
       CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);`,
      // Wrong holds definition
      `CREATE TABLE identity (id TEXT NOT NULL);
       CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL, extra TEXT);
       CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
       CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);`,
      // Lookalike VIEW for identity
      `CREATE VIEW identity AS SELECT 'fake' AS id;
       CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
       CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
       CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);`,
      // Lookalike VIEW for config
      `CREATE TABLE identity (id TEXT NOT NULL);
       CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
       CREATE VIEW config AS SELECT 'history.limit' AS key, '10' AS value;
       CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);`,
      // Missing required columns on config
      `CREATE TABLE identity (id TEXT NOT NULL);
       CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
       CREATE TABLE config (wrong TEXT PRIMARY KEY);
       CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);`,
    ]) {
      await writeUnmarkedDb(ddl);
      const before = await snapshot();
      const report = await doctorDevice(stateDir, env, options());
      expect(report.ready).toBe(false);
      expect(report.checks.find((c) => c.id === "state")?.status).toBe(
        "invalid",
      );
      expect(report.checks.find((c) => c.id === "system-console")?.status).toBe(
        "not-checked",
      );
      expect(await snapshot()).toEqual(before);
    }

    // Empty 0-byte unmarked DB and corrupt bytes must fail closed.
    for (const raw of [Buffer.alloc(0), Buffer.from("not-a-sqlite-db")]) {
      await writeFile(dbFile, raw, { mode: 0o600 });
      const before = await snapshot();
      const report = await doctorDevice(stateDir, env, options());
      expect(report.ready).toBe(false);
      expect(report.checks.find((c) => c.id === "state")?.status).toBe(
        "invalid",
      );
      expect(await snapshot()).toEqual(before);
    }

    // Invalid WAL and nonempty rollback journal on a qualified unmarked DB fail closed.
    const { main, wal } = await buildSplitSchemaWalBytes(
      "bafkreibg7uyxcdgugewau4t26m4cym3stwxcehdkxnksp4ajtx4ksjizhq",
      "TRUNCATE",
    );
    const badWal = Buffer.from(wal);
    badWal[16]! ^= 0xff;
    await writeFile(dbFile, main, { mode: 0o600 });
    await writeFile(walFile, badWal, { mode: 0o600 });
    const badWalReport = await doctorDevice(stateDir, env, options());
    expect(badWalReport.ready).toBe(false);
    expect(badWalReport.checks.find((c) => c.id === "state")?.status).toBe(
      "invalid",
    );

    await writeFile(walFile, wal, { mode: 0o600 });
    await writeFile(journalFile, "pending journal", { mode: 0o600 });
    const journalReport = await doctorDevice(stateDir, env, options());
    expect(journalReport.ready).toBe(false);
    expect(journalReport.checks.find((c) => c.id === "state")?.status).toBe(
      "blocked",
    );
  });

  async function buildMultiGenRecycledWalBytes(
    fileName: string,
    initSchema: (db: DatabaseSync) => void,
    writeTargetOnB: (db: DatabaseSync) => void,
  ): Promise<{
    main: Buffer;
    wal: Buffer;
    activeFrameOffset: number;
    firstDelta1FrameOffset: number;
    secondOlderRunFrameOffset: number;
  }> {
    const sourceDir = join(root, `multigen-src-${randomUUID()}`);
    await mkdir(sourceDir, { recursive: true });
    const sourceFile = join(sourceDir, fileName);
    const pragmas = `
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA wal_autocheckpoint=0;
      PRAGMA journal_size_limit=-1;
    `;
    const connA = new DatabaseSync(sourceFile);
    let connB: DatabaseSync | undefined;
    try {
      connA.exec(pragmas);
      initSchema(connA);
      connA.exec(`
        CREATE TABLE scratch_a (id INTEGER PRIMARY KEY, val INTEGER NOT NULL, pad TEXT NOT NULL);
        CREATE TABLE scratch_b (id INTEGER PRIMARY KEY, val INTEGER NOT NULL, pad TEXT NOT NULL);
        INSERT INTO scratch_a VALUES (1, 2, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
        INSERT INTO scratch_b VALUES (1, 2, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      `);
      const initCp = connA.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
        busy: number;
        log: number;
        checkpointed: number;
      };
      expect(initCp.busy).toBe(0);

      const updateScratchA = connA.prepare(
        "UPDATE scratch_a SET val = ? WHERE id = 1",
      );
      const updateScratchB = connA.prepare(
        "UPDATE scratch_b SET val = ? WHERE id = 1",
      );

      // Generation 1: 12 independent autocommit UPDATEs, one dirty page each, then PASSIVE.
      let nextA = 3;
      for (let i = 0; i < 12; i++) {
        updateScratchA.run(nextA);
        nextA = nextA === 3 ? 2 : 3;
      }
      const cp1 = connA.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as {
        busy: number;
        log: number;
        checkpointed: number;
      };
      expect(cp1.busy).toBe(0);
      expect(cp1.log).toBe(cp1.checkpointed);
      expect(cp1.log).toBe(12);

      // Generation 2: 6 independent autocommit UPDATEs; only update 2 targets scratch_b.
      for (let i = 1; i <= 6; i++) {
        if (i === 2) {
          updateScratchB.run(3);
        } else {
          updateScratchA.run(nextA);
          nextA = nextA === 3 ? 2 : 3;
        }
      }
      const cp2 = connA.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as {
        busy: number;
        log: number;
        checkpointed: number;
      };
      expect(cp2.busy).toBe(0);
      expect(cp2.log).toBe(cp2.checkpointed);
      expect(cp2.log).toBe(6);

      // With A idle but open, open fresh B, attach to the live shared index, finish the read, then write 1 commit.
      connB = new DatabaseSync(sourceFile);
      connB.exec(pragmas);
      const readRow = connB
        .prepare("SELECT val FROM scratch_a WHERE id = 1")
        .get() as { val: number } | undefined;
      expect(readRow?.val).toBeDefined();
      writeTargetOnB(connB);

      // Capture generated main/WAL bytes before closing either connection.
      const main = await readFile(sourceFile);
      const wal = await readFile(`${sourceFile}-wal`);

      // Independently inspect WAL structure: assert 12 frames, 3 distinct runs, maxDelta > seq, and unoverwritten frame 2 witness.
      const pageSize = wal.readUInt32BE(8);
      const frameSize = 24 + pageSize;
      expect((wal.length - 32) % frameSize).toBe(0);
      const totalFrames = (wal.length - 32) / frameSize;
      expect(totalFrames).toBe(12);

      const seq = wal.readUInt32BE(12);
      const headerSalt1 = wal.readUInt32BE(16);
      const runs: {
        salt1: number;
        salt2: number;
        delta: number;
        startFrame: number;
        endFrame: number;
        pages: number[];
      }[] = [];
      for (let f = 1; f <= totalFrames; f++) {
        const off = 32 + (f - 1) * frameSize;
        const pg = wal.readUInt32BE(off);
        const s1 = wal.readUInt32BE(off + 8);
        const s2 = wal.readUInt32BE(off + 12);
        const delta = (headerSalt1 - s1) >>> 0;
        const last = runs[runs.length - 1];
        if (last && last.salt1 === s1 && last.salt2 === s2) {
          last.endFrame = f;
          last.pages.push(pg);
        } else {
          runs.push({
            salt1: s1,
            salt2: s2,
            delta,
            startFrame: f,
            endFrame: f,
            pages: [pg],
          });
        }
      }
      expect(runs).toHaveLength(3);
      expect(runs[0]!.delta).toBe(0);
      expect(runs[0]!.pages).toHaveLength(1);
      expect(runs[1]!.delta).toBe(1);
      expect(runs[1]!.pages).toHaveLength(5);
      expect(runs[2]!.delta).toBe(2);
      expect(runs[2]!.pages).toHaveLength(6);
      const maxDelta = Math.max(...runs.map((r) => r.delta));
      expect(maxDelta).toBeGreaterThan(seq);

      const bPage = runs[0]!.pages[0]!;
      const frame2Page = runs[1]!.pages[0]!;
      expect(frame2Page).not.toBe(bPage);
      expect(runs[1]!.pages.slice(1)).not.toContain(frame2Page);

      return {
        main,
        wal,
        activeFrameOffset: 32,
        firstDelta1FrameOffset: 32 + (runs[1]!.startFrame - 1) * frameSize,
        secondOlderRunFrameOffset: 32 + runs[2]!.startFrame * frameSize,
      };
    } finally {
      connB?.close();
      connA.close();
      await rm(sourceDir, { recursive: true, force: true });
    }
  }

  async function runDoctorJson(testEnv: NodeJS.ProcessEnv): Promise<{
    exitCode: number;
    report: Awaited<ReturnType<typeof doctorDevice>>;
  }> {
    let stdout = "";
    const exitCode = await runCli(
      ["doctor", "--json", "--state-dir", stateDir],
      {
        tty: false,
        out: (text) => {
          stdout += text;
        },
        err: () => {},
        confirm,
      },
      testEnv,
    );
    return {
      exitCode,
      report: JSON.parse(stdout) as Awaited<ReturnType<typeof doctorDevice>>,
    };
  }

  it("handles real multi-generation recycled state WAL with maxDelta > checkpointSeq and rejects all three corruption targets (BUG-037)", async () => {
    const placeholderCid =
      "bafkreibg7uyxcdgugewau4t26m4cym3stwxcehdkxnksp4ajtx4ksjizha";
    const walCid =
      "bafkreibg7uyxcdgugewau4t26m4cym3stwxcehdkxnksp4ajtx4ksjizhq";
    expect(placeholderCid.length).toBe(walCid.length);

    state!.close();
    state = undefined;

    const fixture = await buildMultiGenRecycledWalBytes(
      "state.sqlite",
      (db) => {
        db.exec(`
          CREATE TABLE identity (id TEXT NOT NULL);
          CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE swarms (cid TEXT PRIMARY KEY, alias TEXT UNIQUE);
        `);
        db.prepare("INSERT INTO config VALUES (?, ?)").run(
          "console.cid",
          JSON.stringify(placeholderCid),
        );
      },
      (db) => {
        db.prepare("UPDATE config SET value = ? WHERE key = ?").run(
          JSON.stringify(walCid),
          "console.cid",
        );
      },
    );

    const dbFile = join(stateDir, "state.sqlite");
    const walFile = `${dbFile}-wal`;
    await rm(`${dbFile}-shm`, { force: true });
    await rm(`${dbFile}-journal`, { force: true });
    await writeFile(dbFile, fixture.main, { mode: 0o600 });
    await writeFile(walFile, fixture.wal, { mode: 0o600 });

    const before = await snapshot();
    const { exitCode, report } = await runDoctorJson(env);
    expect(exitCode).toBe(0);
    expect(report.ready).toBe(true);
    expect(report.checks.find((c) => c.id === "state")?.status).toBe("ok");
    const consoleMsg =
      report.checks.find((c) => c.id === "system-console")?.message ?? "";
    expect(consoleMsg).toContain(walCid);
    expect(consoleMsg).not.toContain(placeholderCid);
    expect(await snapshot()).toEqual(before);
    expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");
    expect(await readdir(stateDir)).not.toContain("state.sqlite-journal");

    for (const offset of [
      fixture.activeFrameOffset,
      fixture.secondOlderRunFrameOffset,
      fixture.firstDelta1FrameOffset,
    ]) {
      const corruptWal = Buffer.from(fixture.wal);
      corruptWal[offset + 24 + 100]! ^= 0xff;
      await writeFile(walFile, corruptWal, { mode: 0o600 });
      const corruptBefore = await snapshot();
      const bad = await runDoctorJson(env);
      expect(bad.exitCode).toBe(1);
      expect(bad.report.ready).toBe(false);
      expect(bad.report.checks.find((c) => c.id === "state")).toMatchObject({
        status: "invalid",
        repairable: false,
      });
      expect(
        bad.report.checks.find((c) => c.id === "system-console")?.status,
      ).toBe("not-checked");
      expect(
        bad.report.checks.find((c) => c.id === "swarm-registry")?.status,
      ).toBe("not-checked");
      expect(await snapshot()).toEqual(corruptBefore);
      expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");
      expect(await readdir(stateDir)).not.toContain("state.sqlite-journal");
    }
  });

  it("handles real multi-generation recycled retention WAL in healthy Local Swarm and rejects main-only or corrupt copies (BUG-037)", async () => {
    const storeDataDir = join(root, "local-swarm-store");
    const blocksDir = join(storeDataDir, "blocks");
    const retentionDir = join(storeDataDir, "retention");
    await mkdir(blocksDir, { recursive: true });
    await mkdir(retentionDir, { recursive: true });
    const storeConfigPath = join(root, "local-swarm-store-config.json");
    await writeFile(
      storeConfigPath,
      JSON.stringify({ backend: "local", dataDir: storeDataDir }),
    );
    const lsEnv: NodeJS.ProcessEnv = {
      ...env,
      TASK_CONTENT_CONFIG: storeConfigPath,
    };

    const metaBytes = new TextEncoder().encode("title: Local\n");
    const metaCid = CID.createV1(rawCodec.code, await sha256.digest(metaBytes));
    const rootBytes = dagPb.encode({
      Data: new Uint8Array([0x08, 0x01]),
      Links: [{ Name: ".bundle.yaml", Tsize: metaBytes.length, Hash: metaCid }],
    });
    const rootCid = CID.createV1(dagPb.code, await sha256.digest(rootBytes));
    const canonicalHead = rootCid.toV1().toString();
    await writeFile(join(blocksDir, metaCid.toString()), metaBytes);
    await writeFile(join(blocksDir, canonicalHead), rootBytes);

    const placeholderBytes = new TextEncoder().encode("title: Other\n");
    const placeholderCid = CID.createV1(
      dagPb.code,
      await sha256.digest(
        dagPb.encode({
          Data: new Uint8Array([0x08, 0x01]),
          Links: [
            {
              Name: ".bundle.yaml",
              Tsize: placeholderBytes.length,
              Hash: CID.createV1(
                rawCodec.code,
                await sha256.digest(placeholderBytes),
              ),
            },
          ],
        }),
      ),
    )
      .toV1()
      .toString();
    expect(placeholderCid.length).toBe(canonicalHead.length);
    expect(placeholderCid).not.toBe(canonicalHead);

    const valCid = await valueCid({ root: canonicalHead });
    const now = new Date().toISOString();
    state!.initLocalSwarmHead({
      headCid: canonicalHead,
      valueCid: valCid,
      createdAt: now,
      updatedAt: now,
    });
    state!.close();
    state = undefined;

    const scopedOwner = localSwarmHoldOwner(stateDir);
    const fixture = await buildMultiGenRecycledWalBytes(
      "retention.sqlite",
      (db) => {
        db.exec(`
          CREATE TABLE owners (id TEXT PRIMARY KEY, roots TEXT NOT NULL);
          CREATE TABLE stages (id TEXT NOT NULL, cid TEXT NOT NULL, PRIMARY KEY(id,cid));
          CREATE TABLE intents (
            id TEXT NOT NULL, cid TEXT NOT NULL, count INTEGER NOT NULL CHECK(count>0), PRIMARY KEY(id,cid));
          CREATE TABLE pins (cid TEXT PRIMARY KEY, phase TEXT NOT NULL);
          CREATE TABLE direct_owners (id TEXT PRIMARY KEY, roots TEXT NOT NULL);
          CREATE TABLE direct_intents (
            id TEXT NOT NULL, cid TEXT NOT NULL, count INTEGER NOT NULL CHECK(count>0), PRIMARY KEY(id,cid));
          CREATE TABLE direct_pins (cid TEXT PRIMARY KEY, phase TEXT NOT NULL);
        `);
        db.prepare("INSERT INTO owners (id, roots) VALUES (?, ?)").run(
          scopedOwner,
          JSON.stringify([placeholderCid]),
        );
      },
      (db) => {
        db.prepare("UPDATE owners SET roots = ? WHERE id = ?").run(
          JSON.stringify([canonicalHead]),
          scopedOwner,
        );
      },
    );

    const retFile = join(retentionDir, "retention.sqlite");
    const retWalFile = `${retFile}-wal`;
    await writeFile(retFile, fixture.main, { mode: 0o600 });
    await writeFile(retWalFile, fixture.wal, { mode: 0o600 });

    const before = await snapshot();
    const okRun = await runDoctorJson(lsEnv);
    expect(okRun.exitCode).toBe(0);
    expect(okRun.report.ready).toBe(true);
    expect(
      okRun.report.checks.find((c) => c.id === "local-swarm")?.status,
    ).toBe("ok");
    expect(await snapshot()).toEqual(before);
    expect(await readdir(retentionDir)).not.toContain("retention.sqlite-shm");
    expect(await readdir(retentionDir)).not.toContain(
      "retention.sqlite-journal",
    );

    // Main-only negative control must report lost protection.
    await rm(retWalFile, { force: true });
    const mainOnlyBefore = await snapshot();
    const mainOnly = await runDoctorJson(lsEnv);
    expect(mainOnly.exitCode).toBe(1);
    expect(mainOnly.report.ready).toBe(false);
    const mainOnlyCheck = mainOnly.report.checks.find(
      (c) => c.id === "local-swarm",
    );
    expect(mainOnlyCheck?.status).toBe("invalid");
    expect(mainOnlyCheck?.message).toContain("not protected by its scoped");
    expect(await snapshot()).toEqual(mainOnlyBefore);

    // Three detached corruption targets on retention.sqlite-wal.
    for (const offset of [
      fixture.activeFrameOffset,
      fixture.secondOlderRunFrameOffset,
      fixture.firstDelta1FrameOffset,
    ]) {
      const corruptWal = Buffer.from(fixture.wal);
      corruptWal[offset + 24 + 100]! ^= 0xff;
      await writeFile(retWalFile, corruptWal, { mode: 0o600 });
      const corruptBefore = await snapshot();
      const bad = await runDoctorJson(lsEnv);
      expect(bad.exitCode).toBe(1);
      expect(bad.report.ready).toBe(false);
      expect(
        bad.report.checks.find((c) => c.id === "local-swarm"),
      ).toMatchObject({
        status: "invalid",
        repairable: false,
      });
      expect(await snapshot()).toEqual(corruptBefore);
      expect(await readdir(retentionDir)).not.toContain("retention.sqlite-shm");
      expect(await readdir(retentionDir)).not.toContain(
        "retention.sqlite-journal",
      );
    }
  });

  it("reports unexpected entries with actual root, escaped names, and quarantine guidance while staying fail-closed on --fix --yes (GA-01X)", async () => {
    state!.close();
    state = undefined;

    await writeFile(
      join(stateDir, "state.sqlite.bak-20261218-rc-root"),
      "sensitive-backup",
      { mode: 0o600 },
    );
    await mkdir(join(stateDir, "silvermoon-state"), { recursive: true });
    await writeFile(
      join(stateDir, "silvermoon-state", "active.json"),
      '{"status":"writing"}',
      { mode: 0o600 },
    );

    const before = await snapshot();
    const readOnlyReport = await doctorDevice(stateDir, env, options());
    expect(readOnlyReport.ready).toBe(false);
    const readOnlyState = readOnlyReport.checks.find((c) => c.id === "state");
    expect(readOnlyState).toMatchObject({
      status: "invalid",
      repairable: false,
    });
    expect(readOnlyState?.message).toContain(JSON.stringify(stateDir));
    expect(readOnlyState?.message).toContain('"silvermoon-state"');
    expect(readOnlyState?.message).toContain(
      '"state.sqlite.bak-20261218-rc-root"',
    );
    expect(readOnlyState?.message).toContain("No files were moved or deleted");
    if (process.platform === "win32") {
      expect(readOnlyState?.guidance).toContain("Move-Item -LiteralPath");
      expect(readOnlyState?.guidance).toContain("-WhatIf");
    }
    expect(await snapshot()).toEqual(before);

    // Even with --fix --yes, unexpected entries must NEVER be auto-moved or deleted.
    const fixReport = await doctorDevice(stateDir, env, {
      fix: true,
      yes: true,
      tty: false,
      confirm,
    });
    expect(fixReport.ready).toBe(false);
    expect(fixReport.checks.find((c) => c.id === "state")).toMatchObject({
      status: "invalid",
      repairable: false,
    });
    expect(fixReport.repairs).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect(confirm).not.toHaveBeenCalled();
  });
});
