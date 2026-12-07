import {
  createMcpAppServer,
  defineMcpApp,
  type CreateMcpAppServerOptions,
} from "@ipab/open-sdk/mcp-apps";
import { defineWebAppMethod } from "@ipab/web-app-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseMarkdownBlocks } from "./markdown-blocks.js";
import {
  noteSchema,
  updateNoteInputSchema,
  updateNoteResultSchema,
  type NoteModel,
  type UpdateNoteResult,
} from "./model.js";
import type { OpenSession } from "@ipab/open-sdk";

export const NOTE_EDITOR_VIEW_URI = "ui://ipab-open-note/editor" as const;
export const NOTE_EDITOR_ASSET_PATH = "resources/mcp/editor.html" as const;

const sessionWriteQueues = new WeakMap<object, Promise<void>>();

function serializeForSession<T>(
  session: object,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = sessionWriteQueues.get(session) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  const tail = next.then(
    () => {},
    () => {},
  );
  sessionWriteQueues.set(session, tail);
  return next;
}

export async function applyNoteUpdate(
  session: OpenSession<unknown>,
  rawInput: unknown,
  signal?: AbortSignal,
): Promise<UpdateNoteResult> {
  const input = updateNoteInputSchema.parse(rawInput);
  signal?.throwIfAborted();
  return serializeForSession(session, async () => {
    signal?.throwIfAborted();
    if (session.status !== "open") {
      throw new Error(`Open session is ${session.status}`);
    }
    if (session.readOnly) {
      throw new Error("Read-only session prohibits write actions");
    }
    const current = session.snapshot();
    const currentModel = noteSchema.parse(current.model);
    if (
      input.expectedRevision !== undefined &&
      !input.force &&
      input.expectedRevision !== current.revision
    ) {
      return {
        status: "conflict" as const,
        model: currentModel,
        revision: current.revision,
        expectedRevision: input.expectedRevision,
      };
    }
    await session.invoke(
      "update_note",
      { title: input.title, text: input.text },
      signal,
    );
    const after = session.snapshot();
    return {
      status: "updated" as const,
      model: noteSchema.parse(after.model),
      revision: after.revision,
    };
  });
}

export function metadata(session: OpenSession<unknown>) {
  const { bundle } = session;
  return {
    bundleCid: bundle.cid,
    title: bundle.manifest.title,
    description: bundle.manifest.description,
    entry: bundle.manifest.entry,
    typeCid: bundle.typeCid,
    contentType: bundle.type.contentType,
  };
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ]!,
  );
}

export function renderNote(session: OpenSession<unknown>): string {
  const model = noteSchema.parse(session.model);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(model.title)}</title></head><body><main><h1>Open Note</h1><p>Shared revision <span id="revision">${session.revision}</span></p><form id="note"><p><label>Title <input id="title" name="title" value="${escapeHtml(model.title)}"></label></p><p><label>Text <textarea id="text" name="text" rows="16" cols="70">${escapeHtml(model.text)}</textarea></label></p><button type="submit">Apply draft</button><button type="button" id="reload">Reload shared note</button></form><p><button id="checkpoint">Checkpoint</button> <button id="finish">Finish</button> <button id="cancel">Cancel</button></p><div id="confirm-bar" role="alertdialog" hidden><p id="confirm-message"></p><button type="button" id="confirm-accept">Confirm</button> <button type="button" id="confirm-dismiss">Keep editing</button></div><p id="status" role="status">Connecting to shared session…</p><h2>Input Bundle</h2><pre>${escapeHtml(JSON.stringify(metadata(session), null, 2))}</pre><p>Apply shares your draft with MCP. Checkpoint saves and continues; finish saves and closes. Closing this tab leaves MCP alive.</p></main><script src="note.js" defer></script></body></html>`;
}

function renderMcpEditorFallbackHtml(session: OpenSession<unknown>): string {
  const model = noteSchema.parse(session.model);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(model.title || "Open Note")}</title></head><body><div id="open-note-root"><h1>${escapeHtml(model.title || "Open Note")}</h1><p>Revision ${String(session.revision)}</p><pre>${escapeHtml(model.text)}</pre></div></body></html>`;
}

function formatShowNoteText(
  model: NoteModel,
  revision: number,
  bundleCid: string,
): string {
  const blocks = parseMarkdownBlocks(model);
  const blockSummary = blocks
    .map(
      (block) =>
        `- [${block.id}] (${block.kind}) ${block.label}: ${block.excerpt}`,
    )
    .join("\n");
  return [
    `# ${model.title || "(Untitled)"}`,
    `Bundle: ${bundleCid}`,
    `Revision: ${String(revision)}`,
    "",
    "Blocks:",
    blockSummary,
    "",
    "Content:",
    model.text,
  ].join("\n");
}

const empty = z.object({}).strict();
const snapshotSchema = z
  .object({ model: noteSchema, revision: z.number().int().nonnegative() })
  .strict();
