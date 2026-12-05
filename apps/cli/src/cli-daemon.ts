import { spawn, type ChildProcess } from "node:child_process";
import { lstat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CID } from "multiformats/cid";
import {
  isLocalSwarm,
  LOCAL_SWARM_URL,
  swarmUrl,
  type GlobalOptions,
} from "./config.js";
import { requestFrame, type Reply } from "./context.js";
import { daemonClientEndpoint, ensureDaemon, serveDaemon } from "./daemon.js";
import { DaemonClient, type PreparedRun } from "./daemon-client.js";
import { HostError } from "./host-error.js";
import { parseNameReference } from "./name-reference.js";
import type { ExecutionLogs as ExecutionLogsType } from "./logs.js";
import type { RegisteredSwarm } from "./state.js";

export interface CliClientHandle {
  client: DaemonClient;
  close(): Promise<void>;
}

export async function openCliClient(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  flags: GlobalOptions,
  onDiagnostic: (text: string, progress?: boolean) => void,
  options: { lightweight?: boolean } = {},
): Promise<CliClientHandle> {
  const existing = await daemonClientEndpoint(stateDir);
  if (existing) {
    return {
      client: new DaemonClient({
        stateDir,
        env,
        endpoint: existing,
        autoStart: false,
        onDiagnostic,
      }),
      close: async () => {},
    };
  }

  const useEphemeral =
    process.env.VITEST === "true" &&
    env.IPAB_DAEMON_AUTOSTART !== "1" &&
    process.env.IPAB_DAEMON_AUTOSTART !== "1";

  if (useEphemeral) {
    const effectiveEnv =
      flags.storeGateway !== undefined
        ? { ...env, IPAB_STORE_GATEWAY: flags.storeGateway }
        : env;
    if (options.lightweight) {
      const [{ State }, { effectiveConfig, visibleConfig, LOCAL_SWARM_ALIAS }] =
        await Promise.all([import("./state.js"), import("./config.js")]);
      const state = new State(stateDir, [], effectiveEnv);
      let closeServer: (() => Promise<void>) | undefined;
      try {
        closeServer = await serveDaemon(stateDir, {
          port: 0,
          env: effectiveEnv,
          apiHandler: (req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (req.method === "GET" && url.pathname === "/v1/swarms") {
              res.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              });
              res.end(
                JSON.stringify({
                  swarms: [
                    {
                      cid: LOCAL_SWARM_URL,
                      alias: LOCAL_SWARM_ALIAS,
                      local: true,
                    },
                    ...state.swarms(),
                  ],
                }),
              );
              return true;
            }
            if (req.method === "GET" && url.pathname === "/v1/host/config") {
              const saved = state.config({ includeSecrets: false });
              const items = effectiveConfig(
                saved,
                { json: false, stateDir },
                effectiveEnv,
                (ref) => state.resolveSwarm(ref),
              ).map(visibleConfig);
              res.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              });
              res.end(
                JSON.stringify({
                  items,
                  saved,
                  legacyPinCount: state.legacyPinCount,
                  legacyRegistrationCount: state.legacyRegistrationCount,
                  stateDir: state.directory,
                }),
              );
              return true;
            }
            return false;
          },
        });
        const endpoint = await daemonClientEndpoint(stateDir);
        if (!endpoint) {
          throw new HostError(
            "In-process daemon did not publish a reachable loopback endpoint.",
            1,
            "DAEMON_UNAVAILABLE",
            "daemon",
          );
        }
        return {
          client: new DaemonClient({
            stateDir,
            env: effectiveEnv,
            endpoint,
            autoStart: false,
            onDiagnostic,
          }),
          close: async () => {
            try {
              await closeServer?.();
            } finally {
              state.close();
            }
          },
        };
      } catch (cause) {
        await closeServer?.().catch(() => {});
        state.close();
        throw cause;
      }
    }
    const { createDaemonApiHandler, DaemonService } =
      await import("./daemon-api.js");
    let promoteToPersistentDaemon = false;
    const service = await DaemonService.create({
      stateDir,
      env: effectiveEnv,
      ensureDaemon: () => {
        promoteToPersistentDaemon = true;
        return Promise.resolve();
      },
    });
    let closeServer: (() => Promise<void>) | undefined;
    try {
      closeServer = await serveDaemon(stateDir, {
        port: 0,
        env: effectiveEnv,
        apiHandler: createDaemonApiHandler(service),
        hasActiveWork: () => service.hasActiveRuns(),
      });
      const endpoint = await daemonClientEndpoint(stateDir);
      if (!endpoint) {
        throw new HostError(
          "In-process daemon did not publish a reachable loopback endpoint.",
          1,
          "DAEMON_UNAVAILABLE",
          "daemon",
        );
      }
      return {
        client: new DaemonClient({
          stateDir,
          env: effectiveEnv,
          endpoint,
          autoStart: false,
          onDiagnostic,
          onAbortRequest: (reason) => {
            service.abortActiveRequests(reason);
          },
        }),
        close: async () => {
          try {
            await closeServer?.();
          } finally {
            await service.close();
          }
          if (promoteToPersistentDaemon) {
            await ensureDaemon(stateDir, effectiveEnv, (text) => {
              onDiagnostic(text);
            });
          }
        },
      };
    } catch (cause) {
      await closeServer?.().catch(() => {});
      await service.close().catch(() => {});
      throw cause;
    }
  }

  return {
    client: new DaemonClient({
      stateDir,
      env,
      autoStart: true,
      onDiagnostic,
    }),
    close: async () => {},
  };
}

