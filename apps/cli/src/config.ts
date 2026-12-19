import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HostError, object, syntax } from "./host-error.js";

export type ConfigKey = "bundle.outputDir";
export type ConfigValue = string | boolean | number | null;
export type Source = "flag" | "env" | "user" | "default";

export interface GlobalOptions {
  stateDir?: string;
  json: boolean;
}

export interface ConfigItem {
  key: ConfigKey | "state-dir";
  value: ConfigValue;
  source: Source;
}

export const defaults: Record<ConfigKey, ConfigValue> = {
  "bundle.outputDir": "dist",
};

const environments: Partial<Record<ConfigKey, string>> = {
  "bundle.outputDir": "IPAB_BUNDLE_OUTPUT_DIR",
};

export function configKey(key: string): ConfigKey {
  if (!Object.hasOwn(defaults, key)) {
    syntax(`Unknown configuration key "${key}".`);
  }
  return key as ConfigKey;
}

export function parseValue(
  key: ConfigKey,
  value: unknown,
  text = false,
): ConfigValue {
  void text;
  if (typeof value === "string" && value.trim() && !value.includes("\0")) {
    return value;
  }
  syntax(`Invalid value for ${key}; expected a nonempty directory path.`);
}

export function validateUserConfig(
  value: unknown,
): Partial<Record<ConfigKey, ConfigValue>> {
  const record = object(value, "user configuration");
  const result: Partial<Record<ConfigKey, ConfigValue>> = {};
  try {
    for (const [key, entry] of Object.entries(record)) {
      result[configKey(key)] = parseValue(configKey(key), entry);
    }
  } catch {
    throw new HostError(
      "Malformed user configuration; inspect config.json in the state directory.",
    );
  }
  return result;
}

function resolveHome(env: NodeJS.ProcessEnv): string {
  const value = env.HOME || env.USERPROFILE;
  return value ? resolve(value) : homedir();
}

export function stateLocation(
  flags: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; source: Source } {
  const value = flags.stateDir ?? env.IPAB_STATE_DIR;
  if (value !== undefined && !value.trim()) {
    syntax("State directory must be nonempty.");
  }
  return {
    path: resolve(
      value ??
        (process.platform === "win32"
          ? join(
              env.LOCALAPPDATA ?? join(resolveHome(env), "AppData", "Local"),
              "ipab",
            )
          : join(
              env.XDG_DATA_HOME ?? join(resolveHome(env), ".local", "share"),
              "ipab",
            )),
    ),
    source:
      flags.stateDir !== undefined
        ? "flag"
        : env.IPAB_STATE_DIR !== undefined
          ? "env"
          : "default",
  };
}

export function effectiveConfig(
  user: Partial<Record<ConfigKey, ConfigValue>>,
  flags: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): ConfigItem[] {
  const result = (Object.keys(defaults) as ConfigKey[]).map(
    (key): ConfigItem => {
      const environment = environments[key];
      const variable = environment === undefined ? undefined : env[environment];
      const environmental =
        variable === undefined ? undefined : parseValue(key, variable, true);
      return {
        key,
        value:
          variable !== undefined
            ? environmental!
            : Object.hasOwn(user, key)
              ? user[key]!
              : defaults[key],
        source:
          variable !== undefined
            ? "env"
            : Object.hasOwn(user, key)
              ? "user"
              : "default",
      };
    },
  );
  const location = stateLocation(flags, env);
  result.push({
    key: "state-dir",
    value: location.path,
    source: location.source,
  });
  return result;
}

export async function readUserConfig(
  stateDir: string,
): Promise<Partial<Record<ConfigKey, ConfigValue>>> {
  try {
    const raw = await readFile(join(stateDir, "config.json"), "utf8");
    return validateUserConfig(JSON.parse(raw) as unknown);
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause as { code?: unknown }).code === "ENOENT"
    ) {
      return {};
    }
    throw cause;
  }
}

export async function writeUserConfig(
  stateDir: string,
  config: Partial<Record<ConfigKey, ConfigValue>>,
): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  );
}
