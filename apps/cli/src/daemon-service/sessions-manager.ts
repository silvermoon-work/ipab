import {
  isSessionStatus,
  type SessionDetail,
  type SessionRegistry,
  type SessionStatus,
  type SessionStatusReason,
} from "../daemon-session-registry.js";
import { HostError, message, syntax } from "../errors.js";
import { timestamp } from "../history.js";
import {
  EMPTY_SESSION_NOTE_SNAPSHOT,
  normalizeSessionNote,
  parseExpectedNoteVersion,
  type SessionNoteHistoryParams,
  type SessionNoteHistoryResponse,
  type SessionNoteResponse,
  type SetSessionNoteResult,
} from "../session-note.js";
import type { RunRecord, State } from "../state.js";
import {
  optionalBoolean,
  optionalString,
  optionalStringArray,
  type ActiveRunSession,
  type KeyedMutex,
} from "./helpers.js";

export interface DaemonSessionsHost {
  readonly state: State;
  readonly sessionRegistry: SessionRegistry;
  readonly activeRuns: Map<string, ActiveRunSession>;
  readonly sessionNoteDeleteMutex: KeyedMutex;
  readonly deletingSessionCounts: Map<string, number>;
  resolveLocalRef(reference: string, schemaOnly?: boolean): string;
  handleRunsRemove(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<unknown>;
}

export class DaemonSessionsManager {
  constructor(private readonly ctx: DaemonSessionsHost) {}

  mapRunRecordToUnifiedSession(record: RunRecord): Record<string, unknown> {
    let status: SessionStatus;
    let reasonCode: SessionStatusReason["code"];
    if (record.status === "succeeded") {
      status = "finished";
      reasonCode = "completed";
    } else if (record.status === "cancelled") {
      status = "interrupted";
      reasonCode = "user_cancelled";
    } else {
      status = "crashed";
      reasonCode =
        record.appExitCode !== null && record.appExitCode !== 0
          ? "app_exit_nonzero"
          : "app_error";
    }
    return {
      sessionId: record.id,
      runId: record.id,
      archived: true,
      mode: record.origin,
      status,
      reason: {
        code: reasonCode,
        source: "daemon",
        observedAt: record.endedAt,
        exitCode: record.appExitCode,
        signal: null,
      },
      appCid: record.appCid,
      argv: record.argv,
      target: record.argv[0] ?? null,
      bundleCid: null,
      pid: null,
      webUrl: null,
      openedAt: record.startedAt,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      updatedAt: record.endedAt,
      exitCode: record.appExitCode,
      outputCid: record.outputCid,
      outputPath: record.outputPath ?? null,
      error: record.error?.message ?? null,
      retention: record.retention,
    };
  }

