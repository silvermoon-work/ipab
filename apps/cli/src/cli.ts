import { readFile } from "node:fs/promises";
import { CID } from "multiformats/cid";
import { isBuiltinReference } from "./builtin-uri.js";
import {
  openCliClient,
  resolveSwarmFromList,
  type CliClientHandle,
} from "./cli-daemon.js";
import {
  effectiveConfig,
  stateLocation,
  storeDataDirOverride,
  visibleConfig,
  type ConfigKey,
} from "./config.js";
import { getDefaultHubSwarmAlias } from "./hub-store.js";
import { HostError, object, syntax } from "./host-error.js";
import { parseNameReference } from "./name-reference.js";
import { parseFsReadTarget } from "./swarm-fs-path.js";
import { runCatalogCommand } from "./cli/catalog-commands.js";
import type { CliCommandContext } from "./cli/context.js";
import { runDirectCommand } from "./cli/direct-commands.js";
import { formatSearchResults, help, processIO, type IO } from "./cli/format.js";
import { runFsCommand } from "./cli/fs-commands.js";
import {
  assertSwarmTargetConsistent,
  parse,
  type Parsed,
} from "./cli/parse.js";
import { runSessionCommand } from "./cli/session-commands.js";
import { runSwarmCommand } from "./cli/swarm-commands.js";

export { formatSearchResults, help, parse, processIO, type IO, type Parsed };