export async function resolveLocalPathIfPresent(
  input: string,
): Promise<string> {
  if (parseNameReference(input) || input.startsWith("builtin:")) return input;
  try {
    CID.parse(input);
    return input;
  } catch {
    /* Not a CID. */
  }
  const candidate = resolve(input);
  if (
    input.toLowerCase().endsWith(".car") ||
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith(".\\") ||
    input.startsWith("..\\") ||
    input === "." ||
    input === ".." ||
    isAbsolute(input)
  ) {
    return candidate;
  }
  try {
    await lstat(candidate);
    return candidate;
  } catch {
    return input;
  }
}

export function resolveSwarmFromList(
  swarms: readonly RegisteredSwarm[],
  reference: string,
): string {
  const input = reference.trim();
  if (!input) throw new HostError("Swarm reference cannot be empty.", 2);
  if (isLocalSwarm(input)) return LOCAL_SWARM_URL;
  const byAlias = swarms.find((entry) => entry.alias === input);
  if (byAlias) return byAlias.cid;
  const byCid = swarms.find((entry) => entry.cid === input);
  if (byCid) return byCid.cid;
  try {
    return swarmUrl(input);
  } catch {
    /* Fall through to unknown swarm error. */
  }
  throw new HostError(
    `Unknown Swarm "${reference}". Run ipab swarm list or register it with ipab swarm set ALIAS CONFIG_URL.`,
  );
}