  listUnifiedSessions(
    query: {
      readonly all?: boolean;
      readonly includeArchived?: boolean;
      readonly includeCrashed?: boolean;
      readonly status?: SessionStatus;
      readonly app?: string;
      readonly since?: string;
      readonly until?: string;
      readonly limit?: number;
      readonly before?: string;
    } = {},
  ): {
    readonly sessionStatusVersion: 2;
    readonly sessions: readonly Record<string, unknown>[];
    readonly nextBefore: string | null;
  } {
    const shouldMergeArchived = Boolean(
      query.all ||
      query.includeArchived ||
      query.status === "finished" ||
      query.since !== undefined ||
      query.until !== undefined ||
      query.before !== undefined,
    );
    const includeCrashed = query.includeCrashed ?? true;
    const sinceMs =
      query.since !== undefined ? timestamp(query.since) : undefined;
    const untilMs =
      query.until !== undefined ? timestamp(query.until) : undefined;
    if (sinceMs !== undefined && untilMs !== undefined && sinceMs >= untilMs) {
      syntax("--since must be earlier than --until.");
    }
    let resolvedAppCid: string | undefined;
    if (query.app !== undefined) {
      resolvedAppCid = this.ctx.resolveLocalRef(query.app);
    }

    const runsById = new Map<string, RunRecord>();
    for (const r of this.ctx.state.runs()) {
      runsById.set(r.id, r);
    }

    const activeRaw = this.ctx.sessionRegistry.snapshotSessions({
      includeFinished: shouldMergeArchived || query.status === "finished",
    });
    const seenRunIds = new Set<string>();
    const combined: Record<string, unknown>[] = [];

    for (const s of activeRaw) {
      if (!shouldMergeArchived && s.status === "finished") continue;
      if (!includeCrashed && s.status === "crashed") continue;
      const run = s.runId ? runsById.get(s.runId) : undefined;
      if (s.runId) seenRunIds.add(s.runId);
      combined.push({
        ...s,
        archived: s.status === "finished",
        ...(run
          ? {
              startedAt: run.startedAt,
              endedAt: s.endedAt ?? run.endedAt,
              appExitCode: run.appExitCode,
              outputPath: run.outputPath ?? null,
              retention: run.retention,
            }
          : {}),
      });
    }

    if (shouldMergeArchived) {
      for (const run of runsById.values()) {
        if (seenRunIds.has(run.id)) continue;
        const mapped = this.mapRunRecordToUnifiedSession(run);
        if (!includeCrashed && mapped.status === "crashed") continue;
        combined.push(mapped);
      }
    }

    const sessionTime = (item: Record<string, unknown>): string => {
      for (const candidate of [item.updatedAt, item.endedAt, item.openedAt]) {
        if (typeof candidate === "string") return candidate;
      }
      return "";
    };
    const sessionKey = (item: Record<string, unknown>): string =>
      typeof item.sessionId === "string" ? item.sessionId : "";

    let filtered = combined.filter((item) => {
      if (query.status !== undefined && item.status !== query.status)
        return false;
      if (resolvedAppCid !== undefined && item.appCid !== resolvedAppCid)
        return false;
      const sortTime = sessionTime(item);
      const ms = Date.parse(sortTime);
      if (sinceMs !== undefined && (!Number.isFinite(ms) || ms < sinceMs))
        return false;
      if (untilMs !== undefined && (!Number.isFinite(ms) || ms >= untilMs))
        return false;
      return true;
    });

    filtered.sort((a, b) => {
      const ta = sessionTime(a);
      const tb = sessionTime(b);
      if (ta !== tb) return ta > tb ? -1 : 1;
      const ia = sessionKey(a);
      const ib = sessionKey(b);
      return ia > ib ? -1 : ia < ib ? 1 : 0;
    });

    if (query.before !== undefined) {
      const idx = filtered.findIndex(
        (item) =>
          item.sessionId === query.before || item.runId === query.before,
      );
      if (idx >= 0) {
        filtered = filtered.slice(idx + 1);
      }
    }

    let nextBefore: string | null = null;
    if (query.limit !== undefined && filtered.length > query.limit) {
      filtered = filtered.slice(0, query.limit);
      const last = filtered.at(-1);
      nextBefore = last ? String(last.sessionId) : null;
    }

    const notesById = this.ctx.state.getSessionNotes(
      filtered.map((item) => String(item.sessionId)),
    );
    const projected = filtered.map((item) => {
      const sid = String(item.sessionId);
      const noteSnap = notesById.get(sid) ?? EMPTY_SESSION_NOTE_SNAPSHOT;
      return {
        ...item,
        note: noteSnap.note,
        noteUpdatedAt: noteSnap.noteUpdatedAt,
        noteVersion: noteSnap.noteVersion,
      };
    });

    return {
      sessionStatusVersion: 2,
      sessions: projected,
      nextBefore,
    };
  }

  resolveCanonicalSessionOrRun(id: string): {
    readonly canonicalId: string;
    readonly source: "session" | "active-run" | "history-run";
  } | null {
    const trimmed = id.trim();
    if (!trimmed) return null;
    const fromRegistry = this.ctx.sessionRegistry.resolveSessionId(trimmed);
    if (fromRegistry) {
      return { canonicalId: fromRegistry, source: "session" };
    }
    if (this.ctx.activeRuns.has(trimmed)) {
      return { canonicalId: trimmed, source: "active-run" };
    }
    try {
      const runId = this.ctx.state.resolveRunId(trimmed);
      return { canonicalId: runId, source: "history-run" };
    } catch (cause) {
      if (
        cause instanceof HostError &&
        cause.message.startsWith("Ambiguous run ID prefix")
      ) {
        throw new HostError(
          cause.message,
          2,
          "AMBIGUOUS_SESSION_ID",
          "session",
          { sessionId: trimmed },
        );
      }
      return null;
    }
  }

  isSessionDeleting(canonicalId: string): boolean {
    return (this.ctx.deletingSessionCounts.get(canonicalId) ?? 0) > 0;
  }

  async acquireDeleteTombstone(canonicalId: string): Promise<void> {
    await this.ctx.sessionNoteDeleteMutex.run(canonicalId, () => {
      this.ctx.deletingSessionCounts.set(
        canonicalId,
        (this.ctx.deletingSessionCounts.get(canonicalId) ?? 0) + 1,
      );
      return Promise.resolve();
    });
  }

