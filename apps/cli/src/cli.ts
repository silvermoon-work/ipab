import { readFile } from "node:fs/promises";
import {
  createL1WorkbenchClient,
  HostError,
  isHostFailureError,
  L1IpcError,
  object,
  stateLocation,
  syntax,
  type DeriveL1EndpointDeps,
  type L1IpcClient,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchTarget,
} from "@ipab/host-client";
import {
  enrichLocalHostNotRunningError,
  withWorkbench as defaultWithWorkbench,
} from "./workbench-client.js";
import { runCatalogCommand } from "./cli/catalog-commands.js";
import type { CliCommandContext } from "./cli/context.js";
import { runDirectCommand } from "./cli/direct-commands.js";
import { help, processIO, type IO } from "./cli/format.js";
import { runFsCommand } from "./cli/fs-commands.js";
import { runGatewayCommand } from "./cli/gateway-commands.js";
import type { LocalTrustStoreDeps } from "./cli/local-trust-store.js";
import { parse, type Parsed } from "./cli/parse.js";
import { runSessionCommand } from "./cli/session-commands.js";

export { help, parse, processIO, type IO, type Parsed };

export interface RunCliOptions {
  readonly workbenchClient?: WorkbenchClient;
  readonly l1Client?: L1IpcClient;
  readonly l1EndpointDeps?: DeriveL1EndpointDeps;
  readonly workbenchOptions?: WorkbenchConnectionOptions;
  readonly withWorkbench?: typeof defaultWithWorkbench;
  readonly localTrustStoreDeps?: LocalTrustStoreDeps;
}

const LOCAL_TRUST_COMMANDS = new Set([
  "trust init",
  "trust enroll",
  "trust approve",
  "trust revoke",
]);

const LOCAL_ONLY_COMMANDS = new Set([
  "host run",
  "host service-spec",
  "host service-install",
  "host service-start",
  "host service-status",
  "host service-uninstall",
  "trust init",
  "trust enroll",
  "trust approve",
  "trust revoke",
  "config list",
  "config get",
  "config set",
  "config unset",
  "doctor",
  "bundle build",
  "bundle diff",
  "gateway status",
  "gateway identity init",
  "gateway identity import",
  "gateway identity rotate",
  "gateway identity show",
  "remote add",
  "remote list",
  "remote remove",
  "remote test",
]);

function assertLocalTarget(
  target: WorkbenchTarget,
  commandPath: string,
): asserts target is { readonly kind: "local"; readonly stateDir: string } {
  if (target.kind === "remote") {
    throw new HostError(
      `Command "${commandPath}" is local-only and cannot be used with --remote "${target.name}". Omit --remote to run against the local workbench.`,
      1,
      "LOCAL_ONLY",
      "target",
      { targetKind: "remote", name: target.name, command: commandPath },
    );
  }
}

