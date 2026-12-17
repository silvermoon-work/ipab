import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  link,
  unlink,
  rmdir,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { randomUUID } from "node:crypto";
import { isBuiltinReference } from "./builtin-uri.js";
import { CarBlockIterator } from "@ipld/car/iterator";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import ignore from "ignore";
import {
  bundleLimits,
  encodeSchema,
  openBundle,
  openSchema,
  parseBundleManifest,
  parseBundlePreview,
  parseBundleType,
  validateBundleSnapshotPath,
  validateBundleThumbnailPath,
  ContentBundleError,
} from "@ipab/bundle";
import type {
  EntryValidation,
  OpenBundleOptions,
  SchemaBlock,
  BundleManifest,
} from "@ipab/bundle";
import {
  encodeBundleCar,
  encodeSchemaCar,
  readBytes,
  streamChunks,
} from "@ipab/bundle-builder";
import type { EncodedBundleCar } from "@ipab/bundle-builder";
import { filesystemTree } from "@ipab/bundle-builder/node";
import type { IpfsStore, StagedBlock } from "@ipab/ipfs-store";
import { HostError, message } from "./errors.js";
import type { Ownership } from "./history.js";
import { CaseCollisionTracker, relativePath } from "./space-path.js";
import { builtinAppSchema, schemaAlias } from "./app-definition.js";
import {
  builtinTemplateSchema,
  templateBuiltinAlias,
} from "./template-definition.js";

export interface AuthoringOptions {
  signal?: AbortSignal;
  diagnostic?: (text: string) => void;
  resolveCid?: OpenBundleOptions["resolveCid"];
}
export interface BuildResult {
  kind: "content-bundle" | "bundle-schema";
  cid: string;
  schemaCid: string;
  output: string;
  bytes: number;
  validation?: EntryValidation | null;
}
export interface InspectResult {
  kind: "content-bundle" | "bundle-schema";
  sourceKind: "directory" | "definition" | "car" | "cid";
  cid: string | null;
  schemaCid: string;
  manifest?: BundleManifest;
  type: SchemaBlock["type"];
  validation: {
    definition: "valid";
    storage: "verified" | "not-applicable";
    entry: EntryValidation | null;
  };
}
export interface ImportResult {
  kind: "bundle-import";
  cid: string;
  schemaCid: string;
  source: string;
  blocks: number;
  bytes: number;
  validation: EntryValidation | null;
}
export function nodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
async function existing(path: string) {
  try {
    return await lstat(path);
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return undefined;
    throw cause;
  }
}
function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}
async function localFile(
  path: string,
  maximum: number,
  options: AuthoringOptions,
) {
  const tree = await filesystemTree(dirname(path));
  return readBytes(tree, basename(path), maximum, options);
}
async function definitionAt(path: string, options: AuthoringOptions) {
  return parseBundleType(
    await localFile(path, bundleLimits.parsingBytes, options),
  );
}
export async function deriveProtectedPreviewPaths(
  tree: Awaited<ReturnType<typeof filesystemTree>>,
  manifest: BundleManifest | undefined,
  options: AuthoringOptions = {},
): Promise<string[]> {
  if (!manifest?.preview) return [];
  const seen = new Set<string>([manifest.preview]);
  const paths = [manifest.preview];
  const addPath = (candidate: string): void => {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      paths.push(candidate);
    }
  };
  try {
    const previewBytes = await readBytes(
      tree,
      manifest.preview,
      bundleLimits.previewManifestBytes,
      options,
    );
    const preview = parseBundlePreview(
      previewBytes,
      bundleLimits.previewManifestBytes,
      undefined,
      { maxSnapshots: bundleLimits.previewMaxSnapshots, manifest },
    );
    if (preview.thumbnail) {
      addPath(validateBundleThumbnailPath(preview.thumbnail.path, manifest));
    }
    if (preview.snapshots) {
      for (const snapshot of preview.snapshots) {
        addPath(validateBundleSnapshotPath(snapshot.path, manifest));
      }
    }
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    // Missing or malformed preview manifests are reported with exact diagnostics by openBundle/encodeBundleCar.
  }
  return paths;
}

