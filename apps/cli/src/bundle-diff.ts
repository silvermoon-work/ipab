import { createHash } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import {
  bundleLimits,
  openBundle,
  parseData,
  type ContentBundle,
} from "@ipab/bundle";
import { encodeBundleCar, streamChunks } from "@ipab/bundle-builder";
import type { KernelHandle } from "@ipab/host";
import { HostError, isHostFailureError } from "@ipab/host-client";
import { CID } from "multiformats/cid";
import {
  nodeError,
  readCar,
  readCarStream,
  selectedTree,
} from "./authoring.js";
import {
  diffLimit,
  escapeTerminal,
  TextLineLimitError,
  writePatch,
  type DiffSide as Side,
} from "./bundle-diff-patch.js";

type Ref =
  { kind: "cid"; cid: CID } | { kind: "directory" | "car"; path: string };
type Options = {
  stateDir: string;
  env: NodeJS.ProcessEnv;
  json: boolean;
  signal: AbortSignal;
};

const MiB = 1024 * 1024;
const defaults = {
  bytes: 128 * MiB,
  blocks: 65_536,
  blockBytes: bundleLimits.blockBytes,
  files: 20_000,
  expanded: 128 * MiB,
  lines: 500_000,
  output: 64 * MiB,
};
type Limits = typeof defaults;
type Group = "added" | "removed" | "modified";
const groups = ["added", "removed", "modified"] as const;
const fields = [
  "description",
  "entry",
  "preview",
  "title",
  "type",
  "version",
] as const;
type Scalar = string | 0 | null;
type MetadataChange = {
  field: (typeof fields)[number];
  change: Group;
  before: Scalar;
  after: Scalar;
};

function failure(code: string, message: string, side?: Side): HostError {
  return new HostError(
    side ? `${side}: ${message}` : message,
    1,
    `BUNDLE_DIFF_${code}`,
    "state",
    side ? { side } : undefined,
  );
}

function classifyError(
  cause: unknown,
  side: Side | undefined,
  options: Options,
  fallback: "CAR" | "INVALID" | "READ",
): HostError {
  if (cause instanceof HostError && cause.code.startsWith("BUNDLE_DIFF_"))
    return cause;
  if (options.signal.aborted || nodeError(cause, "ABORTED"))
    return failure("READ", "Bundle comparison cancelled.", side);
  if (cause instanceof TextLineLimitError)
    return failure("LIMIT", cause.message, cause.side);
  if (nodeError(cause, "LIMIT_EXCEEDED"))
    return failure(
      "LIMIT",
      cause instanceof Error ? cause.message : "Bundle budget exceeded.",
      side,
    );
  if (isHostFailureError(cause) && cause.code === "content.notFound")
    return failure(
      "NOT_FOUND",
      "Bundle CID not found in the selected store.",
      side,
    );
  if (
    [
      "EACCES",
      "EPERM",
      "EIO",
      "EBUSY",
      "EMFILE",
      "ENFILE",
      "ECONNRESET",
      "EPIPE",
      "ERR_STREAM_PREMATURE_CLOSE",
    ].some((code) => nodeError(cause, code))
  )
    fallback = "READ";
  const messages = {
    CAR: "Invalid Bundle CAR (framing, root, or block integrity).",
    INVALID: "Invalid Content Bundle (manifest, file tree, or missing blocks).",
    READ: "Unable to read Bundle input or selected local store.",
  };
  return failure(fallback, messages[fallback], side);
}

function lexical(
  input: string,
  side: Side,
): Extract<Ref, { kind: "cid" }> | string {
  if (
    !input.trim() ||
    input.includes("\0") ||
    /^[/\\]{2}/u.test(input) ||
    (/^[a-z][a-z0-9+.-]*:/iu.test(input) &&
      !(process.platform === "win32" && /^[a-z]:[/\\]/iu.test(input)))
  )
    throw failure(
      "REFERENCE",
      "Unsupported Bundle reference; use a local CID, directory, or .car.",
      side,
    );
  try {
    return { kind: "cid", cid: CID.parse(input) };
  } catch {
    return resolve(input);
  }
}