export async function runPreparedApp(
  client: DaemonClient,
  prepared: PreparedRun,
  diagnostic: (text: string, progress?: boolean) => void,
): Promise<number> {
  const [{ message }, { ExecutionLogs }] = await Promise.all([
    import("./errors.js"),
    import("./logs.js"),
  ]);
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let logs: ExecutionLogsType | undefined;
  let forwarding: Promise<void>[] = [];
  let logFailure: unknown;
  let fatalError: Error | undefined;
  let cancellation = 0;
  let ipcClosed = false;
  const ipcRequests = new Map<number, AbortController>();
  const ipcTasks = new Set<Promise<void>>();

  const stop = (error: Error, code = 1) => {
    if (code !== 1) cancellation = code;
    else fatalError ??= error;
    for (const req of ipcRequests.values()) req.abort(error);
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill(code === 130 ? "SIGINT" : "SIGTERM");
      timer ??= setTimeout(() => {
        child?.kill("SIGKILL");
      }, 2000);
      timer.unref();
    }
  };

  const interrupt = () => {
    stop(
      new HostError("Execution cancelled.", 130, "CANCELLED", "execution"),
      130,
    );
  };
  const terminate = () => {
    stop(
      new HostError("Execution cancelled.", 143, "CANCELLED", "execution"),
      143,
    );
  };

  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);

  const reply = (frame: Reply) => {
    if (child?.connected) {
      child.send(frame, (error) => {
        if (error && !ipcClosed) stop(error);
      });
    }
  };

  const onMessage = (frame: unknown) => {
    if (!requestFrame(frame)) {
      stop(new HostError("Invalid IPAB context frame."));
      return;
    }
    if (ipcClosed) {
      reply({
        version: 1,
        id: frame.id,
        error: "Context server is closed.",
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
      stop(new HostError("Context request capacity or identity violation."));
      return;
    }
    const controller = new AbortController();
    ipcRequests.set(frame.id, controller);
    const task = client.runs
      .ipc(prepared.runId, frame.operation, frame.args, {
        signal: controller.signal,
      })
      .then(
        (result) => {
          reply({ version: 1, id: frame.id, result });
        },
        (error: unknown) => {
          reply({ version: 1, id: frame.id, error: message(error) });
        },
      )
      .finally(() => {
        ipcRequests.delete(frame.id);
        ipcTasks.delete(task);
      });
    ipcTasks.add(task);
  };

  let spawned = false;
  try {
    if (prepared.origin === "open" || prepared.localInput) {
      diagnostic("Starting App...");
    }
    if (prepared.logConfig.enabled) {
      logs = await ExecutionLogs.create(
        prepared.logConfig.stateDir,
        prepared.logConfig.runId,
      );
    }
    child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/child.js", import.meta.url)),
        prepared.entryPath,
        ...prepared.argv,
      ],
      {
        stdio: [
          "inherit",
          logs ? "pipe" : "inherit",
          logs ? "pipe" : "inherit",
          "ipc",
        ],
        serialization: "advanced",
        shell: false,
      },
    );
    spawned = true;
    child.on("message", onMessage);

    if (logs) {
      forwarding = [
        logs.forward(child.stdout!, process.stdout, "stdout"),
        logs.forward(child.stderr!, process.stderr, "stderr"),
      ].map((task) =>
        task.catch((error: unknown) => {
          logFailure ??= error;
          stop(new HostError(`Execution logging failed: ${message(error)}`));
        }),
      );
    }

    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((accept, reject) => {
      child!.once("error", reject);
      child!.once("close", (code, signal) => {
        accept({ code, signal });
      });
    });

    await Promise.all(forwarding);
    let logComplete = false;
    if (logs) {
      await logs.close();
      logs = undefined;
      if (!logFailure) logComplete = true;
    }

    ipcClosed = true;
    child.off("message", onMessage);
    for (const req of ipcRequests.values()) {
      req.abort(new HostError("App finished."));
    }
    await Promise.allSettled([...ipcTasks]);

    const finished = await client.runs.finish(
      prepared.runId,
      {
        code: result.code,
        signal: result.signal,
        ...(prepared.logConfig.enabled ? { logComplete } : {}),
        ...(logFailure ? { logFailure: message(logFailure) } : {}),
        ...(fatalError ? { fatalError: message(fatalError) } : {}),
        ...(cancellation ? { cancellation } : {}),
      },
      { ndjson: true, onDiagnostic: diagnostic },
    );
    return finished.exitCode;
  } catch (cause) {
    ipcClosed = true;
    child?.off("message", onMessage);
    for (const req of ipcRequests.values()) {
      req.abort(new HostError("App failed."));
    }
    await Promise.allSettled([...ipcTasks]);
    await Promise.all(forwarding).catch(() => {});
    await logs?.close().catch(() => {});
    if (spawned) {
      const cancelCode = cancellation || 1;
      const cancelled = await client.runs
        .cancel(
          prepared.runId,
          { exitCode: cancelCode, reason: message(cause) },
          { ndjson: true, onDiagnostic: diagnostic },
        )
        .catch(() => null);
      if (cancelled) return cancelled.exitCode;
    } else {
      await client.runs
        .cancel(
          prepared.runId,
          { exitCode: cancellation || 1, reason: message(cause) },
          { ndjson: true, onDiagnostic: diagnostic },
        )
        .catch(() => {});
    }
    throw cause;
  } finally {
    if (timer) clearTimeout(timer);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}
