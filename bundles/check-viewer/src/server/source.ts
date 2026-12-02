import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
  parseData,
  safePath,
  validateSchemaValue,
  type SchemaBlock,
} from "@ipab/bundle/data";
import {
  resolveCheckInstructions,
  type CheckBundleSpec,
} from "@ipab/check-spec/bundle";
import checkSchema from "../../schemas/check.json" with { type: "json" };

export interface CheckAppHostContext {
  readonly appCid: string;
  readFile(
    rootCid: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
  inspectBundle?(
    reference: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ readonly cid: string; readonly files: readonly string[] }>;
  readonly output?: {
    writeFile(
      path: string,
      stream: ReadableStream<Uint8Array>,
      options?: { signal?: AbortSignal },
    ): Promise<string>;
    link?(
      path: string,
      unixfsCid: string,
      options?: { signal?: AbortSignal },
    ): Promise<void>;
  };
}

export type CheckBundleSource =
  | { readonly kind: "folder"; readonly folder: string }
  | { readonly kind: "cid"; readonly contentCid: string };

export interface FolderSnapshot {
  readFile(path: string): Promise<ReadableStream<Uint8Array>>;
  resolveSafeFilePath(path: string): Promise<string>;
  verify(): Promise<void>;
}

export interface LoadedCheckBundle {
  readonly spec: CheckBundleSpec;
  readonly source: CheckBundleSource;
  readonly snapshot?: FolderSnapshot;
  readFile(path: string): Promise<ReadableStream<Uint8Array>>;
}

let cachedCheckSchema: Promise<SchemaBlock> | undefined;

export function getCheckSchemaBlock(): Promise<SchemaBlock> {
  cachedCheckSchema ??= encodeSchema(checkSchema);
  return cachedCheckSchema;
}

export async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  maxBytes?: number,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(part) {
        signal.throwIfAborted();
        length += part.byteLength;
        if (maxBytes !== undefined && length > maxBytes)
          throw new Error(`Stream exceeds ${String(maxBytes)} bytes`);
        parts.push(part);
      },
    }),
    { signal },
  );
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

export function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function isLikelyCid(value: string): boolean {
  return (
    /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{30,}|z[1-9A-HJ-NP-Za-km-z]{30,}|f[0-9a-f]{30,})$/i.test(
      value,
    ) || value.length >= 1
  );
}

export async function resolveCheckSource(
  source: string,
): Promise<CheckBundleSource> {
  if (!source || source.length > 4096)
    throw new Error("Check source must contain 1..4096 characters");
  let directory = false;
  try {
    const info = await lstat(resolve(source));
    directory = info.isDirectory() || info.isSymbolicLink();
    if (!directory)
      throw new Error("Check source exists but is not a directory");
  } catch (error) {
    if (
      !error ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
  }
  if (directory) return { kind: "folder", folder: resolve(source) };
  if (/\s/.test(source) || !isLikelyCid(source))
    throw new Error(
      `Unknown check folder or exact CID: ${source}. Local content aliases are unsupported.`,
    );
  return { kind: "cid", contentCid: source };
}

export async function createFolderSnapshot(
  directory: string,
  signal: AbortSignal,
): Promise<FolderSnapshot> {
  const root = resolve(directory);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new Error(
      "Check folder must be a real directory, not a symbolic link",
    );
  const identity = await realpath(root);
  const files = new Map<string, Uint8Array>();

  async function resolveSafeFilePath(path: string): Promise<string> {
    signal.throwIfAborted();
    safePath(path);
    let current = root;
    for (const part of path.split("/")) {
      current = resolve(current, part);
      const info = await lstat(current);
      if (info.isSymbolicLink())
        throw new Error(`Check folder rejects symbolic links: ${path}`);
    }
    const actual = await realpath(current);
    const within = relative(identity, actual);
    if (
      !within ||
      isAbsolute(within) ||
      within === ".." ||
      within.startsWith(`..${sep}`) ||
      (await realpath(root)) !== identity
    )
      throw new Error(`Check resource escaped its folder: ${path}`);
    const info = await lstat(current);
    if (!info.isFile())
      throw new Error(`Check resource must be a regular file: ${path}`);
    return actual;
  }

  async function read(path: string): Promise<Uint8Array> {
    const actual = await resolveSafeFilePath(path);
    const file = await open(actual, "r");
    try {
      const before = await file.stat();
      if (!before.isFile())
        throw new Error(`Check resource must be a regular file: ${path}`);
      const bytes = new Uint8Array(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        signal.throwIfAborted();
        const part = await file.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!part.bytesRead)
          throw new Error(`Check resource changed while reading: ${path}`);
        offset += part.bytesRead;
      }
      const after = await file.stat();
      const now = await lstat(actual);
      if (
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        now.isSymbolicLink() ||
        now.ino !== before.ino ||
        now.dev !== before.dev ||
        (await realpath(actual)) !== actual ||
        (await realpath(root)) !== identity
      )
        throw new Error(`Check resource changed while reading: ${path}`);
      return bytes;
    } finally {
      await file.close();
    }
  }

  return {
    resolveSafeFilePath,
    async readFile(path: string) {
      let bytes = files.get(path);
      if (!bytes) {
        bytes = await read(path);
        files.set(path, bytes);
      }
      return bytesStream(bytes);
    },
    async verify() {
      for (const [path, bytes] of files) {
        const current = await read(path);
        if (
          current.length !== bytes.length ||
          current.some((value, index) => value !== bytes[index])
        )
          throw new Error(`Check folder changed during loading: ${path}`);
      }
    },
  };
}

export async function loadCheckBundle(
  source: CheckBundleSource,
  context: CheckAppHostContext | undefined,
  signal: AbortSignal,
): Promise<LoadedCheckBundle> {
  signal.throwIfAborted();
  const expectedSchema = await getCheckSchemaBlock();
  const snapshot =
    source.kind === "folder"
      ? await createFolderSnapshot(source.folder, signal)
      : undefined;
  const contentCid = source.kind === "cid" ? source.contentCid : undefined;
  const readFile = snapshot
    ? (path: string) => snapshot.readFile(path)
    : (path: string) => {
        if (!context)
          throw new Error(
            "IPAB host context is required to read a Check Bundle by CID.",
          );
        return context.readFile(contentCid!, path, { signal });
      };

  const manifest = parseBundleManifest(
    await readStreamBytes(await readFile(".bundle.yaml"), signal),
  );
  const type = parseBundleType(
    await readStreamBytes(await readFile(manifest.type), signal),
  );
  if (
    (await encodeSchema(type)).cid.toString() !== expectedSchema.cid.toString()
  )
    throw new Error("Content Bundle type does not match Check Spec");
  const data = parseData(
    await readStreamBytes(await readFile(manifest.entry), signal),
    type.contentType,
  );
  let work = 0;
  validateSchemaValue(expectedSchema, data, {
    depth: 64,
    charge() {
      if (++work > 100_000)
        throw new Error("Check Spec validation budget exceeded");
    },
  });
  const spec = await resolveCheckInstructions(data, { signal, readFile });
  await snapshot?.verify();
  return {
    spec,
    source,
    ...(snapshot ? { snapshot } : {}),
    readFile,
  };
}