async function protectedPreviewPaths(
  tree: Awaited<ReturnType<typeof filesystemTree>>,
  manifest: BundleManifest | undefined,
  options: AuthoringOptions,
): Promise<string[]> {
  return deriveProtectedPreviewPaths(tree, manifest, options);
}
export async function selectedTree(
  root: string,
  output: string | undefined,
  outputDirectory: string | undefined,
  options: AuthoringOptions,
) {
  const original = await filesystemTree(root);
  const definition = parseBundleManifest(
    await readBytes(
      original,
      ".bundle.yaml",
      bundleLimits.manifestBytes,
      options,
    ),
  );
  const matcher = ignore({ ignorecase: false });
  if (await existing(join(root, ".bundle-ignore"))) {
    const bytes = await readBytes(
      original,
      ".bundle-ignore",
      64 * 1024,
      options,
    );
    matcher.add(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  }
  const within = (absolute: string | undefined) => {
    if (!absolute) return undefined;
    const path = relative(root, absolute);
    return path &&
      !isAbsolute(path) &&
      path !== ".." &&
      !path.startsWith(`..${sep}`)
      ? path.split(sep).join("/")
      : undefined;
  };
  const outputPath = within(output);
  const outputDir = within(outputDirectory);
  const excluded = (path: string, directory: boolean) =>
    path === ".bundle-ignore" ||
    Boolean(outputPath && pathKey(path) === pathKey(outputPath)) ||
    Boolean(
      outputDir &&
      (pathKey(path) === pathKey(outputDir) ||
        pathKey(path).startsWith(`${pathKey(outputDir)}/`)),
    ) ||
    matcher.ignores(directory ? `${path}/` : path);
  const isExcludedWithAncestors = (filePath: string): boolean => {
    if (excluded(filePath, false)) return true;
    const parts = filePath.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (excluded(parts.slice(0, i).join("/"), true)) return true;
    }
    return false;
  };
  const previewPaths = await protectedPreviewPaths(
    original,
    definition,
    options,
  );
  for (const required of [
    ".bundle.yaml",
    definition.entry,
    definition.type,
    ...previewPaths,
  ])
    if (isExcludedWithAncestors(required))
      throw new HostError(
        `Required bundle file is excluded: ${required}. Fix .bundle-ignore or choose an output outside the entry tree.`,
      );
  return filesystemTree(root, { exclude: excluded });
}
export async function readCar(
  path: string,
  options: AuthoringOptions,
  directory = dirname(path),
) {
  const tree = await filesystemTree(directory);
  const input = await tree.read(
    relative(directory, path).split(sep).join("/"),
    options,
  );
  const chunks = streamChunks(input, options);
  let bytes = 0;
  try {
    const bounded = async function* () {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > bundleLimits.bytes + bundleLimits.blocks * 128)
          throw new ContentBundleError(
            "LIMIT_EXCEEDED",
            "CAR input byte budget exceeded.",
          );
        yield chunk;
      }
    };
    const iterator = await CarBlockIterator.fromIterable(bounded());
    const roots = await iterator.getRoots();
    if (roots.length !== 1)
      throw new HostError("CAR must contain exactly one root.");
    const blocks = new Map<string, Uint8Array>();
    let total = 0,
      records = 0;
    for await (const block of iterator) {
      options.signal?.throwIfAborted();
      total += block.bytes.length;
      if (
        ++records > bundleLimits.blocks ||
        total > bundleLimits.bytes ||
        block.bytes.length > bundleLimits.blockBytes
      )
        throw new ContentBundleError(
          "LIMIT_EXCEEDED",
          "CAR block/byte budget exceeded.",
        );
      const hash = await sha256.digest(block.bytes);
      if (
        block.cid.multihash.code !== sha256.code ||
        hash.digest.length !== block.cid.multihash.digest.length ||
        !hash.digest.every(
          (byte, index) => byte === block.cid.multihash.digest[index],
        )
      )
        throw new HostError(
          `Corrupt or unsupported CAR block: ${block.cid.toString()}.`,
        );
      blocks.set(block.cid.toV1().toString(), block.bytes);
    }
    return {
      root: roots[0]!,
      blocks,
      bytes,
      resolveCid: (cid: CID) => {
        const bytes = blocks.get(cid.toV1().toString());
        if (!bytes)
          throw new ContentBundleError(
            "CONTENT_UNAVAILABLE",
            `CAR is missing block ${cid.toString()}.`,
          );
        return Promise.resolve(bytes);
      },
    };
  } finally {
    await chunks.return(undefined);
  }
}
function cidInput(source: string): CID | undefined {
  try {
    return CID.parse(source);
  } catch {
    return undefined;
  }
}
export interface LocalBundleInput {
  kind: "directory" | "car";
  path: string;
}
export async function resolveLocalBundleInput(
  source: string,
): Promise<LocalBundleInput | undefined> {
  if (
    /^(ipab|name):/i.test(source) ||
    isBuiltinReference(source) ||
    cidInput(source)
  )
    return undefined;
  const path = resolve(source);
  const stat = await existing(path);
  if (!stat)
    throw new HostError(
      `Local bundle input does not exist: ${path}. Pass a Bundle directory containing .bundle.yaml, a .car file, a Bundle CID or an IPAB URI.`,
    );
  if (stat.isSymbolicLink())
    throw new HostError(
      `Local bundle input must be a regular Bundle directory or .car file, not a symbolic link: ${path}.`,
    );
  if (stat.isDirectory()) return { kind: "directory", path };
  if (stat.isFile() && path.toLowerCase().endsWith(".car"))
    return { kind: "car", path };
  throw new HostError(
    `Local bundle input must be a regular Bundle directory or .car file, not a file: ${path}.`,
  );
}
export async function snapshotLocalBundle(
  input: LocalBundleInput,
  owner: Pick<Ownership, "importBlocks">,
  session: string,
  options: AuthoringOptions & {
    onImportFailure?: (() => void) | undefined;
  } = {},
): Promise<string> {
  try {
    if (input.kind === "car") {
      options.diagnostic?.("Validating local Bundle CAR...");
      const car = await readCar(input.path, options);
      const loaded = await fromRoot(car.root, car.resolveCid, "car", options);
      if (loaded.kind !== "content-bundle")
        throw new HostError(
          "CAR contains a Bundle type schema, not a Content or App Bundle.",
        );
      const blocks: StagedBlock[] = [];
      for (const [key, blockBytes] of car.blocks)
        blocks.push({ cid: CID.parse(key), bytes: blockBytes });
      options.diagnostic?.("Importing local Bundle snapshot...");
      try {
        return await owner.importBlocks(
          session,
          blocks,
          car.root.toV1(),
          options,
        );
      } catch (cause) {
        options.onImportFailure?.();
        throw cause;
      }
    }
    options.diagnostic?.("Validating and packing local Bundle directory...");
    const encoded = await encodeBundleCar(
      await selectedTree(input.path, undefined, undefined, options),
      options,
    );
    try {
      const iterator = await CarBlockIterator.fromIterable(
        streamChunks(encoded.stream, options),
      );
      const blocks: StagedBlock[] = [];
      for await (const block of iterator)
        blocks.push({ cid: block.cid, bytes: block.bytes });
      options.diagnostic?.("Importing local Bundle snapshot...");
      try {
        return await owner.importBlocks(session, blocks, encoded.cid, options);
      } catch (cause) {
        options.onImportFailure?.();
        throw cause;
      }
    } finally {
      await encoded.close();
    }
  } catch (cause) {
    throw new HostError(
      input.kind === "car"
        ? `Cannot load local Bundle CAR ${input.path}: ${message(cause)} Ensure the CAR contains a valid single-root Content or App Bundle.`
        : `Cannot load local Bundle directory ${input.path}: ${message(cause)} Ensure .bundle.yaml, its type definition and entry form a valid Content or App Bundle.`,
    );
  }
}
async function artifact(source: string, options: AuthoringOptions) {
  if (isBuiltinReference(source)) {
    const resolvedCid = schemaAlias(source);
    const schema = await (resolvedCid === schemaAlias(templateBuiltinAlias)
      ? builtinTemplateSchema()
      : builtinAppSchema());
    return {
      schema,
      kind: "bundle-schema" as const,
      sourceKind: "definition" as const,
      cid: schema.cid.toString(),
    };
  }
  const cid = cidInput(source);
  if (cid) {
    if (!options.resolveCid)
      throw new HostError("CID input requires a configured Store.");
    return fromRoot(cid, options.resolveCid, "cid", options);
  }
  const path = resolve(source);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new HostError("Expected a regular definition or CAR file.");
  if (path.toLowerCase().endsWith(".car")) {
    const car = await readCar(path, options);
    return fromRoot(car.root, car.resolveCid, "car", options);
  }
  const schema = await encodeSchema(await definitionAt(path, options));
  return {
    schema,
    kind: "bundle-schema" as const,
    sourceKind: "definition" as const,
    cid: schema.cid.toString(),
  };
}
async function fromRoot(
  root: CID,
  resolveCid: OpenBundleOptions["resolveCid"],
  sourceKind: "cid" | "car",
  options: AuthoringOptions,
) {
  if (root.code === 0x71) {
    const schema = await openSchema(root, {
      resolveCid,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return {
      schema,
      kind: "bundle-schema" as const,
      sourceKind,
      cid: root.toString(),
    };
  }
  const bundle = await openBundle(root, {
    resolveCid,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return {
    schema: bundle.schema,
    manifest: bundle.manifest,
    validation: bundle.validation,
    kind: "content-bundle" as const,
    sourceKind,
    cid: root.toString(),
  };
}
function summary(schema: SchemaBlock, manifest?: BundleManifest) {
  return {
    schemaCid: schema.cid.toString(),
    type: schema.type,
    ...(manifest ? { manifest } : {}),
  };
}
export async function inspectBundle(
  source: string,
  options: AuthoringOptions = {},
): Promise<InspectResult> {
  if (isBuiltinReference(source)) schemaAlias(source);
  const cid = cidInput(source);
  if (
    !isBuiltinReference(source) &&
    !cid &&
    (await lstat(resolve(source))).isDirectory()
  ) {
    const encoded = await encodeBundleCar(
      await selectedTree(resolve(source), undefined, undefined, options),
      options,
    );
    try {
      return {
        kind: "content-bundle",
        sourceKind: "directory",
        cid: null,
        ...summary(encoded.schema, encoded.manifest ?? undefined),
        validation: {
          definition: "valid",
          storage: "verified",
          entry: encoded.validation,
        },
      };
    } finally {
      await encoded.close();
    }
  }
  const loaded = await artifact(source, options);
  return {
    kind: loaded.kind,
    sourceKind: loaded.sourceKind,
    cid: loaded.cid,
    ...summary(
      loaded.schema,
      "manifest" in loaded ? loaded.manifest : undefined,
    ),
    validation: {
      definition: "valid",
      storage: loaded.kind === "content-bundle" ? "verified" : "not-applicable",
      entry: loaded.kind === "content-bundle" ? loaded.validation : null,
    },
  };
}
export async function importBundle(
  source: string,
  getStore: () => Promise<IpfsStore>,
  options: AuthoringOptions = {},
): Promise<ImportResult> {
  const path = resolve(source);
  const stat = await lstat(path);
  if (stat.isSymbolicLink())
    throw new HostError(
      "Import requires a regular .car file or Bundle directory, not a symbolic link.",
    );
  if (stat.isDirectory()) {
    const encoded = await encodeBundleCar(
      await selectedTree(path, undefined, undefined, options),
      options,
    );
    try {
      options.signal?.throwIfAborted();
      const store = await getStore();
      let blocks = 0;
      let bytes = 0;
      const iterator = await CarBlockIterator.fromIterable(
        streamChunks(encoded.stream, options),
      );
      for await (const block of iterator) {
        options.signal?.throwIfAborted();
        await store.put(block.cid.toV1(), block.bytes, options);
        blocks++;
        bytes += block.bytes.length;
      }
      options.signal?.throwIfAborted();
      return {
        kind: "bundle-import",
        cid: encoded.cid.toV1().toString(),
        schemaCid: encoded.schema.cid.toString(),
        source: path,
        validation: encoded.validation,
        blocks,
        bytes,
      };
    } finally {
      await encoded.close();
    }
  }
  if (!stat.isFile() || !path.toLowerCase().endsWith(".car"))
    throw new HostError(
      "Import requires a regular .car file or Bundle directory.",
    );
  const car = await readCar(path, options);
  const loaded = await fromRoot(car.root, car.resolveCid, "car", options);
  options.signal?.throwIfAborted();
  const store = await getStore();
  const cid = car.root.toV1().toString();
  for (const [key, bytes] of car.blocks)
    await store.put(CID.parse(key), bytes, options);
  options.signal?.throwIfAborted();
  return {
    kind: "bundle-import",
    cid,
    schemaCid: loaded.schema.cid.toString(),
    source: path,
    validation: loaded.kind === "content-bundle" ? loaded.validation : null,
    blocks: car.blocks.size,
    bytes: car.bytes,
  };
}
export async function outputAvailable(
  output: string,
  replace: boolean,
): Promise<void> {
  const stat = await existing(output);
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new HostError(`Output is not a regular artifact file: ${output}.`);
  if (!replace)
    throw new HostError(
      `Output already exists: ${output}. Use --replace or --output to select another file.`,
    );
}
export async function writeCar(
  encoded: EncodedBundleCar,
  output: string,
  replace = false,
  options: AuthoringOptions = {},
): Promise<number> {
  let temporary: string | undefined;
  let bytes = 0;
  try {
    await outputAvailable(output, replace);
    options.signal?.throwIfAborted();
    await mkdir(dirname(output), { recursive: true });
    const candidate = join(dirname(output), `.ipab-${randomUUID()}.tmp`);
    const handle = await open(candidate, "wx", 0o600);
    temporary = candidate;
    try {
      for await (const part of streamChunks(encoded.stream, options)) {
        await handle.writeFile(part, { signal: options.signal });
        bytes += part.length;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    options.signal?.throwIfAborted();
    await outputAvailable(output, replace);
    if (replace) await rename(temporary, output);
    else {
      await link(temporary, output);
      await unlink(temporary);
    }
    temporary = undefined;
    return bytes;
  } finally {
    try {
      if (temporary) await unlink(temporary);
    } finally {
      await encoded.close();
    }
  }
}
export async function buildBundle(
  source: string,
  options: AuthoringOptions & {
    schemaOnly?: boolean;
    output?: string;
    outputDir?: string;
    replace?: boolean;
  } = {},
): Promise<BuildResult> {
  const path = resolve(source);
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()))
    throw new HostError("Build input must be a regular file or directory.");
  if (!options.schemaOnly && !stat.isDirectory())
    throw new HostError(
      "Content build requires a folder; use --schema-only for a definition file.",
    );
  const root = stat.isDirectory() ? path : dirname(path);
  const outputDirectory = resolve(root, options.outputDir ?? "dist");
  const output = options.output
    ? resolve(options.output)
    : join(outputDirectory, options.schemaOnly ? "schema.car" : "bundle.car");
  const manifestPath = join(root, ".bundle.yaml");
  const manifest =
    !options.schemaOnly || (await existing(manifestPath))
      ? parseBundleManifest(
          await localFile(manifestPath, bundleLimits.manifestBytes, options),
        )
      : undefined;
  const definitionPath = stat.isDirectory()
    ? join(root, manifest?.type ?? ".bundle-type.yaml")
    : path;
  const definition = await definitionAt(definitionPath, options);
  const previewProtectedPaths =
    stat.isDirectory() && manifest?.preview
      ? await protectedPreviewPaths(
          await filesystemTree(root),
          manifest,
          options,
        )
      : [];
  if (
    [
      definitionPath,
      join(root, ".bundle.yaml"),
      join(root, ".bundle-ignore"),
      ...(manifest
        ? [
            resolve(root, ...manifest.entry.split("/")),
            resolve(root, ...manifest.type.split("/")),
            ...previewProtectedPaths.map((item) =>
              resolve(root, ...item.split("/")),
            ),
          ]
        : []),
    ].some((input) => pathKey(output) === pathKey(input))
  )
    throw new HostError(
      "Output cannot overwrite a bundle definition, ignore file, entry, or declared preview file, even with --replace.",
    );
  await outputAvailable(output, Boolean(options.replace));
  const encoded = options.schemaOnly
    ? await encodeSchemaCar(definition, options)
    : await encodeBundleCar(
        await selectedTree(
          root,
          output,
          options.output ? undefined : outputDirectory,
          options,
        ),
        options,
      );
  const result = {
    kind: options.schemaOnly
      ? ("bundle-schema" as const)
      : ("content-bundle" as const),
    cid: encoded.cid.toString(),
    schemaCid: encoded.schema.cid.toString(),
    output,
    validation: encoded.validation,
  };
  return {
    ...result,
    bytes: await writeCar(encoded, output, Boolean(options.replace), options),
  };
}
export async function scaffoldFiles(
  directory: string,
  files: ReadonlyMap<string, string | Uint8Array | AsyncIterable<Uint8Array>>,
  options: AuthoringOptions = {},
): Promise<string> {
  const seenPaths = new CaseCollisionTracker("scaffold path");
  for (const path of files.keys()) {
    const validated = relativePath(path);
    seenPaths.add(validated, "file");
  }
  const root = resolve(directory);
  const stat = await existing(root);
  if (
    stat &&
    (!stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (await readdir(root)).length)
  )
    throw new HostError(
      `Target directory is not empty or not a regular directory: ${root}. Choose a new or empty directory.`,
    );
  const createdFiles: string[] = [],
    createdDirectories: string[] = [];
  const ensure = async (path: string) => {
    const first = await mkdir(path, { recursive: true });
    if (first) {
      let current = first;
      createdDirectories.push(current);
      for (const part of relative(first, path).split(sep).filter(Boolean)) {
        current = join(current, part);
        createdDirectories.push(current);
      }
    }
  };
  try {
    await ensure(root);
    for (const [path, contents] of files) {
      options.signal?.throwIfAborted();
      const target = resolve(root, ...path.split("/"));
      await ensure(dirname(target));
      const handle = await open(target, "wx", 0o600);
      createdFiles.push(target);
      try {
        await handle.writeFile(contents, { signal: options.signal });
      } finally {
        await handle.close();
      }
    }
    options.signal?.throwIfAborted();
    return root;
  } catch (cause) {
    const failures: unknown[] = [cause];
    for (const file of createdFiles.reverse()) {
      try {
        await unlink(file);
      } catch (error) {
        if (!nodeError(error, "ENOENT")) failures.push(error);
      }
    }
    for (const path of createdDirectories.reverse()) {
      try {
        await rmdir(path);
      } catch (error) {
        if (!nodeError(error, "ENOENT")) failures.push(error);
      }
    }
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Initialization failed and cleanup also failed.",
        { cause },
      );
    throw cause;
  }
}
