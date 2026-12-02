import { execFile } from "node:child_process";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import { parseDocument } from "yaml";
import { Testlab, type LabState } from "./lab.js";
import { prepare } from "./prepare.js";
import { timeoutMs } from "./process.js";
import { runCase } from "./run-case.js";

const HELP = `IPAB Testlab — isolated, offline Linux clients and a real Variables Worker.

Usage:
  ipab-testlab prepare [--image NAME] [--json]
  ipab-testlab up TOPOLOGY.json [--state FILE] [--image NAME] [--startup-timeout MS] [--json]
  ipab-testlab exec CLIENT [--state FILE] [--timeout MS] [--json] -- COMMAND [ARG...]
  ipab-testlab ipab CLIENT [--state FILE] [--timeout MS] [--json] -- IPAB_ARG...
  ipab-testlab copy FROM SOURCE TO DESTINATION [--state FILE] [--json]
  ipab-testlab down [--state FILE] [--json]
  ipab-testlab run BUNDLE_DIRECTORY --trust [--image NAME] [--startup-timeout MS] [--report FILE] [--json]

Examples:
  ipab-testlab prepare
  ipab-testlab up packages/testlab/examples/overlap.json --json
  ipab-testlab exec a -- node -p process.version

Options: --state defaults to .test-work/testlab.json; --timeout defaults to 30000;
--startup-timeout defaults to 120000 for Docker startup/readiness steps.
Every command accepts -h / --help. Use "help COMMAND" for help.
prepare is the ONLY network/download phase; up never pulls an image.
exec tails are opaque argv, not shell text. Child exits/stdout/stderr are preserved.
--json emits versioned results; errors go to stderr with a nonzero exit.
down deletes only this run's labelled Docker resources (safe to repeat).
run executes trusted shell in containers and JavaScript on the host; review first.
run always cleans its own resources and returns nonzero for failed assertions.
--report exclusively creates an account-protected local report; no remote upload.
See packages/testlab/README.md for the typed API and isolation boundaries.
`;

export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  input?: () => Promise<string>;
}

export const services = {
  up: (...args: Parameters<typeof Testlab.up>) => Testlab.up(...args),
  attach: (state: LabState) => new Testlab(state),
  prepare,
  registry: async (): Promise<string> => {
    const npm = join(
      dirname(process.execPath),
      process.platform === "win32"
        ? "node_modules/npm/bin/npm-cli.js"
        : "../lib/node_modules/npm/bin/npm-cli.js",
    );
    const result = await promisify(execFile)(
      process.execPath,
      [npm, "config", "get", "registry"],
      { timeout: 10_000, windowsHide: true },
    );
    return result.stdout.trim();
  },
};

async function load(path: string): Promise<LabState> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 64 * 1024)
    throw new Error("State must be a regular file up to 64 KiB.");
  return JSON.parse(await readFile(path, "utf8")) as LabState;
}