  async releaseDeleteTombstone(canonicalId: string): Promise<void> {
    await this.ctx.sessionNoteDeleteMutex.run(canonicalId, () => {
      const next = (this.ctx.deletingSessionCounts.get(canonicalId) ?? 0) - 1;
      if (next <= 0) {
        this.ctx.deletingSessionCounts.delete(canonicalId);
      } else {
        this.ctx.deletingSessionCounts.set(canonicalId, next);
      }
      return Promise.resolve();
    });
  }

  getSessionNote(id: string): SessionNoteResponse {
    const resolved = this.resolveCanonicalSessionOrRun(id);
    if (!resolved || this.isSessionDeleting(resolved.canonicalId)) {
      throw new HostError(
        `Session "${id}" not found.`,
        1,
        "SESSION_NOT_FOUND",
        "session",
        { sessionId: id },
      );
    }
    const snap = this.ctx.state.getSessionNote(resolved.canonicalId);
    return {
      sessionId: resolved.canonicalId,
      note: snap.note,
      noteUpdatedAt: snap.noteUpdatedAt,
      noteVersion: snap.noteVersion,
    };
  }

  async setSessionNote(
    id: string,
    rawNote: unknown,
    rawExpectedNoteVersion: unknown,
  ): Promise<SetSessionNoteResult> {
    const initial = this.resolveCanonicalSessionOrRun(id);
    if (!initial || this.isSessionDeleting(initial.canonicalId)) {
      throw new HostError(
        `Session "${id}" not found.`,
        1,
        "SESSION_NOT_FOUND",
        "session",
        { sessionId: id },
      );
    }
    const normalizedNote = normalizeSessionNote(rawNote);
    const expectedNoteVersion = parseExpectedNoteVersion(
      rawExpectedNoteVersion,
    );
    const canonicalId = initial.canonicalId;
    return await this.ctx.sessionNoteDeleteMutex.run(canonicalId, () => {
      if (this.isSessionDeleting(canonicalId)) {
        throw new HostError(
          `Session "${id}" not found.`,
          1,
          "SESSION_NOT_FOUND",
          "session",
          { sessionId: id },
        );
      }
      const latest = this.resolveCanonicalSessionOrRun(canonicalId);
      if (!latest) {
        throw new HostError(
          `Session "${id}" not found.`,
          1,
          "SESSION_NOT_FOUND",
          "session",
          { sessionId: id },
        );
      }
      return Promise.resolve(
        this.ctx.state.setSessionNote(
          canonicalId,
          normalizedNote,
          expectedNoteVersion,
        ),
      );
    });
  }

  getSessionNoteHistory(
    id: string,
    params: SessionNoteHistoryParams = {},
  ): SessionNoteHistoryResponse {
    const resolved = this.resolveCanonicalSessionOrRun(id);
    if (!resolved || this.isSessionDeleting(resolved.canonicalId)) {
      throw new HostError(
        `Session "${id}" not found.`,
        1,
        "SESSION_NOT_FOUND",
        "session",
        { sessionId: id },
      );
    }
    return this.ctx.state.listSessionNoteEvents(resolved.canonicalId, params);
  }

  async inspectUnifiedSession(id: string): Promise<{
    readonly session: SessionDetail | Record<string, unknown>;
    readonly tools: readonly unknown[];
    readonly views: readonly unknown[];
    readonly run?: RunRecord;
  }> {
    const detail = this.ctx.sessionRegistry.getSessionDetail(id);
    if (detail) {
      const inspected = await this.ctx.sessionRegistry.inspectSession(
        detail.sessionId,
      );
      let run: RunRecord | undefined;
      if (detail.runId) {
        try {
          run = this.ctx.state.run(detail.runId);
        } catch {
          run = undefined;
        }
      }
      const noteSnap = this.ctx.state.getSessionNote(detail.sessionId);
      return {
        ...inspected,
        session: {
          ...inspected.session,
          note: noteSnap.note,
          noteUpdatedAt: noteSnap.noteUpdatedAt,
          noteVersion: noteSnap.noteVersion,
        },
        ...(run ? { run } : {}),
      };
    }
    try {
      const runId = this.ctx.state.resolveRunId(id);
      const run = this.ctx.state.run(runId);
      const noteSnap = this.ctx.state.getSessionNote(runId);
      return {
        session: {
          ...this.mapRunRecordToUnifiedSession(run),
          note: noteSnap.note,
          noteUpdatedAt: noteSnap.noteUpdatedAt,
          noteVersion: noteSnap.noteVersion,
        },
        tools: [],
        views: [],
        run,
      };
    } catch (cause) {
      if (
        cause instanceof HostError &&
        cause.message.startsWith("Ambiguous run ID prefix")
      ) {
        throw new HostError(
          cause.message,
          2,
          "AMBIGUOUS_SESSION_ID",
          "session",
          { sessionId: id },
        );
      }
      throw new HostError(
        `Session "${id}" not found.`,
        1,
        "SESSION_NOT_FOUND",
        "daemon",
      );
    }
  }

