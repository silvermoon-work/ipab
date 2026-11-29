import { randomUUID } from "node:crypto";
import { defineWebAppMethod } from "@ipab/web-app";
import type { BundleInspection } from "../../../../apps/cli/src/context-types.js";
import {
  bundlePath,
  markdownFile,
  parseTarget,
  record,
  string,
  type ReaderPage,
  type ReaderTarget,
} from "../shared/model.js";

export interface ReaderContext {
  inspectBundle(
    reference: string,
    options?: { signal?: AbortSignal; swarm?: string },
  ): Promise<BundleInspection>;
  readFile(
    cid: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
}
export async function readText(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  maximum = 512 * 1024,
): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(bytes) {
        size += bytes.byteLength;
        if (size > maximum) throw new Error("Markdown exceeds 512 KiB");
        text += decoder.decode(bytes, { stream: true });
      },
    }),
    { signal },
  );
  return text + decoder.decode();
}
export async function loadPage(
  context: ReaderContext,
  target: ReaderTarget,
  signal: AbortSignal,
): Promise<ReaderPage> {
  const bundle = await context.inspectBundle(target.reference, {
    signal,
    ...(target.swarm ? { swarm: target.swarm } : {}),
  });
  signal.throwIfAborted();
  const path = target.path
    ? bundlePath(target.path)
    : bundle.contentType.toLowerCase() === "text/markdown" ||
        markdownFile(bundle.entry)
      ? bundle.entry
      : "";
  if (path && !bundle.files.includes(path))
    throw new Error(`Bundle file does not exist: ${path}`);
  if (
    path &&
    !markdownFile(path) &&
    !(
      path === bundle.entry &&
      bundle.contentType.toLowerCase() === "text/markdown"
    )
  )
    throw new Error("This reader only displays Markdown files");
  return {
    ...bundle,
    reference: target.reference,
    swarm: bundle.swarm ?? "",
    path,
    text: path
      ? await readText(
          await context.readFile(bundle.cid, path, { signal }),
          signal,
        )
      : "",
  };
}
export function serializePage(page: ReaderPage): string {
  const serialized = JSON.stringify(page);
  if (Buffer.byteLength(serialized) > 1024 * 1024)
    throw new Error("Reader page exceeds 1 MiB");
  return serialized;
}
export function readerMethods(
  context: ReaderContext,
  diagnostic: (message: string) => void,
) {
  const pages = new Map<string, { text: string; expires: number }>();
  let pending = 0;
  const tokenParser = { parse: (value: unknown) => string(value, 64) };
  return {
    load: defineWebAppMethod({
      request: { parse: parseTarget },
      response: {
        parse(value) {
          const data = record(value);
          if (data.ok === false)
            return { ok: false, error: string(data.error, 1024) };
          if (data.ok !== true || !Number.isSafeInteger(data.length))
            throw new Error("Invalid Reader load response");
          return {
            ok: true,
            token: string(data.token, 64),
            length: Number(data.length),
          };
        },
      },
      async handle(target, { signal }) {
        for (const [token, page] of pages)
          if (page.expires <= Date.now()) pages.delete(token);
        if (pending + pages.size >= 32)
          throw new Error("Reader request capacity exceeded");
        pending++;
        try {
          const text = serializePage(await loadPage(context, target, signal));
          signal.throwIfAborted();
          const token = randomUUID();
          pages.set(token, { text, expires: Date.now() + 60_000 });
          return { ok: true, token, length: text.length };
        } catch (cause) {
          if (signal.aborted) throw cause;
          const error =
            cause instanceof Error ? cause.message : "Cannot read Bundle";
          diagnostic(`Reader navigation failed: ${error}`);
          return { ok: false, error: error.slice(0, 1024) };
        } finally {
          pending--;
        }
      },
    }),
    chunk: defineWebAppMethod({
      request: {
        parse(value) {
          const data = record(value);
          if (!Number.isSafeInteger(data.offset) || Number(data.offset) < 0)
            throw new Error("Invalid chunk offset");
          return { token: string(data.token, 64), offset: Number(data.offset) };
        },
      },
      response: { parse: (value) => string(value, 8000) },
      handle({ token, offset }) {
        const page = pages.get(token);
        if (!page || page.expires <= Date.now() || offset >= page.text.length)
          throw new Error("Reader page expired or chunk offset is invalid");
        return page.text.slice(offset, offset + 8000);
      },
    }),
    release: defineWebAppMethod({
      request: tokenParser,
      response: {
        parse(value) {
          if (value !== null) throw new Error("Invalid release response");
          return null;
        },
      },
      handle(token) {
        pages.delete(token);
        return null;
      },
    }),
  };
}
