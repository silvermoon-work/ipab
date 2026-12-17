import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_MAX_HISTORY, HubError } from "@ipab/hub-protocol";
import { loadOrCreateOwnerIdentity, resolveHomeDir } from "./identity.js";
import { initHub, startHubServer } from "./server.js";

export interface HubCliIO {
  out(text: string): void;
  err(text: string): void;
}

export interface RunHubCliOptions {
  io?: HubCliIO;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

class CliUsageError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

const PACKAGE_VERSION: string = (
  JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;

const ROOT_HELP = [
  "Usage: ipab-hub <command> [options]",
  "",
  "Standalone self-hosted IPAB Swarm Hub server.",
  "",
  "Commands:",
  "  init   Initialize a new Swarm Hub data directory",
  "  serve  Start the headless Hub HTTP API server",
  "",
  "Global options:",
  "  --json        Emit machine-readable JSON output",
  "  -h, --help    Show help",
  "  -v, --version Show version",
  "",
  "Run 'ipab-hub <command> --help' for command-specific options.",
].join("\n");

const INIT_HELP = [
  "Usage: ipab-hub init [--dir DIR] [--name NAME] [--json]",
  "",
  "Initialize a new Swarm Hub data directory.",
  "",
  "Options:",
  "  --dir DIR     Hub data directory (env: IPAB_HUB_DIR, default: ~/.ipab/hub)",
  "  --name NAME   Swarm display name (default: ipab-hub)",
  "  --json        Emit machine-readable JSON output",
  "  -h, --help    Show help",
  "",
  "Environment variables:",
  "  IPAB_HUB_DIR             Default data directory",
  "  IPAB_HUB_MAX_HISTORY     Retained snapshot history count (default: 30)",
  "  IPAB_HUB_OWNER_KEY_FILE  Owner Ed25519 key file (default: ~/.ipab/identity/key.json)",
].join("\n");

const SERVE_HELP = [
  "Usage: ipab-hub serve [--dir DIR] [--listen HOST:PORT] [--public-host HOST[:PORT]] [--trust-proxy | --trust-cloudflare] [--join-code CODE | --join-code-file PATH | --no-join-requests] [--json]",
  "",
  "Start the headless Hub HTTP API server (never mounts a Web UI).",
  "",
  "Options:",
  "  --dir DIR               Hub data directory (env: IPAB_HUB_DIR, default: ~/.ipab/hub)",
  "  --listen HOST:PORT      Listen address (env: IPAB_HUB_LISTEN, default: 127.0.0.1:8787)",
  "  --public-host HOST      Expected public host[:port] for bootstrap auth scope (env: IPAB_HUB_PUBLIC_HOST)",
  "  --trust-proxy           Trust reverse-proxy X-Forwarded-For client IP header (env: IPAB_HUB_TRUST_PROXY)",
  "  --trust-cloudflare      Trust Cloudflare CF-Connecting-IP and X-Forwarded-For headers (env: IPAB_HUB_TRUST_CLOUDFLARE)",
  "  --join-code CODE        Require join code (prefer env IPAB_HUB_JOIN_CODE or --join-code-file over argv)",
  "  --join-code-file PATH   Read join code from file (env: IPAB_HUB_JOIN_CODE_FILE)",
  "  --no-join-requests      Disable join requests (env: IPAB_HUB_NO_JOIN_REQUESTS)",
  "  --json                  Emit machine-readable JSON output",
  "  -h, --help              Show help",
].join("\n");

function parseEnvBool(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function parseListenAddress(raw: string): { host: string; port: number } {
  const trimmed = raw.trim();
  let host: string;
  let portStr: string;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]:");
    if (end === -1) {
      throw new CliUsageError(
        `Invalid --listen address "${raw}". Expected host:port.`,
      );
    }
    host = trimmed.slice(1, end);
    portStr = trimmed.slice(end + 2);
  } else {
    const colon = trimmed.lastIndexOf(":");
    if (colon <= 0) {
      throw new CliUsageError(
        `Invalid --listen address "${raw}". Expected host:port.`,
      );
    }
    host = trimmed.slice(0, colon);
    portStr = trimmed.slice(colon + 1);
  }
  if (!host || !/^\d+$/.test(portStr)) {
    throw new CliUsageError(
      `Invalid --listen address "${raw}". Expected host:port.`,
    );
  }
  const port = Number(portStr);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new CliUsageError(
      `Port in --listen "${raw}" must be between 0 and 65535.`,
    );
  }
  return { host, port };
}