async function classify(
  input: ReturnType<typeof lexical>,
  side: Side,
  options: Options,
): Promise<Ref> {
  if (typeof input !== "string") return input;
  try {
    const info = await lstat(input);
    if (info.isDirectory()) return { kind: "directory", path: input };
    if (info.isFile() && input.toLowerCase().endsWith(".car"))
      return { kind: "car", path: input };
    throw failure(
      "REFERENCE",
      "Expected a regular Bundle directory or .car, not a link or other file type.",
      side,
    );
  } catch (cause) {
    if (nodeError(cause, "ENOENT") || nodeError(cause, "ENOTDIR"))
      throw failure("NOT_FOUND", "Local Bundle path not found.", side);
    throw classifyError(cause, side, options, "READ");
  }
}

async function checkState(
  options: Options,
  side: Side,
  directories: readonly string[],
): Promise<void> {
  try {
    const state = await realpath(options.stateDir);
    if (!(await stat(state)).isDirectory())
      throw failure(
        "READ",
        "Selected local state path is not a directory.",
        side,
      );
    for (const dir of directories) {
      const rel = relative(await realpath(dir), state);
      if (
        !rel ||
        (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
      )
        throw failure(
          "REFERENCE",
          "Selected local state directory is inside an input Bundle directory.",
          side,
        );
    }
  } catch (cause) {
    if (nodeError(cause, "ENOENT"))
      throw failure(
        "NOT_FOUND",
        "Selected local state directory not found.",
        side,
      );
    throw classifyError(cause, side, options, "READ");
  }
}

async function withCleanup<T>(
  use: () => Promise<T>,
  close: () => Promise<void>,
): Promise<T> {
  const outcome = await use().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  try {
    await close();
  } catch {
    const message = "Bundle diff resource cleanup failed.";
    if (!outcome.ok && outcome.error instanceof HostError) {
      const error = outcome.error;
      throw new HostError(
        `${error.message} ${message}`,
        error.exitCode,
        error.code,
        error.phase,
        {
          ...error.details,
          cleanup: "failed",
        },
      );
    }
    throw failure("READ", message);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

async function openSnapshot(
  ref: Ref,
  side: Side,
  options: Options,
  limits: Limits,
  kernel: (side: Side) => Promise<KernelHandle>,
): Promise<ContentBundle> {
  const { signal } = options;
  const { bytes, blocks, blockBytes, files } = limits;
  const scoped = { signal, limits: { bytes, blocks, blockBytes, files } };
  const validate = async (
    car: Awaited<ReturnType<typeof readCar>>,
    expected?: CID,
  ) => {
    if (expected && !expected.toV1().equals(car.root.toV1()))
      throw failure(
        "CAR",
        "Bundle CAR root does not match the requested root.",
        side,
      );
    try {
      return await openBundle(car.root, {
        ...scoped,
        resolveCid: car.resolveCid,
      });
    } catch (cause) {
      throw classifyError(cause, side, options, "INVALID");
    }
  };
  const readStream = async (stream: ReadableStream<Uint8Array>, root: CID) => {
    try {
      return await validate(await readCarStream(stream, scoped, limits), root);
    } catch (cause) {
      throw classifyError(cause, side, options, "CAR");
    }
  };

  if (ref.kind === "cid") {
    const handle = await kernel(side);
    let download;
    try {
      download = await handle.client.downloadCar({
        target: { root: ref.cid.toV1().toString(), path: "/" },
        signal,
      });
    } catch (cause) {
      throw classifyError(cause, side, options, "READ");
    }
    return readStream(Readable.toWeb(download.stream), ref.cid);
  }
  if (ref.kind === "car") {
    try {
      return await validate(await readCar(ref.path, scoped, undefined, limits));
    } catch (cause) {
      throw classifyError(cause, side, options, "CAR");
    }
  }
  let encoded;
  try {
    encoded = await encodeBundleCar(
      await selectedTree(ref.path, undefined, undefined, scoped),
      scoped,
    );
  } catch (cause) {
    throw classifyError(cause, side, options, "INVALID");
  }
  return withCleanup(
    () => readStream(encoded.stream, encoded.cid),
    () => encoded.close(),
  );
}

type File = { chunks: Buffer[]; size: number };

async function readFile(
  bundle: ContentBundle,
  path: string,
  budget: { bytes: number },
  side: Side,
  options: Options,
): Promise<File> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of streamChunks(
      await bundle.readFile(path, options),
      options,
    )) {
      budget.bytes -= chunk.length;
      if (budget.bytes < 0) diffLimit("Expanded file byte budget exceeded.");
      size += chunk.length;
      if (chunk.byteLength)
        chunks.push(
          Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
    }
    return { chunks, size };
  } catch (cause) {
    throw classifyError(cause, side, options, "INVALID");
  }
}

function equalFiles(a: File, b: File): boolean {
  if (a.size !== b.size) return false;
  for (let i = 0, j = 0, offsetA = 0, offsetB = 0; i < a.chunks.length;) {
    const old = a.chunks[i]!;
    const next = b.chunks[j]!;
    const length = Math.min(old.length - offsetA, next.length - offsetB);
    if (
      !old
        .subarray(offsetA, offsetA + length)
        .equals(next.subarray(offsetB, offsetB + length))
    )
      return false;
    offsetA += length;
    offsetB += length;
    if (offsetA === old.length) {
      i++;
      offsetA = 0;
    }
    if (offsetB === next.length) {
      j++;
      offsetB = 0;
    }
  }
  return true;
}

function decodeText(file: File | null): string | null | undefined {
  if (!file) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const parts: string[] = [];
  try {
    for (const chunk of file.chunks) {
      const text = decoder.decode(chunk, { stream: true });
      if (/(?![\t\n\r])\p{Cc}/u.test(text)) return undefined;
      parts.push(text);
    }
    parts.push(decoder.decode());
    return parts.join("");
  } catch (cause) {
    if (cause instanceof TypeError) return undefined;
    throw cause;
  }
}

function digest(file: File | null) {
  if (!file) return null;
  const hash = createHash("sha256");
  for (const chunk of file.chunks) hash.update(chunk);
  return {
    bytes: file.size,
    hash: { algorithm: "sha256", value: hash.digest("hex") },
  };
}

function manifestChanges(before: File, after: File): MetadataChange[] {
  const a = parseData(
    Buffer.concat(before.chunks, before.size),
    "application/yaml",
  );
  const b = parseData(
    Buffer.concat(after.chunks, after.size),
    "application/yaml",
  );
  const value = (obj: unknown, key: string): Scalar => {
    if (typeof obj !== "object" || obj === null || !Object.hasOwn(obj, key))
      return null;
    const scalar: unknown = Reflect.get(obj, key);
    return typeof scalar === "string" || scalar === 0 ? scalar : null;
  };
  return fields.flatMap((field) => {
    const before = value(a, field);
    const after = value(b, field);
    return before === after
      ? []
      : [
          {
            field,
            change:
              before === null
                ? "added"
                : after === null
                  ? "removed"
                  : "modified",
            before,
            after,
          },
        ];
  });
}

function outputWriter(
  max: number,
  json: boolean,
  baseCid: string,
  targetCid: string,
) {
  const output: Record<Group, string[]> = {
    added: [],
    removed: [],
    modified: [],
  };
  const header: string[] = [];
  const footer: string[] = [];
  const append = (parts: string[], text: string) => {
    max -= Buffer.byteLength(text);
    if (max < 0) diffLimit("Output byte budget exceeded.");
    parts.push(text);
  };
  if (json) {
    max--; // The CLI terminates stdout with LF.
    append(
      header,
      `{"version":1,"baseCid":${JSON.stringify(baseCid)},"targetCid":${JSON.stringify(targetCid)}`,
    );
    for (const group of groups) append(output[group], `,"${group}":[`);
  } else {
    append(header, `${baseCid} -> ${targetCid}\n`);
  }
  return {
    entry(
      group: Group,
      path: string,
      before: File | null,
      after: File | null,
      patch: (
        a: string | null,
        b: string | null,
        write: (part: string) => void,
      ) => void,
    ) {
      const parts = output[group];
      const write = (value: string) => {
        append(parts, value);
      };
      if (json && parts.length > 1) write(",");
      if (!json)
        write(
          `${group === "removed" ? "D" : group === "added" ? "A" : "M"} ${escapeTerminal(path)}\n`,
        );
      const a = decodeText(before);
      const b = a === undefined ? undefined : decodeText(after);
      if (a !== undefined && b !== undefined) {
        if (json)
          write(`{"path":${JSON.stringify(path)},"kind":"text","patch":"`);
        patch(a, b, (part) => {
          // Bound temporary strings when escaping a single very long line.
          for (let i = 0; i < part.length;) {
            let end = Math.min(i + 16_384, part.length);
            if (end < part.length && /[\ud800-\udbff\r]/u.test(part[end - 1]!))
              end--;
            const chunk = part.slice(i, end);
            write(
              json
                ? JSON.stringify(chunk).slice(1, -1)
                : chunk.replace(/[^\t\n\r]+|\r(?!\n)/gu, escapeTerminal),
            );
            i = end;
          }
        });
        if (json) write('"}');
      } else {
        const old = digest(before);
        const next = digest(after);
        const human = (d: ReturnType<typeof digest>) =>
          d ? `${d.bytes} bytes sha256:${d.hash.value}` : "(absent)";
        write(
          json
            ? JSON.stringify({ path, kind: "binary", before: old, after: next })
            : `  ${human(old)} -> ${human(next)}\n`,
        );
      }
    },
    finish(metadata: MetadataChange[]): string {
      if (json) {
        for (const group of groups) append(output[group], "]");
        append(footer, ',"manifestChanges":[');
        for (const [i, change] of metadata.entries())
          append(footer, `${i ? "," : ""}${JSON.stringify(change)}`);
        append(footer, "]}");
      } else {
        if (metadata.length) {
          append(footer, "Manifest changes:\n");
          for (const { field, change, before, after } of metadata)
            append(
              footer,
              `  ${change} ${field}: ${escapeTerminal(JSON.stringify(before))} -> ${escapeTerminal(JSON.stringify(after))}\n`,
            );
        } else if (groups.every((group) => !output[group].length)) {
          append(footer, "No changes.\n");
        }
      }
      const result = header
        .concat(...groups.map((group) => output[group]), footer)
        .join("");
      return json ? result : result.slice(0, -1);
    },
  };
}

async function compare(
  base: ContentBundle,
  target: ContentBundle,
  options: Options,
  limits: Limits,
) {
  const writer = outputWriter(
    limits.output,
    options.json,
    base.cid.toV1().toString(),
    target.cid.toV1().toString(),
  );
  const remainingBase = { bytes: limits.expanded };
  const remainingTarget = { bytes: limits.expanded };
  const basePaths = new Set(base.files);
  const targetPaths = new Set(target.files);
  const work = { cells: 8_000_000 };
  let metadata: MetadataChange[] = [];
  for (const path of [...new Set([...basePaths, ...targetPaths])].sort()) {
    options.signal.throwIfAborted();
    const before = basePaths.has(path)
      ? await readFile(base, path, remainingBase, "base", options)
      : null;
    const after = targetPaths.has(path)
      ? await readFile(target, path, remainingTarget, "target", options)
      : null;
    if (before && after && equalFiles(before, after)) continue;
    if (before && after && path === ".bundle.yaml")
      metadata = manifestChanges(before, after);
    writer.entry(
      before === null ? "added" : after === null ? "removed" : "modified",
      path,
      before,
      after,
      (a, b, write) => {
        writePatch(path, a, b, limits.lines, work, write);
      },
    );
  }
  return writer.finish(metadata);
}

export async function diffBundles(
  base: string,
  target: string,
  options: Options,
  overrides: Partial<Limits> = {},
): Promise<string> {
  const limits = { ...defaults, ...overrides };
  const baseInput = lexical(base, "base");
  const targetInput = lexical(target, "target");
  const baseRef = await classify(baseInput, "base", options);
  const targetRef = await classify(targetInput, "target", options);
  const directories = [baseRef, targetRef].flatMap((ref) =>
    ref.kind === "directory" ? [ref.path] : [],
  );
  let handle: KernelHandle | undefined;
  const kernel = async (side: Side) => {
    if (handle) return handle;
    await checkState(options, side, directories);
    try {
      const { ensureKernel } = await import("@ipab/host");
      handle = await ensureKernel({
        stateDir: options.stateDir,
        env: options.env,
        signal: options.signal,
        mode: "managed",
      });
      return handle;
    } catch (cause) {
      throw classifyError(cause, side, options, "READ");
    }
  };
  const result = await withCleanup(
    async () => {
      try {
        const before = await openSnapshot(
          baseRef,
          "base",
          options,
          limits,
          kernel,
        );
        const after = await openSnapshot(
          targetRef,
          "target",
          options,
          limits,
          kernel,
        );
        const result = await compare(before, after, options, limits);
        options.signal.throwIfAborted();
        return result;
      } catch (cause) {
        throw classifyError(cause, undefined, options, "READ");
      }
    },
    async () => {
      if (handle?.started) await handle.stop();
    },
  );
  if (options.signal.aborted)
    throw failure("READ", "Bundle comparison cancelled.");
  return result;
}
