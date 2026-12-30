import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import {
  createOpenActivityRequest,
  HostError,
  syntax,
  type ActivityEventRecord,
  type ActivityTerminalReason,
  type ActivityView,
  type RestartPolicy,
} from "@ipab/host-client";
import {
  appInspect,
  fsStat,
  KERNEL_APPS_PATH,
  parseKernelTarget,
  resolveOpenApp,
} from "../kernel-content.js";
import type { CliCommandContext } from "./context.js";
import { printable, shortCid, table } from "./format.js";
import {
  runTrustDecision,
  runTrustEnroll,
  runTrustInit,
} from "./local-trust-commands.js";

function parseRestartPolicy(raw: unknown): RestartPolicy | undefined {
  if (raw === undefined) return undefined;
  if (raw === "always" || raw === "on-failure" || raw === "never") {
    return raw;
  }
  const label = typeof raw === "string" ? raw : JSON.stringify(raw);
  syntax(
    `Invalid --restart-policy "${label}"; expected always, on-failure, or never.`,
  );
}

/**
 * Default visibility filter for `ipab session list` (without `-a`/`--all`).
 *
 * Hides cleanly terminated `stopped` activities (process `exited`/`absent`,
 * `operationState === "idle"`, no remaining attachments) while keeping active,
 * transitional, and attention-needing sessions visible (`active`, `idle`,
 * `stopping`, `blocked_trust`, running/starting/stopping/lost processes, or
 * failed/busy operations).
 */
export function isDefaultVisibleSession(view: ActivityView): boolean {
  const { activity, attachments } = view;
  if (activity.lifecycle !== "stopped") {
    return true;
  }
  if (
    activity.processState !== "exited" &&
    activity.processState !== "absent"
  ) {
    return true;
  }
  if (activity.operationState !== "idle") {
    return true;
  }
  if (attachments.length > 0) {
    return true;
  }
  return false;
}

function parseNonNegInt(raw: unknown, flag: string): number {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    syntax(`Invalid ${flag}; expected a non-negative integer.`);
  }
  const val = Number(raw);
  if (!Number.isSafeInteger(val)) {
    syntax(`Invalid ${flag}; integer exceeds safe range.`);
  }
  return val;
}

function parseOptionalPosInt(raw: unknown, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const val = parseNonNegInt(raw, flag);
  if (val <= 0) {
    syntax(`Invalid ${flag}; expected a positive integer.`);
  }
  return val;
}

async function launchSystemBrowser(
  url: string,
  env: NodeJS.ProcessEnv,
  writeErr: (text: string) => void,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  let command: string;
  let args: string[];
  if (platform === "win32") {
    command = "rundll32.exe";
    args = ["url.dll,FileProtocolHandler", url];
  } else if (platform === "darwin") {
    command = "open";
    args = [url];
  } else if (platform === "linux") {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      return;
    }
    command = "xdg-open";
    args = [url];
  } else {
    writeErr(
      `Note: auto-open unsupported on ${platform}. Open manually: ${url}`,
    );
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    try {
      const child = spawn(command, args, {
        shell: false,
        detached: true,
        stdio: "ignore",
      });
      child.once("spawn", () => {
        child.unref();
        finish();
      });
      child.once("error", (err: Error) => {
        writeErr(
          `Note: failed to launch browser (${err.message}). Open manually: ${url}`,
        );
        finish();
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeErr(
        `Note: failed to launch browser (${message}). Open manually: ${url}`,
      );
      finish();
    }
  });
}

function hasExplicitAppCidArg(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--app-cid" || arg.startsWith("--app-cid=")) {
      return true;
    }
  }
  return false;
}

function hasExplicitReadOnlyArg(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") break;
    const lower = arg.toLowerCase();
    if (
      lower === "--read-only" ||
      lower === "--read-only=true" ||
      lower === "--read-only=1"
    ) {
      return true;
    }
  }
  return false;
}

const READ_ONLY_OVERRIDE_FLAGS = new Set([
  "--no-read-only",
  "--no-readonly",
  "--read-write",
  "--rw",
  "--writable",
  "--write",
]);

const WRITE_MODE_VALUES = new Set(["write", "rw", "read-write", "readwrite"]);

const FALSY_VALUES = new Set(["false", "0", "no", "off"]);