function parseMaxHistoryEnv(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_HISTORY;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new CliUsageError(
      `IPAB_HUB_MAX_HISTORY must be a positive integer, got "${raw}".`,
    );
  }
  return parsed;
}

function requireNonEmptyOptionValue(option: string, value: string): string {
  if (!value.trim()) {
    throw new CliUsageError(`Option ${option} requires a non-empty value.`);
  }
  return value;
}

interface ParsedInitArgs {
  help: boolean;
  json: boolean;
  dir?: string;
  name?: string;
}

function parseInitArgs(args: readonly string[]): ParsedInitArgs {
  const result: ParsedInitArgs = { help: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "-h" || token === "--help") {
      result.help = true;
      continue;
    }
    if (token === "--json") {
      result.json = true;
      continue;
    }
    if (token === "--dir" || token === "--name") {
      const value = args[++i];
      if (value === undefined || value.startsWith("-")) {
        throw new CliUsageError(`Option ${token} requires a value.`);
      }
      const checked = requireNonEmptyOptionValue(token, value);
      if (token === "--dir") result.dir = checked;
      else result.name = checked;
      continue;
    }
    if (token.startsWith("--dir=")) {
      result.dir = requireNonEmptyOptionValue(
        "--dir",
        token.slice("--dir=".length),
      );
      continue;
    }
    if (token.startsWith("--name=")) {
      result.name = requireNonEmptyOptionValue(
        "--name",
        token.slice("--name=".length),
      );
      continue;
    }
    throw new CliUsageError(`Unknown argument for 'ipab-hub init': ${token}`);
  }
  return result;
}

