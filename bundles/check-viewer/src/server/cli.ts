import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import {
  executeCheckFromSource,
  toResultBundleData,
  writeResultBundle,
} from "./runner.js";
import {
  readStreamBytes,
  resolveCheckSource,
  type CheckAppHostContext,
  type CheckBundleSource,
} from "./source.js";
import { runCheckWebApp, type RunCheckWebAppOptions } from "./web-host.js";
import { viewer } from "../shared/viewer.js";

export const MAX_INPUT_BYTES = 1024 * 1024;

export type ParsedCliCommand =
  | {
      readonly mode: "view";
      readonly folder?: string;
      readonly source?: string;
      readonly noOpen: boolean;
    }
  | {
      readonly mode: "run";
      readonly folder?: string;
      readonly source?: string;
      readonly inputFile?: string;
    };

export function parseCliArgs(argv: readonly string[]): ParsedCliCommand {
  if (argv[0] === "run") {
    let folder: string | undefined;
    let source: string | undefined;
    let inputFile: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--folder") {
        if (folder !== undefined || source !== undefined)
          throw new Error("Expected exactly one target or --folder PATH");
        const value = argv[++i];
        if (!value) throw new Error("Missing path after --folder");
        folder = value;
      } else if (arg === "--input") {
        if (inputFile !== undefined)
          throw new Error("Duplicate --input option");
        const value = argv[++i];
        if (!value) throw new Error("Missing file path after --input");
        inputFile = value;
      } else if (arg.startsWith("--")) {
        throw new Error(`Unknown option for run: ${arg}`);
      } else {
        if (folder !== undefined || source !== undefined)
          throw new Error("Expected exactly one target or --folder PATH");
        source = arg;
      }
    }
    if (folder === undefined && source === undefined)
      throw new Error(
        "Usage: run <target> [--input <file>] | run --folder <path> [--input <file>]",
      );
    return {
      mode: "run",
      ...(folder !== undefined ? { folder } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(inputFile !== undefined ? { inputFile } : {}),
    };
  }

  const noOpen = argv.includes("--no-open");
  const args = argv.filter((value) => value !== "--no-open");
  const folder =
    args.length === 2 && args[0] === "--folder" ? args[1] : undefined;
  if (!folder && (args.length !== 1 || args[0] === "--folder"))
    throw new Error("Expected one folder, pin or CID, or --folder PATH");
  return {
    mode: "view",
    ...(folder !== undefined ? { folder } : { source: args[0]! }),
    noOpen,
  };
}

export function parseSingleJsonUtf8(bytes: Uint8Array): unknown {
  if (bytes.byteLength > MAX_INPUT_BYTES)
    throw new Error("Check input JSON exceeds 1 MiB.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!text.trim()) throw new Error("Check input JSON must not be empty.");
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new Error("Check input is not a valid single JSON value.", { cause });
  }
}

export async function readInputFile(
  filePath: string,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted();
  const handle = await open(resolve(filePath), "r");
  try {
    const info = await handle.stat();
    if (!info.isFile())
      throw new Error(`Input path is not a regular file: ${filePath}`);
    if (info.size > MAX_INPUT_BYTES)
      throw new Error("Check input JSON exceeds 1 MiB.");
    const bytes = new Uint8Array(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const read = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    return parseSingleJsonUtf8(bytes.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

export async function readInputStream(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<unknown> {
  const bytes = await readStreamBytes(stream, signal, MAX_INPUT_BYTES);
  return parseSingleJsonUtf8(bytes);
}

export interface RunCliOptions {
  readonly context?: CheckAppHostContext;
  readonly stdin?: ReadableStream<Uint8Array>;
  readonly stdout?: (text: string) => void;
  readonly signal?: AbortSignal;
  readonly runWebApp?: (options: RunCheckWebAppOptions) => Promise<void>;
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<void> {
  const parsed = parseCliArgs(argv);
  if (parsed.mode === "view") {
    if (!options.context)
      throw new Error("Check Web App requires the IPAB host context.");
    const startWebApp = options.runWebApp ?? runCheckWebApp;
    await startWebApp({
      context: options.context,
      ...(parsed.folder !== undefined
        ? { folder: parsed.folder }
        : { source: parsed.source! }),
      viewer,
      frontendRoot: "resources/web",
      openBrowser: !parsed.noOpen,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return;
  }

  const abort = new AbortController();
  const signal = options.signal ?? abort.signal;
  const interrupt = () => {
    process.exitCode = 130;
    abort.abort(new Error("Check interrupted."));
  };
  const terminate = () => {
    process.exitCode = 143;
    abort.abort(new Error("Check terminated."));
  };
  if (!options.signal) {
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
  }
  try {
    const resolvedSource: CheckBundleSource =
      parsed.folder !== undefined
        ? { kind: "folder", folder: resolve(parsed.folder) }
        : await resolveCheckSource(parsed.source!);
    const input =
      parsed.inputFile !== undefined
        ? await readInputFile(parsed.inputFile, signal)
        : await readInputStream(
            options.stdin ??
              (Readable.toWeb(
                process.stdin,
              ) as unknown as ReadableStream<Uint8Array>),
            signal,
          );
    const { outcome } = await executeCheckFromSource(resolvedSource, input, {
      ...(options.context ? { context: options.context } : {}),
      signal,
    });
    const result = options.context
      ? await writeResultBundle(
          options.context,
          outcome,
          resolvedSource,
          signal,
        )
      : toResultBundleData(outcome);
    if (!options.context?.output) {
      const write =
        options.stdout ??
        ((text: string) => {
          process.stdout.write(text);
        });
      write(`${JSON.stringify(result, null, 2)}\n`);
    }
  } finally {
    if (!options.signal) {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
    }
  }
}