async function performCli(
  argv: readonly string[],
  io: IO,
  env: NodeJS.ProcessEnv,
  options: RunCliOptions = {},
): Promise<number> {
  const doubleDashIndex = argv.indexOf("--");
  let jsonOutput = (
    doubleDashIndex === -1 ? argv : argv.slice(0, doubleDashIndex)
  ).includes("--json");

  try {
    const parsed = parse(argv);
    jsonOutput = parsed.path !== "mcp" && Boolean(parsed.flags.json);
    if (parsed.help) {
      io.out(help(parsed.path));
      return 0;
    }
    if (parsed.version) {
      const pkg = object(
        JSON.parse(
          await readFile(new URL("../package.json", import.meta.url), "utf8"),
        ) as unknown,
        "CLI package",
      );
      if (typeof pkg.version !== "string" || !pkg.version.trim()) {
        throw new HostError("CLI package is missing its version.");
      }
      io.out(pkg.version);
      return 0;
    }

    if (
      parsed.path === "host run" &&
      parsed.options["init-trust"] === true &&
      (typeof parsed.options["trust-root"] !== "string" ||
        !parsed.options["trust-root"].trim())
    ) {
      syntax(
        '--init-trust requires --trust-root <PATH>; run "ipab trust init" first.',
      );
    }

    if (
      LOCAL_TRUST_COMMANDS.has(parsed.path) &&
      parsed.flags.remote !== undefined
    ) {
      syntax(
        `Command "${parsed.path}" is for local development trust management only and cannot be used with --remote.`,
      );
    }

    // Select target strictly BEFORE stateLocation, reading local config, packing, probing, locking, or MCP connect.
    const target: WorkbenchTarget =
      parsed.flags.remote !== undefined
        ? { kind: "remote", name: parsed.flags.remote }
        : { kind: "local", stateDir: stateLocation(parsed.flags, env).path };

    if (LOCAL_ONLY_COMMANDS.has(parsed.path)) {
      assertLocalTarget(target, parsed.path);
    }

    if (
      target.kind === "remote" &&
      (parsed.options.private === true ||
        parsed.options["from-space"] === "private" ||
        ["fs scope", "fs cp", "fs mv"].includes(parsed.path))
    ) {
      throw new HostError(
        "Private content operations require local IPC; omit --remote.",
        1,
        "PRIVATE_LOCAL_ONLY",
      );
    }

    const resolveLocalStateDir = (): string => {
      assertLocalTarget(target, parsed.path);
      return target.stateDir;
    };

    const emit = (result: unknown, human: string): void => {
      io.out(parsed.flags.json ? JSON.stringify(result) : human);
    };

    const workbenchOptions: WorkbenchConnectionOptions = {
      env,
      ...(options.l1EndpointDeps
        ? { endpointDeps: options.l1EndpointDeps }
        : {}),
      ...options.workbenchOptions,
    };

    const injectedClient =
      options.workbenchClient ??
      (options.l1Client
        ? createL1WorkbenchClient(options.l1Client)
        : undefined);

    const openWorkbench = options.withWorkbench ?? defaultWithWorkbench;

    const withWorkbench = async <T>(
      fn: (client: WorkbenchClient) => Promise<T>,
    ): Promise<T> => {
      if (injectedClient && target.kind === "local") {
        return fn(injectedClient);
      }
      try {
        return await openWorkbench(target, fn, workbenchOptions);
      } catch (err) {
        if (
          target.kind === "local" &&
          err instanceof HostError &&
          err.code === "HOST_NOT_RUNNING" &&
          typeof err.details?.nextCommand !== "string"
        ) {
          throw enrichLocalHostNotRunningError(
            err,
            target.stateDir,
            options.localTrustStoreDeps?.platform,
          );
        }
        throw err;
      }
    };

    const ctx: CliCommandContext = {
      parsed,
      io,
      env,
      target,
      resolveLocalStateDir,
      emit,
      withWorkbench,
      workbenchOptions,
      ...(options.localTrustStoreDeps
        ? { localTrustStoreDeps: options.localTrustStoreDeps }
        : {}),
      first: parsed.positional[0],
      second: parsed.positional[1],
    };

    const directExit = await runDirectCommand(ctx);
    if (directExit !== undefined) return directExit;

    const fsExit = await runFsCommand(ctx);
    if (fsExit !== undefined) return fsExit;

    const catalogExit = await runCatalogCommand(ctx);
    if (catalogExit !== undefined) return catalogExit;

    const sessionExit = await runSessionCommand(ctx);
    if (sessionExit !== undefined) return sessionExit;

    const gatewayExit = await runGatewayCommand(ctx);
    if (gatewayExit !== undefined) return gatewayExit;

    throw new HostError(`Unhandled command "${parsed.path}".`);
  } catch (cause) {
    if (isHostFailureError(cause)) {
      if (jsonOutput) {
        io.out(
          JSON.stringify({
            error: {
              code: cause.code,
              message: cause.message,
              detail: cause.detail,
              status: cause.httpStatus,
            },
          }),
        );
      } else {
        io.err(`Error: ${cause.code}: ${cause.message}`);
      }
      return cause.code === "content.headConflict" ||
        cause.code === "content.pathConflict"
        ? 3
        : 1;
    }
    if (cause instanceof L1IpcError) {
      if (jsonOutput) {
        io.out(
          JSON.stringify({
            error: {
              code: cause.code,
              message: cause.message,
              status: cause.statusCode,
              ...(cause.details ? { details: cause.details } : {}),
            },
          }),
        );
      } else {
        io.err(
          `Error: ${cause.code.startsWith("PRIVATE_") ? `${cause.code}: ` : ""}${cause.message}`,
        );
      }
      return 1;
    }
    const hostError =
      cause instanceof HostError
        ? cause
        : new HostError(cause instanceof Error ? cause.message : String(cause));
    if (jsonOutput) {
      io.out(
        JSON.stringify({
          error: {
            code: hostError.code,
            message: hostError.message,
            ...(hostError.details ? { details: hostError.details } : {}),
          },
        }),
      );
    } else if (
      hostError.code === "HOST_NOT_RUNNING" ||
      hostError.code.startsWith("PRIVATE_")
    ) {
      io.err(`Error: ${hostError.code}: ${hostError.message}`);
    } else {
      io.err(`Error: ${hostError.message}`);
    }
    return hostError.exitCode;
  }
}

export async function runCli(
  argv: readonly string[],
  io: IO = processIO,
  env: NodeJS.ProcessEnv = process.env,
  options?: RunCliOptions,
): Promise<number> {
  return performCli(argv, io, env, options);
}
