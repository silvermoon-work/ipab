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
});