const jsonResult = (value: unknown) => JSON.stringify(value);

export function noteWeb(session: OpenSession<unknown>) {
  return {
    frontendRoot: "resources/web",
    openBrowser: false,
    handlers: {
      read_entry: defineWebAppMethod({
        request: z.null(),
        response: snapshotSchema,
        async handle(_input, { signal }) {
          await session.invoke("read_entry", {}, signal);
          return {
            model: noteSchema.parse(session.model),
            revision: session.revision,
          };
        },
      }),
      update_note: defineWebAppMethod({
        request: noteSchema,
        response: noteSchema,
        async handle(input, { signal }) {
          const result = await applyNoteUpdate(session, input, signal);
          return noteSchema.parse(result.model);
        },
      }),
      checkpoint: defineWebAppMethod({
        request: z.null(),
        response: z.string(),
        handle: async (_input, { signal }) =>
          jsonResult(await session.checkpoint({ signal })),
      }),
      finish: defineWebAppMethod({
        request: z.null(),
        response: z.string(),
        handle: async (_input, { signal }) =>
          jsonResult(await session.finish({ signal })),
      }),
      cancel: defineWebAppMethod({
        request: z.null(),
        response: z.string(),
        handle: async () => jsonResult(await session.cancel()),
      }),
    },
    renderFrontend: () => Promise.resolve(renderNote(session)),
  };
}

export const noteMcpApp = defineMcpApp<unknown>({
  serverInfo: { name: "ipab-open-note", version: "0.0.0" },
  views: [
    {
      name: "editor",
      resourceUri: NOTE_EDITOR_VIEW_URI,
      description: "Interactive Open Note editor and Markdown block preview",
      prefersBorder: true,
      async renderHtml(session, { readAppAsset, signal }) {
        if (readAppAsset) {
          const bytes = await readAppAsset(
            NOTE_EDITOR_ASSET_PATH,
            signal ? { signal } : {},
          );
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
        return renderMcpEditorFallbackHtml(session);
      },
    },
  ],
  tools: [
    {
      name: "show_note",
      description:
        "Show the shared note in the interactive Open Note view and return a plain-text summary with Markdown blocks.",
      inputSchema: empty,
      visibility: ["model", "app"],
      viewUri: NOTE_EDITOR_VIEW_URI,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler(_input, { session, signal }) {
        await session.invoke("read_entry", {}, signal);
        const snapshot = session.snapshot();
        const model = noteSchema.parse(snapshot.model);
        const blocks = parseMarkdownBlocks(model);
        return {
          content: [
            {
              type: "text",
              text: formatShowNoteText(
                model,
                snapshot.revision,
                session.bundle.cid,
              ),
            },
          ],
          structuredContent: {
            model,
            revision: snapshot.revision,
            readOnly: session.readOnly,
            status: session.status,
            bundle: {
              cid: session.bundle.cid,
              typeCid: session.bundle.typeCid,
              title: session.bundle.manifest.title,
              description: session.bundle.manifest.description,
              entry: session.bundle.manifest.entry,
            },
            blocks,
          },
        };
      },
    },
    {
      name: "read_entry",
      description:
        "Read the current shared note. No other CID or path is accessible.",
      inputSchema: empty,
      outputSchema: noteSchema,
      visibility: ["model", "app"],
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler(_input, { session, signal }) {
        const note = noteSchema.parse(
          await session.invoke("read_entry", {}, signal),
        );
        return {
          content: [{ type: "text", text: JSON.stringify(note) }],
          structuredContent: note,
        };
      },
    },
    {
      name: "update_note",
      description:
        "Replace the shared validated note model with optional optimistic concurrency (expectedRevision / force). Does not persist until checkpoint or finish.",
      inputSchema: updateNoteInputSchema,
      outputSchema: updateNoteResultSchema,
      visibility: ["model", "app"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler(input, { session, signal }) {
        const result = await applyNoteUpdate(session, input, signal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      },
    },
  ],
  lifecycleTools: {
    stateToolName: "session_state",
    exposeWriteLifecycle: true,
  },
  resources(server, session) {
    const base = `ipab://bundle/${session.bundle.cid}`;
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
            text: JSON.stringify(metadata(session)),
          },
        ],
      }),
    );
    server.registerResource(
      "entry",
      `${base}/entry`,
      {
        mimeType: "application/json",
        description: "Current shared Note model (not original encoded entry)",
      },
      async () => ({
        contents: [
          {
            uri: `${base}/entry`,
            mimeType: "application/json",
            text: jsonResult(await session.invoke("read_entry", {})),
          },
        ],
      }),
    );
  },
});

export function noteMcp(
  session: OpenSession<unknown>,
  options?: CreateMcpAppServerOptions,
): McpServer {
  return createMcpAppServer(noteMcpApp, session, options);
}
