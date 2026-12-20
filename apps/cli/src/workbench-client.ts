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

export function withWorkbench<T>(
  target: WorkbenchTarget,
  mode: WorkbenchMode,
  fn: (client: WorkbenchClient) => Promise<T>,
  options: WorkbenchConnectionOptions = {},
): Promise<T> {
  return withWorkbenchBase(target, mode, fn, {
    ...options,
    createLocalHost: options.createLocalHost ?? defaultCreateLocalHost,
  });
}
