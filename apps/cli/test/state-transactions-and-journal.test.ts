import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DIAGNOSTICS_BUSY_TIMEOUT_MS,
  DIAGNOSTICS_SCHEMA_VERSION,
  diagnosticsJournalPath,
  queryDiagnosticEvents,
  recordDiagnosticEvent,
} from "../src/diagnostics-journal.js";
import { State, STATE_BUSY_TIMEOUT_MS } from "../src/state.js";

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
                return target.exec(sql);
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
  },
);
