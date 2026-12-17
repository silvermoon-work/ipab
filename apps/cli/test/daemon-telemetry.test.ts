import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DaemonTelemetry,
  extractRequestId,
  normalizeSqlFingerprint,
  resolveTelemetryThresholds,
  rotateLogFileWithRetry,
  telemetryLogFilename,
} from "../src/daemon-telemetry.js";

describe(
  "daemon telemetry and SQLite instrumentation",
  { tags: ["unit"] },
  () => {
    let stateDir: string;

    beforeEach(async () => {
      stateDir = resolve(".test-work", `daemon-telemetry-${randomUUID()}`);
      await mkdir(stateDir, { recursive: true });
    });

    afterEach(async () => {
      await rm(stateDir, { recursive: true, force: true });
    });

    it("normalizes SQL fingerprints without preserving inline literals or excess whitespace", () => {
      const sql = `
      SELECT   key,   value
      FROM     config
      WHERE    key = 'pointers.apiKey'
        AND    value = 'super-secret-value'
    `;
      expect(normalizeSqlFingerprint(sql)).toBe(
        "SELECT key, value FROM config WHERE key = '?' AND value = '?'",
      );

      const longSql = `SELECT ${"col, ".repeat(80)}id FROM items WHERE id = ?`;
      const fingerprint = normalizeSqlFingerprint(longSql, 60);
      expect(fingerprint.length).toBe(60);
      expect(fingerprint.endsWith("...")).toBe(true);
    });

    it("resolves slow thresholds from defaults, environment variables, and explicit overrides", () => {
      expect(resolveTelemetryThresholds({ env: {} })).toEqual({
        slowSqlMs: 50,
        slowCoordMs: 100,
        slowOpMs: 2000,
        traceSql: false,
      });

      expect(
        resolveTelemetryThresholds({
          env: {
            IPAB_DAEMON_SLOW_SQL_MS: "0",
            IPAB_DAEMON_SLOW_COORD_MS: "25",
            IPAB_DAEMON_SLOW_OP_MS: "500",
            IPAB_DAEMON_TRACE_SQL: "1",
          },
        }),
      ).toEqual({
        slowSqlMs: 0,
        slowCoordMs: 25,
        slowOpMs: 500,
        traceSql: true,
      });

      expect(
        resolveTelemetryThresholds({
          slowSqlMs: 12,
          traceSql: false,
          env: {
            IPAB_DAEMON_SLOW_SQL_MS: "not-a-number",
            IPAB_DAEMON_SLOW_COORD_MS: "-5",
            IPAB_DAEMON_TRACE_SQL: "1",
          },
        }),
      ).toEqual({
        slowSqlMs: 12,
        slowCoordMs: 100,
        slowOpMs: 2000,
        traceSql: false,
      });
    });

    it("correlates requests, wrapped SQLite statements, and coordination without leaking secrets or writing telemetry tables (TC-OBS-01)", async () => {
      const secretApiKey = "sk-live-secret-api-key-99999";
      const bearerToken = "tok_abcdef0123456789xyz";
      const logPath = join(stateDir, "swarm-daemon", telemetryLogFilename);

      const telemetry = new DaemonTelemetry({
        slowSqlMs: 0,
        slowCoordMs: 10,
        slowOpMs: 5000,
        logPath,
        secrets: () => [secretApiKey],
      });

      const rawDb = new DatabaseSync(":memory:");
      const db = telemetry.wrapDatabase(rawDb, "state");
      expect(telemetry.wrapDatabase(rawDb, "state")).toBe(db);
      expect(telemetry.wrapDatabase(db, "state")).toBe(db);

      try {
        db.exec(
          "CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        );

        let observedActiveCount = 0;
        const result = await telemetry.runWithContext(
          {
            source: "cli",
            operation: "POST /v1/config/set",
            swarm: "https://example.test/v1/abc/def",
            requestId: "req-obs-01",
          },
          (ctx) => {
            observedActiveCount = telemetry.snapshot().activeTasks.length;

            const insert = db.prepare(
              "INSERT INTO config (key, value) VALUES (?, ?)",
            );
            insert.run("pointers.apiKey", secretApiKey);

            const selectOne = db.prepare(
              "SELECT value FROM config WHERE key = ?",
            );
            const row = selectOne.get("pointers.apiKey") as
              { value: string } | undefined;

            const selectAll = db.prepare("SELECT key FROM config");
            const rows = selectAll.all() as { key: string }[];

            telemetry.recordCoordination({
              op: "retention.reconcile",
              phase: "prepare",
              durationMs: 35,
            });
            telemetry.recordCoordination({
              op: "retention.reconcile",
              phase: "wait",
              durationMs: 150,
              error: `wait failed with Bearer ${bearerToken} and ${secretApiKey}`,
            });

            expect(ctx.sqlCount).toBe(3);
            expect(ctx.prepareDurationMs).toBe(35);
            return { value: row?.value, count: rows.length };
          },
        );

        expect(result).toEqual({ value: secretApiKey, count: 1 });
        expect(observedActiveCount).toBe(1);

        await telemetry.flush();

        // Verify no telemetry tables were created in the business SQLite DB
        const tables = rawDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as { name: string }[];
        expect(tables.map((t) => t.name)).toEqual(["config"]);

        const snap = telemetry.snapshot([secretApiKey]);
        expect(snap.activeTasks).toHaveLength(0);
        expect(snap.recentRequests).toHaveLength(1);
        expect(snap.recentRequests[0]).toMatchObject({
          requestId: "req-obs-01",
          source: "cli",
          operation: "POST /v1/config/set",
          status: "ok",
          sqlCount: 3,
          prepareDurationMs: 35,
          error: null,
        });

        // Slow SQL + slow coordination events recorded with requestId correlation
        expect(
          snap.slowEvents.some(
            (ev) =>
              ev.kind === "sql" &&
              ev.db === "state" &&
              ev.requestId === "req-obs-01" &&
              ev.fingerprint ===
                "INSERT INTO config (key, value) VALUES (?, ?)",
          ),
        ).toBe(true);
        expect(
          snap.slowEvents.some(
            (ev) =>
              ev.kind === "coordination" &&
              ev.phase === "wait" &&
              ev.requestId === "req-obs-01" &&
              ev.error === "wait failed with Bearer [redacted] and [redacted]",
          ),
        ).toBe(true);

        // SQL stats aggregated with normalized fingerprints
        expect(
          snap.sqlStats.map((s) => `${s.db}:${s.op}:${s.fingerprint}`),
        ).toEqual(
          expect.arrayContaining([
            "state:exec:CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            "state:run:INSERT INTO config (key, value) VALUES (?, ?)",
            "state:get:SELECT value FROM config WHERE key = ?",
            "state:all:SELECT key FROM config",
          ]),
        );

        // No secret or Bearer token leakage in memory snapshot or telemetry.log
        const snapJson = JSON.stringify(snap);
        expect(snapJson).not.toContain(secretApiKey);
        expect(snapJson).not.toContain(bearerToken);

        const logContent = await readFile(logPath, "utf8");
        expect(logContent).not.toContain(secretApiKey);
        expect(logContent).not.toContain(bearerToken);
        const lines = logContent.trim().split("\n");
        expect(lines.length).toBeGreaterThanOrEqual(4);
        for (const line of lines) {
          const parsed = JSON.parse(line) as { kind: string };
          expect(["sql", "coordination", "request"]).toContain(parsed.kind);
        }

        if (process.platform !== "win32") {
          const fileStat = await stat(logPath);
          expect(fileStat.mode & 0o777).toBe(0o600);
        }
      } finally {
        db.close();
      }
    });

    it("records SQL errors, request failures, and cancellations, and bounds ring buffers", async () => {
      const telemetry = new DaemonTelemetry({
        slowSqlMs: 1000,
        slowOpMs: 1000,
        maxRecentRequests: 2,
        maxSlowEvents: 2,
      });

      const db = telemetry.wrapDatabase(
        new DatabaseSync(":memory:"),
        "retention",
      );
      try {
        await expect(
          telemetry.runWithContext(
            { source: "daemon-bg", operation: "swarm-sync" },
            () => {
              db.exec("SELECT * FROM missing_table");
            },
          ),
        ).rejects.toThrow(/missing_table/);

        await expect(
          telemetry.runWithContext(
            { source: "hub", operation: "GET /v1/head" },
            () => {
              const abort = new Error("aborted");
              abort.name = "AbortError";
              throw abort;
            },
          ),
        ).rejects.toThrow("aborted");

        await telemetry.runWithContext(
          { source: "cli", operation: "GET /v1/status" },
          () => "ok",
        );

        const snap = telemetry.snapshot();
        expect(snap.recentRequests).toHaveLength(2);
        expect(snap.recentRequests.map((r) => r.status)).toEqual([
          "cancelled",
          "ok",
        ]);
        expect(snap.slowEvents).toHaveLength(2);
        expect(
          snap.sqlStats.find((s) => s.db === "retention" && s.op === "exec")
            ?.errorCount,
        ).toBe(1);
      } finally {
        db.close();
      }
    });

    it("rotates telemetry.log once it exceeds maxLogBytes and supports traceSql mode", async () => {
      const logPath = join(stateDir, "swarm-daemon", telemetryLogFilename);
      const telemetry = new DaemonTelemetry({
        slowSqlMs: 10_000,
        traceSql: true,
        logPath,
        maxLogBytes: 300,
      });

      for (let i = 0; i < 6; i += 1) {
        telemetry.recordSql({
          db: "state",
          op: "get",
          sql: `SELECT id FROM records WHERE slot = ?`,
          durationMs: 1,
        });
      }

      await telemetry.flush();

      // traceSql writes to telemetry.log without polluting slowEvents
      expect(telemetry.snapshot().slowEvents).toHaveLength(0);

      const activeLog = await readFile(logPath, "utf8");
      const rotatedLog = await readFile(`${logPath}.1`, "utf8");
      expect(activeLog.trim().length).toBeGreaterThan(0);
      expect(rotatedLog.trim().length).toBeGreaterThan(0);
      expect(
        (JSON.parse(activeLog.trim().split("\n")[0]!) as { kind: string }).kind,
      ).toBe("sql");
    });

    it("retries transient Windows EBUSY/EPERM rename failures during telemetry log rotation (ARCH-059)", async () => {
      let renameCalls = 0;
      let unlinkCalls = 0;
      const sleeps: number[] = [];

      await rotateLogFileWithRetry("telemetry.log", "telemetry.log.1", {
        maxAttempts: 4,
        baseDelayMs: 5,
        renameFn: () => {
          renameCalls++;
          if (renameCalls < 3) {
            const err = new Error("busy") as NodeJS.ErrnoException;
            err.code = renameCalls === 1 ? "EBUSY" : "EPERM";
            return Promise.reject(err);
          }
          return Promise.resolve();
        },
        unlinkFn: () => {
          unlinkCalls++;
          return Promise.resolve();
        },
        sleepFn: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      });

      expect(renameCalls).toBe(3);
      expect(unlinkCalls).toBe(2);
      expect(sleeps).toEqual([5, 10]);

      // Non-transient errors fail immediately without retry.
      let nonTransientCalls = 0;
      await expect(
        rotateLogFileWithRetry("a", "b", {
          maxAttempts: 3,
          renameFn: () => {
            nonTransientCalls++;
            const err = new Error("missing") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            return Promise.reject(err);
          },
          sleepFn: () => Promise.resolve(),
        }),
      ).rejects.toThrow("missing");
      expect(nonTransientCalls).toBe(1);
    });

    it("covers long SQL fingerprint truncation, coordination errors, and statement error paths", async () => {
      const telemetry = new DaemonTelemetry({
        slowSqlMs: 0,
        slowCoordMs: 1000,
        slowOpMs: 1000,
      });

      // Long SQL truncation & non-Error / errstr error formatting
      const longSql = `SELECT ${"col, ".repeat(80)}id FROM items WHERE x = 'secret'`;
      telemetry.recordSql({
        db: "state",
        op: "get",
        sql: longSql,
        durationMs: Number.NaN,
      });
      telemetry.recordCoordination({
        op: "reconcile",
        phase: "hold",
        durationMs: 1,
        error: "lock busy",
      });
      telemetry.recordCoordination({
        op: "prepare",
        phase: "prepare",
        durationMs: 1500,
      });

      const db = telemetry.wrapDatabase(new DatabaseSync(":memory:"), "state");
      // Wrapping same proxy twice is a no-op
      expect(telemetry.wrapDatabase(db, "state")).toBe(db);
      try {
        db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
        expect(() => db.prepare("SELECT * FROM nope")).toThrow();
        const ins = db.prepare("INSERT INTO t VALUES (?)");
        ins.run(1);
        expect(() => ins.run(1)).toThrow();
        const sel = db.prepare("SELECT id FROM t WHERE id = ?");
        expect(() => sel.get(1, 2, 3)).toThrow();
        expect(() => sel.all(1, 2, 3)).toThrow();

        await expect(
          telemetry.runWithContext(
            { source: "cli", operation: "err-with-errstr" },
            () => {
              const e = new Error("sqlite fail") as Error & { errstr?: string };
              e.errstr = "SQLITE_CONSTRAINT";
              throw e;
            },
          ),
        ).rejects.toThrow("sqlite fail");

        await expect(
          telemetry.runWithContext(
            { source: "cli", operation: "non-error-throw" },
            () => Promise.reject(new Error("fail")),
          ),
        ).rejects.toThrow("fail");

        const snap = telemetry.snapshot(["extra-secret"]);
        expect(snap.sqlStats.some((s) => s.fingerprint.endsWith("..."))).toBe(
          true,
        );
        expect(
          snap.slowEvents.some(
            (e) => e.kind === "coordination" && e.error === "lock busy",
          ),
        ).toBe(true);
        expect(
          snap.recentRequests.some((r) =>
            r.error?.includes("SQLITE_CONSTRAINT"),
          ),
        ).toBe(true);

        // Cover parseBooleanFlag ("true") and non-function property access on wrapped db/stmt proxies
        const { resolveTelemetryThresholds } =
          await import("../src/daemon-telemetry.js");
        expect(
          resolveTelemetryThresholds({
            env: { IPAB_DAEMON_TRACE_SQL: "true" },
          }).traceSql,
        ).toBe(true);
        expect(typeof (db as unknown as { isOpen?: unknown }).isOpen).toBe(
          "boolean",
        );
        expect(
          typeof (sel as unknown as { sourceSQL?: unknown }).sourceSQL,
        ).toBe("string");
      } finally {
        db.close();
      }
    });

    it("prevents double-wrapping the same raw DatabaseSync and correlates nested mcp/browser/hub spans by X-Request-Id (ARCH-058)", async () => {
      const telemetry = new DaemonTelemetry({ slowSqlMs: 0, slowOpMs: 5000 });
      const rawDb = new DatabaseSync(":memory:");
      const wrappedFirst = telemetry.wrapDatabase(rawDb, "state");
      const wrappedSecond = telemetry.wrapDatabase(rawDb, "state");
      expect(wrappedSecond).toBe(wrappedFirst);

      try {
        wrappedSecond.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
        const insert = wrappedSecond.prepare("INSERT INTO items VALUES (?)");

        let observedNestedActive = 0;
        const sharedRequestId = "req-corr-arch058-01";
        await telemetry.runWithContext(
          {
            source: "mcp",
            operation: "mcp.tool:swarm_sync",
            swarm: "team",
            requestId: sharedRequestId,
          },
          async () => {
            insert.run(1);
            await telemetry.runWithContext(
              {
                source: "hub",
                operation: "GET /v1/head",
                swarm: "https://hub.example.test",
                requestId: sharedRequestId,
              },
              () => {
                observedNestedActive = telemetry.snapshot().activeTasks.length;
                return Promise.resolve();
              },
            );
          },
        );

        await telemetry.runWithContext(
          {
            source: "browser",
            operation: "GET /ui/sessions/:id",
            requestId: "req-browser-01",
          },
          () => "rendered",
        );

        expect(observedNestedActive).toBe(2);
        const snap = telemetry.snapshot();
        const insertStat = snap.sqlStats.find((s) =>
          s.fingerprint.startsWith("INSERT INTO items"),
        );
        expect(insertStat?.count).toBe(1);
        expect(
          snap.recentRequests
            .filter((r) => r.requestId === sharedRequestId)
            .map((r) => r.source),
        ).toEqual(["hub", "mcp"]);
        expect(
          snap.recentRequests.some(
            (r) =>
              r.source === "browser" &&
              r.operation === "GET /ui/sessions/:id" &&
              r.requestId === "req-browser-01",
          ),
        ).toBe(true);

        expect(extractRequestId({ "x-request-id": " req-123_abc " })).toBe(
          "req-123_abc",
        );
        expect(extractRequestId({ "x-request-id": "bad\r\ninject" })).toBe(
          undefined,
        );
      } finally {
        wrappedFirst.close();
      }
    });
  },
);
