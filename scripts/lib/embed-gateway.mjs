import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const GATEWAY_DIST_DIR = join(REPO_ROOT, "packages", "gateway", "dist");

/**
 * Copy built `@ipab/gateway` dist artifacts into `<targetDistDir>/internal/gateway/`.
 * Keeps `@ipab/gateway` private in the workspace while allowing published packages
 * (`@ipab/host`, `@ipab/cli`) to resolve `#gateway*` subpath imports standalone.
 */
export function embedGatewayDist(targetDistDir) {
  if (!existsSync(GATEWAY_DIST_DIR)) {
    throw new Error(
      `Expected built @ipab/gateway output at ${GATEWAY_DIST_DIR}. Build @ipab/gateway first.`,
    );
  }
  const dest = join(targetDistDir, "internal", "gateway");
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(GATEWAY_DIST_DIR, dest, { recursive: true });
}
