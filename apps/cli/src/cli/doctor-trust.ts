import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  inspectWorkbenchLock,
  type DoctorCheck,
  type WorkbenchLockInspection,
} from "@ipab/host";
import {
  HostError,
  L1IpcError,
  isHostFailureError,
  isL1TransportUnavailableError,
  withWorkbench,
  type Authority,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
} from "@ipab/host-client";
import {
  formatNextHostRunCommand,
  parseInstalledRosterUnverified,
  quoteShellArg,
  validateAuthorityMetadata,
  verifyInstalledRoster,
  type RosterPayload,
} from "./local-trust-crypto.js";
import {
  ROOT_PUBLIC_FILENAME,
  localTrustDirPath,
  readLocalTrustPublicRoot,
  type LoadedLocalTrustPublicRoot,
  type LocalTrustStoreDeps,
} from "./local-trust-store.js";

export const DEFAULT_DOCTOR_TRUST_PROBE_TIMEOUT_MS = 3_000;

export interface DoctorTrustCheckOptions {
  readonly stateDir: string;
  readonly baseChecks: readonly DoctorCheck[];
  readonly platform?: NodeJS.Platform;
  readonly probeTimeoutMs?: number;
  readonly localTrustDeps?: LocalTrustStoreDeps;
  readonly createLocalClient?: WorkbenchConnectionOptions["createLocalClient"];
  readonly inspectLock?: (
    stateDir: string,
  ) => Promise<WorkbenchLockInspection> | WorkbenchLockInspection;
}

type LocalTrustState =
  | { readonly kind: "absent"; readonly rootPublicPath: string }
  | { readonly kind: "valid"; readonly root: LoadedLocalTrustPublicRoot }
  | {
      readonly kind: "invalid";
      readonly rootPublicPath: string;
      readonly reason: string;
    };

type HostTrustProbe =
  | { readonly kind: "host-not-running" }
  | { readonly kind: "trust-unavailable"; readonly deviceId: string }
  | {
      readonly kind: "authority";
      readonly deviceId: string;
      readonly authority: Authority;
    }
  | { readonly kind: "status-conflict"; readonly deviceId: string }
  | { readonly kind: "probe-error"; readonly reason: string };

type EvaluatedAuthority =
  | {
      readonly kind: "ok";
      readonly root: string;
      readonly generation: string;
      readonly epoch: string;
      readonly roster: RosterPayload | null;
      readonly verified: boolean;
    }
  | { readonly kind: "invalid"; readonly reason: string };

function isErrnoWithCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || err.name === "TimeoutError";
}

function getTrustFailureCode(err: unknown): string | undefined {
  if (isHostFailureError(err) || err instanceof L1IpcError) {
    return err.code;
  }
  return undefined;
}

function mapLocalTrustErrorReason(err: unknown): string {
  if (err instanceof HostError) {
    switch (err.code) {
      case "LOCAL_TRUST_NOT_INITIALIZED":
        return "local-trust directory exists but root.jwk.json is missing";
      case "LOCAL_TRUST_INSECURE_DIR":
      case "INSECURE_STATE_DIR":
        return "local-trust directory has unsafe permissions, ownership, or file type";
      case "LOCAL_TRUST_INSECURE_FILE":
        return "local-trust/root.jwk.json has unsafe permissions, ownership, file type, or size";
      case "LOCAL_TRUST_INVALID_KEY":
        return "local-trust/root.jwk.json is unreadable or not a valid Ed25519 public JWK";
      default:
        return "local-trust configuration could not be verified";
    }
  }
  return "local-trust configuration could not be verified";
}

function mapRosterErrorReason(
  err: unknown,
  verifiedWithLocalRoot: boolean,
): string {
  if (err instanceof HostError) {
    switch (err.code) {
      case "LOCAL_TRUST_INVALID_JWS":
        return verifiedWithLocalRoot
          ? "installed roster JWS failed structure or Ed25519 signature verification against local-trust root"
          : "installed roster JWS has invalid structure or header";
      case "LOCAL_TRUST_INVALID_ROSTER":
      case "LOCAL_TRUST_INVALID_U64":
      case "LOCAL_TRUST_INVALID_KEY":
        return "active trust authority metadata or installed roster payload is malformed or inconsistent";
      case "LOCAL_TRUST_ROOT_MISMATCH":
        return "installed trust authority root does not match expected root key id";
      default:
        return "active trust authority or installed roster failed validation";
    }
  }
  return "active trust authority or installed roster failed validation";
}

