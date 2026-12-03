import { lstat, readFile as readFsFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
  parseData,
  safePath,
  validateSchemaValue,
} from "@ipab/bundle/data";
import { slideTemplateType } from "@ipab/slides-spec";
import {
  defineWebAppMethod,
  runWebApp,
  type RunWebAppOptions,
} from "@ipab/web-app";
import {
  IDENTIFIER_PREFIX,
  STATE_MARKER,
  VIEWER_MARKER,
} from "../shared/model.js";
import { TemplateViewer } from "../shared/viewer.js";
import {
  prepareTemplateRuntime,
  type PreparedTemplateRuntime,
} from "./prepare.js";

const DEFAULT_FRONTEND_ROOT = "resources/web";
const MAX_STATE_BYTES = 1024 * 1024;

export interface RunSlideTemplateViewerOptions extends Omit<
  RunWebAppOptions,
  "renderFrontend" | "handlers" | "frontendRoot"
> {
  readonly contentCid?: string;
  readonly folder?: string;
  readonly source?: string;
  readonly frontendRoot?: string;
}

type RenderPreviewWireResult =
  { ok: true; html: string } | { ok: false; errors: string[] };

const renderPreviewRequestParser = {
  parse(value: unknown): { payloadText: string } {
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      typeof (value as Record<string, unknown>).payloadText !== "string"
    ) {
      throw new Error("Expected renderPreview request with payloadText string");
    }
    return { payloadText: (value as { payloadText: string }).payloadText };
  },
};

const renderPreviewResponseParser = {
  parse(value: unknown): RenderPreviewWireResult {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("Expected renderPreview response object");
    }
    const record = value as Record<string, unknown>;
    if (record.ok === true && typeof record.html === "string") {
      return { ok: true, html: record.html };
    }
    if (
      record.ok === false &&
      Array.isArray(record.errors) &&
      record.errors.every((item): item is string => typeof item === "string")
    ) {
      return { ok: false, errors: [...record.errors] };
    }
    throw new Error("Invalid renderPreview response");
  },
};

async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(part) {
        signal.throwIfAborted();
        length += part.byteLength;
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

async function resolveViewerSource(
  source: string,
): Promise<{ folder: string } | { contentCid: string }> {
  if (!source || source.length > 4096) {
    throw new Error("Viewer source must contain 1..4096 characters");
  }
  try {
    const resolved = resolve(source);
    const info = await lstat(resolved);
    if (info.isDirectory() || info.isSymbolicLink()) {
      return { folder: resolved };
    }
    throw new Error("Viewer source exists but is not a directory");
  } catch (error: unknown) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { contentCid: source };
    }
    throw error;
  }
}

async function createFolderReader(
  directory: string,
  signal: AbortSignal,
): Promise<(path: string) => Promise<ReadableStream<Uint8Array>>> {
  const root = resolve(directory);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(
      "Viewer folder must be a real directory, not a symbolic link",
    );
  }
  const identity = await realpath(root);

  return async (path: string) => {
    signal.throwIfAborted();
    safePath(path);
    let current = root;
    for (const part of path.split("/")) {
      current = resolve(current, part);
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`Viewer folder rejects symbolic links: ${path}`);
      }
    }
    const actual = await realpath(current);
    const within = relative(identity, actual);
    if (
      !within ||
      isAbsolute(within) ||
      within === ".." ||
      within.startsWith(`..${sep}`)
    ) {
      throw new Error(`Viewer resource escaped its folder: ${path}`);
    }
    const stat = await lstat(current);
    if (!stat.isFile()) {
      throw new Error(`Viewer resource must be a regular file: ${path}`);
    }
    const buffer = await readFsFile(current, { signal });
    const bytes = new Uint8Array(
      buffer.buffer,
      buffer.byteOffset,
      buffer.byteLength,
    );
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  };
}

