import { existsSync } from "node:fs";
import { inspectWorkbenchLock, type WorkbenchLockInspection } from "@ipab/host";
import {
  HostError,
  isHostFailureError,
  isL1TransportUnavailableError,
  withWorkbench,
  type L1HostStatusResponse,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
} from "@ipab/host-client";
import {
  appList,
  bindingFallbackInspect,
  bindingList,
} from "../kernel-content.js";
import {
  deriveSwarmScope,
  listSystemAppReceipts,
  systemAppCarPath,
  type SystemAppReceipt,
} from "../system-app-lifecycle.js";
import {
  evaluateSystemAppCompatibility,
  OFFICIAL_SYSTEM_APP_NAMES,
  parseSystemAppManifestJson,
  type CompatibilityResult,
  type SystemAppBinding,
  type SystemAppManifest,
} from "../system-app-manifest.js";

export const DEFAULT_DOCTOR_SYSTEM_APPS_TIMEOUT_MS = 3_000;
export const DEFAULT_DOCTOR_SYSTEM_APP_ITEM_TIMEOUT_MS = 2_000;

export type DoctorSystemAppStatus =
  "ok" | "warning" | "incompatible" | "missing" | "error";

export interface DoctorSystemAppBindingStatus {
  readonly route: string;
  readonly state: "bound" | "missing" | "other-app";
  readonly currentAppCid: string | null;
}

export interface DoctorSystemAppItem {
  readonly name: string;
  readonly status: DoctorSystemAppStatus;
  readonly cid: string | null;
  readonly version: string | null;
  readonly receiptVersion: string | null;
  readonly receiptCid: string | null;
  readonly retainedCarPresent: boolean | null;
  readonly compatibility: CompatibilityResult | null;
  readonly bindings: readonly DoctorSystemAppBindingStatus[];
  readonly trustDecision: string | null;
  readonly issues: readonly string[];
  readonly suggestedCommands: readonly string[];
}

export interface DoctorSystemAppsReport {
  readonly status: "ok" | "skipped" | "error";
  readonly offlineOnly: true;
  readonly informational: true;
  readonly reason?: string;
  readonly hostEnvironment: {
    readonly kernelVersion: string | null;
    readonly kernelAbiVersion: string | null;
    readonly l1ApiVersion: string | null;
  } | null;
  readonly apps: readonly DoctorSystemAppItem[];
}

export interface CheckDoctorSystemAppsOptions {
  readonly stateDir: string;
  readonly probeTimeoutMs?: number;
  readonly perAppTimeoutMs?: number;
  readonly createLocalClient?: WorkbenchConnectionOptions["createLocalClient"];
  readonly inspectLock?: (
    stateDir: string,
  ) => Promise<WorkbenchLockInspection> | WorkbenchLockInspection;
}

function bindingRouteLabel(binding: SystemAppBinding): string {
  return binding.kind === "fallback"
    ? "fallback"
    : `schema:${binding.schemaCid}`;
}

function formatErrorReason(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "AbortError" || err.name === "TimeoutError") {
      return "timed out while inspecting app";
    }
    return err.message;
  }
  return String(err);
}

async function readSystemAppManifestFromHost(
  client: WorkbenchClient,
  appCid: string,
  signal: AbortSignal,
): Promise<SystemAppManifest | null> {
  let download: Awaited<ReturnType<WorkbenchClient["downloadFile"]>>;
  try {
    download = await client.downloadFile({
      target: { root: appCid, path: "/resources/system-app.json" },
      signal,
    });
  } catch (err) {
    if (
      (err instanceof HostError && err.code === "content.notFound") ||
      (isHostFailureError(err) && err.code === "content.notFound")
    ) {
      return null;
    }
    throw err;
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of download.stream) {
    signal.throwIfAborted();
    if (chunk instanceof Uint8Array) {
      chunks.push(chunk);
    } else if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk, "utf8"));
    }
  }
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(merged);
  return parseSystemAppManifestJson(text);
}

function checkRetainedCarPresent(
  stateDir: string,
  receipt: SystemAppReceipt,
): boolean {
  if (receipt.to.carPath) {
    return existsSync(receipt.to.carPath);
  }
  if (receipt.to.sha256) {
    return existsSync(systemAppCarPath(stateDir, receipt.to.sha256));
  }
  return false;
}

const OFFICIAL_SYSTEM_APP_SET = new Set<string>(OFFICIAL_SYSTEM_APP_NAMES);