function assertNoReadOnlyOverride(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;
    const lower = raw.toLowerCase();
    if (READ_ONLY_OVERRIDE_FLAGS.has(lower)) {
      throw new HostError(
        `Cannot override read-only mode when opening via fallback route (rejected argument "${raw}").`,
        2,
        "INVALID_ARGUMENT",
      );
    }
    const eqIdx = lower.indexOf("=");
    if (eqIdx !== -1) {
      const flag = lower.slice(0, eqIdx);
      const val = lower.slice(eqIdx + 1);
      if (
        (flag === "--read-only" ||
          flag === "--readonly" ||
          flag === "--ipab-read-only") &&
        FALSY_VALUES.has(val)
      ) {
        throw new HostError(
          `Cannot override read-only mode when opening via fallback route (rejected argument "${raw}").`,
          2,
          "INVALID_ARGUMENT",
        );
      }
      if (
        (flag === "--mode" || flag === "--ipab-mode") &&
        WRITE_MODE_VALUES.has(val)
      ) {
        throw new HostError(
          `Cannot override read-only mode when opening via fallback route (rejected argument "${raw}").`,
          2,
          "INVALID_ARGUMENT",
        );
      }
    } else if (lower === "--mode" || lower === "--ipab-mode") {
      const next = argv[i + 1]?.toLowerCase();
      if (next !== undefined && WRITE_MODE_VALUES.has(next)) {
        throw new HostError(
          `Cannot override read-only mode when opening via fallback route (rejected argument "${raw} ${argv[i + 1]!}").`,
          2,
          "INVALID_ARGUMENT",
        );
      }
    } else if (
      lower === "--read-only" ||
      lower === "--readonly" ||
      lower === "--ipab-read-only"
    ) {
      const next = argv[i + 1]?.toLowerCase();
      if (next !== undefined && FALSY_VALUES.has(next)) {
        throw new HostError(
          `Cannot override read-only mode when opening via fallback route (rejected argument "${raw} ${argv[i + 1]!}").`,
          2,
          "INVALID_ARGUMENT",
        );
      }
    }
  }
}

export function buildOpenLaunchArgv(
  appCid: string,
  targetCid: string | undefined,
  extraArgv: readonly string[],
  options: { readonly readOnly?: boolean; readonly targetName?: string } = {},
): string[] {
  const readOnly = options.readOnly === true;
  if (readOnly) {
    assertNoReadOnlyOverride(extraArgv);
  }
  const readOnlyPrefix =
    readOnly && !hasExplicitReadOnlyArg(extraArgv) ? ["--read-only"] : [];
  const targetArgv = targetCid === undefined ? [] : [targetCid];
  if (options.targetName) {
    targetArgv.push(`--ipab-target-name=${options.targetName}`);
  }
  return hasExplicitAppCidArg(extraArgv)
    ? [...readOnlyPrefix, ...targetArgv, ...extraArgv]
    : ["--app-cid", appCid, ...readOnlyPrefix, ...targetArgv, ...extraArgv];
}

function formatOpenResult(res: {
  disposition: string;
  activityId: string;
  sessionId: string | null;
  attachmentId?: string | null | undefined;
  webUrl?: string | undefined;
}): string {
  const parts = [
    `${res.disposition} activity ${res.activityId} (session=${res.sessionId ?? "pending"}${res.attachmentId ? `, attachment=${res.attachmentId}` : ""})`,
  ];
  if (res.webUrl) {
    parts.push(`Web UI: ${res.webUrl}`);
  }
  return parts.join("\n");
}

async function resolveJwsInput(raw: string): Promise<string> {
  try {
    const content = await readFile(raw, "utf8");
    return content.trim();
  } catch {
    return raw.trim();
  }
}