function escapeInlineJson(source: string): string {
  return source
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

export async function loadSlideTemplateBundle(
  options: Pick<
    RunSlideTemplateViewerOptions,
    "context" | "contentCid" | "folder"
  >,
  signal: AbortSignal,
): Promise<PreparedTemplateRuntime> {
  if (Boolean(options.contentCid) === Boolean(options.folder)) {
    throw new Error("Provide exactly one Content Bundle CID or local folder");
  }
  const expectedSchema = await encodeSchema(slideTemplateType);
  const readFile = options.folder
    ? await createFolderReader(options.folder, signal)
    : (path: string) =>
        options.context.readFile(options.contentCid!, path, { signal });

  const bundleManifest = parseBundleManifest(
    await readStreamBytes(await readFile(".bundle.yaml"), signal),
  );
  const bundleType = parseBundleType(
    await readStreamBytes(await readFile(bundleManifest.type), signal),
  );
  if (
    (await encodeSchema(bundleType)).cid.toString() !==
    expectedSchema.cid.toString()
  ) {
    throw new Error("Content Bundle type does not match slide-template");
  }
  const data = parseData(
    await readStreamBytes(await readFile(bundleManifest.entry), signal),
    bundleType.contentType,
  );
  let work = 0;
  validateSchemaValue(expectedSchema, data, {
    depth: 64,
    charge() {
      if (++work > 100_000) {
        throw new Error("Viewer validation budget exceeded");
      }
    },
  });

  const prepared = await prepareTemplateRuntime(data, { signal, readFile });
  signal.throwIfAborted();
  const serializedState = JSON.stringify(prepared.viewData);
  if (new TextEncoder().encode(serializedState).byteLength > MAX_STATE_BYTES) {
    throw new Error("Viewer state exceeds 1 MiB");
  }
  return prepared;
}

export async function runSlideTemplateViewer(
  options: RunSlideTemplateViewerOptions,
): Promise<void> {
  if (options.source !== undefined) {
    if (options.contentCid !== undefined || options.folder !== undefined) {
      throw new Error(
        "Viewer source cannot be combined with folder or contentCid",
      );
    }
    const { source, ...rest } = options;
    return runSlideTemplateViewer({
      ...rest,
      ...(await resolveViewerSource(source)),
    });
  }

  const lifetime = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, lifetime.signal])
    : lifetime.signal;
  const frontendRoot = options.frontendRoot ?? DEFAULT_FRONTEND_ROOT;

  const prepared = await loadSlideTemplateBundle(options, signal);
  const serializedState = JSON.stringify(prepared.viewData);

  const handlers = {
    renderPreview: defineWebAppMethod({
      request: renderPreviewRequestParser,
      response: renderPreviewResponseParser,
      handle({ payloadText }) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(payloadText);
        } catch (error: unknown) {
          const message =
            error instanceof Error ? error.message : String(error);
          return { ok: false, errors: [`Invalid JSON: ${message}`] };
        }
        const result = prepared.renderPayload(parsed);
        return result.ok
          ? { ok: true, html: result.html }
          : { ok: false, errors: [...result.errors] };
      },
    }),
  };

  try {
    await runWebApp({
      ...options,
      frontendRoot,
      handlers,
      async renderFrontend({ signal: requestSignal }) {
        const indexBytes = await readStreamBytes(
          await options.context.readFile(
            options.context.appCid,
            `${frontendRoot}/index.html`,
            { signal: requestSignal },
          ),
          requestSignal,
        );
        const page = new TextDecoder("utf-8", { fatal: true }).decode(
          indexBytes,
        );
        if (
          page.split(VIEWER_MARKER).length !== 2 ||
          page.split(STATE_MARKER).length !== 2
        ) {
          throw new Error(
            "Frontend requires exactly one viewer and state marker",
          );
        }
        const viewerHtml = renderToString(
          createElement(TemplateViewer, prepared.viewData),
          { identifierPrefix: IDENTIFIER_PREFIX },
        );
        requestSignal.throwIfAborted();
        return page
          .replace(
            STATE_MARKER,
            () =>
              `<script id="ipab-viewer-state" type="application/json">${escapeInlineJson(serializedState)}</script>`,
          )
          .replace(VIEWER_MARKER, () => viewerHtml);
      },
    });
  } finally {
    lifetime.abort();
  }
}
