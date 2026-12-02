import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import ignore from "ignore";
import { CID } from "multiformats/cid";
import { parseBundleManifest } from "@ipab/bundle/data";
import type { BundleInspection } from "../../../../apps/cli/src/context-types.js";
import {
  assertUniqueOutputPaths,
  canonicalTemplateSchemaCid,
  parseTemplateDefinition,
  templateOutputPath,
  type TemplateBundleViewData,
  type TemplateProjectFile,
} from "../shared/model.js";

export type ResolvedTemplateSource =
  { folder: string } | { contentCid: string };

export interface TemplateViewerContext {
  appCid: string;
  readFile(
    cid: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
  inspectBundle?(
    reference: string,
    options?: { signal?: AbortSignal; swarm?: string },
  ): Promise<BundleInspection>;
}

const maxFileBytes = 1024 * 1024;
const maxEmbeddedBytes = 640 * 1024;
const maxProjectPaths = 256;
const maxProjectDepth = 32;

async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  limit = maxFileBytes,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        signal.throwIfAborted();
        total += chunk.byteLength;
        if (total > limit)
          throw new Error(`Template file exceeds ${limit} byte limit.`);
        chunks.push(chunk);
      },
    }),
    { signal },
  );
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function resolveTemplateSource(
  argv: readonly string[],
): Promise<ResolvedTemplateSource> {
  const args = argv.filter((value) => value !== "--no-open");
  if (args.length === 2 && args[0] === "--folder") {
    const folder = args[1]!;
    if (!folder || folder.length > 4096)
      throw new Error("Viewer folder must contain 1..4096 characters.");
    return { folder: resolve(folder) };
  }
  if (args.length !== 1 || args[0] === "--folder") {
    throw new Error("Expected one folder or CID, or --folder PATH");
  }
  const source = args[0]!;
  if (!source || source.length > 4096)
    throw new Error("Viewer source must contain 1..4096 characters.");
  let directory = false;
  try {
    const info = await lstat(resolve(source));
    directory = info.isDirectory() || info.isSymbolicLink();
    if (!directory)
      throw new Error("Viewer source exists but is not a directory");
  } catch (error) {
    if (
      !error ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
  }
  if (directory) return { folder: resolve(source) };
  try {
    return { contentCid: CID.parse(source).toV1().toString() };
  } catch (cause) {
    throw new Error(
      `Unknown viewer folder or exact CID: ${source}. Local content aliases are unsupported.`,
      { cause },
    );
  }
}

async function listFolderProjectFiles(
  folder: string,
  readFile: (path: string) => Promise<ReadableStream<Uint8Array>>,
  signal: AbortSignal,
): Promise<string[]> {
  const root = resolve(folder);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new Error("Template folder must be a real directory.");
  const rootReal = await realpath(root);

  const filter = ignore();
  try {
    const ignoreBytes = await readStreamBytes(
      await readFile(".bundle-ignore"),
      signal,
      64 * 1024,
    );
    const rules = new TextDecoder("utf-8", { fatal: true }).decode(ignoreBytes);
    filter.add(rules);
  } catch (error) {
    if (
      !error ||
      typeof error !== "object" ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      // .bundle-ignore is optional; ignore missing-file errors from folderSnapshot too
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("ENOENT")) throw error;
    }
  }

  const projectRoot = resolve(root, "project");
  const projectStat = await lstat(projectRoot);
  if (!projectStat.isDirectory() || projectStat.isSymbolicLink())
    throw new Error("Template folder requires a regular project/ directory.");

  const files: string[] = [];
  let visited = 0;

  async function walk(
    absDir: string,
    relDir: string,
    depth: number,
  ): Promise<void> {
    signal.throwIfAborted();
    if (depth > maxProjectDepth)
      throw new Error("Template project tree exceeds depth 32.");
    const entries = (await readdir(absDir)).sort();
    for (const entryName of entries) {
      signal.throwIfAborted();
      if (++visited > maxProjectPaths)
        throw new Error("Template exceeds 256 project paths.");
      const relPath = `${relDir}/${entryName}`;
      const absPath = resolve(absDir, entryName);
      const info = await lstat(absPath);
      if (info.isSymbolicLink())
        throw new Error(`Template folder rejects symbolic links: ${relPath}`);
      const actual = await realpath(absPath);
      const within = relative(rootReal, actual);
      if (
        !within ||
        isAbsolute(within) ||
        within === ".." ||
        within.startsWith(`..${sep}`)
      )
        throw new Error(`Template path escaped its folder: ${relPath}`);
      if (info.isDirectory()) {
        if (filter.ignores(`${relPath}/`)) continue;
        await walk(absPath, relPath, depth + 1);
      } else if (info.isFile()) {
        if (filter.ignores(relPath)) continue;
        files.push(relPath);
      }
    }
  }

  await walk(projectRoot, "project", 0);
  return files.sort();
}

