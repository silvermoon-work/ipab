import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearProtectedDiagnosticsCache,
  DIAGNOSTICS_BUSY_TIMEOUT_MS,
  DIAGNOSTICS_SCHEMA_VERSION,
  diagnosticsJournalPath,
  listHubHealthObservations,
  queryDiagnosticEvents,
  recordDiagnosticEvent,
  recordHubHealthObservation,
} from "../src/diagnostics-journal.js";
import { State, STATE_BUSY_TIMEOUT_MS } from "../src/state.js";
import { resolveWindowsSystemRoot } from "../src/state-storage-windows.js";

describe(
  "State transaction boundaries and diagnostics-journal gating (ARCH-025)",
  { tags: ["unit"] },
  () => {
    let base: string;
    let stateDir: string;

    beforeEach(() => {
      base = mkdtempSync(join(realpathSync.native(tmpdir()), "ipab-arch025-"));
      stateDir = join(base, "state");
    });

    afterEach(() => {
      rmSync(base, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    });

    it("wraps deleteSessionNotes in an atomic transaction and listSessionNoteEvents in a read transaction", () => {
      const executedSql: string[] = [];
      let failEventsDelete = false;

      const state = new State(stateDir, [], process.env, (rawDb) => {
        return new Proxy(rawDb, {
          get(target, prop, receiver) {
            if (prop === "exec") {
              return (sql: string) => {
                executedSql.push(sql);
                target.exec(sql);
              };
            }
            if (prop === "prepare") {
              return (sql: string) => {
                const stmt = target.prepare(sql);
                if (
                  sql.includes("DELETE FROM session_note_events") &&
                  failEventsDelete
                ) {
                  return new Proxy(stmt, {
                    get(stmtTarget, stmtProp) {
                      if (stmtProp === "run") {
                        return () => {
                          throw new Error("simulated crash on events delete");
                        };
                      }
                      const value: unknown = Reflect.get(stmtTarget, stmtProp);
                      return typeof value === "function"
                        ? (value as (...a: unknown[]) => unknown).bind(
                            stmtTarget,
                          )
                        : value;
                    },
                  });
                }
                return stmt;
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            return typeof value === "function"
              ? (value as (...a: unknown[]) => unknown).bind(target)
              : value;
          },
        });
      });

      try {
        expect(
          executedSql.some((sql) =>
            sql.includes(
              `PRAGMA busy_timeout=${String(STATE_BUSY_TIMEOUT_MS)}`,
            ),
          ),
        ).toBe(true);
        expect(STATE_BUSY_TIMEOUT_MS).toBeLessThan(1000);

        const sessionId = "11111111-1111-4111-8111-111111111111";
        state.setSessionNote(sessionId, "first note", 0);

        // Verify listSessionNoteEvents executes inside a BEGIN DEFERRED read transaction
        executedSql.length = 0;
        const history = state.listSessionNoteEvents(sessionId);
        expect(history.note).toBe("first note");
        expect(history.totalEvents).toBe(1);
        expect(executedSql).toEqual(["BEGIN DEFERRED", "COMMIT"]);

        // Verify deleteSessionNotes rolls back the first DELETE if the second DELETE fails
        executedSql.length = 0;
        failEventsDelete = true;
        expect(() => {
          state.deleteSessionNotes(sessionId);
        }).toThrow("simulated crash on events delete");
        expect(executedSql).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
        expect(state.getSessionNote(sessionId).note).toBe("first note");
        expect(state.listSessionNoteEvents(sessionId).totalEvents).toBe(1);

        // Succeeding delete removes both rows atomically
        failEventsDelete = false;
        executedSql.length = 0;
        state.deleteSessionNotes(sessionId);
        expect(executedSql).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
        expect(state.getSessionNote(sessionId).note).toBeNull();
        expect(state.listSessionNoteEvents(sessionId).totalEvents).toBe(0);
      } finally {
        state.close();
      }
    });

    it("gates diagnostics-journal DDL via user_version and uses a short bounded busy_timeout", () => {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      expect(DIAGNOSTICS_BUSY_TIMEOUT_MS).toBeLessThan(1000);

      const entry1 = recordDiagnosticEvent(stateDir, {
        source: "daemon-hub",
        swarm: { alias: "work", url: null, owner: null, swarmId: null },
        operation: "fs.set",
        status: "succeeded",
        path: "docs/a.md",
      });
      expect(entry1).not.toBeNull();

      const db = new DatabaseSync(diagnosticsJournalPath(stateDir));
      try {
        const version = Number(
          (
            db.prepare("PRAGMA user_version").get() as
              { user_version?: unknown } | undefined
          )?.user_version ?? 0,
        );
        const mode = (
          db.prepare("PRAGMA journal_mode").get() as
            { journal_mode?: unknown } | undefined
        )?.journal_mode;
        expect(version).toBe(DIAGNOSTICS_SCHEMA_VERSION);
        expect(mode).toBe("wal");
      } finally {
        db.close();
      }

      // Subsequent write & paginated query use the user_version fast path cleanly
      const entry2 = recordDiagnosticEvent(stateDir, {
        source: "daemon-hub",
        swarm: { alias: "work", url: null, owner: null, swarmId: null },
        operation: "fs.set",
        status: "succeeded",
        path: "docs/b.md",
      });
      expect(entry2).not.toBeNull();

      const page = queryDiagnosticEvents(stateDir, { limit: 1 });
      expect(page.items).toHaveLength(1);
      expect(page.totalRetained).toBe(2);
      expect(page.nextCursor).not.toBeNull();
    });

    it("redacts secrets in diagnostics-journal and hub health observations and enforces account-only file permissions (ARCH-059)", () => {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      clearProtectedDiagnosticsCache();

      const rawJoinCode = "jc-live-secret-code-9876";
      const rawBearer = "tok_diag_secret_123456";
      const rawEmbed = "emb_diag_secret_654321";

      const recorded = recordDiagnosticEvent(
        stateDir,
        {
          source: "daemon-hub",
          swarm: {
            alias: "team",
            url: "https://alice:pw_secret@hub.example.test/?token=url_tok_999",
            owner: "ed25519:owner",
            swarmId: "swarm-1",
          },
          operation: "hub.join",
          status: "failed",
          message: `join failed: Bearer ${rawBearer} joinCode=${rawJoinCode} x-ipab-embed-token: ${rawEmbed}`,
        },
        { secrets: [rawJoinCode] },
      );
      expect(recorded).not.toBeNull();
      expect(recorded?.message).not.toContain(rawBearer);
      expect(recorded?.message).not.toContain(rawJoinCode);
      expect(recorded?.message).not.toContain(rawEmbed);
      expect(recorded?.swarm.url).not.toContain("pw_secret");
      expect(recorded?.swarm.url).not.toContain("url_tok_999");

      recordHubHealthObservation(stateDir, {
        key: "https://hub.example.test\ned25519:owner",
        url: "https://hub.example.test/?viewGrant=vg_secret_555",
        owner: "ed25519:owner",
        swarmId: "swarm-1",
        observedAt: new Date().toISOString(),
        reachability: "error",
        trust: "denied",
        read: "denied",
        write: "unknown",
        lastSeq: null,
        lastHeadCid: null,
        lastSuccessAt: null,
        lastFailureAt: new Date().toISOString(),
        errorCode: "UNAUTHORIZED",
        errorMessage: `rejected joinCode=${rawJoinCode} Bearer ${rawBearer}`,
      });

      const obs = listHubHealthObservations(stateDir).get(
        "https://hub.example.test\ned25519:owner",
      );
      expect(obs?.url).not.toContain("vg_secret_555");
      expect(obs?.errorMessage).not.toContain(rawJoinCode);
      expect(obs?.errorMessage).not.toContain(rawBearer);

      // Verify raw SQLite rows on disk contain zero plaintext secrets.
      const dbPath = diagnosticsJournalPath(stateDir);
      const db = new DatabaseSync(dbPath);
      try {
        const eventRows = db
          .prepare("SELECT payload FROM diagnostics_events")
          .all() as { payload: string }[];
        const healthRows = db
          .prepare("SELECT payload FROM hub_health_observations")
          .all() as { payload: string }[];
        const allPayloads = [...eventRows, ...healthRows]
          .map((row) => row.payload)
          .join("\n");
        for (const leaked of [
          rawJoinCode,
          rawBearer,
          rawEmbed,
          "pw_secret",
          "url_tok_999",
          "vg_secret_555",
        ]) {
          expect(allPayloads).not.toContain(leaked);
        }
      } finally {
        db.close();
      }

      if (process.platform !== "win32") {
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      } else {
        const systemRoot = resolveWindowsSystemRoot(process.env);
        const checkScript = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sidType = [Security.Principal.SecurityIdentifier]
$acl = [IO.File]::GetAccessControl($env:IPAB_CHECK_FILE)
if ($acl.GetOwner($sidType).Value -ne $sid.Value) { throw 'wrong owner' }
if (!$acl.AreAccessRulesProtected) { throw 'unprotected acl' }
$rules = $acl.GetAccessRules($true, $true, $sidType)
if ($rules.Count -eq 0) { throw 'no rules' }
foreach ($rule in $rules) {
  if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -ne $sid.Value) {
    throw 'foreign ace'
  }
}
'OK'
`;
        const output = execFileSync(
          join(
            systemRoot,
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(checkScript, "utf16le").toString("base64"),
          ],
          {
            windowsHide: true,
            encoding: "utf8",
            env: { ...process.env, IPAB_CHECK_FILE: dbPath },
          },
        );
        expect(output.trim()).toBe("OK");
      }
    });
  },
);
