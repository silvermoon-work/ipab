import {
  createL1WorkbenchClient,
  validateRemoteName,
  withWorkbench as withWorkbenchBase,
  type LocalHostHandle,
  type LocalHostStartOptions,
  type RemoteWorkbenchConnector,
  type RemoteWorkbenchDescriptor,
  type RemoteWorkbenchResolver,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchMode,
  type WorkbenchTarget,
} from "@ipab/host-client";
import { createRemoteWorkbenchConnector, getRemote } from "#gateway-client";

export {
  createL1WorkbenchClient,
  validateRemoteName,
  type LocalHostHandle,
  type LocalHostStartOptions,
  type RemoteWorkbenchConnector,
  type RemoteWorkbenchDescriptor,
  type RemoteWorkbenchResolver,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchMode,
  type WorkbenchTarget,
};

async function defaultCreateLocalHost(
  hostOptions: LocalHostStartOptions,
): Promise<LocalHostHandle> {
  const { L1Host } = await import("@ipab/host");
  const instance = new L1Host(hostOptions);
  return {
    get endpoint() {
      return instance.getEndpoint();
    },
    start: () => instance.start(),
    stop: () => instance.stop(),
  };
}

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

export function withWorkbench<T>(
  target: WorkbenchTarget,
  mode: WorkbenchMode,
  fn: (client: WorkbenchClient) => Promise<T>,
  options: WorkbenchConnectionOptions = {},
): Promise<T> {
  return withWorkbenchBase(target, mode, fn, {
    ...options,
    createLocalHost: options.createLocalHost ?? defaultCreateLocalHost,
    remoteResolver:
      options.remoteResolver ?? createDefaultRemoteResolver(options.env),
    remoteConnector:
      options.remoteConnector ??
      createRemoteWorkbenchConnector(
        options.env ? { env: options.env } : undefined,
      ),
  });
}