async function inspectSingleSystemApp(
  client: WorkbenchClient,
  stateDir: string,
  name: string,
  hostCid: string | null,
  receipt: SystemAppReceipt | null,
  hostStatus: L1HostStatusResponse,
  bindingMap: ReadonlyMap<string, string>,
  fallbackCid: string | null,
  perAppTimeoutMs: number,
): Promise<DoctorSystemAppItem | null> {
  const signal = AbortSignal.timeout(perAppTimeoutMs);
  const issues: string[] = [];
  const suggestedCommands: string[] = [];

  if (!hostCid) {
    if (!receipt && !OFFICIAL_SYSTEM_APP_SET.has(name)) return null;
    if (receipt) {
      const retainedCarPresent = checkRetainedCarPresent(stateDir, receipt);
      issues.push(
        `Receipt ${receipt.receiptId} exists (version ${receipt.to.version ?? "unknown"}) but /ipab/apps/${name} is not registered in Host.`,
      );
      suggestedCommands.push(`ipab app install ${name}`);
      return {
        name,
        status: "missing",
        cid: null,
        version: null,
        receiptVersion: receipt.to.version,
        receiptCid: receipt.to.cid,
        retainedCarPresent,
        compatibility: null,
        bindings: [],
        trustDecision: null,
        issues,
        suggestedCommands,
      };
    }
    // WI #119: Fresh Host advisory guidance for official System Apps.
    issues.push(`Official System App "${name}" is not installed on this Host.`);
    suggestedCommands.push(`ipab app install ${name}`);
    return {
      name,
      status: "missing",
      cid: null,
      version: null,
      receiptVersion: null,
      receiptCid: null,
      retainedCarPresent: null,
      compatibility: null,
      bindings: [],
      trustDecision: null,
      issues,
      suggestedCommands,
    };
  }

  let manifest: SystemAppManifest | null;
  try {
    manifest = await readSystemAppManifestFromHost(client, hostCid, signal);
  } catch (err) {
    // If there is no receipt and bundle read fails, still isolate the error when a receipt exists;
    // for non-system apps without receipts, only report if it actually failed unexpectedly.
    if (!receipt) {
      return {
        name,
        status: "error",
        cid: hostCid,
        version: null,
        receiptVersion: null,
        receiptCid: null,
        retainedCarPresent: null,
        compatibility: null,
        bindings: [],
        trustDecision: null,
        issues: [
          `Failed to inspect bundle metadata: ${formatErrorReason(err)}`,
        ],
        suggestedCommands: [],
      };
    }
    const retainedCarPresent = checkRetainedCarPresent(stateDir, receipt);
    return {
      name,
      status: "error",
      cid: hostCid,
      version: null,
      receiptVersion: receipt.to.version,
      receiptCid: receipt.to.cid,
      retainedCarPresent,
      compatibility: null,
      bindings: [],
      trustDecision: null,
      issues: [`Failed to inspect bundle metadata: ${formatErrorReason(err)}`],
      suggestedCommands:
        retainedCarPresent && receipt.from.cid !== null
          ? [`ipab app rollback ${name} --receipt ${receipt.receiptId}`]
          : [`ipab app install ${name}`],
    };
  }

  if (!manifest) {
    // Not a System App unless a local receipt claims it is or it uses an official System App name.
    const isOfficial = OFFICIAL_SYSTEM_APP_SET.has(name);
    if (!receipt && !isOfficial) {
      return null;
    }

    let trustDecision: string | null;
    try {
      const verdict = await client.trustEvaluate(
        { appCid: hostCid },
        { signal },
      );
      trustDecision = verdict.trusted ? "trusted" : "untrusted";
      if (!verdict.trusted) {
        issues.push("Trust verdict is untrusted.");
        suggestedCommands.push(`ipab trust approve ${hostCid}`);
      }
    } catch {
      trustDecision = null;
    }

    if (receipt) {
      issues.push(
        `Registered bundle at /ipab/apps/${name} is missing resources/system-app.json; compatibility with current Host is unknown.`,
      );
      if (receipt.from.cid !== null) {
        suggestedCommands.push(
          `ipab app rollback ${name} --receipt ${receipt.receiptId}`,
        );
      } else {
        suggestedCommands.push(`ipab app install ${name}`);
      }
      suggestedCommands.push(`ipab app inspect ${name}`);
      return {
        name,
        status: "warning",
        cid: hostCid,
        version: null,
        receiptVersion: receipt.to.version,
        receiptCid: receipt.to.cid,
        retainedCarPresent: checkRetainedCarPresent(stateDir, receipt),
        compatibility: null,
        bindings: [],
        trustDecision,
        issues,
        suggestedCommands: [...new Set(suggestedCommands)],
      };
    }

    // WI #121: Registered official System App without resources/system-app.json or local receipt.
    issues.push(
      `Official System App "${name}" is registered at /ipab/apps/${name} without resources/system-app.json or a local lifecycle receipt; compatibility with current Host is unknown.`,
    );
    suggestedCommands.push(
      `ipab app inspect ${name}`,
      `ipab app upgrade ${name} --check`,
    );
    return {
      name,
      status: "warning",
      cid: hostCid,
      version: null,
      receiptVersion: null,
      receiptCid: null,
      retainedCarPresent: null,
      compatibility: null,
      bindings: [],
      trustDecision,
      issues,
      suggestedCommands: [...new Set(suggestedCommands)],
    };
  }

  const compatibility = evaluateSystemAppCompatibility(manifest, {
    kernelAbiVersion: hostStatus.kernel?.abiVersion ?? null,
    kernelVersion: hostStatus.kernel?.implementation.version ?? null,
    l1ApiVersion: hostStatus.l1ApiVersion ?? null,
  });

  if (!compatibility.compatible) {
    issues.push(
      `Incompatible with current Host: ${compatibility.reasons.join("; ")}`,
    );
    suggestedCommands.push(`ipab app upgrade ${name}`);
    if (receipt && receipt.from.cid !== null) {
      suggestedCommands.push(
        `ipab app rollback ${name} --receipt ${receipt.receiptId}`,
      );
    }
  }

  const bindingStatuses: DoctorSystemAppBindingStatus[] = [];
  for (const b of manifest.bindings) {
    const route = bindingRouteLabel(b);
    const currentAppCid =
      b.kind === "fallback"
        ? fallbackCid
        : (bindingMap.get(b.schemaCid) ?? null);
    if (currentAppCid === hostCid) {
      bindingStatuses.push({ route, state: "bound", currentAppCid });
    } else if (currentAppCid === null) {
      bindingStatuses.push({ route, state: "missing", currentAppCid: null });
      issues.push(`Declared binding ${route} is not configured.`);
    } else {
      bindingStatuses.push({ route, state: "other-app", currentAppCid });
      issues.push(
        `Declared binding ${route} currently points to another App (${currentAppCid}).`,
      );
    }
  }

  if (
    bindingStatuses.some((b) => b.state === "missing") &&
    !suggestedCommands.some(
      (c) => c.includes("install") || c.includes("upgrade"),
    )
  ) {
    suggestedCommands.push(`ipab app upgrade ${name} --apply-bindings`);
  }

  let trustDecision: string | null;
  try {
    const verdict = await client.trustEvaluate({ appCid: hostCid }, { signal });
    trustDecision = verdict.trusted ? "trusted" : "untrusted";
    if (!verdict.trusted) {
      issues.push("Trust verdict is untrusted.");
      suggestedCommands.push(`ipab trust approve ${hostCid}`);
    }
  } catch {
    trustDecision = null;
  }

  let retainedCarPresent: boolean | null = null;
  if (receipt) {
    retainedCarPresent = checkRetainedCarPresent(stateDir, receipt);
    if (receipt.to.cid !== hostCid) {
      issues.push(
        `Host CID (${hostCid}) differs from local receipt CID (${receipt.to.cid}).`,
      );
    }
    if (!retainedCarPresent) {
      issues.push("Local retained CAR for current receipt is missing.");
    }
  }

  let status: DoctorSystemAppStatus = "ok";
  if (!compatibility.compatible) {
    status = "incompatible";
  } else if (issues.length > 0) {
    status = "warning";
  }

  return {
    name,
    status,
    cid: hostCid,
    version: manifest.version,
    receiptVersion: receipt?.to.version ?? null,
    receiptCid: receipt?.to.cid ?? null,
    retainedCarPresent,
    compatibility,
    bindings: bindingStatuses,
    trustDecision,
    issues,
    suggestedCommands: [...new Set(suggestedCommands)],
  };
}