async function performCli(
  argv: readonly string[],
  io: IO,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let cliHandle: CliClientHandle | undefined;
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

    const emitDirect = (result: unknown, human: string) => {
      io.out(parsed.flags.json ? JSON.stringify(result) : human);
    };

    const stateDir = stateLocation(parsed.flags, env).path;
    const resolvedStoreDataDir = storeDataDirOverride(parsed.flags, env);
    if (resolvedStoreDataDir !== undefined) {
      env = { ...env, IPAB_STORE_DIR: resolvedStoreDataDir };
    }

    const directExitCode = await runDirectCommand(
      parsed,
      stateDir,
      io,
      env,
      emitDirect,
    );
    if (directExitCode !== undefined) {
      return directExitCode;
    }

    // ---- All remaining commands go through local Daemon HTTP loopback API ----
    cliHandle = await openCliClient(
      stateDir,
      env,
      parsed.flags,
      (text, prog) => {
        io.err(text, prog);
      },
      { lightweight: parsed.path === "swarm list" },
    );
    const { client } = cliHandle;
    const emit = (result: unknown, human: string) => {
      io.out(parsed.flags.json ? JSON.stringify(result) : human);
    };

    const includeConfigSecrets = ![
      "swarm member list",
      "profile show",
      "profile set",
      "swarm status",
      "swarm sync",
      "swarm join",
      "swarm connect",
    ].includes(parsed.path);
    const [configSnapshot, swarmsSnapshot] = await Promise.all([
      client.host.getConfig(undefined, {
        includeSecrets: includeConfigSecrets,
      }),
      client.swarms.list(),
    ]);
    const registeredSwarms = swarmsSnapshot.swarms;
    const resolveSwarm = (reference: string) =>
      resolveSwarmFromList(registeredSwarms, reference);

    // Check explicit URI swarm vs --swarm flag conflict before resolving global flags,
    // so conflicting flags report a syntax error (exit code 2) even if one ref is unregistered.
    if (
      parsed.flags.swarm !== undefined &&
      (parsed.path === "fs ls" ||
        parsed.path === "fs stat" ||
        parsed.path === "fs cat" ||
        parsed.path === "fs get") &&
      parsed.positional[0] !== undefined &&
      !isBuiltinReference(parsed.positional[0])
    ) {
      let isBareCid = false;
      try {
        CID.parse(parsed.positional[0]);
        isBareCid = true;
      } catch {
        isBareCid = false;
      }
      if (!isBareCid) {
        const targetCheck = parseFsReadTarget(parsed.positional[0], {
          allowRoot: true,
          allowTrailingSlash: parsed.path !== "fs cat",
          allowEmpty: parsed.path === "fs ls",
        });
        if (targetCheck.mode === "swarm" && targetCheck.swarm !== undefined) {
          let uriResolved: string | undefined;
          let flagResolved: string | undefined;
          try {
            uriResolved = resolveSwarm(targetCheck.swarm);
          } catch {
            uriResolved = undefined;
          }
          try {
            flagResolved = resolveSwarm(parsed.flags.swarm);
          } catch {
            flagResolved = undefined;
          }
          if (
            uriResolved === undefined ||
            flagResolved === undefined ||
            uriResolved !== flagResolved
          ) {
            syntax(
              `Target URI selects Swarm "${targetCheck.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
            );
          }
        }
      }
    }

    if (
      parsed.flags.swarm !== undefined &&
      (parsed.path === "exec" || parsed.path === "open") &&
      parsed.positional[0] !== undefined
    ) {
      const namedTarget = parseNameReference(parsed.positional[0]);
      assertSwarmTargetConsistent(
        namedTarget?.swarm,
        parsed.flags.swarm,
        resolveSwarm,
      );
    }

    const savedConfig = { ...(configSnapshot.saved ?? {}) };
    if (savedConfig["swarm.default"] === undefined) {
      const legacyHubDefault = await getDefaultHubSwarmAlias(stateDir);
      if (legacyHubDefault) {
        const matchedHub = registeredSwarms.find(
          (entry) => entry.hub && entry.alias === legacyHubDefault,
        );
        if (matchedHub) {
          savedConfig["swarm.default"] = matchedHub.cid;
        }
      }
    }
    const computedItems = effectiveConfig(
      savedConfig,
      parsed.flags,
      env,
      resolveSwarm,
    );
    const items = computedItems.map(visibleConfig);
    const value = (key: ConfigKey) =>
      items.find((item) => item.key === key)!.value;

    const selection = (savedOverride?: string | null) => {
      const saved =
        savedOverride !== undefined
          ? { ...savedConfig, "swarm.default": savedOverride }
          : savedConfig;
      const current = effectiveConfig(
        saved,
        parsed.flags,
        env,
        resolveSwarm,
      ).find((item) => item.key === "swarm.default")!;
      return {
        savedCurrent:
          saved["swarm.default"] === undefined
            ? null
            : (saved["swarm.default"] as string | null),
        effectiveCurrent: current.value === null ? null : String(current.value),
        source: current.source,
      };
    };

    const selectedSwarm = selection().effectiveCurrent ?? undefined;
    const requireSwarm = () => {
      if (!selectedSwarm) {
        syntax(
          "Select a Swarm with --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS.",
        );
      }
      return selectedSwarm;
    };

    const explicitRefresh: boolean | undefined = parsed.options.refresh
      ? true
      : parsed.options["no-refresh"]
        ? false
        : undefined;

    const closeCliHandle = async () => {
      const closing = cliHandle;
      cliHandle = undefined;
      await closing?.close();
    };
    const [first, second] = parsed.positional;
    const ctx: CliCommandContext = {
      parsed,
      io,
      env,
      stateDir,
      client,
      closeCliHandle,
      emit,
      registeredSwarms,
      resolveSwarm,
      savedConfig,
      items,
      value,
      selection,
      selectedSwarm,
      requireSwarm,
      explicitRefresh,
      first,
      second,
    };

    const handlers = [
      runSwarmCommand,
      runFsCommand,
      runCatalogCommand,
      runSessionCommand,
    ];
    for (const handler of handlers) {
      const code = await handler(ctx);
      if (code !== undefined) return code;
    }

    syntax("Unknown command.");
    return 0;
  } catch (error) {
    if (error instanceof HostError) {
      if (jsonOutput) {
        const details = error.details ?? {};
        const conflicts = Array.isArray(details.conflicts)
          ? (details.conflicts as Array<Record<string, unknown>>)
          : [];
        const single = conflicts.length === 1 ? conflicts[0] : undefined;
        const payload: Record<string, unknown> = {
          error: error.message,
          code: error.code,
          exitCode: error.exitCode,
          phase: error.phase,
          ...(error.code === "PATH_CONFLICT"
            ? {
                ...(typeof details.path === "string"
                  ? { path: details.path }
                  : typeof single?.path === "string"
                    ? { path: single.path }
                    : {}),
                ...(details.baseCid !== undefined
                  ? { baseCid: details.baseCid }
                  : single?.baseCid !== undefined
                    ? { baseCid: single.baseCid }
                    : single?.expectedCid !== undefined
                      ? { baseCid: single.expectedCid }
                      : {}),
                ...(details.oursCid !== undefined
                  ? { oursCid: details.oursCid }
                  : single?.oursCid !== undefined
                    ? { oursCid: single.oursCid }
                    : {}),
                ...(details.theirsCid !== undefined
                  ? { theirsCid: details.theirsCid }
                  : single?.theirsCid !== undefined
                    ? { theirsCid: single.theirsCid }
                    : single?.actualCid !== undefined
                      ? { theirsCid: single.actualCid }
                      : {}),
                ...(details.expectedCid !== undefined
                  ? { expectedCid: details.expectedCid }
                  : single?.expectedCid !== undefined
                    ? { expectedCid: single.expectedCid }
                    : {}),
                ...(details.actualCid !== undefined
                  ? { actualCid: details.actualCid }
                  : single?.actualCid !== undefined
                    ? { actualCid: single.actualCid }
                    : {}),
                ...(details.seq !== undefined ? { seq: details.seq } : {}),
                ...(details.headCid !== undefined
                  ? { headCid: details.headCid }
                  : {}),
                ...(conflicts.length > 0 ? { conflicts } : {}),
              }
            : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
        };
        io.out(JSON.stringify(payload));
      }
      io.err(
        error.code === "CONSOLE_NOT_CONFIGURED"
          ? `Error: [${error.code}] ${error.message}`
          : `Error: ${error.message}`,
      );
      return error.exitCode;
    }
    const { message } = await import("./errors.js");
    const errMessage = message(error);
    if (jsonOutput) {
      io.out(
        JSON.stringify({
          error: errMessage,
          code: "INTERNAL_ERROR",
          exitCode: 1,
          phase: "cli",
        }),
      );
    }
    io.err(`Error: ${errMessage}`);
    return 1;
  } finally {
    await cliHandle?.close();
  }
}

export async function runCli(
  argv: readonly string[],
  io: IO = processIO,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  try {
    return await performCli(argv, io, env);
  } catch (error) {
    if (error instanceof HostError) {
      io.err(`Error: ${error.message}`);
      return error.exitCode;
    }
    const { message } = await import("./errors.js");
    io.err(`Error: ${message(error)}`);
    return 1;
  }
}
