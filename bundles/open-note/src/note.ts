import {
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
} from "@ipab/bundle/data";
import type { WebAppContext } from "@ipab/web-app";
import { parseOpenDescriptor } from "@ipab/bundle/open";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import definition from "../schemas/note.json" with { type: "json" };

const noteSchema = z.object({ title: z.string(), text: z.string() }).strict();
export interface Note {
  bundleCid: string;
  title: string;
  description: string;
  entry: string;
  schemaKey: string;
  contentType: string;
  entryText: string;
  note: z.infer<typeof noteSchema>;
}

async function read(
  context: WebAppContext,
  cid: string,
  path: string,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const stream = await context.readFile(cid, path, signal ? { signal } : {});
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) throw new Error(`Bundle file exceeds ${limit} bytes`);
      chunks.push(next.value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export async function loadNote(
  context: WebAppContext,
  bundleCid: string,
  signal?: AbortSignal,
): Promise<Note> {
  parseOpenDescriptor({
    version: 1,
    appCid: context.appCid,
    bundleCid,
    interfaces: { web: { url: "http://127.0.0.1/" } },
  });
  const manifest = parseBundleManifest(
    await read(context, bundleCid, ".bundle.yaml", 64 * 1024, signal),
  );
  const type = parseBundleType(
    await read(context, bundleCid, manifest.type, 64 * 1024, signal),
  );
  const schemaKey = (await encodeSchema(type)).cid.toString();
  if (schemaKey !== (await encodeSchema(definition)).cid.toString())
    throw new Error("Open Note requires its exact supported Bundle type");
  const entryText = new TextDecoder("utf-8", { fatal: true }).decode(
    await read(context, bundleCid, manifest.entry, 1024 * 1024, signal),
  );
  const note = noteSchema.parse(JSON.parse(entryText) as unknown);
  return {
    bundleCid,
    ...manifest,
    schemaKey,
    contentType: type.contentType,
    entryText,
    note,
  };
}

export function metadata(note: Note) {
  return {
    bundleCid: note.bundleCid,
    title: note.title,
    description: note.description,
    entry: note.entry,
    schemaKey: note.schemaKey,
    contentType: note.contentType,
  };
}

function escape(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ]!,
  );
}

export function renderNote(note: Note): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(note.note.title)}</title></head><body><main><h1>${escape(note.note.title)}</h1><p style="white-space:pre-wrap">${escape(note.note.text)}</p><h2>Bundle</h2><pre>${escape(JSON.stringify(metadata(note), null, 2))}</pre><p>This immutable note is also exposed through MCP. Close the owning IPAB process to stop both interfaces.</p></main></body></html>`;
}

export function noteMcp(note: Note): McpServer {
  const server = new McpServer({ name: "ipab-open-note", version: "0.0.0" });
  const base = `ipab://bundle/${note.bundleCid}`;
  server.registerResource(
    "metadata",
    `${base}/metadata`,
    {
      mimeType: "application/json",
      description: "Metadata of the exact input Bundle",
    },
    () => ({
      contents: [
        {
          uri: `${base}/metadata`,
          mimeType: "application/json",
          text: JSON.stringify(metadata(note)),
        },
      ],
    }),
  );
  server.registerResource(
    "entry",
    `${base}/entry`,
    {
      mimeType: note.contentType,
      description: "Original bounded Bundle entry bytes as UTF-8",
    },
    () => ({
      contents: [
        {
          uri: `${base}/entry`,
          mimeType: note.contentType,
          text: note.entryText,
        },
      ],
    }),
  );
  server.registerTool(
    "read_entry",
    {
      description:
        "Read the exact input Bundle's note. No other CID or file is accessible.",
      inputSchema: z.object({}).strict(),
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () => ({
      content: [{ type: "text", text: note.entryText }],
      structuredContent: note.note,
    }),
  );
  return server;
}