function validatePublicHostArg(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (
    !trimmed ||
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("@") ||
    /\s/.test(trimmed)
  ) {
    throw new CliUsageError(
      `Invalid --public-host "${raw}". Expected host or host:port.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    throw new CliUsageError(
      `Invalid --public-host "${raw}". Expected host or host:port.`,
    );
  }
  if (
    parsed.pathname !== "/" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname
  ) {
    throw new CliUsageError(
      `Invalid --public-host "${raw}". Expected host or host:port.`,
    );
  }
  return trimmed;
}

interface ParsedServeArgs {
  help: boolean;
  json: boolean;
  dir?: string;
  listen?: string;
  publicHost?: string;
  trustProxy: boolean;
  trustCloudflare: boolean;
  joinCode?: string;
  joinCodeFile?: string;
  noJoinRequests: boolean;
}

function parseServeArgs(args: readonly string[]): ParsedServeArgs {
  const result: ParsedServeArgs = {
    help: false,
    json: false,
    trustProxy: false,
    trustCloudflare: false,
    noJoinRequests: false,
  };
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "-h" || token === "--help") {
      result.help = true;
      continue;
    }
    if (token === "--json") {
      result.json = true;
      continue;
    }
    if (token === "--trust-proxy") {
      result.trustProxy = true;
      continue;
    }
    if (token === "--trust-cloudflare") {
      result.trustCloudflare = true;
      continue;
    }
    if (token === "--no-join-requests") {
      result.noJoinRequests = true;
      continue;
    }
    if (
      token === "--dir" ||
      token === "--listen" ||
      token === "--public-host" ||
      token === "--join-code" ||
      token === "--join-code-file"
    ) {
      const value = args[++i];
      if (value === undefined || value.startsWith("-")) {
        throw new CliUsageError(`Option ${token} requires a value.`);
      }
      const checked = requireNonEmptyOptionValue(token, value);
      if (token === "--dir") result.dir = checked;
      else if (token === "--listen") result.listen = checked;
      else if (token === "--public-host") result.publicHost = checked;
      else if (token === "--join-code") result.joinCode = checked;
      else result.joinCodeFile = checked;
      continue;
    }
    if (token.startsWith("--dir=")) {
      result.dir = requireNonEmptyOptionValue(
        "--dir",
        token.slice("--dir=".length),
      );
      continue;
    }
    if (token.startsWith("--listen=")) {
      result.listen = requireNonEmptyOptionValue(
        "--listen",
        token.slice("--listen=".length),
      );
      continue;
    }
    if (token.startsWith("--public-host=")) {
      result.publicHost = requireNonEmptyOptionValue(
        "--public-host",
        token.slice("--public-host=".length),
      );
      continue;
    }
    if (token.startsWith("--join-code=")) {
      result.joinCode = requireNonEmptyOptionValue(
        "--join-code",
        token.slice("--join-code=".length),
      );
      continue;
    }
    if (token.startsWith("--join-code-file=")) {
      result.joinCodeFile = requireNonEmptyOptionValue(
        "--join-code-file",
        token.slice("--join-code-file=".length),
      );
      continue;
    }
    throw new CliUsageError(`Unknown argument for 'ipab-hub serve': ${token}`);
  }
  return result;
}

function resolveDefaultHubDir(env: NodeJS.ProcessEnv): string {
  const envDir = env.IPAB_HUB_DIR?.trim();
  if (envDir) return resolve(envDir);
  return join(resolveHomeDir(env), ".ipab", "hub");
}

function waitForShutdown(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolvePromise) => {
    const done = () => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      signal?.removeEventListener("abort", done);
      resolvePromise();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

const defaultIO: HubCliIO = {
  out: (text) => {
    process.stdout.write(`${text}\n`);
  },
  err: (text) => {
    process.stderr.write(`${text}\n`);
  },
};

export async function runHubCli(
  argv: readonly string[],
  options: RunHubCliOptions = {},
): Promise<number> {
  const io = options.io ?? defaultIO;
  const env = options.env ?? process.env;

  try {
    let globalJson = false;
    let argIndex = 0;
    while (argIndex < argv.length && argv[argIndex] === "--json") {
      globalJson = true;
      argIndex++;
    }

    const remaining = argv.slice(argIndex);
    if (remaining.length === 0) {
      if (globalJson) {
        throw new CliUsageError(
          "Missing command. Run 'ipab-hub --help' for usage.",
        );
      }
      io.out(ROOT_HELP);
      return 0;
    }

    const first = remaining[0]!;
    if (first === "-h" || first === "--help") {
      io.out(ROOT_HELP);
      return 0;
    }
    if (first === "-v" || first === "--version") {
      io.out(
        globalJson
          ? JSON.stringify({ version: PACKAGE_VERSION })
          : PACKAGE_VERSION,
      );
      return 0;
    }

    const rest = remaining.slice(1);

    if (first === "init") {
      const parsed = parseInitArgs(rest);
      const emitJson = globalJson || parsed.json;
      if (parsed.help) {
        io.out(INIT_HELP);
        return 0;
      }
      const hubDir = parsed.dir
        ? resolve(parsed.dir)
        : resolveDefaultHubDir(env);
      const name = parsed.name ?? "ipab-hub";
      const maxHistory = parseMaxHistoryEnv(env.IPAB_HUB_MAX_HISTORY);
      const ownerIdentity = await loadOrCreateOwnerIdentity(env);
      const result = await initHub({
        hubDir,
        name,
        ownerIdentity,
        maxHistory,
      });
      if (emitJson) {
        io.out(
          JSON.stringify({
            ...result,
            dir: result.hubDir,
            ownerPublicKey: result.owner,
          }),
        );
      } else {
        io.out(
          [
            `Initialized Hub Swarm "${result.name}"`,
            `  Directory: ${result.hubDir}`,
            `  Swarm ID: ${result.swarmId}`,
            `  Owner: ${result.owner}`,
            `  Hub Public Key: ${result.hubPublicKey}`,
            `  HEAD (seq ${result.seq}): ${result.headCid}`,
          ].join("\n"),
        );
      }
      return 0;
    }

    if (first === "serve") {
      const parsed = parseServeArgs(rest);
      const emitJson = globalJson || parsed.json;
      if (parsed.help) {
        io.out(SERVE_HELP);
        return 0;
      }
      const hubDir = parsed.dir
        ? resolve(parsed.dir)
        : resolveDefaultHubDir(env);
      const envListen = env.IPAB_HUB_LISTEN?.trim() || undefined;
      const listenRaw = parsed.listen ?? envListen ?? "127.0.0.1:8787";
      const listen = parseListenAddress(listenRaw);
      const envPublicHost = env.IPAB_HUB_PUBLIC_HOST?.trim() || undefined;
      const publicHostRaw = parsed.publicHost ?? envPublicHost;
      const effectivePublicHost =
        publicHostRaw !== undefined
          ? validatePublicHostArg(publicHostRaw)
          : undefined;
      const trustCloudflare =
        parsed.trustCloudflare || parseEnvBool(env.IPAB_HUB_TRUST_CLOUDFLARE);
      const trustProxy: boolean | "cloudflare" = trustCloudflare
        ? "cloudflare"
        : parsed.trustProxy || parseEnvBool(env.IPAB_HUB_TRUST_PROXY);
      if (parsed.joinCode !== undefined && parsed.joinCodeFile !== undefined) {
        throw new CliUsageError(
          "Cannot combine --join-code with --join-code-file.",
        );
      }
      const envJoinCodeFile = env.IPAB_HUB_JOIN_CODE_FILE?.trim() || undefined;
      const envJoinCode = env.IPAB_HUB_JOIN_CODE?.trim() || undefined;
      const effectiveJoinCodeFile =
        parsed.joinCode !== undefined
          ? undefined
          : (parsed.joinCodeFile ?? envJoinCodeFile);
      let effectiveJoinCode =
        parsed.joinCode ??
        (effectiveJoinCodeFile === undefined ? envJoinCode : undefined);
      if (effectiveJoinCodeFile !== undefined) {
        const rawCode = (
          await readFile(resolve(effectiveJoinCodeFile), "utf8")
        ).replace(/\r?\n$/, "");
        if (!rawCode.trim()) {
          throw new CliUsageError(
            `Join code file "${effectiveJoinCodeFile}" is empty.`,
          );
        }
        effectiveJoinCode = rawCode;
      }
      const effectiveNoJoinRequests =
        parsed.noJoinRequests || parseEnvBool(env.IPAB_HUB_NO_JOIN_REQUESTS);

      if (effectiveJoinCode !== undefined && effectiveNoJoinRequests) {
        throw new CliUsageError(
          "Cannot combine --join-code / --join-code-file (or IPAB_HUB_JOIN_CODE / IPAB_HUB_JOIN_CODE_FILE) with --no-join-requests (or IPAB_HUB_NO_JOIN_REQUESTS).",
        );
      }

      const server = await startHubServer({
        hubDir,
        host: listen.host,
        port: listen.port,
        ...(effectivePublicHost !== undefined
          ? { publicHost: effectivePublicHost }
          : {}),
        trustProxy,
        allowJoinRequests: !effectiveNoJoinRequests,
        ...(effectiveJoinCode !== undefined
          ? { joinCode: effectiveJoinCode }
          : {}),
      });

      const payload = {
        url: server.url,
        host: server.host,
        port: server.port,
        dir: hubDir,
        swarmId: server.engine.swarmId,
        owner: server.engine.owner,
        seq: server.engine.seq,
        headCid: server.engine.headCid,
      };
      if (emitJson) {
        io.out(JSON.stringify(payload));
      } else {
        io.out(
          [
            `IPAB Hub listening on ${server.url}`,
            `  Directory: ${hubDir}`,
            `  Swarm ID: ${server.engine.swarmId}`,
            `  HEAD (seq ${server.engine.seq}): ${server.engine.headCid}`,
          ].join("\n"),
        );
      }

      try {
        await waitForShutdown(options.signal);
      } finally {
        await server.close();
      }
      return 0;
    }

    throw new CliUsageError(
      `Unknown command "${first}". Run 'ipab-hub --help' for usage.`,
    );
  } catch (cause) {
    if (cause instanceof CliUsageError) {
      io.err(`Error: ${cause.message}`);
      return cause.exitCode;
    }
    if (cause instanceof HubError) {
      io.err(`Error (${cause.code}): ${cause.message}`);
      return 1;
    }
    io.err(`Error: ${cause instanceof Error ? cause.message : String(cause)}`);
    return 1;
  }
}
