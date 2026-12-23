import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  createL1WorkbenchClient,
  HostError,
  validateRemoteName,
  withWorkbench as withWorkbenchBase,
  type RemoteWorkbenchConnector,
  type RemoteWorkbenchDescriptor,
  type RemoteWorkbenchResolver,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchTarget,
} from "@ipab/host-client";
import { createRemoteWorkbenchConnector, getRemote } from "#gateway-client";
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
      remoteConnector:
        options.remoteConnector ??
        createRemoteWorkbenchConnector(
          options.env ? { env: options.env } : undefined,
        ),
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