async function runWithTimeout<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const err = new Error("probe timed out");
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function inspectLocalTrustState(
  stateDir: string,
  deps: LocalTrustStoreDeps = {},
): Promise<LocalTrustState> {
  const dirPath = localTrustDirPath(stateDir);
  const rootPublicPath = path.resolve(path.join(dirPath, ROOT_PUBLIC_FILENAME));
  try {
    await lstat(dirPath);
  } catch (err) {
    if (isErrnoWithCode(err, "ENOENT")) {
      return { kind: "absent", rootPublicPath };
    }
    return {
      kind: "invalid",
      rootPublicPath,
      reason: "local-trust directory path could not be accessed",
    };
  }

  try {
    const root = await readLocalTrustPublicRoot(stateDir, deps);
    return { kind: "valid", root };
  } catch (err) {
    return {
      kind: "invalid",
      rootPublicPath,
      reason: mapLocalTrustErrorReason(err),
    };
  }
}

async function probeHostTrust(
  stateDir: string,
  timeoutMs: number,
  createLocalClient?: WorkbenchConnectionOptions["createLocalClient"],
  inspectLock?: (
    stateDir: string,
  ) => Promise<WorkbenchLockInspection> | WorkbenchLockInspection,
): Promise<HostTrustProbe> {
  if (inspectLock || !createLocalClient) {
    const lockState = await (inspectLock ?? inspectWorkbenchLock)(stateDir);
    if (lockState.status === "missing" || lockState.status === "stale") {
      return { kind: "host-not-running" };
    }
    if (lockState.status === "malformed" || lockState.status === "unreadable") {
      return {
        kind: "probe-error",
        reason: `workbench.lock is ${lockState.status}: ${lockState.reason}`,
      };
    }
  }

  try {
    return await withWorkbench(
      { kind: "local", stateDir },
      async (client) => {
        let status: Awaited<ReturnType<WorkbenchClient["hostStatus"]>>;
        try {
          status = await runWithTimeout(timeoutMs, (signal) =>
            client.hostStatus({ signal }),
          );
        } catch (err) {
          if (
            isL1TransportUnavailableError(err) ||
            (err instanceof HostError && err.code === "HOST_NOT_RUNNING")
          ) {
            return { kind: "host-not-running" } as const;
          }
          if (isAbortOrTimeoutError(err)) {
            return {
              kind: "probe-error",
              reason: "L1 host status probe timed out",
            } as const;
          }
          return {
            kind: "probe-error",
            reason: "L1 host status probe failed",
          } as const;
        }

        const rawStatus: unknown = status;
        if (
          typeof rawStatus !== "object" ||
          rawStatus === null ||
          typeof (rawStatus as { deviceId?: unknown }).deviceId !== "string" ||
          !(rawStatus as { deviceId: string }).deviceId.trim() ||
          typeof (rawStatus as { trustUnavailable?: unknown })
            .trustUnavailable !== "boolean"
        ) {
          return {
            kind: "probe-error",
            reason: "L1 host returned invalid device or trust status metadata",
          } as const;
        }

        let authority: Authority;
        try {
          authority = await runWithTimeout(timeoutMs, (signal) =>
            client.trustInspect({ signal }),
          );
        } catch (err) {
          const failureCode = getTrustFailureCode(err);
          if (failureCode === "trust.unavailable") {
            return {
              kind: "trust-unavailable",
              deviceId: status.deviceId,
            } as const;
          }
          if (failureCode === "kernel.busy") {
            return {
              kind: "probe-error",
              reason:
                "L1 host trust authority is temporarily busy (kernel.busy)",
            } as const;
          }
          if (isAbortOrTimeoutError(err)) {
            return {
              kind: "probe-error",
              reason: "L1 host trustInspect probe timed out",
            } as const;
          }
          if (isL1TransportUnavailableError(err)) {
            return {
              kind: "probe-error",
              reason: "L1 host disconnected during trustInspect probe",
            } as const;
          }
          return {
            kind: "probe-error",
            reason: "L1 host trustInspect probe failed",
          } as const;
        }

        if (status.trustUnavailable) {
          return {
            kind: "status-conflict",
            deviceId: status.deviceId,
          } as const;
        }

        return {
          kind: "authority",
          deviceId: status.deviceId,
          authority,
        } as const;
      },
      {
        probeTimeoutMs: timeoutMs,
        ...(createLocalClient ? { createLocalClient } : {}),
      },
    );
  } catch (err) {
    if (
      (err instanceof HostError && err.code === "HOST_NOT_RUNNING") ||
      isL1TransportUnavailableError(err)
    ) {
      return { kind: "host-not-running" };
    }
    if (isAbortOrTimeoutError(err)) {
      return {
        kind: "probe-error",
        reason: "L1 host status probe timed out",
      };
    }
    return {
      kind: "probe-error",
      reason: "L1 host status probe failed",
    };
  }
}

