import { readFile } from "node:fs/promises";
import type { KernelClient } from "@ipab/kernel-client";
import { stateLocation } from "./config.js";
import { HostError, object } from "./host-error.js";
import { withKernelClient } from "./kernel-content.js";
import type { DeriveL1EndpointDeps } from "./l1-endpoint.js";
import { isL1TransportUnavailableError, withL1HostClient } from "./l1-host.js";
import { L1IpcClient, L1IpcError } from "./l1-ipc.js";
import { runCatalogCommand } from "./cli/catalog-commands.js";
import type { CliCommandContext } from "./cli/context.js";
import { runDirectCommand } from "./cli/direct-commands.js";
import { help, processIO, type IO } from "./cli/format.js";
import { runFsCommand } from "./cli/fs-commands.js";
import { parse, type Parsed } from "./cli/parse.js";
import { runSessionCommand } from "./cli/session-commands.js";

export { help, parse, processIO, type IO, type Parsed };

export interface RunCliOptions {
  readonly kernelClient?: KernelClient;
  readonly l1Client?: L1IpcClient;
  readonly l1EndpointDeps?: DeriveL1EndpointDeps;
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
    jsonOutput = Boolean(parsed.flags.json);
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

    const stateDir = stateLocation(parsed.flags, env).path;
    const emit = (result: unknown, human: string): void => {
      io.out(parsed.flags.json ? JSON.stringify(result) : human);
    };
    const withKernel = <T>(
      fn: (client: KernelClient) => Promise<T>,
    ): Promise<T> => {
      if (options.kernelClient) {
        return fn(options.kernelClient);
      }
      return withKernelClient({ stateDir, env }, (client) => fn(client));
    };
    const withL1 = <T>(fn: (client: L1IpcClient) => Promise<T>): Promise<T> => {
      if (options.l1Client) {
        return fn(options.l1Client);
      }
      return withL1HostClient(
        {
          stateDir,
          env,
          ...(options.l1EndpointDeps
            ? { endpointDeps: options.l1EndpointDeps }
            : {}),
        },
        (client) => fn(client),
      );
    };
    const withDirectL1 = async <T>(
      fn: (client: L1IpcClient) => Promise<T>,
    ): Promise<T> => {
      const client =
        options.l1Client ??
        new L1IpcClient({
          stateDir,
          ...(options.l1EndpointDeps
            ? { endpointDeps: options.l1EndpointDeps }
            : {}),
        });
      try {
        return await fn(client);
      } catch (err) {
        if (isL1TransportUnavailableError(err)) {
          throw new HostError(
            `L1 host is not running for state directory "${stateDir}".`,
            1,
            "HOST_NOT_RUNNING",
            "state",
            { stateDir, endpoint: client.endpoint },
          );
        }
        throw err;
      }
    };

    const ctx: CliCommandContext = {
      parsed,
      io,
      env,
      stateDir,
      emit,
      withKernel,
      withL1,
      withDirectL1,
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

    throw new HostError(`Unhandled command "${parsed.path}".`);
  } catch (cause) {
    if (cause instanceof L1IpcError) {
      if (jsonOutput) {
        io.out(
          JSON.stringify({
            error: {
              code: cause.code,
              message: cause.message,
              ...(cause.details ? { details: cause.details } : {}),
            },
          }),
        );
      } else {
        io.err(`Error: ${cause.message}`);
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