export async function runCli(
  argv: string[],
  io: CliIO,
  deps = services,
): Promise<number> {
  let json = false;
  try {
    const separator = argv.indexOf("--");
    const head = separator < 0 ? argv : argv.slice(0, separator);
    const tail = separator < 0 ? [] : argv.slice(separator + 1);
    const parsed = parseArgs({
      args: head,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        state: { type: "string" },
        image: { type: "string" },
        timeout: { type: "string" },
        "startup-timeout": { type: "string" },
        trust: { type: "boolean" },
        report: { type: "string" },
      },
    });
    json = parsed.values.json ?? false;
    const [command, ...args] = parsed.positionals;
    const commands = ["prepare", "up", "exec", "ipab", "copy", "down", "run"];
    if (command === undefined || command === "help" || parsed.values.help) {
      if (command === "help" && args[0] && !commands.includes(args[0]))
        throw new Error(
          `Unknown command "${args[0]}". Run ipab-testlab --help.`,
        );
      io.out(HELP);
      return 0;
    }
    if (!commands.includes(command))
      throw new Error(`Unknown command "${command}". Run ipab-testlab --help.`);
    const expected = (
      {
        prepare: 0,
        up: 1,
        exec: 1,
        ipab: 1,
        copy: 4,
        down: 0,
        run: 1,
      } as Record<string, number>
    )[command];
    if (
      args.length !== expected ||
      (command === "exec" || command === "ipab"
        ? tail.length === 0
        : tail.length > 0)
    )
      throw new Error(
        `Invalid arguments for ${command}. Run ipab-testlab ${command} --help.`,
      );
    if (parsed.values.image && !["prepare", "up", "run"].includes(command))
      throw new Error("--image is only valid for prepare/up/run.");
    if ((parsed.values.trust || parsed.values.report) && command !== "run")
      throw new Error("--trust and --report are only valid for run.");
    if (parsed.values.timeout && !["exec", "ipab"].includes(command))
      throw new Error("--timeout is only valid for exec/ipab.");
    if (parsed.values["startup-timeout"] && !["up", "run"].includes(command))
      throw new Error("--startup-timeout is only valid for up/run.");
    const startupTimeout =
      parsed.values["startup-timeout"] === undefined
        ? undefined
        : timeoutMs(Number(parsed.values["startup-timeout"]));
    const statePath = resolve(parsed.values.state ?? ".test-work/testlab.json");
    const emit = (value: object, text: string) => {
      io.out(
        json ? `${JSON.stringify({ version: 1, ...value })}\n` : `${text}\n`,
      );
    };
    if (command === "run") {
      if (parsed.values.state)
        throw new Error(
          "--state is not used by run; its report contains the cleanup receipt.",
        );
      const controller = new AbortController();
      const cancel = () => {
        controller.abort(new Error("Run cancelled."));
      };
      process.once("SIGINT", cancel);
      process.once("SIGTERM", cancel);
      try {
        io.err("Running local Bundle; commands/assertions are trusted code.\n");
        const result = await runCase(args[0]!, {
          trust: parsed.values.trust ?? false,
          ...(parsed.values.image ? { image: parsed.values.image } : {}),
          ...(startupTimeout === undefined ? {} : { startupTimeout }),
          ...(parsed.values.report ? { report: parsed.values.report } : {}),
          signal: controller.signal,
        });
        const failed = result.steps.find((step) => step.status === "failed");
        const detail =
          result.error ??
          result.cleanup.error ??
          failed?.error ??
          failed?.assertions.find((assertion) => assertion.status === "failed")
            ?.error;
        emit(
          result,
          `${result.title || "Test case"}: ${result.status}${failed ? ` at ${failed.id}` : ""}${detail ? ` — ${detail.split("\n")[0]}` : ""}.`,
        );
        return result.status === "passed" ? 0 : 1;
      } finally {
        process.removeListener("SIGINT", cancel);
        process.removeListener("SIGTERM", cancel);
      }
    } else if (command === "prepare") {
      if (parsed.values.state)
        throw new Error("--state is not used by prepare.");
      io.err(
        "Preparing image (explicit downloads/build); this can take several minutes.\n",
      );
      const result = await deps.prepare({
        ...(parsed.values.image ? { image: parsed.values.image } : {}),
        registry: await deps.registry(),
        diagnostic: io.err,
      });
      emit(
        result,
        `Prepared ${result.image}. Next: ipab-testlab up TOPOLOGY.json`,
      );
    } else if (command === "up") {
      const doc = parseDocument(await readFile(resolve(args[0]!), "utf8"), {
        uniqueKeys: true,
      });
      if (doc.errors.length)
        throw new Error(
          `Invalid topology: ${doc.errors.map((error) => error.message).join("; ")}`,
        );
      const topology: unknown = doc.toJS({ maxAliasCount: 0 });
      await mkdir(dirname(statePath), { recursive: true });
      const file = await open(statePath, "wx", 0o600);
      try {
        io.err("Starting isolated clients and Variables Worker.\n");
        const lab = await deps.up(topology, {
          ...(parsed.values.image ? { image: parsed.values.image } : {}),
          ...(startupTimeout === undefined ? {} : { startupTimeout }),
          onCreate: async (state) => {
            await file.writeFile(JSON.stringify(state));
            await file.sync();
          },
        });
        emit(
          {
            runId: lab.state.runId,
            state: statePath,
            serviceOrigin: "https://variables.test:8787",
          },
          `Started ${lab.state.runId}. State: ${statePath}`,
        );
      } finally {
        await file.close();
      }
    } else {
      const lab = deps.attach(await load(statePath));
      if (command === "down") {
        await lab.down();
        // Keep the receipt so repeated down remains scoped and idempotent.
        emit(
          { runId: lab.state.runId, stopped: true },
          `Removed resources owned by ${lab.state.runId}.`,
        );
      } else if (command === "copy") {
        await lab.copy(args[0]!, args[1]!, args[2]!, args[3]!);
        emit(
          { copied: true },
          "Copied file (destination must not already exist).",
        );
      } else {
        const input = await io.input?.();
        const options = {
          timeout: timeoutMs(
            parsed.values.timeout === undefined
              ? undefined
              : Number(parsed.values.timeout),
          ),
          ...(input === undefined ? {} : { stdin: input }),
        };
        const result = await (command === "exec"
          ? lab.exec(args[0]!, tail, options)
          : lab.ipab(args[0]!, tail, options));
        if (json) emit(result, "");
        else {
          io.out(result.stdout);
          io.err(result.stderr);
        }
        return result.exitCode;
      }
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.err(
      json
        ? `${JSON.stringify({ version: 1, error: { code: "TESTLAB_ERROR", message } })}\n`
        : `Error: ${message}\n`,
    );
    return 1;
  }
}