function evaluateAuthority(
  authority: Authority,
  localRoot: LoadedLocalTrustPublicRoot | null,
): EvaluatedAuthority {
  let meta: {
    readonly root: string;
    readonly generation: string;
    readonly epoch: string;
  };
  try {
    meta = validateAuthorityMetadata(authority);
  } catch (err) {
    return {
      kind: "invalid",
      reason: mapRosterErrorReason(err, false),
    };
  }

  const sameRoot = localRoot !== null && localRoot.rootKeyId === meta.root;
  if (authority.roster === null) {
    return {
      kind: "ok",
      root: meta.root,
      generation: meta.generation,
      epoch: meta.epoch,
      roster: null,
      verified: sameRoot,
    };
  }

  if (typeof authority.roster !== "string") {
    return {
      kind: "invalid",
      reason: "active trust authority roster field has invalid type",
    };
  }

  try {
    const roster = sameRoot
      ? verifyInstalledRoster(
          authority,
          localRoot.rootKeyId,
          localRoot.rootPublicJwk,
        )
      : parseInstalledRosterUnverified(authority);
    return {
      kind: "ok",
      root: meta.root,
      generation: meta.generation,
      epoch: meta.epoch,
      roster,
      verified: sameRoot,
    };
  } catch (err) {
    return {
      kind: "invalid",
      reason: mapRosterErrorReason(err, sameRoot),
    };
  }
}

function formatTrustInitCommand(
  stateDir: string,
  platform: NodeJS.Platform,
): string {
  return `ipab --state-dir ${quoteShellArg(stateDir, platform)} trust init`;
}

function formatTrustEnrollCommand(
  stateDir: string,
  platform: NodeJS.Platform,
): string {
  return `ipab --state-dir ${quoteShellArg(stateDir, platform)} trust enroll`;
}

function formatTrustInspectCommand(
  stateDir: string,
  platform: NodeJS.Platform,
): string {
  return `ipab --state-dir ${quoteShellArg(stateDir, platform)} trust inspect`;
}

function formatTrustInstallCommand(
  stateDir: string,
  platform: NodeJS.Platform,
): string {
  return `ipab --state-dir ${quoteShellArg(stateDir, platform)} trust install <roster.jws>`;
}

function formatExternalHostRunCommand(
  stateDir: string,
  platform: NodeJS.Platform,
): string {
  return `ipab --state-dir ${quoteShellArg(stateDir, platform)} host run --trust-root <path-to-root.jwk.json> [--init-trust]`;
}

function formatUnenrolledDetail(params: {
  readonly absStateDir: string;
  readonly platform: NodeJS.Platform;
  readonly root: string;
  readonly deviceId: string;
  readonly roster: RosterPayload | null;
  readonly localTrust: LocalTrustState;
  readonly initCmd: string;
  readonly enrollCmd: string;
  readonly inspectCmd: string;
  readonly installCmd: string;
}): string {
  const {
    absStateDir,
    platform,
    root,
    deviceId,
    roster,
    localTrust,
    initCmd,
    enrollCmd,
    inspectCmd,
    installCmd,
  } = params;
  const rosterWord =
    roster === null ? "a signed roster" : "an updated signed roster";

  if (localTrust.kind === "valid" && localTrust.root.rootKeyId === root) {
    if (roster === null) {
      return `Local trust path: enroll this device (${deviceId}) with ${enrollCmd}. External/manual roster path: have the domain administrator issue a signed roster including device ${deviceId} and install it with ${installCmd}.`;
    }
    return `An existing roster is already installed under root ${root}, so single-machine ${enrollCmd} will refuse to overwrite it. Review with ${inspectCmd}, then have the domain administrator issue an updated signed roster including device ${deviceId} and install it with ${installCmd}.`;
  }

  if (localTrust.kind === "valid") {
    const localHostCmd = formatNextHostRunCommand(
      absStateDir,
      localTrust.root.trustRootPath,
      platform,
    );
    return `Active trust root (${root}) does not match local-trust root (${localTrust.root.rootKeyId}); do not run local "ipab trust enroll" against this host. External trust domain path: have the active domain administrator issue ${rosterWord} including device ${deviceId} and install it with ${installCmd}. Local trust path: only run ${enrollCmd} after restarting the host with the matching local trust root (${localHostCmd}) and confirming no conflicting roster is installed.`;
  }

  if (localTrust.kind === "invalid") {
    return `Active trust root (${root}) is managed externally and local-trust is invalid (${localTrust.reason} at ${localTrust.rootPublicPath}). External trust domain path: have the active domain administrator issue ${rosterWord} including device ${deviceId} and install it with ${installCmd}. Local trust path: keep the existing local-trust directory to avoid losing intact root or hot private keys, restore the matching trusted public key (${ROOT_PUBLIC_FILENAME}) or fix directory/file permissions, then re-run ipab doctor before using local ${enrollCmd} with a matching host trust root and no conflicting roster.`;
  }

  return `Active trust root (${root}) has no matching local-trust configuration. External trust domain path: have the active domain administrator issue ${rosterWord} including device ${deviceId} and install it with ${installCmd}. Local trust path: local ${enrollCmd} only applies after initializing local trust (${initCmd}) and running the host with that matching local trust root when no conflicting roster exists.`;
}

