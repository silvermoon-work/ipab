import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { requireLocalContent } from "./private-content.js";
import {
  createL1WorkbenchClient,
  HostError,
  isL1TransportUnavailableError,
  L1IpcClient,
  validateRemoteName,
  withWorkbench as withWorkbenchBase,
  type RemoteWorkbenchConnector,
  type RemoteWorkbenchDescriptor,
  type RemoteWorkbenchResolver,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchTarget,
} from "@ipab/host-client";
import { loadGatewayClient } from "./gateway-entrypoints.js";
import {
  formatHostRunCommand,
  formatNextHostRunCommand,
  parseEd25519PublicJwk,
} from "./cli/local-trust-crypto.js";
import {
  localTrustDirPath,
  ROOT_PUBLIC_FILENAME,
} from "./cli/local-trust-store.js";

export {
  createL1WorkbenchClient,
  validateRemoteName,
  type RemoteWorkbenchConnector,
  type RemoteWorkbenchDescriptor,
  type RemoteWorkbenchResolver,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchTarget,
};

function createDefaultRemoteResolver(
  env?: NodeJS.ProcessEnv,
): RemoteWorkbenchResolver {
  return {
    async resolve(name: string): Promise<RemoteWorkbenchDescriptor | null> {
      const { getRemote } = await loadGatewayClient();
      const entry = await getRemote(name, env ? { env } : undefined);
      if (!entry) {
        return null;
      }
      return {
        name: entry.alias,
        origin: entry.origin,
        deviceId: entry.deviceId,
        identityRef: entry.identityRef,
      };
    },
  };
}

export function enrichLocalHostNotRunningError(
  err: HostError,
  stateDir: string,
  platform: NodeJS.Platform = process.platform,
): HostError {
  const absStateDir = path.resolve(stateDir);
  const existingDetails = err.details ?? {};
  const baseCommand = formatHostRunCommand(absStateDir, { platform });

  let trustDirExists = false;
  let validTrustRoot: string | undefined;
  let trustRootCorrupt = false;
  const trustDir = localTrustDirPath(absStateDir);
  const trustRootPath = path.join(trustDir, ROOT_PUBLIC_FILENAME);

  try {
    const dirStat = statSync(trustDir);
    if (dirStat.isDirectory()) {
      trustDirExists = true;
      try {
        const fileStat = statSync(trustRootPath);
        if (fileStat.isFile()) {
          const raw = readFileSync(trustRootPath, "utf8");
          parseEd25519PublicJwk(JSON.parse(raw), ROOT_PUBLIC_FILENAME);
          validTrustRoot = trustRootPath;
        } else {
          trustRootCorrupt = true;
        }
      } catch {
        trustRootCorrupt = true;
      }
    }
  } catch {
    // Hint inspection must never mask the original HOST_NOT_RUNNING error.
  }

  if (validTrustRoot) {
    const nextCommand = formatHostRunCommand(absStateDir, {
      trustRootPath: validTrustRoot,
      initTrust: false,
      platform,
    });
    const initCommand = formatNextHostRunCommand(
      absStateDir,
      validTrustRoot,
      platform,
    );
    return new HostError(
      `L1 host is not running for state directory "${absStateDir}". Start it with: ${nextCommand} (add --init-trust on first-time trust initialization: ${initCommand})`,
      err.exitCode,
      "HOST_NOT_RUNNING",
      "state",
      {
        ...existingDetails,
        targetKind: "local",
        stateDir: absStateDir,
        trustRoot: validTrustRoot,
        nextCommand,
      },
    );
  }

  if (trustDirExists && trustRootCorrupt) {
    return new HostError(
      `L1 host is not running for state directory "${absStateDir}". Start it with: ${baseCommand}. Note: "${trustDir}" exists, but "${trustRootPath}" is missing or invalid; check or repair the public key before passing --trust-root.`,
      err.exitCode,
      "HOST_NOT_RUNNING",
      "state",
      {
        ...existingDetails,
        targetKind: "local",
        stateDir: absStateDir,
        nextCommand: baseCommand,
      },
    );
  }

  return new HostError(
    `L1 host is not running for state directory "${absStateDir}". Start it with: ${baseCommand}`,
    err.exitCode,
    "HOST_NOT_RUNNING",
    "state",
    {
      ...existingDetails,
      targetKind: "local",
      stateDir: absStateDir,
      nextCommand: baseCommand,
    },
  );
}