function decodeTextIfPossible(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function createTemplatePreparer(
  source: ResolvedTemplateSource,
  context: TemplateViewerContext,
) {
  return async (
    data: unknown,
    helpers: {
      signal: AbortSignal;
      readFile: (path: string) => Promise<ReadableStream<Uint8Array>>;
    },
  ): Promise<TemplateBundleViewData> => {
    const { signal, readFile } = helpers;
    const definition = parseTemplateDefinition(data);
    const manifest = parseBundleManifest(
      await readStreamBytes(await readFile(".bundle.yaml"), signal, 64 * 1024),
    );

    let sourcePaths: string[];
    let cid: string | null = null;
    if ("contentCid" in source) {
      if (typeof context.inspectBundle !== "function")
        throw new Error(
          "Template viewer requires a CLI with App context.inspectBundle support.",
        );
      const inspection = await context.inspectBundle(source.contentCid, {
        signal,
      });
      cid = inspection.cid;
      sourcePaths = inspection.files
        .filter((path) => path.startsWith("project/"))
        .sort();
    } else {
      sourcePaths = await listFolderProjectFiles(
        source.folder,
        readFile,
        signal,
      );
    }

    if (sourcePaths.length === 0)
      throw new Error("Template project tree must contain files.");

    const mapped = sourcePaths.map((sourcePath) => ({
      sourcePath,
      ...templateOutputPath(sourcePath),
    }));
    assertUniqueOutputPaths(mapped.map((item) => item.outputPath));

    const files: TemplateProjectFile[] = [];
    let embeddedBytes = 0;
    let totalBytes = 0;
    let truncatedCount = 0;

    for (const item of mapped) {
      signal.throwIfAborted();
      const rawBytes = await readStreamBytes(
        await readFile(item.sourcePath),
        signal,
        maxFileBytes,
      );
      totalBytes += rawBytes.byteLength;
      if (item.isLiquid) {
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
        } catch (cause) {
          throw new Error(
            `Liquid template file must be valid UTF-8: ${item.sourcePath}`,
            { cause },
          );
        }
        const encodedBytes = Buffer.byteLength(text, "utf8");
        const truncated = embeddedBytes + encodedBytes > maxEmbeddedBytes;
        if (truncated) {
          truncatedCount++;
        } else {
          embeddedBytes += encodedBytes;
        }
        files.push({
          sourcePath: item.sourcePath,
          outputPath: item.outputPath,
          isLiquid: true,
          encoding: "utf8",
          content: truncated ? "" : text,
          sizeBytes: rawBytes.byteLength,
          truncated,
        });
      } else {
        const text = decodeTextIfPossible(rawBytes);
        if (text !== null) {
          const encodedBytes = Buffer.byteLength(text, "utf8");
          const truncated = embeddedBytes + encodedBytes > maxEmbeddedBytes;
          if (truncated) {
            truncatedCount++;
          } else {
            embeddedBytes += encodedBytes;
          }
          files.push({
            sourcePath: item.sourcePath,
            outputPath: item.outputPath,
            isLiquid: false,
            encoding: "utf8",
            content: truncated ? "" : text,
            sizeBytes: rawBytes.byteLength,
            truncated,
          });
        } else {
          const base64 = Buffer.from(rawBytes).toString("base64");
          const truncated = embeddedBytes + base64.length > maxEmbeddedBytes;
          if (truncated) {
            truncatedCount++;
          } else {
            embeddedBytes += base64.length;
          }
          files.push({
            sourcePath: item.sourcePath,
            outputPath: item.outputPath,
            isLiquid: false,
            encoding: "base64",
            content: truncated ? "" : base64,
            sizeBytes: rawBytes.byteLength,
            truncated,
          });
        }
      }
    }

    return {
      mode: "contentCid" in source ? "cid" : "folder",
      sourceLabel: "contentCid" in source ? source.contentCid : source.folder,
      cid,
      title: manifest.title,
      description: manifest.description,
      entry: manifest.entry,
      schemaCid: canonicalTemplateSchemaCid,
      definition,
      files,
      totalBytes,
      truncatedCount,
    };
  };
}