export async function runSessionCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const {
    parsed,
    env,
    target,
    resolveLocalStateDir,
    emit,
    withWorkbench,
    workbenchOptions,
    localTrustStoreDeps,
    first,
    second,
  } = ctx;
  const cmd = parsed.path;
  const serviceInputs = () => ({
    stateDir: resolveLocalStateDir(),
    env,
    managedAccount: userInfo().homedir,
    entry: fileURLToPath(new URL("../main.js", import.meta.url)),
    ...(typeof parsed.options["trust-root"] === "string"
      ? { trustRoot: parsed.options["trust-root"] }
      : {}),
    ...(typeof parsed.options["node-bin"] === "string"
      ? { nodeBin: parsed.options["node-bin"] }
      : {}),
  });

  // ── host ──
  if (cmd === "host run") {
    if (typeof parsed.options["managed-generation"] === "string") {
      const { runManagedHost } = await import("@ipab/host");
      return runManagedHost(
        serviceInputs(),
        parsed.options["managed-generation"],
      );
    }
    const stateDir = resolveLocalStateDir();
    const trustRoot =
      typeof parsed.options["trust-root"] === "string"
        ? parsed.options["trust-root"]
        : undefined;
    const nodeBin =
      typeof parsed.options["node-bin"] === "string"
        ? parsed.options["node-bin"]
        : undefined;
    const leaseTtlMs = parseOptionalPosInt(
      parsed.options["lease-ttl-ms"],
      "--lease-ttl-ms",
    );
    const maxBackgroundActivities = parseOptionalPosInt(
      parsed.options["max-bg-activities"],
      "--max-bg-activities",
    );
    const backgroundIdleTtlMs = parseOptionalPosInt(
      parsed.options["bg-idle-ttl-ms"],
      "--bg-idle-ttl-ms",
    );
    const maintenanceIntervalMs =
      parsed.options["maintenance-interval-ms"] !== undefined
        ? parseNonNegInt(
            parsed.options["maintenance-interval-ms"],
            "--maintenance-interval-ms",
          )
        : undefined;
    const activityOptions = {
      ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
      ...(maxBackgroundActivities !== undefined
        ? { maxBackgroundActivities }
        : {}),
      ...(backgroundIdleTtlMs !== undefined ? { backgroundIdleTtlMs } : {}),
    };
    const { L1Host } = await import("@ipab/host");
    const host = new L1Host({
      stateDir,
      env,
      initTrust: Boolean(parsed.options["init-trust"]),
      ...(trustRoot !== undefined ? { trustRoot } : {}),
      ...(nodeBin !== undefined ? { nodeBin } : {}),
      ...(maintenanceIntervalMs !== undefined ? { maintenanceIntervalMs } : {}),
      ...(Object.keys(activityOptions).length > 0 ? { activityOptions } : {}),
    });
    const startAbort = new AbortController();
    let startCompleted = false;
    const onSignal = () => {
      if (!startCompleted) {
        startAbort.abort(new Error("Host startup interrupted by signal."));
      } else {
        void host.stop();
      }
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      const status = await host.start(startAbort.signal);
      if (startAbort.signal.aborted) {
        await host.stop();
        throw startAbort.signal.reason instanceof Error
          ? startAbort.signal.reason
          : new Error("Host startup interrupted by signal.");
      }
      startCompleted = true;
      emit(status, `L1 host listening on ${status.endpoint}`);
      await host.waitForStop();
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    return 0;
  }

  if (cmd === "host status") {
    const status = await withWorkbench((client) => client.hostStatus());
    const gwLine = status.gateway.reason
      ? `Gateway: ${status.gateway.state} (${status.gateway.reason}, listening=${String(status.gateway.listening)})`
      : `Gateway: ${status.gateway.state} (listening=${String(status.gateway.listening)})`;
    emit(
      status,
      [
        `Endpoint: ${status.endpoint}`,
        `State Dir: ${status.stateDir}`,
        `Device ID: ${status.deviceId}`,
        `Watchdog: ${status.watchdog.state}`,
        `Trust Unavailable: ${String(status.trustUnavailable)}`,
        gwLine,
      ].join("\n"),
    );
    return 0;
  }

  if (cmd === "host stop") {
    if (target.kind === "local") {
      const { stopHostService } = await import("@ipab/host");
      if (await stopHostService(serviceInputs())) {
        emit(
          { stopping: true },
          "Managed L1 host stopped until the next login or service-start.",
        );
        return 0;
      }
    }
    const res = await withWorkbench((client) => client.hostShutdown());
    emit(res, "L1 host shutdown requested.");
    return 0;
  }

  if (cmd === "host service-spec") {
    const {
      formatOsServiceSpecHuman,
      generateOsServiceSpec,
      parseOsServicePlatform,
    } = await import("@ipab/host");
    if (parsed.options.account !== undefined) {
      syntax(
        "--account was removed; service-install uses the current user without credentials.",
      );
    }
    if (parsed.options["init-trust"]) {
      syntax(
        "--init-trust is not supported by OS hosting; initialize Trust explicitly before service-install.",
      );
    }
    const stateDir = resolveLocalStateDir();
    const platformRaw =
      typeof parsed.options.platform === "string"
        ? parsed.options.platform
        : undefined;
    const platform = platformRaw
      ? parseOsServicePlatform(platformRaw)
      : undefined;
    const execPath =
      typeof parsed.options["exec-path"] === "string"
        ? parsed.options["exec-path"]
        : undefined;
    const trustRoot =
      typeof parsed.options["trust-root"] === "string"
        ? parsed.options["trust-root"]
        : undefined;
    const nodeBin =
      typeof parsed.options["node-bin"] === "string"
        ? parsed.options["node-bin"]
        : undefined;
    const spec = generateOsServiceSpec({
      stateDir,
      ...(platform !== undefined ? { platform } : {}),
      ...(execPath !== undefined ? { execPath } : {}),
      ...(trustRoot !== undefined ? { trustRoot } : {}),
      ...(nodeBin !== undefined ? { nodeBin } : {}),
    });
    emit(spec, formatOsServiceSpecHuman(spec));
    return 0;
  }

  if (
    cmd === "host service-install" ||
    cmd === "host service-start" ||
    cmd === "host service-status" ||
    cmd === "host service-uninstall"
  ) {
    const {
      installHostService,
      startHostService,
      inspectHostService,
      uninstallHostService,
    } = await import("@ipab/host");
    const operations = {
      "host service-install": installHostService,
      "host service-start": startHostService,
      "host service-status": inspectHostService,
      "host service-uninstall": uninstallHostService,
    };
    const report = await operations[cmd](serviceInputs());
    emit(
      report,
      `${report.manager}: ${report.phase} (${report.registration})${report.error ? `; ${report.error.code}: ${report.error.remedy}` : ""}`,
    );
    return report.error ||
      report.phase === "stopping" ||
      report.phase === "removing"
      ? 1
      : 0;
  }

  // ── service ──
  if (cmd === "service register") {
    const restartPolicy = parseRestartPolicy(parsed.options["restart-policy"]);
    const contractVersion =
      typeof parsed.options["contract-version"] === "string"
        ? parsed.options["contract-version"]
        : undefined;
    const argvTemplate = parsed.positional.slice(2);
    const view = await withWorkbench((client) =>
      client.serviceRegister({
        serviceId: first!,
        appCid: second!,
        argvTemplate,
        ...(restartPolicy !== undefined ? { restartPolicy } : {}),
        ...(contractVersion !== undefined ? { contractVersion } : {}),
      }),
    );
    emit(
      view,
      `Registered service ${view.service.serviceId} (enabled=${String(view.service.enabled)}, desired=${view.service.desired}, status=${view.runtime.status})`,
    );
    return 0;
  }

  if (cmd === "service list") {
    const res = await withWorkbench((client) => client.serviceList());
    emit(
      res,
      table(
        ["SERVICE", "ENABLED", "DESIRED", "STATUS", "APP CID"],
        res.services.map((v) => [
          printable(v.service.serviceId),
          String(v.service.enabled),
          v.service.desired,
          v.runtime.status,
          shortCid(v.service.appCid),
        ]),
        "No resident services registered.",
      ),
    );
    return 0;
  }

  if (cmd === "service inspect") {
    const view = await withWorkbench((client) => client.serviceInspect(first!));
    emit(
      view,
      [
        `Service: ${view.service.serviceId}`,
        `App CID: ${view.service.appCid}`,
        `Enabled: ${String(view.service.enabled)}`,
        `Desired: ${view.service.desired}`,
        `Observed: ${view.runtime.status}`,
        `Restart Policy: ${view.service.restartPolicy}`,
        `Generation: ${String(view.runtime.runGeneration)}`,
      ].join("\n"),
    );
    return 0;
  }

  if (cmd === "service enable") {
    const view = await withWorkbench((client) => client.serviceEnable(first!));
    emit(view, `Enabled service ${view.service.serviceId}`);
    return 0;
  }

  if (cmd === "service authorize") {
    const view = await withWorkbench((client) =>
      client.serviceAuthorize(first!),
    );
    emit(view, `Authorized service ${view.service.serviceId}`);
    return 0;
  }

  if (cmd === "service disable") {
    const view = await withWorkbench((client) => client.serviceDisable(first!));
    emit(view, `Disabled service ${view.service.serviceId}`);
    return 0;
  }

  if (cmd === "service start") {
    const view = await withWorkbench((client) => client.serviceStart(first!));
    emit(
      view,
      `Started service ${view.service.serviceId} (status=${view.runtime.status})`,
    );
    return 0;
  }

  if (cmd === "service stop") {
    const view = await withWorkbench((client) => client.serviceStop(first!));
    emit(
      view,
      `Stopped service ${view.service.serviceId} (status=${view.runtime.status})`,
    );
    return 0;
  }

  if (cmd === "service restart") {
    const view = await withWorkbench((client) => client.serviceRestart(first!));
    emit(
      view,
      `Restarted service ${view.service.serviceId} (status=${view.runtime.status})`,
    );
    return 0;
  }

  if (cmd === "service update") {
    const restartPolicy = parseRestartPolicy(parsed.options["restart-policy"]);
    const appCid =
      typeof parsed.options["app-cid"] === "string"
        ? parsed.options["app-cid"]
        : undefined;
    const contractVersion =
      typeof parsed.options["contract-version"] === "string"
        ? parsed.options["contract-version"]
        : undefined;
    const extraArgs = parsed.positional.slice(1);
    const view = await withWorkbench((client) =>
      client.serviceUpdate(first!, {
        ...(appCid !== undefined ? { appCid } : {}),
        ...(restartPolicy !== undefined ? { restartPolicy } : {}),
        ...(contractVersion !== undefined ? { contractVersion } : {}),
        ...(extraArgs.length > 0 ? { argvTemplate: extraArgs } : {}),
      }),
    );
    emit(
      view,
      `Updated service ${view.service.serviceId} (rev=${String(view.service.configRevision)})`,
    );
    return 0;
  }

  if (cmd === "service remove") {
    const res = await withWorkbench((client) => client.serviceRemove(first!));
    emit(res, `Removed service ${res.serviceId}`);
    return 0;
  }

  if (cmd === "service reset-failed") {
    const view = await withWorkbench((client) =>
      client.serviceResetFailed(first!),
    );
    emit(
      view,
      `Reset failed state for service ${view.service.serviceId} (status=${view.runtime.status})`,
    );
    return 0;
  }

  // ── session & session note ──
  if (cmd === "session list") {
    const showAll = parsed.options.all === true;
    const res = await withWorkbench((client) => client.activityList());
    const activities = showAll
      ? res.activities
      : res.activities.filter(isDefaultVisibleSession);
    const hiddenStoppedCount = res.activities.length - activities.length;
    const emptyMessage =
      !showAll && hiddenStoppedCount > 0
        ? `No active interactive activities (${String(hiddenStoppedCount)} stopped hidden; pass -a/--all to include).`
        : "No interactive activities.";
    emit(
      { ...res, activities },
      table(
        ["ACTIVITY", "LIFECYCLE", "PROCESS", "LINK", "ATTACHMENTS", "APP CID"],
        activities.map((v) => [
          v.activity.activityId,
          v.activity.lifecycle,
          v.activity.processState,
          v.activity.linkState,
          String(v.attachments.length),
          shortCid(v.activity.appCid),
        ]),
        emptyMessage,
      ),
    );
    return 0;
  }

  if (cmd === "session inspect") {
    const view = await withWorkbench((client) =>
      client.activityInspect(first!),
    );
    emit(
      view,
      [
        `Activity: ${view.activity.activityId}`,
        `App CID: ${view.activity.appCid}`,
        `Lifecycle: ${view.activity.lifecycle}`,
        `Process: ${view.activity.processState}`,
        `Link: ${view.activity.linkState}`,
        `Operation: ${view.activity.operationState}`,
        `Attachments: ${String(view.attachments.length)}`,
      ].join("\n"),
    );
    return 0;
  }

  if (cmd === "session attach") {
    const participantId =
      typeof parsed.options.participant === "string"
        ? parsed.options.participant
        : `cli-${process.pid}`;
    const leaseTtlMs = parseOptionalPosInt(
      parsed.options["lease-ttl-ms"],
      "--lease-ttl-ms",
    );
    const att = await withWorkbench((client) =>
      client.activityAttach({
        activityId: first!,
        participantId,
        ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
      }),
    );
    emit(
      att,
      `Attached ${att.attachmentId} to ${att.activityId} (expires ${att.expiresAt})`,
    );
    return 0;
  }

  if (cmd === "session heartbeat") {
    const leaseTtlMs = parseOptionalPosInt(
      parsed.options["lease-ttl-ms"],
      "--lease-ttl-ms",
    );
    const att = await withWorkbench((client) =>
      client.activityHeartbeat({
        attachmentId: first!,
        ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
      }),
    );
    emit(
      att,
      `Renewed ${att.attachmentId} for ${att.activityId} (expires ${att.expiresAt})`,
    );
    return 0;
  }

  if (cmd === "session detach") {
    const res = await withWorkbench((client) => client.activityDetach(first!));
    emit(
      res,
      `Detached ${res.attachmentId} from ${res.activityId} (remaining=${String(res.remainingAttachments)})`,
    );
    return 0;
  }

  if (cmd === "session suspend") {
    const view = await withWorkbench((client) =>
      client.activitySuspend(first!),
    );
    emit(
      view,
      `Suspended activity ${view.activity.activityId} (lifecycle=${view.activity.lifecycle})`,
    );
    return 0;
  }

  if (cmd === "session kill") {
    const view = await withWorkbench((client) => client.activityKill(first!));
    emit(
      view,
      `Killed activity ${view.activity.activityId} (lifecycle=${view.activity.lifecycle})`,
    );
    return 0;
  }

  if (cmd === "session request") {
    const rawPayload = second!;
    const data = parsed.options.base64url
      ? rawPayload
      : Buffer.from(rawPayload, "utf8").toString("base64url");
    const timeoutMilliseconds = parseOptionalPosInt(
      parsed.options.timeout,
      "--timeout",
    );
    const res = await withWorkbench((client) =>
      client.activityRequest({
        activityId: first!,
        payload: { data },
        ...(timeoutMilliseconds !== undefined ? { timeoutMilliseconds } : {}),
      }),
    );
    const decoded = Buffer.from(res.data, "base64url").toString("utf8");
    emit({ data: res.data, text: decoded }, decoded);
    return 0;
  }

  if (cmd === "session notify") {
    const rawPayload = second!;
    const data = parsed.options.base64url
      ? rawPayload
      : Buffer.from(rawPayload, "utf8").toString("base64url");
    await withWorkbench((client) =>
      client.activityNotify({
        activityId: first!,
        payload: { data },
      }),
    );
    emit({ notified: true, activityId: first! }, `Notified ${first!}`);
    return 0;
  }

  if (cmd === "session logs") {
    const offset =
      typeof parsed.options.offset === "string" ? parsed.options.offset : null;
    const limit =
      typeof parsed.options.limit === "string"
        ? parseNonNegInt(parsed.options.limit, "--limit")
        : undefined;
    const logs = await withWorkbench((client) =>
      client.activityLogs({
        activityId: first!,
        offset,
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
    const decoded = Buffer.from(logs.data, "base64url").toString("utf8");
    emit(logs, decoded);
    return 0;
  }

  if (cmd === "session wait") {
    const MAX_WAIT_TIMEOUT_MS = 2_147_483_647;
    const afterSeq =
      parsed.options["after-seq"] !== undefined
        ? parseNonNegInt(parsed.options["after-seq"], "--after-seq")
        : 0;
    const timeoutMs =
      parsed.options.timeout !== undefined
        ? parseNonNegInt(parsed.options.timeout, "--timeout")
        : 30_000;
    if (timeoutMs > MAX_WAIT_TIMEOUT_MS) {
      syntax(
        `Invalid --timeout; must be at most ${String(MAX_WAIT_TIMEOUT_MS)} ms.`,
      );
    }

    const activityId = first!;
    const result = await withWorkbench(async (client) => {
      const firstPage = await client.activityWait({
        activityId,
        afterSeq,
        timeoutMs,
      });
      const events: ActivityEventRecord[] = [...firstPage.events];
      let nextSeq = firstPage.nextSeq;
      let terminated = firstPage.terminated;
      let reason: ActivityTerminalReason | null = firstPage.reason;
      const timedOut = firstPage.timedOut;
      const snapshotTail = firstPage.snapshotTail;
      let hasMore = firstPage.hasMore;

      while (hasMore) {
        const page = await client.activityWait({
          activityId,
          afterSeq: nextSeq,
          timeoutMs: 0,
          snapshotTail,
        });
        events.push(...page.events);
        nextSeq = page.nextSeq;
        terminated = page.terminated;
        reason = page.reason;
        hasMore = page.hasMore;
        if (page.events.length === 0) {
          break;
        }
      }

      return {
        activityId,
        events,
        nextSeq,
        timedOut,
        terminated,
        reason,
      };
    });

    const lines: string[] = [];
    for (const ev of result.events) {
      if (ev.kind === "terminal") {
        lines.push(
          `[#${String(ev.seq)}] terminal ${ev.at} reason=${ev.reason ?? "unknown"}`,
        );
      } else {
        lines.push(
          `[#${String(ev.seq)}] ${ev.kind} ${ev.at} ${JSON.stringify(ev.payload)}`,
        );
      }
    }
    if (lines.length === 0) {
      if (result.timedOut) {
        lines.push(
          `Timed out waiting for events on ${activityId} (nextSeq=${String(result.nextSeq)})`,
        );
      } else if (result.terminated) {
        lines.push(
          `Activity ${activityId} terminated (reason=${result.reason ?? "unknown"}, nextSeq=${String(result.nextSeq)})`,
        );
      } else {
        lines.push(
          `No new events for ${activityId} (nextSeq=${String(result.nextSeq)})`,
        );
      }
    }

    emit(result, lines.join("\n"));
    return 0;
  }

  if (cmd === "session note get") {
    const note = await withWorkbench((client) => client.noteGet(first!));
    emit(
      note,
      note.text === null
        ? `(empty, version ${String(note.version)})`
        : `[v${String(note.version)}] ${note.text}`,
    );
    return 0;
  }

  if (cmd === "session note set") {
    const expectedVersion = parseNonNegInt(
      parsed.options["expected-version"],
      "--expected-version",
    );
    const clear = Boolean(parsed.options.clear);
    if (clear && second !== undefined) {
      syntax("Options --clear and TEXT argument are mutually exclusive.");
    }
    if (!clear && second === undefined) {
      syntax("Provide note TEXT or pass --clear.");
    }
    const operationId =
      typeof parsed.options["operation-id"] === "string"
        ? parsed.options["operation-id"]
        : randomUUID();
    const author =
      typeof parsed.options.author === "string"
        ? parsed.options.author
        : undefined;
    const res = await withWorkbench((client) =>
      client.noteSet({
        activityId: first!,
        expectedVersion,
        text: clear ? null : second!,
        operationId,
        ...(author !== undefined ? { author } : {}),
      }),
    );
    emit(
      res,
      `Note v${String(res.note.version)} saved for ${res.note.activityId}${res.idempotentReplay ? " (idempotent replay)" : ""}`,
    );
    return 0;
  }

  if (cmd === "session note history") {
    const res = await withWorkbench((client) => client.noteHistory(first!));
    emit(
      res,
      table(
        ["VERSION", "AUTHOR", "TEXT", "TIMESTAMP"],
        res.entries.map((e) => [
          String(e.version),
          printable(e.author),
          e.text === null ? "(cleared)" : printable(e.text),
          e.createdAt,
        ]),
        "No handoff note history.",
      ),
    );
    return 0;
  }

  // ── open / exec (single workbench scope for content lookup + managed launch) ──
  if (cmd === "open") {
    const openTarget = first!;
    const extraArgv = parsed.passthrough ?? [];
    const explicitApp =
      typeof parsed.options.app === "string" ? parsed.options.app : undefined;
    const participantId =
      typeof parsed.options.participant === "string"
        ? parsed.options.participant
        : `cli-${process.pid}`;
    const leaseTtlMs = parseOptionalPosInt(
      parsed.options["lease-ttl-ms"],
      "--lease-ttl-ms",
    );
    const res = await withWorkbench(async (client) => {
      const parsedTarget = parseKernelTarget(openTarget, { allowEmpty: false });
      const targetStat = await fsStat(client, parsedTarget);
      const resolved = await resolveOpenApp(
        client,
        targetStat,
        parsedTarget,
        openTarget,
        explicitApp,
      );
      const targetName =
        resolved.route === "fallback" && targetStat.kind === "file"
          ? parsedTarget.path.split("/").at(-1)
          : undefined;
      const opensConsoleItself =
        explicitApp === "system-console" &&
        parsedTarget.root === null &&
        parsedTarget.path === `${KERNEL_APPS_PATH}/system-console` &&
        targetStat.cid === resolved.appCid;
      const argv = buildOpenLaunchArgv(
        resolved.appCid,
        opensConsoleItself ? undefined : targetStat.cid,
        extraArgv,
        {
          readOnly: resolved.readOnly,
          ...(targetName ? { targetName } : {}),
        },
      );
      return client.activityOpen(
        createOpenActivityRequest({
          appCid: resolved.appCid,
          targetId: openTarget,
          argv,
          singleton: Boolean(parsed.options.singleton),
          forceNew: Boolean(parsed.options["force-new"]),
          participantId,
          ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
        }),
      );
    });
    emit(res, formatOpenResult(res));
    if (
      res.webUrl &&
      !parsed.options["no-browser"] &&
      ctx.env.IPAB_NO_BROWSER !== "1"
    ) {
      await launchSystemBrowser(
        res.webUrl,
        ctx.env,
        (msg) => {
          ctx.io.err(msg);
        },
        localTrustStoreDeps?.platform,
      );
    }
    return 0;
  }

  if (cmd === "exec") {
    const appRef = first!;
    const argv = parsed.positional.slice(1);
    const participantId =
      typeof parsed.options.participant === "string"
        ? parsed.options.participant
        : `cli-${process.pid}`;
    const leaseTtlMs = parseOptionalPosInt(
      parsed.options["lease-ttl-ms"],
      "--lease-ttl-ms",
    );
    const res = await withWorkbench(async (client) => {
      const app = await appInspect(client, appRef);
      return client.activityOpen({
        appCid: app.cid,
        stableAppIdentity: app.cid,
        argv,
        singleton: Boolean(parsed.options.singleton),
        forceNew: Boolean(parsed.options["force-new"]),
        participantId,
        ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
      });
    });
    emit(res, formatOpenResult(res));
    if (
      res.webUrl &&
      !parsed.options["no-browser"] &&
      ctx.env.IPAB_NO_BROWSER !== "1"
    ) {
      await launchSystemBrowser(
        res.webUrl,
        ctx.env,
        (msg) => {
          ctx.io.err(msg);
        },
        localTrustStoreDeps?.platform,
      );
    }
    return 0;
  }

  // ── trust ──
  if (cmd === "trust init") {
    const stateDir = resolveLocalStateDir();
    const res = await runTrustInit(stateDir, localTrustStoreDeps);
    emit(
      res,
      [
        `Initialized local development trust store:`,
        `  Trust root: ${res.trustRoot}`,
        `  Root key:   ${res.rootKeyId}`,
        `  Hot key:    ${res.hotKeyId}`,
        `  Next:       ${res.nextCommand}`,
      ].join("\n"),
    );
    return 0;
  }

  if (cmd === "trust enroll") {
    const stateDir = resolveLocalStateDir();
    const res = await withWorkbench((client) =>
      runTrustEnroll(stateDir, client, localTrustStoreDeps),
    );
    emit(
      res,
      res.changed
        ? `Enrolled device ${res.deviceId} (generation=${res.generation}, epoch=${res.epoch})`
        : `Device ${res.deviceId} is already enrolled (generation=${res.generation}, epoch=${res.epoch}, unchanged)`,
    );
    return 0;
  }

  if (cmd === "trust approve" || cmd === "trust revoke") {
    const stateDir = resolveLocalStateDir();
    const action = cmd === "trust approve" ? "approve" : "revoke";
    const res = await withWorkbench((client) =>
      runTrustDecision(action, first!, stateDir, client, localTrustStoreDeps),
    );
    emit(
      res,
      `${action === "approve" ? "Approved" : "Revoked"} ${res.appCid} (counter=${res.counter}, epoch=${res.epoch}, trusted=${String(res.trusted)})`,
    );
    return 0;
  }

  if (cmd === "trust inspect") {
    const authority = await withWorkbench((client) => client.trustInspect());
    emit(authority, JSON.stringify(authority, null, 2));
    return 0;
  }

  if (cmd === "trust evaluate") {
    const deviceId =
      typeof parsed.options["device-id"] === "string"
        ? parsed.options["device-id"]
        : undefined;
    const verdict = await withWorkbench((client) =>
      client.trustEvaluate({
        appCid: first!,
        ...(deviceId !== undefined ? { deviceId } : {}),
      }),
    );
    emit(
      verdict,
      `Trusted: ${String(verdict.trusted)} (epoch=${verdict.epoch}, barrier=${verdict.barrier})`,
    );
    return 0;
  }

  if (cmd === "trust list") {
    const deviceId =
      typeof parsed.options["device-id"] === "string"
        ? parsed.options["device-id"]
        : null;
    const after =
      typeof parsed.options.after === "string" ? parsed.options.after : null;
    const limit =
      typeof parsed.options.limit === "string"
        ? parseNonNegInt(parsed.options.limit, "--limit")
        : 16;
    const evidence = await withWorkbench((client) =>
      client.trustList({ appCid: first!, deviceId, after, limit }),
    );
    emit(evidence, JSON.stringify(evidence, null, 2));
    return 0;
  }

  if (cmd === "trust install") {
    const roster = await resolveJwsInput(first!);
    const authority = await withWorkbench((client) =>
      client.trustInstall({ roster }),
    );
    emit(authority, JSON.stringify(authority, null, 2));
    return 0;
  }

  if (cmd === "trust apply") {
    const token = await resolveJwsInput(first!);
    let jwsTyp: string | undefined;
    const dotIndex = token.indexOf(".");
    if (dotIndex > 0) {
      try {
        const header = JSON.parse(
          Buffer.from(token.slice(0, dotIndex), "base64url").toString("utf8"),
        ) as Record<string, unknown>;
        if (typeof header.typ === "string") {
          jwsTyp = header.typ;
        }
      } catch {
        // Fall through to decision validation on malformed JWS.
      }
    }
    const isRoster =
      target.kind === "remote" && jwsTyp === "ipab-roster-v1+jws";
    const res = await withWorkbench((client) =>
      client.trustApply(isRoster ? { roster: token } : { decision: token }),
    );
    emit(
      res,
      `Applied ${isRoster ? "roster" : "decision"} (changed=${String(res.changed)})`,
    );
    return 0;
  }

  // ── mcp ──
  if (cmd === "mcp") {
    const { runL1McpStdio } = await import("../l1-mcp.js");
    await runL1McpStdio({
      target,
      workbenchOptions,
    });
    return 0;
  }

  if (
    cmd.startsWith("host ") ||
    cmd.startsWith("service ") ||
    cmd.startsWith("session ") ||
    cmd.startsWith("trust ")
  ) {
    throw new HostError(`Unhandled L1 command "${cmd}".`);
  }

  return undefined;
}