export async function withWorkbench<T>(
  target: WorkbenchTarget,
  fn: (client: WorkbenchClient) => Promise<T>,
  options: WorkbenchConnectionOptions = {},
): Promise<T> {
  try {
    return await withWorkbenchBase(target, fn, {
      ...options,
      remoteResolver:
        options.remoteResolver ?? createDefaultRemoteResolver(options.env),
      remoteConnector: options.remoteConnector ?? {
        async connect(descriptor, callback) {
          const { createRemoteWorkbenchConnector } = await loadGatewayClient();
          return createRemoteWorkbenchConnector(
            options.env ? { env: options.env } : undefined,
          ).connect(descriptor, callback);
        },
      },
    });
  } catch (err) {
    if (
      target.kind === "local" &&
      err instanceof HostError &&
      err.code === "HOST_NOT_RUNNING"
    ) {
      throw enrichLocalHostNotRunningError(err, target.stateDir);
    }
    throw err;
  }
}

function wrapWorkbenchClient(
  invoke: <T>(call: (client: WorkbenchClient) => Promise<T>) => Promise<T>,
  local = true,
): WorkbenchClient {
  const invokeLocal = <T>(
    call: (client: NonNullable<WorkbenchClient["localContent"]>) => Promise<T>,
  ) => invoke((client) => call(requireLocalContent(client)));
  return {
    ...(local
      ? ({
          localContent: {
            scope: (input, opts) => invokeLocal((c) => c.scope(input, opts)),
            copy: (input, opts) => invokeLocal((c) => c.copy(input, opts)),
            move: (input, opts) => invokeLocal((c) => c.move(input, opts)),
            private: {
              content: {
                snapshot: (opts) =>
                  invokeLocal((c) => c.private.content.snapshot(opts)),
                inspect: (req, opts) =>
                  invokeLocal((c) => c.private.content.inspect(req, opts)),
                list: (req, opts) =>
                  invokeLocal((c) => c.private.content.list(req, opts)),
                probe: (req, opts) =>
                  invokeLocal((c) => c.private.content.probe(req, opts)),
                commit: (req, opts) =>
                  invokeLocal((c) => c.private.content.commit(req, opts)),
              },
              uploadFile: (source, opts) =>
                invokeLocal((c) => c.private.uploadFile(source, opts)),
              uploadCar: (source, opts) =>
                invokeLocal((c) => c.private.uploadCar(source, opts)),
              downloadFile: (opts) =>
                invokeLocal((c) => c.private.downloadFile(opts)),
              downloadCar: (opts) =>
                invokeLocal((c) => c.private.downloadCar(opts)),
              createTemporaryRoot: (input, opts) =>
                invokeLocal((c) => c.private.createTemporaryRoot(input, opts)),
            },
          },
          createTemporaryRoot: (input, opts) =>
            invoke((c) => {
              if (!c.createTemporaryRoot) {
                throw new HostError(
                  "This workbench does not support temporary roots.",
                  1,
                  "NOT_FOUND",
                  "state",
                );
              }
              return c.createTemporaryRoot(input, opts);
            }),
        } satisfies Pick<
          WorkbenchClient,
          "localContent" | "createTemporaryRoot"
        >)
      : {}),
    hostStatus: (opts) => invoke((c) => c.hostStatus(opts)),
    hostShutdown: (opts) => invoke((c) => c.hostShutdown(opts)),
    serviceRegister: (input, opts) =>
      invoke((c) => c.serviceRegister(input, opts)),
    serviceList: (opts) => invoke((c) => c.serviceList(opts)),
    serviceInspect: (id, opts) => invoke((c) => c.serviceInspect(id, opts)),
    serviceEnable: (id, opts) => invoke((c) => c.serviceEnable(id, opts)),
    serviceAuthorize: (id, opts) => invoke((c) => c.serviceAuthorize(id, opts)),
    serviceDisable: (id, opts) => invoke((c) => c.serviceDisable(id, opts)),
    serviceStart: (id, opts) => invoke((c) => c.serviceStart(id, opts)),
    serviceStop: (id, opts) => invoke((c) => c.serviceStop(id, opts)),
    serviceRestart: (id, opts) => invoke((c) => c.serviceRestart(id, opts)),
    serviceUpdate: (id, patch, opts) =>
      invoke((c) => c.serviceUpdate(id, patch, opts)),
    serviceRemove: (id, opts) => invoke((c) => c.serviceRemove(id, opts)),
    serviceResetFailed: (id, opts) =>
      invoke((c) => c.serviceResetFailed(id, opts)),
    activityOpen: (input, opts) => invoke((c) => c.activityOpen(input, opts)),
    activityList: (opts) => invoke((c) => c.activityList(opts)),
    activityInspect: (id, opts) => invoke((c) => c.activityInspect(id, opts)),
    activityAttach: (input, opts) =>
      invoke((c) => c.activityAttach(input, opts)),
    activityHeartbeat: (input, opts) =>
      invoke((c) => c.activityHeartbeat(input, opts)),
    activityDetach: (id, opts) => invoke((c) => c.activityDetach(id, opts)),
    activitySuspend: (id, opts) => invoke((c) => c.activitySuspend(id, opts)),
    activityKill: (id, opts) => invoke((c) => c.activityKill(id, opts)),
    activityRequest: (input, opts) =>
      invoke((c) => c.activityRequest(input, opts)),
    activityNotify: (input, opts) =>
      invoke((c) => c.activityNotify(input, opts)),
    activityLogs: (input, opts) => invoke((c) => c.activityLogs(input, opts)),
    activityWait: (input, opts) => invoke((c) => c.activityWait(input, opts)),
    noteGet: (id, opts) => invoke((c) => c.noteGet(id, opts)),
    noteSet: (input, opts) => invoke((c) => c.noteSet(input, opts)),
    noteHistory: (id, opts) => invoke((c) => c.noteHistory(id, opts)),
    trustInspect: (opts) => invoke((c) => c.trustInspect(opts)),
    trustEvaluate: (input, opts) => invoke((c) => c.trustEvaluate(input, opts)),
    trustList: (input, opts) => invoke((c) => c.trustList(input, opts)),
    trustInstall: (input, opts) => invoke((c) => c.trustInstall(input, opts)),
    trustApply: (input, opts) => invoke((c) => c.trustApply(input, opts)),
    content: {
      snapshot: (opts) => invoke((c) => c.content.snapshot(opts)),
      inspect: (req, opts) => invoke((c) => c.content.inspect(req, opts)),
      list: (req, opts) => invoke((c) => c.content.list(req, opts)),
      probe: (req, opts) => invoke((c) => c.content.probe(req, opts)),
      commit: (req, opts) => invoke((c) => c.content.commit(req, opts)),
    },
    uploadFile: (source, opts) => invoke((c) => c.uploadFile(source, opts)),
    uploadCar: (source, opts) => invoke((c) => c.uploadCar(source, opts)),
    downloadFile: (opts) => invoke((c) => c.downloadFile(opts)),
    downloadCar: (opts) => invoke((c) => c.downloadCar(opts)),
    openEvents: (opts) => invoke((c) => c.openEvents(opts)),
  };
}