export async function checkDoctorTrust(
  opts: DoctorTrustCheckOptions,
): Promise<DoctorCheck> {
  const stateDirCheck = opts.baseChecks.find((c) => c.id === "state-dir");
  if (!stateDirCheck || stateDirCheck.status !== "ok") {
    return {
      id: "trust",
      status: "invalid",
      summary: "trust check skipped because state-dir is not ready",
      detail: "Fix the state-dir check first, then re-run ipab doctor.",
    };
  }

  const platform = opts.platform ?? process.platform;
  const timeoutMs =
    opts.probeTimeoutMs ?? DEFAULT_DOCTOR_TRUST_PROBE_TIMEOUT_MS;
  const absStateDir = path.resolve(opts.stateDir);
  const localTrustDeps: LocalTrustStoreDeps = opts.localTrustDeps ?? {};

  const [localTrust, hostProbe] = await Promise.all([
    inspectLocalTrustState(absStateDir, localTrustDeps),
    probeHostTrust(
      absStateDir,
      timeoutMs,
      opts.createLocalClient,
      opts.inspectLock,
    ),
  ]);

  const initCmd = formatTrustInitCommand(absStateDir, platform);
  const enrollCmd = formatTrustEnrollCommand(absStateDir, platform);
  const inspectCmd = formatTrustInspectCommand(absStateDir, platform);
  const installCmd = formatTrustInstallCommand(absStateDir, platform);
  const externalHostCmd = formatExternalHostRunCommand(absStateDir, platform);

  // Priority 1 & 2: Running L1 Host with an active Trust Authority
  if (hostProbe.kind === "authority") {
    const localRoot = localTrust.kind === "valid" ? localTrust.root : null;
    const evaluated = evaluateAuthority(hostProbe.authority, localRoot);

    if (evaluated.kind === "invalid") {
      return {
        id: "trust",
        status: "invalid",
        summary: "active trust authority or installed roster is invalid",
        detail: `${evaluated.reason}. Inspect the authority with: ${inspectCmd}`,
      };
    }

    const { root, generation, epoch, roster, verified } = evaluated;
    const { deviceId } = hostProbe;
    const enrolled =
      roster !== null &&
      roster.members.some((member) => member.deviceId === deviceId);

    if (enrolled) {
      const rootLabel = verified ? `root ${root}` : `external root ${root}`;
      const detail = verified
        ? `Roster verified with local-trust root (${String(roster.members.length)} member(s)).`
        : `Active trust domain is managed by an external root (accepted by L0; independent root signature not verified locally; ${String(roster.members.length)} member(s)).`;
      return {
        id: "trust",
        status: "ok",
        summary: `trust ready (${rootLabel}, device ${deviceId} enrolled, generation ${generation}, epoch ${epoch})`,
        detail,
      };
    }

    // Active trust authority, but this device is not enrolled
    const detail = formatUnenrolledDetail({
      absStateDir,
      platform,
      root,
      deviceId,
      roster,
      localTrust,
      initCmd,
      enrollCmd,
      inspectCmd,
      installCmd,
    });
    if (roster === null) {
      return {
        id: "trust",
        status: "missing",
        summary: `trust authority active (root ${root}), but no roster is installed for device ${deviceId}`,
        detail,
      };
    }

    const emptyNote =
      roster.members.length === 0
        ? "installed roster has no members"
        : `device ${deviceId} is not enrolled in current roster`;
    return {
      id: "trust",
      status: "missing",
      summary: `trust authority active (root ${root}), but ${emptyNote}`,
      detail,
    };
  }

  // Priority 3: Running L1 Host with conflicting status or probe failure
  if (hostProbe.kind === "status-conflict") {
    return {
      id: "trust",
      status: "invalid",
      summary: "L1 host reported conflicting trust status",
      detail: `hostStatus reported trustUnavailable=true while trustInspect succeeded for device ${hostProbe.deviceId}. Check host health or run: ${inspectCmd}`,
    };
  }

  if (hostProbe.kind === "probe-error") {
    return {
      id: "trust",
      status: "invalid",
      summary: "unable to verify L1 host trust status",
      detail: `${hostProbe.reason}. Check the running L1 host or re-run: ${inspectCmd}`,
    };
  }

  // Priority 4 & 5: Running L1 Host without active Trust Authority (trust.unavailable)
  if (hostProbe.kind === "trust-unavailable") {
    if (localTrust.kind === "invalid") {
      return {
        id: "trust",
        status: "invalid",
        summary:
          "L1 host has no active trust authority and local-trust configuration is invalid",
        detail: `${localTrust.reason} (${localTrust.rootPublicPath}). Local trust path: keep the existing local-trust directory to preserve any intact root or hot private keys, restore the matching trusted public key (${ROOT_PUBLIC_FILENAME}) or fix directory/file permissions, then re-run ipab doctor. External trust domain path (no local trust init needed): restart host with ${externalHostCmd} (pass --init-trust on first setup), have the domain administrator issue a signed roster including device ${hostProbe.deviceId}, then run ${installCmd}.`,
      };
    }

    if (localTrust.kind === "valid") {
      const hostCmd = formatNextHostRunCommand(
        absStateDir,
        localTrust.root.trustRootPath,
        platform,
      );
      return {
        id: "trust",
        status: "missing",
        summary:
          "L1 host is running without an active trust authority (local trust root is initialized)",
        detail: `Local trust path: restart host with ${hostCmd}, then enroll device ${hostProbe.deviceId} with ${enrollCmd}. External trust domain path (no local trust init needed): restart host with ${externalHostCmd} (pass --init-trust on first setup), have the domain administrator issue a signed roster including device ${hostProbe.deviceId}, then run ${installCmd}.`,
      };
    }

    const hostCmd = formatNextHostRunCommand(
      absStateDir,
      localTrust.rootPublicPath,
      platform,
    );
    return {
      id: "trust",
      status: "missing",
      summary:
        "L1 host is running without an active trust authority and local trust is not initialized",
      detail: `Local trust path: (1) ${initCmd} (2) restart host with ${hostCmd} (3) ${enrollCmd}. External trust domain path (no local trust init needed): (1) restart host with ${externalHostCmd} (pass --init-trust on first setup) (2) have the domain administrator issue a signed roster including device ${hostProbe.deviceId}, then run ${installCmd}.`,
    };
  }

  // Priority 5 & 6: L1 Host is not running
  if (localTrust.kind === "invalid") {
    return {
      id: "trust",
      status: "invalid",
      summary:
        "local-trust configuration is invalid and L1 host is not running",
      detail: `${localTrust.reason} (${localTrust.rootPublicPath}). Local trust path: keep the existing local-trust directory to preserve any intact root or hot private keys, restore the matching trusted public key (${ROOT_PUBLIC_FILENAME}) or fix directory/file permissions, then re-run ipab doctor. External trust domain path (no local trust init needed): start host with ${externalHostCmd} (pass --init-trust on first setup), have the domain administrator issue a signed roster including this device's deviceId, then run ${installCmd}.`,
    };
  }

  if (localTrust.kind === "valid") {
    const hostCmd = formatNextHostRunCommand(
      absStateDir,
      localTrust.root.trustRootPath,
      platform,
    );
    return {
      id: "trust",
      status: "missing",
      summary: `local trust root is initialized (${localTrust.root.rootKeyId}), but L1 host is not running`,
      detail: `Local trust path: start host with ${hostCmd}, then run ${enrollCmd} in another terminal if this device is not yet enrolled. External trust domain path (no local trust init needed): start host with ${externalHostCmd} (pass --init-trust on first setup), have the domain administrator issue a signed roster including this device's deviceId, then run ${installCmd}.`,
    };
  }

  const hostCmd = formatNextHostRunCommand(
    absStateDir,
    localTrust.rootPublicPath,
    platform,
  );
  return {
    id: "trust",
    status: "missing",
    summary: "trust is not configured and L1 host is not running",
    detail: `Local trust path: (1) ${initCmd} (2) ${hostCmd} (3) ${enrollCmd}. External trust domain path (no local trust init needed): (1) ${externalHostCmd} (pass --init-trust on first setup) (2) have the domain administrator issue a signed roster including this device's deviceId, then run ${installCmd}.`,
  };
}
