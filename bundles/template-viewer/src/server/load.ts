import { parseData } from "@ipab/bundle/data";
import { readOpenFile, type OpenBundleReader } from "@ipab/open-sdk/viewer";
import {
  assertUniqueOutputPaths,
  canonicalTemplateSchemaCid,
  parseTemplateDefinition,
  templateOutputPath,
  type TemplateBundleViewData,
  type TemplateProjectFile,
} from "../shared/model.js";

const maxFileBytes = 1024 * 1024;
const maxEmbeddedBytes = 640 * 1024;

function decodeTextIfPossible(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function loadTemplateBundle(
  bundle: OpenBundleReader,
  options: { readonly signal?: AbortSignal } = {},
): Promise<TemplateBundleViewData> {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const readOptions = { signal };

  const entryStream = await bundle.readFile(bundle.manifest.entry, readOptions);
  const entryBytes = await readOpenFile(entryStream, maxFileBytes, signal);
  signal.throwIfAborted();
  const raw = parseData(entryBytes, bundle.type.contentType);
  const definition = parseTemplateDefinition(raw);

  const sourcePaths = bundle.files
    .filter((path) => path.startsWith("project/"))
    .sort();
  if (sourcePaths.length === 0) {
    throw new Error("Template project tree must contain files.");
  }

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
    const rawBytes = await readOpenFile(
      await bundle.readFile(item.sourcePath, readOptions),
      maxFileBytes,
      signal,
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
    mode: "cid",
    sourceLabel: bundle.cid,
    cid: bundle.cid,
    title: bundle.manifest.title,
    description: bundle.manifest.description,
    entry: bundle.manifest.entry,
    schemaCid: canonicalTemplateSchemaCid,
    definition,
    files,
    totalBytes,
    truncatedCount,
  };
}