  async handleSessionsRemove(
    body: Record<string, unknown>,
    diagnostic: (text: string, progress?: boolean) => void,
  ): Promise<{
    readonly removedSessions: string[];
    readonly removedRuns: string[];
    readonly deletedOutputs: string[];
    readonly failed: Array<{ readonly id: string; readonly error: string }>;
  }> {
    const explicitIds = optionalStringArray(body, "ids");
    const deleteOutput = optionalBoolean(body, "deleteOutput") ?? false;
    const rawFilters =
      body.filters &&
      typeof body.filters === "object" &&
      !Array.isArray(body.filters)
        ? (body.filters as Record<string, unknown>)
        : undefined;

    if (
      explicitIds &&
      explicitIds.length > 0 &&
      rawFilters &&
      Object.keys(rawFilters).length > 0
    ) {
      syntax("Specify either explicit session IDs or filters, not both.");
    }

    let targetIds: string[];
    if (explicitIds && explicitIds.length > 0) {
      targetIds = [...new Set(explicitIds)];
    } else if (rawFilters && Object.keys(rawFilters).length > 0) {
      const app = optionalString(rawFilters, "app");
      const statusRaw = optionalString(rawFilters, "status");
      if (statusRaw !== undefined && !isSessionStatus(statusRaw)) {
        syntax(`Invalid Session status "${statusRaw}".`);
      }
      const since = optionalString(rawFilters, "since");
      const until = optionalString(rawFilters, "until");
      const listed = this.listUnifiedSessions({
        all: true,
        includeArchived: true,
        ...(app !== undefined ? { app } : {}),
        ...(statusRaw !== undefined && isSessionStatus(statusRaw)
          ? { status: statusRaw }
          : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
      });
      targetIds = listed.sessions.map((s) => String(s.sessionId));
    } else {
      syntax("session rm requires at least one SESSION_ID or filter.");
    }

    const removedSessions: string[] = [];
    const runIdsToRemove: string[] = [];
    const failed: Array<{ readonly id: string; readonly error: string }> = [];
    const acquiredTombstones: string[] = [];

    const hasPersistedRun = (runId: string): boolean => {
      try {
        this.ctx.state.run(runId);
        return true;
      } catch {
        return false;
      }
    };

    try {
      for (const id of targetIds) {
        const detail = this.ctx.sessionRegistry.getSessionDetail(id);
        if (detail) {
          const canonicalId = detail.sessionId;
          await this.acquireDeleteTombstone(canonicalId);
          let keepTombstone = false;
          try {
            const res =
              await this.ctx.sessionRegistry.removeSession(canonicalId);
            if (res.removed) {
              keepTombstone = true;
              acquiredTombstones.push(canonicalId);
              removedSessions.push(canonicalId);
              if (res.runId && hasPersistedRun(res.runId)) {
                runIdsToRemove.push(res.runId);
              } else {
                this.ctx.state.transaction(() => {
                  this.ctx.state.deleteSessionNotes(canonicalId);
                });
              }
            }
          } catch (cause) {
            failed.push({ id, error: message(cause) });
          } finally {
            if (!keepTombstone) {
              await this.releaseDeleteTombstone(canonicalId);
            }
          }
          continue;
        }
        try {
          const runId = this.ctx.state.resolveRunId(id);
          await this.acquireDeleteTombstone(runId);
          acquiredTombstones.push(runId);
          runIdsToRemove.push(runId);
        } catch (cause) {
          failed.push({ id, error: message(cause) });
        }
      }

      let removedRuns: string[] = [];
      let deletedOutputs: string[] = [];
      const uniqueRunIds = [...new Set(runIdsToRemove)].filter(hasPersistedRun);

      if (uniqueRunIds.length > 0) {
        const runResult = (await this.ctx.handleRunsRemove(
          { ids: uniqueRunIds, deleteOutput },
          diagnostic,
        )) as {
          removed?: string[];
          unmountedPaths?: string[];
          failed?: Array<{ id: string; error: string }>;
        };
        removedRuns = runResult.removed ?? [];
        deletedOutputs = runResult.unmountedPaths ?? [];
        if (runResult.failed) {
          for (const item of runResult.failed) {
            failed.push({ id: item.id, error: item.error });
          }
        }
      }

      return { removedSessions, removedRuns, deletedOutputs, failed };
    } finally {
      for (const id of acquiredTombstones) {
        await this.releaseDeleteTombstone(id);
      }
    }
  }
}
