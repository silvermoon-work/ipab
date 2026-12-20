import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HostError, syntax } from "./host-error.js";

export type ConfigKey =
  | "bundle.outputDir"
  | "gateway.enabled"
  | "gateway.host"
  | "gateway.port"
  | "gateway.identityRef";
export type ConfigValue = string | boolean | number | null;
export type Source = "flag" | "env" | "user" | "default";
export type ConfigErrorCode =
  "CONFIG_IO" | "CONFIG_JSON_INVALID" | "CONFIG_INVALID";

export interface GlobalOptions {
  stateDir?: string;
  remote?: string;
  json: boolean;
}

export interface ConfigItem {
  key: ConfigKey | "state-dir";
  value: ConfigValue;
  source: Source;
}

export type ConfigDiagnosticResult =
  | {
      readonly ok: true;
      readonly config: Partial<Record<ConfigKey, ConfigValue>>;
      readonly exists: boolean;
    }
  | {
      readonly ok: false;
      readonly code: ConfigErrorCode;
      readonly message: string;
    };

export const defaults: Record<ConfigKey, ConfigValue> = {
  "bundle.outputDir": "dist",
  "gateway.enabled": false,
  "gateway.host": "127.0.0.1",
  "gateway.port": null,
  "gateway.identityRef": null,
};

const environments: Partial<Record<ConfigKey, string>> = {
  "bundle.outputDir": "IPAB_BUNDLE_OUTPUT_DIR",
};

const PORT_TEXT_RE = /^[1-9][0-9]{0,4}$/;
const IDENTITY_REF_RE = /^ref:[A-Za-z][A-Za-z0-9_-]{0,63}$/;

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
  switch (key) {
    case "bundle.outputDir": {
      if (typeof value === "string" && value.trim() && !value.includes("\0")) {
        return value;
      }
      return syntax(
        `Invalid value for ${key}; expected a nonempty directory path.`,
      );
    }
    case "gateway.enabled": {
      if (text) {
        if (value === "true") return true;
        if (value === "false") return false;
      } else if (typeof value === "boolean") {
        return value;
      }
      return syntax(
        `Invalid value for ${key}; expected boolean true or false.`,
      );
    }
    case "gateway.host": {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        value.trim() === value &&
        !value.includes("%") &&
        isIP(value) !== 0
      ) {
        return value;
      }
      return syntax(
        `Invalid value for ${key}; expected a bare IPv4 or IPv6 literal address.`,
      );
    }
    case "gateway.port": {
      if (text) {
        if (typeof value === "string" && PORT_TEXT_RE.test(value)) {
          const parsed = Number(value);
          if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
            return parsed;
          }
        }
      } else if (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 1 &&
        value <= 65535
      ) {
        return value;
      }
      return syntax(
        `Invalid value for ${key}; expected an integer port between 1 and 65535.`,
      );
    }
    case "gateway.identityRef": {
      if (typeof value === "string" && IDENTITY_REF_RE.test(value)) {
        return value;
      }
      return syntax(
        `Invalid value for ${key}; expected a non-secret alias matching ref:<name>.`,
      );
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateUserConfig(
  value: unknown,
): Partial<Record<ConfigKey, ConfigValue>> {
  if (!isPlainRecord(value)) {
    throw new HostError(
      "Malformed user configuration; config.json must contain a flat JSON object.",
      1,
      "CONFIG_INVALID",
    );
  }
  const result: Partial<Record<ConfigKey, ConfigValue>> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(defaults, key)) {
      throw new HostError(
        `Unknown configuration key "${key}" in config.json.`,
        1,
        "CONFIG_INVALID",
      );
    }
    const typedKey = key as ConfigKey;
    try {
      result[typedKey] = parseValue(typedKey, entry, false);
    } catch {
      throw new HostError(
        `Invalid value for "${typedKey}" in config.json.`,
        1,
        "CONFIG_INVALID",
      );
    }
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

async function readRawConfigObject(stateDir: string): Promise<
  | {
      readonly ok: true;
      readonly exists: boolean;
      readonly raw: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly code: ConfigErrorCode;
      readonly message: string;
    }
> {
  const filePath = join(stateDir, "config.json");
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause as { code?: unknown }).code === "ENOENT"
    ) {
      return { ok: true, exists: false, raw: {} };
    }
    return {
      ok: false,
      code: "CONFIG_IO",
      message: "Failed to read config.json in the state directory.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      ok: false,
      code: "CONFIG_JSON_INVALID",
      message: "config.json is not valid JSON.",
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      code: "CONFIG_INVALID",
      message: "config.json must contain a flat JSON object.",
    };
  }

  return { ok: true, exists: true, raw: parsed };
}

