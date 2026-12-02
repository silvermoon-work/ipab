import { Liquid } from "liquidjs";
import type { TemplateProjectFile } from "./model.js";

const allowedTags = new Set([
  "assign",
  "capture",
  "if",
  "unless",
  "case",
  "for",
  "break",
  "continue",
  "cycle",
  "increment",
  "decrement",
  "comment",
  "#",
  "raw",
  "liquid",
  "echo",
]);

const allowedFilters = new Set([
  "default",
  "append",
  "prepend",
  "capitalize",
  "downcase",
  "upcase",
  "strip",
  "lstrip",
  "rstrip",
  "replace",
  "replace_first",
  "remove",
  "remove_first",
  "split",
  "join",
  "size",
  "first",
  "last",
  "reverse",
  "sort",
  "uniq",
  "concat",
  "slice",
  "plus",
  "minus",
  "times",
  "divided_by",
  "modulo",
  "round",
  "ceil",
  "floor",
  "abs",
  "at_least",
  "at_most",
  "json",
]);

function createTemplateEngine(): Liquid {
  const engine = new Liquid({
    strictVariables: true,
    strictFilters: true,
    ownPropertyOnly: true,
    templates: {},
    parseLimit: 1024 * 1024,
    renderLimit: 1000,
    memoryLimit: 1024 * 1024,
  });
  for (const name of Object.keys(engine.tags)) {
    if (!allowedTags.has(name)) delete engine.tags[name];
  }
  for (const name of Object.keys(engine.filters)) {
    if (!allowedFilters.has(name)) engine.unregisterFilter(name);
  }
  return engine;
}

export interface RenderedTemplateFile {
  file: TemplateProjectFile;
  renderedText: string | null;
  error: string | null;
}

export function renderTemplateFile(
  file: TemplateProjectFile,
  values: Record<string, unknown>,
  engine = createTemplateEngine(),
): RenderedTemplateFile {
  if (!file.isLiquid) {
    return {
      file,
      renderedText: file.encoding === "utf8" ? file.content : null,
      error: null,
    };
  }
  if (file.truncated) {
    return {
      file,
      renderedText: null,
      error: "File content was truncated to fit the viewer state budget.",
    };
  }
  try {
    const rendered = String(engine.parseAndRenderSync(file.content, values));
    if (utf8Bytes(rendered).byteLength > 1024 * 1024) {
      return {
        file,
        renderedText: null,
        error: "Rendered file exceeds the 1 MiB preview limit.",
      };
    }
    return { file, renderedText: rendered, error: null };
  } catch (cause) {
    return {
      file,
      renderedText: null,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export function renderTemplateFiles(
  files: readonly TemplateProjectFile[],
  values: Record<string, unknown>,
): RenderedTemplateFile[] {
  const engine = createTemplateEngine();
  return files.map((file) => renderTemplateFile(file, values, engine));
}

export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function renderedFileBytes(
  entry: RenderedTemplateFile,
): Uint8Array | null {
  if (entry.error || entry.file.truncated) return null;
  if (entry.file.encoding === "base64") {
    return decodeBase64(entry.file.content);
  }
  return utf8Bytes(entry.renderedText ?? entry.file.content);
}
