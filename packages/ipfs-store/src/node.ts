import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { IpfsStore } from "./store.js";
import {
  validateConfiguration,
  type StoreConfiguration,
} from "./configuration.js";

export { SharedContent } from "./storage.js";
export type ContentConfiguration = StoreConfiguration;
function resolveHome(env: NodeJS.ProcessEnv): string {
  const value = env.HOME || env.USERPROFILE;
  return value ? resolve(value) : homedir();
}
export function contentConfigPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    env.TASK_CONTENT_CONFIG ??
    (process.platform === "win32"
      ? join(
          env.LOCALAPPDATA ?? join(resolveHome(env), "AppData", "Local"),
          "TaskContent",
          "config.json",
        )
      : join(resolveHome(env), ".config", "task-content", "config.json"))
  );
}
export async function readContentConfiguration(
  overrides: Partial<ContentConfiguration> = {},
  path?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ContentConfiguration> {
  const configPath = path ?? contentConfigPath(env);
  let value: unknown = {};
  try {
    value = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid public content configuration: ${configPath}`);
  const record = value as Record<string, unknown>;
  const overrideBackend: unknown = overrides.backend;
  if (record.backend === "kubo" || overrideBackend === "kubo")
    throw new Error(
      "Kubo Store RPC is no longer supported. Replace backend:kubo with backend:local, dataDir and an HTTP gateway. Existing Kubo pins are not migrated or released.",
    );
  const backend =
    record.backend ??
    (Object.keys(record).length === 0
      ? (overrides.backend ?? "local")
      : "local");
  const defaults =
    backend === "local"
      ? { dataDir: join(resolveHome(env), ".silvermoon.work", "content") }
      : {};
  // Validate both the file and merged value: overrides cannot hide malformed file fields.
  try {
    if (Object.keys(record).length)
      validateConfiguration({ ...defaults, ...record });
    const config = validateConfiguration({
      ...defaults,
      ...record,
      ...overrides,
    });
    if (Object.keys(record).length && config.backend !== backend)
      throw new Error(
        "Backend overrides must replace the configuration file explicitly.",
      );
    if (config.coordinationDir)
      config.coordinationDir = resolve(
        dirname(configPath),
        config.coordinationDir,
      );
    config.dataDir = isAbsolute(config.dataDir)
      ? resolve(config.dataDir)
      : resolve(dirname(configPath), config.dataDir);
    return config;
  } catch {
    throw new Error(
      `Invalid public content configuration: ${configPath}; check backend-specific fields.`,
    );
  }
}
/** Explicit host helper; never called as a library import side effect. */
export async function createConfiguredContent(
  overrides: Partial<ContentConfiguration> = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<IpfsStore & { configuration: ContentConfiguration }> {
  const configuration = await readContentConfiguration(
    overrides,
    undefined,
    env,
  );
  const { IpfsStore } = await import("./store.js");
  return new IpfsStore(configuration);
}
