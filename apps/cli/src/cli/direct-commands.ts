import { existsSync, type WriteStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { IpfsStore } from "@ipab/ipfs-store";
import { isBuiltinReference } from "../builtin-uri.js";
import { openCliClient, resolveLocalPathIfPresent } from "../cli-daemon.js";
import {
  effectiveConfig,
  isLocalSwarm,
  storeConfiguration,
  type ConfigKey,
} from "../config.js";
import { HostError } from "../host-error.js";
import { State } from "../state.js";
import type { SwarmContext } from "../swarm.js";
import { closeStore, printable, type IO } from "./format.js";
import type { Parsed } from "./parse.js";

export async function runDirectCommand(
  parsed: Parsed,
  stateDir: string,
  io: IO,
  env: NodeJS.ProcessEnv,
  emitDirect: (result: unknown, human: string) => void,
): Promise<number | undefined> {
  // ---- Exempt command: doctor (never auto-starts Daemon) ----
  if (parsed.path === "doctor") {
    const { doctorDevice, doctorText } = await import("../doctor.js");
    const controller = new AbortController();
    const interrupt = () => {
      controller.abort(new HostError("Doctor interrupted.", 130, "ABORTED"));
    };
    const terminate = () => {
      controller.abort(new HostError("Doctor terminated.", 143, "ABORTED"));
    };
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    try {
      const result = await doctorDevice(stateDir, env, {
        diagnostic: (text, progress) => {
          io.err(text, progress);
        },
        signal: controller.signal,
        fix: Boolean(parsed.options.fix),
        yes: Boolean(parsed.options.yes),
        tty: io.tty,
        confirm: (text, signal) => io.confirm(text, signal),
      });
      emitDirect(result, doctorText(result));
      return result.ready ? 0 : 1;
    } finally {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
    }
  }

  // ---- Exempt commands: daemon start|stop|restart|status|run ----
  if (parsed.path === "daemon start") {
    const { startDaemon } = await import("../daemon.js");
    const result = await startDaemon(stateDir, env, (text) => {
      io.err(text);
    });
    emitDirect(
      result,
      result.status === "already_running"
        ? `Daemon is already running (pid ${result.pid}, port ${result.port}, state-dir: ${result.stateDir}).`
        : `Started daemon (pid ${result.pid}, port ${result.port}, state-dir: ${result.stateDir}).`,
    );
    return 0;
  }

  if (parsed.path === "daemon stop") {
    const { stopDaemon } = await import("../daemon.js");
    const result = await stopDaemon(stateDir, {
      ...(parsed.options.force ? { force: true } : {}),
    });
    if (!result.stopped) {
      io.err(`Daemon is not running for ${result.stateDir}.`);
      if (parsed.flags.json) {
        io.out(JSON.stringify(result));
      }
      return 1;
    }
    emitDirect(
      result,
      `Stopped daemon (pid ${String(result.pid)}, state-dir: ${result.stateDir}).`,
    );
    return 0;
  }

  if (parsed.path === "daemon restart") {
    const { startDaemon, stopDaemon } = await import("../daemon.js");
    const stopped = await stopDaemon(stateDir, { ignoreNotRunning: true });
    const started = await startDaemon(stateDir, env, (text) => {
      io.err(text);
    });
    const payload = {
      status: "restarted" as const,
      previousPid: stopped.pid,
      pid: started.pid,
      port: started.port,
      stateDir: started.stateDir,
    };
    emitDirect(
      payload,
      `Restarted daemon (pid ${started.pid}, port ${started.port}, state-dir: ${started.stateDir}).`,
    );
    return 0;
  }

  if (parsed.path === "daemon status") {
    const { daemonStatus } = await import("../daemon.js");
    const status = await daemonStatus(stateDir);
    if (!status.running) {
      emitDirect(
        status,
        `Daemon is not running (state-dir: ${status.stateDir}).`,
      );
      return 1;
    }
    let enrichedStatus: Record<string, unknown> = { ...status };
    try {
      const { DaemonClient } = await import("../daemon-client.js");
      const directClient = new DaemonClient({
        stateDir,
        env,
        autoStart: false,
      });
      const full = await directClient.daemon.status();
      enrichedStatus = { ...status, ...full };
    } catch {
      // Fallback to basic daemonStatus result when direct fetch fails.
    }
    const lines = [
      "Daemon is running",
      `  PID: ${status.pid}`,
      `  Port: ${status.port}`,
      `  State Dir: ${status.stateDir}`,
      `  Started At: ${status.startedAt}`,
      `  Uptime: ${Math.floor(status.uptimeMs / 1000)}s`,
      `  Sessions: ${status.activeSessions} active / ${status.totalSessions} total`,
    ];
    if (
      typeof enrichedStatus.activeSlots === "number" &&
      typeof enrichedStatus.maxSessions === "number"
    ) {
      const mgmt = enrichedStatus.managementSlotInUse
        ? " (+1 management slot)"
        : "";
      lines.push(
        `  Slots: ${String(enrichedStatus.activeSlots)}/${String(enrichedStatus.maxSessions)}${mgmt}`,
      );
    }
    const tiers = enrichedStatus.tierCounts as
      | {
          foreground?: number;
          backgroundRetained?: number;
          backgroundReclaimable?: number;
        }
      | undefined;
    if (tiers && typeof tiers.foreground === "number") {
      lines.push(
        `  Tiers: foreground=${String(tiers.foreground)}, background_retained=${String(tiers.backgroundRetained ?? 0)}, background_reclaimable=${String(tiers.backgroundReclaimable ?? 0)}`,
      );
    }
    const mp = enrichedStatus.memoryPressure as
      | {
          state?: string;
          managedSessionsMemoryBytes?: number;
          daemonRssBytes?: number;
          unknownMemorySessions?: number;
        }
      | undefined;
    if (mp && typeof mp.state === "string") {
      const managedMiB =
        typeof mp.managedSessionsMemoryBytes === "number"
          ? `${(mp.managedSessionsMemoryBytes / (1024 * 1024)).toFixed(1)} MiB`
          : "unknown";
      const daemonMiB =
        typeof mp.daemonRssBytes === "number"
          ? `${(mp.daemonRssBytes / (1024 * 1024)).toFixed(1)} MiB`
          : "unknown";
      const unknownNote =
        typeof mp.unknownMemorySessions === "number" &&
        mp.unknownMemorySessions > 0
          ? `, unknown=${String(mp.unknownMemorySessions)}`
          : "";
      lines.push(
        `  Memory Pressure: ${mp.state} (managed=${managedMiB}, daemonRss=${daemonMiB}${unknownNote})`,
      );
    }
    if (typeof enrichedStatus.recentReclaimsCount === "number") {
      lines.push(
        `  Recent Reclaims: ${String(enrichedStatus.recentReclaimsCount)}`,
      );
    }
    lines.push(`  Swarms: ${status.swarmsCount}`);
    emitDirect(enrichedStatus, lines.join("\n"));
    return 0;
  }

  if (parsed.path === "daemon run") {
    let daemonStore: IpfsStore | undefined;
    const daemonLogPath = env.IPAB_DAEMON_LOG_FILE;
    const bootStartMs = performance.now();
    let logAppendStream: WriteStream | undefined;
    if (daemonLogPath) {
      const { createWriteStream } = await import("node:fs");
      logAppendStream = createWriteStream(daemonLogPath, { flags: "a" });
      logAppendStream.on("error", () => {});
    }
    const { redactText } = await import("../redaction.js");
    const writeDaemonLog = (text: string) => {
      const safe = redactText(text, [], { maxLength: 1024 });
      if (logAppendStream) {
        logAppendStream.write(`${safe}\n`);
      } else {
        io.err(safe);
      }
    };
    const logBootPhase = (phase: string) => {
      writeDaemonLog(
        `[daemon-boot] pid=${String(process.pid)} phase=${phase} elapsedMs=${String(Math.max(0, Math.round(performance.now() - bootStartMs)))}`,
      );
    };
    const controller = new AbortController();
    let signalHandler: ((signalName: "SIGINT" | "SIGTERM") => void) | undefined;
    const onSigInt = () => {
      if (signalHandler) {
        signalHandler("SIGINT");
      } else {
        controller.abort();
      }
    };
    const onSigTerm = () => {
      if (signalHandler) {
        signalHandler("SIGTERM");
      } else {
        controller.abort();
      }
    };
    try {
      const [
        { createDaemonSignalShutdownHandler, serveDaemon },
        { swarmDaemon },
        { syncDaemonSwarm },
      ] = await Promise.all([
        import("../daemon.js"),
        import("../daemon-bootstrap.js"),
        import("../skills.js"),
      ]);
      logBootPhase("imports_ready");
      logBootPhase("config_state_start");
      const bootState = new State(stateDir, env);
      let items;
      try {
        items = effectiveConfig(
          bootState.config({ includeSecrets: true }),
          parsed.flags,
          env,
          (reference) => bootState.resolveSwarm(reference),
        );
      } finally {
        bootState.close();
      }
      logBootPhase("config_state_done");
      const val = (key: ConfigKey) =>
        items.find((item) => item.key === key)!.value;
      const storeConfig = await storeConfiguration(val("store.gateway"), env);
      const context: SwarmContext = {
        get store() {
          return daemonStore!;
        },
        set store(next) {
          daemonStore = next;
        },
        storeConfig,
        env,
        stateDir,
        cacheTtl: Number(val("swarm.cacheTtl")),
        syncInterval: Number(val("swarm.syncInterval")),
        daemonReady: (status, onListen, extra) =>
          serveDaemon(stateDir, {
            port: Number(val("daemon.uiPort")),
            env,
            ...(status ? { status } : {}),
            ...(onListen ? { onListen } : {}),
            ...(extra ?? {}),
          }),
        forceRefresh: Boolean(val("swarm.forceRefresh")),
        diagnostic: writeDaemonLog,
      };
      context.onShutdownController = (shutdownCtrl) => {
        signalHandler = shutdownCtrl
          ? createDaemonSignalShutdownHandler({
              requestShutdown: shutdownCtrl.requestShutdown,
              onAccepted: shutdownCtrl.stop,
              onForce: () => {
                controller.abort();
              },
              onDiagnostic: writeDaemonLog,
            })
          : undefined;
      };
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);
      await swarmDaemon(context, controller.signal, (ctx, url, report) =>
        syncDaemonSwarm(ctx, url, undefined, report),
      );
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (logAppendStream) {
          const { message } = await import("../errors.js");
          logAppendStream.write(`Fatal: ${message(cause)}\n`);
        }
        throw cause;
      }
    } finally {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      await closeStore(daemonStore, undefined);
      if (logAppendStream) {
        const streamToClose = logAppendStream;
        await new Promise<void>((done) => {
          streamToClose.end(done);
        });
      }
    }
    return 0;
  }

  // ---- Stateless local build/assemble when --no-import is set ----
  if (
    (parsed.path === "bundle assemble" || parsed.path === "bundle build") &&
    Boolean(parsed.options["no-import"])
  ) {
    const [{ assembleBundle }, { buildBundle }] = await Promise.all([
      import("../assembly.js"),
      import("../authoring.js"),
    ]);
    let savedConfig: Partial<
      Record<ConfigKey, string | number | boolean | null>
    > = {};
    if (existsSync(join(stateDir, "state.sqlite"))) {
      const localState = new State(stateDir, env);
      try {
        savedConfig = localState.config({ includeSecrets: false });
      } finally {
        localState.close();
      }
    }
    const outputDirOpt = String(
      effectiveConfig(savedConfig, parsed.flags, env).find(
        (item) => item.key === "bundle.outputDir",
      )!.value,
    );
    const outputOpt =
      typeof parsed.options.output === "string"
        ? resolve(parsed.options.output)
        : undefined;
    const controller = new AbortController();
    let cancelled = 0;
    const interrupt = () => {
      cancelled = 130;
      controller.abort(new Error("Interrupted."));
    };
    const terminate = () => {
      cancelled = 143;
      controller.abort(new Error("Terminated."));
    };
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    try {
      const commonOpts = {
        signal: controller.signal,
        diagnostic: (text: string) => {
          io.err(text);
        },
        replace: Boolean(parsed.options.replace),
        ...(outputOpt !== undefined ? { output: outputOpt } : {}),
        outputDir: outputDirOpt,
      };
      let built;
      if (parsed.path === "bundle assemble") {
        const sourcePath = parsed.positional[0]
          ? resolve(parsed.positional[0])
          : process.cwd();
        io.err("Assembling and validating Bundle (no compilation)...");
        built = await assembleBundle(sourcePath, commonOpts);
      } else {
        const sourcePath = await resolveLocalPathIfPresent(
          parsed.positional[0]!,
        );
        io.err("Validating and building bundle...");
        built = await buildBundle(sourcePath, {
          ...commonOpts,
          schemaOnly: Boolean(parsed.options["schema-only"]),
        });
      }
      controller.signal.throwIfAborted();
      const result = { ...built, imported: false };
      const validation = (result as { validation?: { status?: string } | null })
        .validation;
      const human = `CID: ${result.cid}\nSchema CID: ${result.schemaCid}\nCAR: ${result.output}${validation !== undefined ? `\nEntry validation: ${validation?.status ?? "not-applicable"}` : ""}\nStore: not imported (--no-import)`;
      emitDirect(result, human);
      return 0;
    } catch (cause) {
      if (cancelled) {
        const { message } = await import("../errors.js");
        io.err(message(cause));
        return cancelled;
      }
      throw cause;
    } finally {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
    }
  }

  // ---- Stateless local CAR inspection ----
  if (parsed.path === "bundle inspect") {
    const target = parsed.positional[0]!;
    const looksLikeCarPath =
      !target.startsWith("ipab://") &&
      !isBuiltinReference(target) &&
      target.toLowerCase().endsWith(".car");
    if (looksLikeCarPath) {
      const resolvedCar = resolve(target);
      let isLocalFile: boolean;
      try {
        isLocalFile = (await lstat(resolvedCar)).isFile();
      } catch {
        isLocalFile = false;
      }
      if (isLocalFile) {
        const { inspectBundle } = await import("../authoring.js");
        const controller = new AbortController();
        let cancelled = 0;
        const interrupt = () => {
          cancelled = 130;
          controller.abort(new Error("Interrupted."));
        };
        const terminate = () => {
          cancelled = 143;
          controller.abort(new Error("Terminated."));
        };
        process.once("SIGINT", interrupt);
        process.once("SIGTERM", terminate);
        try {
          const result = await inspectBundle(resolvedCar, {
            signal: controller.signal,
            diagnostic: (text: string) => {
              io.err(text);
            },
          });
          controller.signal.throwIfAborted();
          const manifest = result.manifest;
          const human = `Kind: ${result.kind}\n${manifest ? `Title: ${printable(manifest.title)}\nEntry: ${manifest.entry}\nType file: ${manifest.type}\n` : ""}Type CID: ${result.schemaCid}\nContent type: ${result.type.contentType}\nDefinition validation: passed\nStorage verification: ${result.validation.storage}\nEntry validation: ${result.validation.entry?.status ?? "not-applicable"}`;
          emitDirect(result, human);
          return 0;
        } catch (cause) {
          if (cancelled) {
            const { message } = await import("../errors.js");
            io.err(message(cause));
            return cancelled;
          }
          throw cause;
        } finally {
          process.removeListener("SIGINT", interrupt);
          process.removeListener("SIGTERM", terminate);
        }
      }
    }
  }

  // ---- Exempt Owner/direct Hub admin commands (Daemon-free) ----
  if (
    parsed.path === "swarm member set" ||
    parsed.path === "swarm member rm" ||
    parsed.path === "swarm request list" ||
    parsed.path === "swarm request approve" ||
    parsed.path === "swarm request reject" ||
    parsed.path === "swarm authority update" ||
    (parsed.path === "swarm member list" &&
      (parsed.options["hub-url"] !== undefined ||
        parsed.options["owner-key"] !== undefined))
  ) {
    if (
      parsed.flags.swarm &&
      (parsed.flags.swarm === "local" || isLocalSwarm(parsed.flags.swarm))
    ) {
      throw new HostError(
        `Local Swarm does not support "${parsed.path}". Select a Hub Swarm with --swarm or pass --hub-url and --owner-key.`,
        2,
        "INVALID_ARGUMENT",
      );
    }
    const { runHubCommand } = await import("../hub-cli.js");
    return await runHubCommand(parsed, stateDir, io, env);
  }

  // ---- MCP stdio proxy ----
  if (parsed.path === "mcp") {
    const [{ daemonClientEndpoint }, { runMcpStdioProxy }] = await Promise.all([
      import("../daemon.js"),
      import("../mcp-bridge.js"),
    ]);
    const existing = await daemonClientEndpoint(stateDir);
    const useEphemeral =
      !existing &&
      process.env.VITEST === "true" &&
      env.IPAB_DAEMON_AUTOSTART !== "1";
    if (useEphemeral) {
      const ephemeralHandle = await openCliClient(
        stateDir,
        env,
        parsed.flags,
        (text, prog) => {
          io.err(text, prog);
        },
      );
      try {
        const ephemeralEndpoint =
          await ephemeralHandle.client.resolveEndpoint();
        await runMcpStdioProxy({
          endpoint: ephemeralEndpoint,
          stderr: process.stderr,
          onDiagnostic: (text, prog) => {
            io.err(text, prog);
          },
        });
      } finally {
        await ephemeralHandle.close();
      }
    } else {
      await runMcpStdioProxy({
        stateDir,
        env,
        stderr: process.stderr,
        onDiagnostic: (text, prog) => {
          io.err(text, prog);
        },
      });
    }
    return 0;
  }
  return undefined;
}