function makeLocalHostNotRunningError(
  stateDir: string,
  cause?: unknown,
): HostError {
  const causeText =
    cause instanceof Error
      ? cause.message
      : typeof cause === "string"
        ? cause
        : undefined;
  const base = new HostError(
    `L1 host is not running for stateDir "${stateDir}". Start it with \`ipab host run --state-dir "${stateDir}"\`.`,
    1,
    "HOST_NOT_RUNNING",
    "state",
    {
      targetKind: "local",
      stateDir,
      ...(causeText !== undefined ? { cause: causeText } : {}),
    },
  );
  return enrichLocalHostNotRunningError(base, stateDir);
}

/**
 * Create a lazy local `WorkbenchClient` that does not probe or touch `stateDir`
 * until a call is actually made, returning an enriched `HOST_NOT_RUNNING` error
 * when the local host is offline without creating any state files or directories.
 */
export function createDeferredLocalWorkbenchClient(
  stateDir: string,
  options: WorkbenchConnectionOptions = {},
): WorkbenchClient {
  let cached: WorkbenchClient | null = null;

  const resolveClient = (): WorkbenchClient => {
    try {
      const st = statSync(stateDir);
      if (!st.isDirectory()) {
        throw makeLocalHostNotRunningError(stateDir);
      }
    } catch (err) {
      if (err instanceof HostError && err.code === "HOST_NOT_RUNNING") {
        throw err;
      }
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw makeLocalHostNotRunningError(stateDir);
      }
      throw err;
    }
    if (!cached) {
      cached = createL1WorkbenchClient(
        new L1IpcClient({
          stateDir,
          ...(options.endpointDeps
            ? { endpointDeps: options.endpointDeps }
            : {}),
        }),
      );
    }
    return cached;
  };

  return wrapWorkbenchClient(async (call) => {
    const client = resolveClient();
    try {
      return await call(client);
    } catch (err) {
      if (isL1TransportUnavailableError(err)) {
        throw makeLocalHostNotRunningError(stateDir, err);
      }
      throw err;
    }
  }, true);
}

/**
 * Create a deferred `WorkbenchClient` that opens a `withWorkbench` scope per call.
 * Used as an offline fallback when an initial scoped connection is unavailable at startup.
 */
export function createDeferredScopedWorkbenchClient(
  target: WorkbenchTarget,
  openScope: typeof withWorkbench,
  options: WorkbenchConnectionOptions = {},
): WorkbenchClient {
  return wrapWorkbenchClient(
    (call) => openScope(target, call, options),
    target.kind === "local",
  );
}
