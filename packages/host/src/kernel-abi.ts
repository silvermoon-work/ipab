import {
  KernelApiError,
  KernelProtocolError,
  type CallOptions,
  type KernelClient,
} from "@ipab/kernel-client";

export const MAIN_ROOT_ID = "main";

const expectedAbi = "2.0.0";
const expectedName = "ipab-kernel";
const expectedVersion = "0.4.0-rc.1";

export class KernelIncompatibleError extends Error {
  readonly code = "KERNEL_INCOMPATIBLE";

  constructor(detail: string) {
    super(
      `Incompatible kernel: expected ${expectedName} ${expectedVersion} (ABI ${expectedAbi}); ${detail}.`,
    );
    this.name = "KernelIncompatibleError";
  }
}

export function kernelProbeError(error: unknown): unknown {
  if (
    error instanceof KernelApiError &&
    (error.httpStatus === 404 || error.httpStatus === 405)
  ) {
    return new KernelIncompatibleError(
      `the v2 route returned HTTP ${String(error.httpStatus)}`,
    );
  }
  if (error instanceof KernelProtocolError) {
    return new KernelIncompatibleError(
      `${error.message}${error.httpStatus === undefined ? "" : ` (HTTP ${String(error.httpStatus)})`}`,
    );
  }
  return error;
}

export function isKernelIdleError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ECONNREFUSED")
  );
}

export async function inspectKernel(
  client: Pick<KernelClient, "kernel">,
  options?: CallOptions,
) {
  const info = await client.kernel.inspect(options).catch((error: unknown) => {
    throw kernelProbeError(error);
  });
  if (
    String(info.abiVersion) !== expectedAbi ||
    info.implementation.name !== expectedName ||
    info.implementation.version !== expectedVersion
  ) {
    throw new KernelIncompatibleError(
      `received ${info.implementation.name} ${info.implementation.version} (ABI ${info.abiVersion})`,
    );
  }
  return info;
}

export async function inspectMainRoot(
  client: Pick<KernelClient, "root">,
  options?: CallOptions,
) {
  const snapshot = await client.root.inspect({ rootId: MAIN_ROOT_ID }, options);
  if (snapshot.rootId !== MAIN_ROOT_ID || snapshot.expiresAt !== null) {
    throw new KernelProtocolError(
      "Kernel did not return the permanent main root.",
    );
  }
  return snapshot;
}
