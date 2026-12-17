import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installPrePushHook } from "./install-hooks.mjs";

export async function runPrepare(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  if (env.CI) {
    logger.log("Skipping Git hook installation in CI.");
    return { status: "skipped", reason: "ci" };
  }
  return installPrePushHook({
    ...options,
    soft: true,
    logger,
  });
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  await runPrepare();
}