export async function diagnoseUserConfig(
  stateDir: string,
): Promise<ConfigDiagnosticResult> {
  const rawResult = await readRawConfigObject(stateDir);
  if (!rawResult.ok) {
    return rawResult;
  }
  if (!rawResult.exists) {
    return { ok: true, config: {}, exists: false };
  }
  try {
    const validated = validateUserConfig(rawResult.raw);
    return { ok: true, config: validated, exists: true };
  } catch (cause) {
    return {
      ok: false,
      code: "CONFIG_INVALID",
      message:
        cause instanceof Error
          ? cause.message
          : "Malformed user configuration in config.json.",
    };
  }
}

export async function readUserConfig(
  stateDir: string,
): Promise<Partial<Record<ConfigKey, ConfigValue>>> {
  const diag = await diagnoseUserConfig(stateDir);
  if (!diag.ok) {
    throw new HostError(diag.message, 1, diag.code);
  }
  return diag.config;
}

export async function readBundleConfig(
  stateDir: string,
): Promise<Partial<Pick<Record<ConfigKey, ConfigValue>, "bundle.outputDir">>> {
  const rawResult = await readRawConfigObject(stateDir);
  if (!rawResult.ok) {
    throw new HostError(rawResult.message, 1, rawResult.code);
  }
  if (!rawResult.exists || !Object.hasOwn(rawResult.raw, "bundle.outputDir")) {
    return {};
  }
  try {
    return {
      "bundle.outputDir": parseValue(
        "bundle.outputDir",
        rawResult.raw["bundle.outputDir"],
        false,
      ),
    };
  } catch {
    throw new HostError(
      'Invalid value for "bundle.outputDir" in config.json.',
      1,
      "CONFIG_INVALID",
    );
  }
}

export async function writeUserConfig(
  stateDir: string,
  config: Partial<Record<ConfigKey, ConfigValue>>,
): Promise<void> {
  const validated = validateUserConfig(config);
  await mkdir(stateDir, { recursive: true });
  const targetPath = join(stateDir, "config.json");
  const tempPath = join(
    stateDir,
    `.config.json.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const content = `${JSON.stringify(validated, null, 2)}\n`;
  let handle;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    await rename(tempPath, targetPath);
  } catch (cause) {
    try {
      if (handle) await handle.close();
    } catch {
      /* ignore close cleanup error */
    }
    try {
      await unlink(tempPath);
    } catch {
      /* ignore unlink cleanup error */
    }
    throw cause;
  }
}

export async function updateUserConfigKey(
  stateDir: string,
  key: ConfigKey,
  value: ConfigValue | undefined,
): Promise<Partial<Record<ConfigKey, ConfigValue>>> {
  const rawResult = await readRawConfigObject(stateDir);
  if (!rawResult.ok) {
    throw new HostError(rawResult.message, 1, rawResult.code);
  }
  const candidate: Record<string, unknown> = { ...rawResult.raw };
  if (value === undefined) {
    delete candidate[key];
  } else {
    candidate[key] = value;
  }
  const validated = validateUserConfig(candidate);
  await writeUserConfig(stateDir, validated);
  return validated;
}
