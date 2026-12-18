import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { EmbedAttachment } from "../daemon-embed-session.js";
import type { RunRecord } from "../state.js";
import { readPrivate, writePrivate } from "../swarm-files.js";
import {
  SESSIONS_PERSIST_FILE,
  SessionRegistryError,
  formatError,
  isRecord,
  isSessionStatus,
  isSessionTerminal,
  isStatusReason,
  type InternalSession,
  type PersistedSessionRecord,
  type PersistedSessionsFile,
  type SessionCheckpoint,
  type SessionMode,
  type SessionOrigin,
  type SessionRegistryOptions,
  type SessionStatus,
} from "./types.js";

export interface SessionPersistenceHost {
  readonly stateDir: string;
  readonly sessions: Map<string, InternalSession>;
  readonly maxPersistedTerminalSessions: number;
  readonly maxPersistedSessionsBytes: number;
  readonly getRunRecord: ((runId: string) => RunRecord | undefined) | undefined;
  readonly getPendingDraftFn: SessionRegistryOptions["getPendingDraft"];
  readonly isProcessAlive: (pid: number) => boolean;
  readonly onDiagnostic: (text: string) => void;
  nowMs(): number;
}

export class SessionPersistenceService {
  private persistChain: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: SessionPersistenceHost) {}

  /** Restore observations without inferring an App crash from lost control. */
  async init(): Promise<void> {
    let raw: unknown;
    try {
      raw = await readPrivate<unknown>(
        join(this.ctx.stateDir, "swarm-daemon"),
        SESSIONS_PERSIST_FILE,
      );
    } catch (cause) {
      this.ctx.onDiagnostic(
        `[session] Cannot restore sessions: ${formatError(cause)}`,
      );
      if (cause instanceof SyntaxError) {
        throw new SessionRegistryError(
          "INVALID_SESSION_STATE",
          `Invalid persisted session state JSON: ${cause.message}`,
        );
      }
      throw cause;
    }
    if (raw === undefined) return;
    if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.sessions)) {
      throw new SessionRegistryError(
        "INVALID_SESSION_STATE",
        "Invalid or unsupported persisted session state.",
      );
    }
    const now = new Date().toISOString();
    let changed = false;
    const loadedSessions = new Map<string, InternalSession>();

    for (const item of raw.sessions) {
      if (
        !isRecord(item) ||
        typeof item.sessionId !== "string" ||
        item.sessionId.trim().length === 0 ||
        !isSessionStatus(item.status) ||
        (item.reason !== undefined && !isStatusReason(item.reason)) ||
        (item.runId !== undefined &&
          item.runId !== null &&
          typeof item.runId !== "string")
      ) {
        throw new SessionRegistryError(
          "INVALID_SESSION_STATE",
          "Invalid persisted session status or reason.",
        );
      }
      const canonicalId = item.sessionId.trim();
      const rawRunId =
        typeof item.runId === "string" && item.runId.trim().length > 0
          ? item.runId.trim()
          : null;
      const mode: SessionMode = item.mode === "exec" ? "exec" : "open";
      const origin: SessionOrigin = item.origin === "cli" ? "cli" : "daemon";
      const persistedStatus = item.status;

      const pid = typeof item.pid === "number" ? item.pid : null;
      const alive = pid !== null && this.ctx.isProcessAlive(pid);

      let nextStatus: SessionStatus = persistedStatus;
      let errorMsg: string | null =
        typeof item.error === "string" ? item.error : null;
      let reason = isStatusReason(item.reason) ? item.reason : undefined;
      let recordChanged = false;
      const run = rawRunId ? this.ctx.getRunRecord?.(rawRunId) : undefined;
      const shutdownIntent = reason?.code === "daemon_shutdown";
      if (run && !isSessionTerminal(persistedStatus)) {
        const externalInterrupt =
          run.appExitCode === 3221225786 || run.appExitCode === -1073741510;
        nextStatus = externalInterrupt
          ? "interrupted"
          : run.status === "failed"
            ? "crashed"
            : "finished";
        reason = {
          code: externalInterrupt
            ? "external_interrupt"
            : run.status === "succeeded"
              ? "completed"
              : run.status === "cancelled"
                ? "user_cancelled"
                : "app_error",
          source: "startup_probe",
          observedAt: now,
          exitCode: run.appExitCode,
        };
        if (
          run.status === "cancelled" &&
          (shutdownIntent || run.error?.message === "Daemon shutting down.")
        ) {
          reason = { ...reason, code: "daemon_shutdown" };
        }
        errorMsg =
          run.status === "failed" || externalInterrupt
            ? (run.error?.message ?? errorMsg)
            : null;
        recordChanged = true;
        changed = true;
      } else if (!isSessionTerminal(persistedStatus)) {
        nextStatus = alive ? "disconnected" : "interrupted";
        reason = {
          code:
            reason?.code === "daemon_shutdown"
              ? "daemon_shutdown"
              : alive
                ? "daemon_restart_lost_ipc"
                : "daemon_restart_lost_process",
          source: "startup_probe",
          observedAt: now,
        };
        errorMsg = alive
          ? "Session control was lost after daemon restart; the process may still be running."
          : "Session was interrupted before its exit could be confirmed.";
        recordChanged = true;
        changed = true;
      }

      const checkpoints: SessionCheckpoint[] = Array.isArray(item.checkpoints)
        ? item.checkpoints
            .filter(isRecord)
            .filter(
              (cp) =>
                typeof cp.bundleCid === "string" &&
                typeof cp.revision === "number",
            )
            .map((cp) => ({
              bundleCid: cp.bundleCid as string,
              revision: cp.revision as number,
              createdAt: typeof cp.createdAt === "string" ? cp.createdAt : now,
            }))
        : [];

      const openedAt = typeof item.openedAt === "string" ? item.openedAt : now;
      const sourceUpdatedAt =
        typeof item.updatedAt === "string" ? item.updatedAt : now;

      const targetValue = typeof item.target === "string" ? item.target : null;
      const bundleCidValue =
        typeof item.bundleCid === "string" ? item.bundleCid : null;
      const appCidValue = typeof item.appCid === "string" ? item.appCid : null;
      const restoredPendingDraft =
        mode === "open"
          ? (this.ctx.getPendingDraftFn?.({
              target: targetValue,
              bundleCid: bundleCidValue,
              appCid: appCidValue,
            }) ?? null)
          : null;

      const session: InternalSession = {
        sessionId: canonicalId,
        uiToken: randomBytes(32).toString("hex"),
        mode,
        origin,
        status: nextStatus,
        ...(reason ? { reason } : {}),
        endedAt: isSessionTerminal(nextStatus)
          ? typeof item.endedAt === "string"
            ? item.endedAt
            : (run?.endedAt ?? now)
          : null,
        ...(typeof item.saved === "boolean" ? { saved: item.saved } : {}),
        ...(typeof item.outputCid === "string"
          ? { outputCid: item.outputCid }
          : run?.outputCid
            ? { outputCid: run.outputCid }
            : {}),
        target: targetValue,
        swarm: null,
        bundleCid: bundleCidValue,
        appCid: appCidValue,
        assetsBundleCids: [],
        primaryAssetsBundleCid: null,
        resolvedAssetBundles: new Map(),
        inlineAssetViews: new Map(),
        assetsBundleResolvedRoots: new Set(),
        invalidAssetRootViewUris: new Set(),
        assetsBundleResolvedForAppCid: null,
        runId: rawRunId,
        readOnly: typeof item.readOnly === "boolean" ? item.readOnly : false,
        webUrl: typeof item.webUrl === "string" ? item.webUrl : null,
        mcpUrl: typeof item.mcpUrl === "string" ? item.mcpUrl : null,
        viewUri: typeof item.viewUri === "string" ? item.viewUri : null,
        pid,
        revision: typeof item.revision === "number" ? item.revision : null,
        checkpoints,
        openedAt,
        updatedAt: recordChanged ? now : sourceUpdatedAt,
        error: errorMsg,
        allTools: [],
        views: [],
        declaredResources: new Set<string>(),
        supportsOpenSave: mode === "open",
        toolsLoaded: false,
        attachedViewports: new Map<string, number>(),
        attachedBrowserClients: new Set<string>(),
        embeddedViewports: new Map<string, EmbedAttachment>(),
        childEmbedIds: new Set<string>(),
        ephemeralLifecycle: { kind: "managed" },
        openedAtMs: Number.isFinite(Date.parse(openedAt))
          ? Date.parse(openedAt)
          : this.ctx.nowMs(),
        hasEverAttachedClient: false,
        lastActivityAt: this.ctx.nowMs(),
        detachedAt: null,
        backgroundRetention: null,
        lifecycleEpoch: 0,
        userCloseRequested: false,
        lastUserCloseEpoch: -1,
        userCloseInFlightCount: 0,
        reclaimInProgress: false,
        usedConsoleReservedSlot: false,
        lastMemorySample: null,
        pendingKillReasonCode: null,
        pendingKillError: null,
        confirmedCid: bundleCidValue,
        dirty: false,
        pendingDraft: restoredPendingDraft,
        cliCapabilities: new Set<string>(),
        cliAckWaiters: [],
        cliCloseWaiters: [],
        reuseKey: null,
        targetBaseCid: null,
        eventSeq: 0,
        eventListeners: new Set(),
        exitCode: nextStatus === "crashed" ? 1 : null,
        exitWaiters: new Set(),
      };

      loadedSessions.set(canonicalId, session);
    }

    if (changed) {
      const payload = this.buildPersistedPayload(loadedSessions.values());
      try {
        await writePrivate(
          join(this.ctx.stateDir, "swarm-daemon"),
          SESSIONS_PERSIST_FILE,
          payload,
        );
      } catch (cause) {
        this.ctx.onDiagnostic(
          `[session] Failed to persist updated sessions.json: ${formatError(cause)}`,
        );
        throw new SessionRegistryError(
          "INVALID_SESSION_STATE",
          `Failed to persist updated session state: ${formatError(cause)}`,
        );
      }
    }

    this.ctx.sessions.clear();
    for (const [id, session] of loadedSessions) {
      this.ctx.sessions.set(id, session);
    }
  }

  buildPersistedPayload(
    sessions: Iterable<InternalSession>,
  ): PersistedSessionsFile {
    const active: InternalSession[] = [];
    const terminal: InternalSession[] = [];
    for (const s of sessions) {
      if (isSessionTerminal(s.status)) {
        terminal.push(s);
      } else {
        active.push(s);
      }
    }
    const sortKey = (s: InternalSession): string => s.endedAt ?? s.updatedAt;
    terminal.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
    const keptTerminal = terminal.slice(
      0,
      this.ctx.maxPersistedTerminalSessions,
    );

    const toRecord = (s: InternalSession): PersistedSessionRecord => ({
      sessionId: s.sessionId,
      mode: s.mode,
      origin: s.origin,
      status: s.status,
      target: s.target,
      bundleCid: s.bundleCid,
      appCid: s.appCid,
      runId: s.runId,
      readOnly: s.readOnly,
      webUrl: s.webUrl,
      mcpUrl: s.mcpUrl,
      viewUri: s.viewUri,
      pid: s.pid,
      revision: s.revision,
      checkpoints: s.checkpoints.slice(-50),
      openedAt: s.openedAt,
      updatedAt: s.updatedAt,
      ...(s.error !== undefined ? { error: s.error } : {}),
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.endedAt !== undefined ? { endedAt: s.endedAt } : {}),
      ...(s.saved !== undefined ? { saved: s.saved } : {}),
      ...(s.outputCid !== undefined ? { outputCid: s.outputCid } : {}),
    });

    const activeRecords = active.map(toRecord);
    const terminalRecords = keptTerminal.map(toRecord);

    // Guarantee serialized sessions.json stays strictly below readPrivate's 2 MiB limit.
    let payload: PersistedSessionsFile = {
      v: 1,
      sessions: [...activeRecords, ...terminalRecords],
    };
    while (
      terminalRecords.length > 0 &&
      Buffer.byteLength(JSON.stringify(payload), "utf8") >
        this.ctx.maxPersistedSessionsBytes
    ) {
      terminalRecords.pop();
      payload = {
        v: 1,
        sessions: [...activeRecords, ...terminalRecords],
      };
    }
    return payload;
  }

  pruneExcessTerminalSessions(): void {
    const terminal: InternalSession[] = [];
    for (const s of this.ctx.sessions.values()) {
      if (isSessionTerminal(s.status)) {
        terminal.push(s);
      }
    }
    if (terminal.length <= this.ctx.maxPersistedTerminalSessions) return;
    const sortKey = (s: InternalSession): string => s.endedAt ?? s.updatedAt;
    terminal.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
    for (const stale of terminal.slice(this.ctx.maxPersistedTerminalSessions)) {
      this.ctx.sessions.delete(stale.sessionId);
    }
  }

  persist(): Promise<void> {
    this.pruneExcessTerminalSessions();
    const payload = this.buildPersistedPayload(this.ctx.sessions.values());
    this.persistChain = this.persistChain
      .then(() =>
        writePrivate(
          join(this.ctx.stateDir, "swarm-daemon"),
          SESSIONS_PERSIST_FILE,
          payload,
        ),
      )
      .catch((cause: unknown) => {
        this.ctx.onDiagnostic(
          `[session] Failed to persist sessions.json: ${formatError(cause)}`,
        );
      });
    return this.persistChain;
  }
}
