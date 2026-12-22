import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  IPAB_BACKGROUND_RETENTION_CAPABILITY,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
} from "@ipab/app-protocol";
import {
  IPAB_MCP_CHANNEL_NAME,
  IPAB_RETENTION_REQUEST_ID_MAX_CHARS,
  IPAB_WEB_CHANNEL_NAME,
  isIpabWebChannelMetadata,
  isRetentionReleaseFrame,
  isRetentionSetFrame,
  isShutdownResponseFrame,
  type RetentionResponseFrame,
  type ShutdownCancelFrame,
  type ShutdownRequestFrame,
  type ShutdownResponseFrame,
} from "@ipab/app-protocol/protocol";
import { requestFrame, type Reply } from "../context.js";
import type { PreparedRun } from "../daemon-client.js";
import { HostError } from "../host-error.js";
import type {
  ContextRetentionHandler,
  ContextServer,
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "../ipc.js";
import { ExecutionLogs } from "../logs.js";
import { killProcessTreeAsync } from "../process-kill.js";
import {
  beginShutdownSpan,
  endShutdownSpan,
  recordShutdownTrace,
} from "../shutdown-trace.js";
import {
  DEFAULT_SHUTDOWN_NEGOTIATION_TIMEOUT_MS,
  formatError,
  isRecord,
  type ManagedAppReadyResult,
  type ManagedDaemonApp,
  type ManagedDaemonAppExit,
  type ManagedDaemonAppProcessExit,
  type ManagedDaemonAppShutdownParams,
  type SessionRunHost,
} from "./types.js";

const MAX_HOST_RETENTION_TTL_MS = 604_800_000;

function hasRetentionControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function extractFallbackRetentionHeader(frame: unknown): {
  readonly kind: "lifecycle.retention.set" | "lifecycle.retention.release";
  readonly requestId: string;
} | null {
  if (!isRecord(frame)) return null;
  if (
    frame.version !== 1 ||
    (frame.kind !== "lifecycle.retention.set" &&
      frame.kind !== "lifecycle.retention.release")
  ) {
    return null;
  }
  if (
    typeof frame.requestId !== "string" ||
    frame.requestId.trim().length === 0 ||
    frame.requestId.length > IPAB_RETENTION_REQUEST_ID_MAX_CHARS ||
    hasRetentionControlChars(frame.requestId)
  ) {
    return null;
  }
  return {
    kind: frame.kind,
    requestId: frame.requestId,
  };
}

export function startInProcessManagedApp(
  runHost: SessionRunHost,
  prepared: PreparedRun,
  options: {
    readonly sessionId: string;
    readonly openBrowser?: boolean;
    readonly daemonPort?: number | null;
    readonly graceMs: number;
    readonly onDiagnostic: (text: string) => void;
    readonly extraChannels?: ReadonlyMap<string, KernelChannelHandler>;
    readonly retentionHandler?: ContextRetentionHandler;
    readonly spawnChild?: (
      command: string,
      args: readonly string[],
      spawnOptions: SpawnOptions,
    ) => ChildProcess;
  },
): ManagedDaemonApp {
  const spawnFn =
    options.spawnChild ??
    ((command: string, args: readonly string[], spawnOptions: SpawnOptions) =>
      spawn(command, [...args], { ...spawnOptions, windowsHide: true }));

  const appArgv = [...prepared.argv];

  let resolveReady!: (readyResult: ManagedAppReadyResult) => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  const ready = new Promise<ManagedAppReadyResult>((res, rej) => {
    resolveReady = (readyResult) => {
      if (!readySettled) {
        readySettled = true;
        res(readyResult);
      }
    };
    rejectReady = (err) => {
      if (!readySettled) {
        readySettled = true;
        rej(err);
      }
    };
  });
  ready.catch(() => {});

  let resolveProcessExited!: (exit: ManagedDaemonAppProcessExit) => void;
  let processExitSettled = false;
  const processExited = new Promise<ManagedDaemonAppProcessExit>((res) => {
    resolveProcessExited = res;
  });
  const settleProcessExit = (obs: ManagedDaemonAppProcessExit): void => {
    if (processExitSettled) return;
    processExitSettled = true;
    resolveProcessExited(obs);
  };

  let resolveExited!: (exit: ManagedDaemonAppExit) => void;
  const exited = new Promise<ManagedDaemonAppExit>((res) => {
    resolveExited = res;
  });

  const useContextServer = typeof runHost.attachContextServer === "function";
  let contextServer: ContextServer | undefined;
  let mcpChannelEndpoint: KernelChannelEndpoint | undefined;
  let childSupportsShutdownFrames = false;
  let openSessionActivated = false;
  let pendingShutdown:
    | {
        readonly requestId: string;
        readonly promise: Promise<ShutdownResponseFrame | null>;
        readonly settle: (response: ShutdownResponseFrame | null) => void;
      }
    | undefined;

  const ipcRequests = new Map<number, AbortController>();
  const ipcTasks = new Set<Promise<void>>();
  let logFailed = false;
  let executionLogs: ExecutionLogs | undefined;
  const earlyLogChunks: Array<{
    readonly stream: "stdout" | "stderr";
    readonly chunk: Buffer;
  }> = [];
  let earlyLogBytes = 0;
  const MAX_EARLY_LOG_BYTES = 256 * 1024;
  const logsReady: Promise<void> = prepared.logConfig.enabled
    ? ExecutionLogs.create(
        prepared.logConfig.stateDir,
        prepared.logConfig.runId,
      )
        .then((opened) => {
          executionLogs = opened;
          for (const pending of earlyLogChunks.splice(0)) {
            opened.enqueue(pending.stream, pending.chunk);
          }
          earlyLogBytes = 0;
        })
        .catch(() => {
          logFailed = true;
          earlyLogChunks.length = 0;
          earlyLogBytes = 0;
        })
    : Promise.resolve();
  const appendLogChunk = (
    stream: "stdout" | "stderr",
    chunk: Buffer,
    source?: Readable | null,
  ): void => {
    if (!prepared.logConfig.enabled || logFailed) return;
    if (executionLogs) {
      executionLogs.enqueue(stream, chunk, source);
      return;
    }
    if (earlyLogBytes + chunk.byteLength <= MAX_EARLY_LOG_BYTES) {
      earlyLogChunks.push({ stream, chunk });
      earlyLogBytes += chunk.byteLength;
    }
  };
  let child: ChildProcess | undefined;
  let ipcClosed = false;
  let fatalError: Error | undefined;
  let cancellation = 0;
  let killReason: string | undefined;
  let runCancelStarted = false;
  let finalizeStarted = false;
  let childExited = false;

  const sendIpcFrame = (
    frame:
      | Reply
      | ShutdownRequestFrame
      | ShutdownCancelFrame
      | RetentionResponseFrame,
    callback?: (error: Error | null) => void,
  ) => {
    if (child?.connected) {
      child.send(frame, (error) => {
        if (callback) {
          callback(error);
        } else if (error && !ipcClosed) {
          terminateChild(false, error);
        }
      });
    } else {
      callback?.(new HostError("IPAB child IPC channel is disconnected."));
    }
  };

  const requestFallbackShutdown = (
    params: ManagedDaemonAppShutdownParams,
  ): Promise<ShutdownResponseFrame | null> => {
    if (ipcClosed || !child?.connected || params.signal?.aborted) {
      return Promise.resolve(null);
    }
    if (pendingShutdown?.requestId === params.requestId) {
      return pendingShutdown.promise;
    }
    if (pendingShutdown) {
      pendingShutdown.settle(null);
    }
    const rawGraceMs = Number.isFinite(params.graceMs)
      ? Math.trunc(params.graceMs)
      : DEFAULT_SHUTDOWN_NEGOTIATION_TIMEOUT_MS;
    const graceMs = Math.min(
      IPAB_SHUTDOWN_GRACE_MAX_MS,
      Math.max(IPAB_SHUTDOWN_GRACE_MIN_MS, rawGraceMs),
    );
    const frame: ShutdownRequestFrame = {
      version: 1,
      kind: "lifecycle.shutdown.request",
      requestId: params.requestId,
      reason: params.reason,
      graceMs,
      requestedAt: params.requestedAt ?? new Date().toISOString(),
    };
    let settled = false;
    let onAbort: (() => void) | undefined;
    let resolvePromise!: (response: ShutdownResponseFrame | null) => void;
    const settle = (response: ShutdownResponseFrame | null) => {
      if (settled) return;
      settled = true;
      if (params.signal && onAbort) {
        params.signal.removeEventListener("abort", onAbort);
      }
      if (pendingShutdown?.requestId === params.requestId) {
        pendingShutdown = undefined;
      }
      resolvePromise(response);
    };
    const promise = new Promise<ShutdownResponseFrame | null>((resolve) => {
      resolvePromise = resolve;
    });
    pendingShutdown = {
      requestId: params.requestId,
      promise,
      settle,
    };
    if (params.signal) {
      onAbort = () => {
        cancelFallbackShutdown(params.requestId);
      };
      params.signal.addEventListener("abort", onAbort, { once: true });
    }
    sendIpcFrame(frame, (error) => {
      if (error) {
        settle(null);
      }
    });
    return promise;
  };

  const cancelFallbackShutdown = (requestId: string): void => {
    if (pendingShutdown?.requestId === requestId) {
      pendingShutdown.settle(null);
    }
    if (ipcClosed || !child?.connected) {
      return;
    }
    const cancelFrame: ShutdownCancelFrame = {
      version: 1,
      kind: "lifecycle.shutdown.cancel",
      requestId,
    };
    sendIpcFrame(cancelFrame, () => {});
  };

  const terminateChild = (cancel: boolean, error?: Error) => {
    if (cancel) {
      if (!cancellation) cancellation = 130;
    } else if (error) {
      fatalError ??= error;
    }
    if (error) {
      for (const req of ipcRequests.values()) req.abort(error);
    }
    // Never silently escalate to SIGKILL in graceful/termination paths;
    // only explicit managedApp.kill() invokes killProcessTree.
    if (
      child &&
      !childExited &&
      child.exitCode === null &&
      child.signalCode === null &&
      error
    ) {
      child.kill("SIGTERM");
    }
  };

  const reply = (frame: Reply) => {
    sendIpcFrame(frame);
  };

  const onMessage = (frame: unknown) => {
    // Intercept ShutdownResponseFrame BEFORE generic requestFrame() validation.
    if (isShutdownResponseFrame(frame)) {
      if (pendingShutdown && pendingShutdown.requestId === frame.requestId) {
        pendingShutdown.settle(frame);
      }
      return;
    }
    const retentionHeader = extractFallbackRetentionHeader(frame);
    if (retentionHeader) {
      const sendRetentionReply = (replyFrame: RetentionResponseFrame): void => {
        sendIpcFrame(replyFrame, () => {});
      };
      if (ipcClosed) {
        sendRetentionReply({
          version: 1,
          kind: "lifecycle.retention.response",
          requestId: retentionHeader.requestId,
          ok: false,
          code: "OPERATION_FAILED",
          error: "Context server is closed.",
        });
        return;
      }
      const handler = options.retentionHandler;
      if (!handler) {
        sendRetentionReply({
          version: 1,
          kind: "lifecycle.retention.response",
          requestId: retentionHeader.requestId,
          ok: false,
          code: "OPERATION_FAILED",
          error:
            "Background retention is not supported in this execution mode.",
        });
        return;
      }
      if (retentionHeader.kind === "lifecycle.retention.set") {
        if (!isRetentionSetFrame(frame, MAX_HOST_RETENTION_TTL_MS)) {
          sendRetentionReply({
            version: 1,
            kind: "lifecycle.retention.response",
            requestId: retentionHeader.requestId,
            ok: false,
            code: "VALIDATION_ERROR",
            error:
              "Invalid background retention request (reason or ttlMs out of bounds).",
          });
          return;
        }
        const controller = new AbortController();
        const task = Promise.resolve()
          .then(() =>
            handler.set(
              {
                reason: frame.reason,
                ...(frame.ttlMs !== undefined ? { ttlMs: frame.ttlMs } : {}),
              },
              controller.signal,
            ),
          )
          .then(
            (retention) => {
              if (ipcClosed) return;
              sendRetentionReply({
                version: 1,
                kind: "lifecycle.retention.response",
                requestId: retentionHeader.requestId,
                ok: true,
                retention,
              });
            },
            (error: unknown) => {
              if (ipcClosed) return;
              const code =
                error instanceof IpabAbiError
                  ? error.code
                  : error instanceof HostError
                    ? error.code
                    : "OPERATION_FAILED";
              sendRetentionReply({
                version: 1,
                kind: "lifecycle.retention.response",
                requestId: retentionHeader.requestId,
                ok: false,
                code,
                error: formatError(error),
              });
            },
          )
          .finally(() => {
            ipcTasks.delete(task);
          });
        ipcTasks.add(task);
        return;
      }
      if (!isRetentionReleaseFrame(frame)) {
        sendRetentionReply({
          version: 1,
          kind: "lifecycle.retention.response",
          requestId: retentionHeader.requestId,
          ok: false,
          code: "VALIDATION_ERROR",
          error: "Invalid background retention release request.",
        });
        return;
      }
      const controller = new AbortController();
      const task = Promise.resolve()
        .then(() => handler.release(controller.signal))
        .then(
          () => {
            if (ipcClosed) return;
            sendRetentionReply({
              version: 1,
              kind: "lifecycle.retention.response",
              requestId: retentionHeader.requestId,
              ok: true,
              retention: null,
            });
          },
          (error: unknown) => {
            if (ipcClosed) return;
            const code =
              error instanceof IpabAbiError
                ? error.code
                : error instanceof HostError
                  ? error.code
                  : "OPERATION_FAILED";
            sendRetentionReply({
              version: 1,
              kind: "lifecycle.retention.response",
              requestId: retentionHeader.requestId,
              ok: false,
              code,
              error: formatError(error),
            });
          },
        )
        .finally(() => {
          ipcTasks.delete(task);
        });
      ipcTasks.add(task);
      return;
    }
    if (!requestFrame(frame)) {
      terminateChild(false, new HostError("Invalid IPAB context frame."));
      return;
    }
    if (ipcClosed) {
      reply({
        version: 1,
        kind: "rpc.reply",
        id: frame.id,
        error: "Context server is closed.",
        errorCode: "OPERATION_FAILED",
      });
      return;
    }
    if (frame.operation === "cancel") {
      ipcRequests
        .get(Number(frame.args))
        ?.abort(new HostError("Context operation cancelled."));
      return;
    }
    if (ipcRequests.size >= 32 || ipcRequests.has(frame.id)) {
      terminateChild(
        false,
        new HostError("Context request capacity or identity violation."),
      );
      return;
    }
    if (frame.operation === "handshake" && isRecord(frame.args)) {
      const clientCaps = frame.args.clientCapabilities;
      childSupportsShutdownFrames =
        Array.isArray(clientCaps) &&
        clientCaps.some((cap) => cap === IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY);
    }
    const controller = new AbortController();
    ipcRequests.set(frame.id, controller);
    const task = runHost
      .runIpc(prepared.runId, frame.operation, frame.args, controller.signal)
      .then(
        (result) => {
          if (frame.operation === "beginOpenSession") {
            openSessionActivated = true;
          }
          let outResult = result;
          if (
            frame.operation === "handshake" &&
            isRecord(result) &&
            Array.isArray(result.capabilities)
          ) {
            const caps = [...(result.capabilities as unknown[])];
            if (!caps.includes(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY)) {
              caps.push(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY);
            }
            if (
              options.retentionHandler &&
              !caps.includes(IPAB_BACKGROUND_RETENTION_CAPABILITY)
            ) {
              caps.push(IPAB_BACKGROUND_RETENTION_CAPABILITY);
            }
            outResult = {
              ...result,
              capabilities: caps,
            };
          }
          reply({
            version: 1,
            kind: "rpc.reply",
            id: frame.id,
            result: outResult,
          });
        },
        (error: unknown) => {
          const errorCode =
            error instanceof IpabAbiError
              ? error.code
              : error instanceof HostError
                ? error.code
                : undefined;
          reply({
            version: 1,
            kind: "rpc.reply",
            id: frame.id,
            error: formatError(error),
            ...(errorCode ? { errorCode } : {}),
          });
        },
      )
      .finally(() => {
        ipcRequests.delete(frame.id);
        ipcTasks.delete(task);
      });
    ipcTasks.add(task);
  };

  const finalize = (
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ) => {
    if (finalizeStarted) return;
    finalizeStarted = true;
    childExited = true;
    pendingShutdown?.settle(null);
    if (spawnError) fatalError ??= spawnError;

    ipcClosed = true;
    child?.off("message", onMessage);
    const drainError = new HostError(
      cancellation ? "Session app cancelled." : "Session app finished.",
      cancellation || 1,
      cancellation ? "CANCELLED" : "CLOSED",
      "execution",
    );
    for (const req of ipcRequests.values()) req.abort(drainError);

    if (!readySettled) {
      if (
        useContextServer &&
        !spawnError &&
        !fatalError &&
        (prepared.origin === "exec" || (code === 0 && !signal))
      ) {
        resolveReady({ kind: "exited", code, signal });
      } else {
        rejectReady(
          spawnError ??
            fatalError ??
            new HostError(
              `App exited before opening ${IPAB_MCP_CHANNEL_NAME} channel (code=${String(code)}, signal=${String(signal)}).`,
              code ?? 1,
              "APP_EXITED_EARLY",
              "execution",
            ),
        );
      }
    }

    void (async () => {
      const tFinStart = beginShutdownSpan();
      const tLogs = tFinStart;
      await logsReady;
      if (executionLogs) {
        await executionLogs.close().catch(() => {
          logFailed = true;
        });
      }
      endShutdownSpan(tLogs, {
        sessionId: options.sessionId,
        runId: prepared.runId,
        operation: "managed_finalize",
        phase: "logs_drain",
        ok: !logFailed,
      });
      const tCtx = beginShutdownSpan();
      if (contextServer) {
        await contextServer.close().catch(() => {});
      }
      endShutdownSpan(tCtx, {
        sessionId: options.sessionId,
        runId: prepared.runId,
        operation: "managed_finalize",
        phase: "context_close",
        ok: true,
      });
      const tIpc = beginShutdownSpan();
      const ipcCount = ipcTasks.size;
      await Promise.allSettled([...ipcTasks]);
      endShutdownSpan(tIpc, {
        sessionId: options.sessionId,
        runId: prepared.runId,
        operation: "managed_finalize",
        phase: "ipc_tasks_drain",
        count: ipcCount,
        ok: true,
      });
      let exitCode: number;
      let outputCid: string | null;
      let runCancelled = cancellation !== 0;
      let runErrorMessage: string | null = fatalError
        ? formatError(fatalError)
        : null;
      const tRunHost = beginShutdownSpan();
      let runHostOk = true;
      try {
        if (cancellation) {
          runCancelStarted = true;
          const cancelled = await runHost.cancelRun(prepared.runId, {
            exitCode: cancellation,
            reason:
              killReason ??
              (fatalError ? formatError(fatalError) : "Session cancelled."),
          });
          exitCode = cancelled.exitCode;
          outputCid = null;
          runCancelled = true;
          runErrorMessage = cancelled.record.error?.message ?? runErrorMessage;
        } else {
          const finished = await runHost.finishRun(prepared.runId, {
            code,
            signal,
            ...(fatalError ? { fatalError: formatError(fatalError) } : {}),
            ...(prepared.logConfig.enabled
              ? { logComplete: !(logFailed || executionLogs?.failed) }
              : {}),
          });
          exitCode = finished.exitCode;
          outputCid = finished.record.outputCid ?? null;
          if (finished.record.status === "cancelled") {
            runCancelled = true;
          }
          runErrorMessage = finished.record.error?.message ?? runErrorMessage;
        }
      } catch (finishError) {
        runHostOk = false;
        const finishMessage = formatError(finishError);
        options.onDiagnostic(
          `[session][${options.sessionId}] Failed to finalize run ${prepared.runId}: ${finishMessage}`,
        );
        exitCode = code !== null && code !== 0 ? code : 1;
        outputCid = null;
        runErrorMessage = runErrorMessage
          ? `${runErrorMessage}; run finalization failed: ${finishMessage}`
          : `Run finalization failed: ${finishMessage}`;
      }
      endShutdownSpan(tRunHost, {
        sessionId: options.sessionId,
        runId: prepared.runId,
        operation: "managed_finalize",
        phase: cancellation ? "cancel_run" : "finish_run",
        ok: runHostOk,
      });
      endShutdownSpan(tFinStart, {
        sessionId: options.sessionId,
        runId: prepared.runId,
        operation: "managed_finalize",
        phase: "exited_resolved",
        ok: runHostOk,
        detail: `code=${String(code)},signal=${String(signal)}`,
      });
      resolveExited({
        code,
        signal,
        exitCode,
        cancelled: runCancelled,
        outputCid,
        error: runErrorMessage,
      });
    })();
  };

  try {
    child = spawnFn(
      process.execPath,
      [
        fileURLToPath(new URL("../../dist/child.js", import.meta.url)),
        prepared.entryPath,
        ...appArgv,
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: { ...process.env },
        serialization: "advanced",
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
      },
    );
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    settleProcessExit({
      code: null,
      signal: null,
      spawnError: formatError(err),
    });
    finalize(null, null, err);
    return {
      pid: null,
      ready,
      processExited,
      exited,
      close: async () => {
        await exited;
      },
    };
  }

  if (useContextServer) {
    let primaryInterface: "mcp" | "web" | null = null;
    const isLiveChildForStartup = (): boolean =>
      child.connected !== false &&
      !finalizeStarted &&
      !processExitSettled &&
      cancellation === 0 &&
      !fatalError &&
      child.exitCode === null &&
      child.signalCode === null;

    const claimPrimaryInterface = (
      kind: "mcp" | "web",
      signal: AbortSignal,
    ): void => {
      if (signal.aborted || !isLiveChildForStartup()) {
        throw new IpabAbiError(
          "OPERATION_ABORTED",
          `Cannot open primary "${kind}" interface for an inactive or cancelled session.`,
        );
      }
      if (primaryInterface === kind) {
        throw new IpabAbiError(
          "CHANNEL_ALREADY_OPEN",
          `Primary "${kind}" interface has already been opened for this session.`,
        );
      }
      if (primaryInterface !== null) {
        throw new IpabAbiError(
          "CHANNEL_FORBIDDEN",
          `Cannot open "${kind}" interface after "${primaryInterface}" primary interface has already been claimed.`,
        );
      }
      primaryInterface = kind;
    };

    const channels = new Map<string, KernelChannelHandler>([
      [
        IPAB_MCP_CHANNEL_NAME,
        {
          onOpen(endpoint, ctx) {
            claimPrimaryInterface("mcp", ctx.signal);
            mcpChannelEndpoint = endpoint;
            resolveReady({
              kind: "channel",
              endpoint,
              ...(ctx.metadata !== undefined ? { metadata: ctx.metadata } : {}),
            });
          },
        },
      ],
    ]);
    if (prepared.origin === "exec") {
      channels.set(IPAB_WEB_CHANNEL_NAME, {
        onOpen(_endpoint, ctx) {
          if (!isIpabWebChannelMetadata(ctx.metadata)) {
            throw new IpabAbiError(
              "CHANNEL_PAYLOAD_INVALID",
              "Web readiness metadata must be a plain object with only a valid port (1-65535).",
            );
          }
          if (
            typeof options.daemonPort === "number" &&
            options.daemonPort > 0 &&
            ctx.metadata.port === options.daemonPort
          ) {
            throw new IpabAbiError(
              "CHANNEL_PAYLOAD_INVALID",
              "Web readiness port must not match the daemon port.",
            );
          }
          claimPrimaryInterface("web", ctx.signal);
          resolveReady({
            version: 1,
            interfaces: {
              web: { url: `http://127.0.0.1:${String(ctx.metadata.port)}/` },
            },
          });
        },
      });
    }
    if (options.extraChannels) {
      for (const [channelName, channelHandler] of options.extraChannels) {
        if (
          !channels.has(channelName) &&
          channelName !== IPAB_WEB_CHANNEL_NAME
        ) {
          channels.set(channelName, channelHandler);
        }
      }
    }
    try {
      contextServer = runHost.attachContextServer!(prepared.runId, child, {
        sessionId: options.sessionId,
        fatal: (error) => {
          terminateChild(false, error);
        },
        channels,
        ...(options.retentionHandler
          ? { retentionHandler: options.retentionHandler }
          : {}),
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      terminateChild(false, err);
      settleProcessExit({
        code: null,
        signal: null,
        spawnError: formatError(err),
      });
      finalize(null, null, err);
      return {
        pid: child.pid ?? null,
        ready,
        processExited,
        exited,
        close: async () => {
          await exited;
        },
      };
    }

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      appendLogChunk("stdout", chunk, child.stdout);
      const text = chunk.toString("utf8").trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) {
            options.onDiagnostic(
              `[session][${options.sessionId}][stdout] ${trimmed}`,
            );
          }
        }
      }
    });
  } else {
    child.on("message", onMessage);

    child.stdout?.on("data", (rawChunk: Buffer | string) => {
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      appendLogChunk("stdout", chunk, child.stdout);
      const text = chunk.toString("utf8").trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) {
            options.onDiagnostic(
              `[session][${options.sessionId}][stdout] ${trimmed}`,
            );
          }
        }
      }
    });
  }

  child.stderr?.on("data", (rawChunk: Buffer | string) => {
    const chunk =
      typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
    appendLogChunk("stderr", chunk, child.stderr);
    const text = chunk.toString("utf8");
    const trimmed = text.trim();
    if (trimmed) {
      options.onDiagnostic(`[session][${options.sessionId}] ${trimmed}`);
    }
  });

  child.once("disconnect", () => {
    pendingShutdown?.settle(null);
  });
  child.once("exit", (code, signal) => {
    recordShutdownTrace({
      sessionId: options.sessionId,
      runId: prepared.runId,
      operation: "managed_child",
      phase: "exit",
      detail: `code=${String(code)},signal=${String(signal)}`,
    });
    settleProcessExit({ code, signal });
  });
  child.once("error", (error) => {
    settleProcessExit({
      code: null,
      signal: null,
      spawnError: formatError(error),
    });
    finalize(null, null, error);
  });
  child.once("close", (code, signal) => {
    recordShutdownTrace({
      sessionId: options.sessionId,
      runId: prepared.runId,
      operation: "managed_child",
      phase: "close",
      detail: `code=${String(code)},signal=${String(signal)}`,
    });
    settleProcessExit({ code, signal });
    finalize(code, signal);
  });

  return {
    pid: child.pid ?? null,
    ready,
    processExited,
    exited,
    get supportsShutdownNegotiation(): boolean {
      return contextServer
        ? contextServer.supportsShutdownNegotiation
        : childSupportsShutdownFrames;
    },
    get hasActivatedOpenSession(): boolean {
      return contextServer
        ? contextServer.hasActivatedOpenSession
        : openSessionActivated;
    },
    requestShutdown(params) {
      if (contextServer) {
        return contextServer.requestShutdown(params);
      }
      return requestFallbackShutdown(params);
    },
    cancelShutdown(requestId) {
      if (contextServer) {
        contextServer.cancelShutdown(requestId);
        return;
      }
      cancelFallbackShutdown(requestId);
    },
    async fallbackCloseChannel(reason = "graceful_shutdown_fallback") {
      if (mcpChannelEndpoint && !mcpChannelEndpoint.closed) {
        await mcpChannelEndpoint.close(reason).catch(() => {});
      }
    },
    async close(closeOptions) {
      const cancel = closeOptions?.cancel ?? false;
      const reason = closeOptions?.reason
        ? new HostError(
            closeOptions.reason,
            cancel ? 130 : 0,
            cancel ? "CANCELLED" : "CLOSED",
            "execution",
          )
        : undefined;
      terminateChild(cancel, cancel ? reason : undefined);
      await exited;
    },
    async kill(reasonText?: string) {
      cancellation = 137;
      killReason = reasonText ?? "Killed by user.";
      pendingShutdown?.settle(null);
      const err = new HostError(killReason, 137, "CANCELLED", "execution");
      for (const req of ipcRequests.values()) req.abort(err);
      if (!childExited) {
        if (child.pid !== undefined) {
          await killProcessTreeAsync(child.pid, child);
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }
      }
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1000);
          t.unref();
        }),
      ]);
    },
    didCancelRun() {
      return runCancelStarted;
    },
  };
}