export async function checkDoctorSystemApps(
  options: CheckDoctorSystemAppsOptions,
): Promise<DoctorSystemAppsReport> {
  const probeTimeoutMs =
    options.probeTimeoutMs ?? DEFAULT_DOCTOR_SYSTEM_APPS_TIMEOUT_MS;
  const perAppTimeoutMs =
    options.perAppTimeoutMs ?? DEFAULT_DOCTOR_SYSTEM_APP_ITEM_TIMEOUT_MS;
  const inspectLock = options.inspectLock ?? inspectWorkbenchLock;

  const lock = await inspectLock(options.stateDir);
  if (lock.status !== "live") {
    return {
      status: "skipped",
      offlineOnly: true,
      informational: true,
      reason: "host-not-running",
      hostEnvironment: null,
      apps: [],
    };
  }

  try {
    return await withWorkbench(
      { kind: "local", stateDir: options.stateDir },
      async (client) => {
        const probeSignal = AbortSignal.timeout(probeTimeoutMs);
        const hostStatus = await client.hostStatus({ signal: probeSignal });
        const swarmScope = deriveSwarmScope(hostStatus);
        const receipts = await listSystemAppReceipts(options.stateDir, {
          swarmScope,
        });
        const receiptByName = new Map<string, SystemAppReceipt>();
        for (const r of receipts) {
          if (!receiptByName.has(r.name)) {
            receiptByName.set(r.name, r);
          }
        }

        const installedApps = await appList(client);
        const hostCidByName = new Map(
          installedApps.map((app) => [app.name, app.cid]),
        );

        const bindings = await bindingList(client);
        const bindingMap = new Map(
          bindings.map((b) => [b.schemaCid, b.appCid]),
        );
        let fallbackCid: string | null;
        try {
          const fb = await bindingFallbackInspect(client);
          fallbackCid = fb.appCid;
        } catch {
          fallbackCid = null;
        }

        // WI #119: Seed the 5 official System App names so fresh Hosts report advisory install commands.
        const candidateNames = new Set<string>([
          ...OFFICIAL_SYSTEM_APP_NAMES,
          ...receiptByName.keys(),
          ...hostCidByName.keys(),
        ]);

        const items: DoctorSystemAppItem[] = [];
        for (const name of [...candidateNames].sort()) {
          const item = await inspectSingleSystemApp(
            client,
            options.stateDir,
            name,
            hostCidByName.get(name) ?? null,
            receiptByName.get(name) ?? null,
            hostStatus,
            bindingMap,
            fallbackCid,
            perAppTimeoutMs,
          );
          if (item) {
            items.push(item);
          }
        }

        return {
          status: "ok" as const,
          offlineOnly: true as const,
          informational: true as const,
          hostEnvironment: {
            kernelVersion: hostStatus.kernel?.implementation.version ?? null,
            kernelAbiVersion: hostStatus.kernel?.abiVersion ?? null,
            l1ApiVersion: hostStatus.l1ApiVersion ?? null,
          },
          apps: items,
        };
      },
      options.createLocalClient
        ? { createLocalClient: options.createLocalClient }
        : undefined,
    );
  } catch (err) {
    if (isL1TransportUnavailableError(err)) {
      return {
        status: "skipped",
        offlineOnly: true,
        informational: true,
        reason: "host-not-running",
        hostEnvironment: null,
        apps: [],
      };
    }
    return {
      status: "error",
      offlineOnly: true,
      informational: true,
      reason: formatErrorReason(err),
      hostEnvironment: null,
      apps: [],
    };
  }
}

