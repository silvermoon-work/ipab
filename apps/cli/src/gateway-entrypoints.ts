import { HostError } from "@ipab/host-client";

function reportMissingGatewayEntry(error: unknown): never {
  if (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ||
      error.code === "ERR_MODULE_NOT_FOUND")
  ) {
    throw new HostError(
      `The installed @ipab/host is incompatible with this CLI. Reinstall a matching CLI and Host. ${error.message}`,
      1,
      "REMOTE_HOST_INSTALLATION",
    );
  }
  throw error;
}

export function loadGatewayClient() {
  return import("@ipab/host/gateway-client").catch(reportMissingGatewayEntry);
}

export function loadGatewayIdentity() {
  return import("@ipab/host/gateway-identity").catch(reportMissingGatewayEntry);
}
