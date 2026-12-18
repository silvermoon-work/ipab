import { lstat } from "node:fs/promises";
import { win32 } from "node:path";
import { HostError } from "./host-error.js";

const IGNORABLE_LOOKUP_CODES = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "EINVAL",
  "ENAMETOOLONG",
  "ELOOP",
]);

export function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isIgnorableLookupError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && IGNORABLE_LOOKUP_CODES.has(code);
}

function readPathEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (typeof env.PATH === "string") return env.PATH;
  if (platform === "win32") {
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === "path" && typeof value === "string") {
        return value;
      }
    }
  }
  return "";
}

export function parsePathDirectories(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const raw = readPathEnv(env, platform);
  const sep = platform === "win32" ? ";" : ":";
  const seen = new Set<string>();
  const directories: string[] = [];
  for (const part of raw.split(sep)) {
    const cleaned = stripSurroundingQuotes(part);
    if (!cleaned) continue;
    const key = platform === "win32" ? cleaned.toLowerCase() : cleaned;
    if (seen.has(key)) continue;
    seen.add(key);
    directories.push(cleaned);
  }
  return directories;
}

export function runnerNameForEntry(entry: string): "npm" | "pnpm" | undefined {
  const file = win32.basename(entry).toLowerCase();
  if (file === "npm-cli.js" || file === "npm" || file === "npm.exe") {
    return "npm";
  }
  if (
    file === "pnpm.cjs" ||
    file === "pnpm.mjs" ||
    file === "pnpm.js" ||
    file === "pnpm.exe" ||
    file === "pnpm"
  ) {
    return "pnpm";
  }
  return undefined;
}

export async function resolveNpxCommand(
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    execPath?: string;
    inspect?: (path: string) => Promise<{ isFile(): boolean }>;
  } = {},
): Promise<{ command: string; prefix: string[] }> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { command: "npx", prefix: [] };

  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const inspect = options.inspect ?? lstat;

  const candidates: string[] = [];
  const npmExecPath =
    typeof env.npm_execpath === "string"
      ? stripSurroundingQuotes(env.npm_execpath)
      : "";
  if (npmExecPath) {
    const base = win32.basename(npmExecPath).toLowerCase();
    if (base === "npx-cli.js") {
      candidates.push(npmExecPath);
    } else if (base === "npm-cli.js") {
      candidates.push(win32.join(win32.dirname(npmExecPath), "npx-cli.js"));
    }
  }

  for (const directory of [
    win32.dirname(execPath),
    ...parsePathDirectories(env, platform),
  ]) {
    candidates.push(
      win32.join(directory, "node_modules", "npm", "bin", "npx-cli.js"),
    );
  }

  const seen = new Set<string>();
  for (const entry of candidates) {
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if ((await inspect(entry)).isFile()) {
        return { command: execPath, prefix: [entry] };
      }
    } catch (cause) {
      if (!isIgnorableLookupError(cause)) throw cause;
    }
  }

  throw new HostError(
    "Cannot locate npm's npx-cli.js. Install npm alongside Node before synchronizing Skills.",
  );
}