export function formatDoctorSystemAppsText(
  report: DoctorSystemAppsReport,
  options?: { readonly fix?: boolean },
): string {
  const lines: string[] = ["", "System Apps (offline, informational):"];
  if (report.status === "skipped") {
    lines.push(
      `  [SKIP] Host not running (${report.reason ?? "unavailable"}); skipping local System App check.`,
    );
    return lines.join("\n");
  }
  if (report.status === "error") {
    lines.push(
      `  [ERROR] Unable to inspect System Apps: ${report.reason ?? "unknown error"}`,
    );
    return lines.join("\n");
  }
  if (report.apps.length === 0) {
    lines.push("  (none installed)");
    return lines.join("\n");
  }
  for (const app of report.apps) {
    const ver = app.version ?? app.receiptVersion ?? "unknown";
    const trustPart = app.trustDecision ? `, trust=${app.trustDecision}` : "";
    lines.push(
      `  [${app.status.toUpperCase()}] ${app.name} (${ver}${trustPart})`,
    );
    for (const issue of app.issues) {
      lines.push(`    - ${issue}`);
    }
    if (options?.fix && app.suggestedCommands.length > 0) {
      for (const cmd of app.suggestedCommands) {
        lines.push(`    Suggested fix (run manually): ${cmd}`);
      }
    }
  }
  return lines.join("\n");
}
