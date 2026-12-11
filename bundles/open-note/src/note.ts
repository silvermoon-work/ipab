import {
  createMcpAppServer,
  defineMcpApp,
  type CreateMcpAppServerOptions,
  type McpAppDefinition,
  type McpAppToolBinding,
} from "@ipab/open-sdk/mcp-apps";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseMarkdownBlocks } from "./markdown-blocks.js";
import {
  noteSchema,
  saveNoteTargetInputSchema,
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
const jsonResult = (value: unknown) => JSON.stringify(value);

const saveTargetTool: McpAppToolBinding<unknown> = {
  name: "save",
  description:
    "Save the current shared note back to the opened Swarm target URI with optimistic CAS concurrency (optional expectCid). Keeps the session open.",
  inputSchema: saveNoteTargetInputSchema,
  visibility: ["model", "app"],
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async handler(input, { session, signal }) {
    const parsed = saveNoteTargetInputSchema.parse(input);
    try {
      const result = await session.saveTarget({
        ...(parsed.expectCid !== undefined
          ? { expectCid: parsed.expectCid }
          : {}),
        ...(signal ? { signal } : {}),
      });
      if (result.status === "saved") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `Saved ${result.uri} at revision ${String(result.revision)}: ${result.bundleCid} (previous: ${result.previousCid})`,
            },
          ],
          structuredContent: {
            status: result.status,
            uri: result.uri,
            bundleCid: result.bundleCid,
            previousCid: result.previousCid,
            revision: result.revision,
          },
        };
      }
      if (result.status === "unchanged") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `No changes to save for ${result.uri} at revision ${String(result.revision)} (${result.bundleCid})`,
            },
          ],
          structuredContent: {
            status: result.status,
            uri: result.uri,
            bundleCid: result.bundleCid,
            revision: result.revision,
          },
        };
      }
      return {
        isError: false,
        content: [
          {
            type: "text",
            text: `Save conflict on ${result.uri} at revision ${String(result.revision)}: expected ${result.baseCid}, remote is ${result.remoteCid ?? "missing"}, local candidate is ${result.localCid}`,
          },
        ],
        structuredContent: {
          status: result.status,
          uri: result.uri,
          baseCid: result.baseCid,
          localCid: result.localCid,
          remoteCid: result.remoteCid,
          revision: result.revision,
        },
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text:
              error instanceof Error
                ? error.message
                : "Failed to save note to target URI",
          },
        ],
      };
    }
  },
};

export function noteMcpApp(
  session?: OpenSession<unknown>,
): McpAppDefinition<unknown> {
  const canSaveTarget =
    session !== undefined &&
    !session.readOnly &&
    session.target?.writable === true;
  const tools: McpAppToolBinding<unknown>[] = [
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
      async handler(_input, { session: activeSession, signal }) {
        await activeSession.invoke("read_entry", {}, signal);
        const snapshot = activeSession.snapshot();
        const model = noteSchema.parse(snapshot.model);
        const blocks = parseMarkdownBlocks(model);
        return {
          content: [
            {
              type: "text",
              text: formatShowNoteText(
                model,
                snapshot.revision,
                activeSession.bundle.cid,
              ),
            },
          ],
          structuredContent: {
            model,
            revision: snapshot.revision,
            readOnly: activeSession.readOnly,
            status: activeSession.status,
            target: activeSession.target,
            bundle: {
              cid: activeSession.bundle.cid,
              typeCid: activeSession.bundle.typeCid,
              title: activeSession.bundle.manifest.title,
              description: activeSession.bundle.manifest.description,
              entry: activeSession.bundle.manifest.entry,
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
      async handler(_input, { session: activeSession, signal }) {
        const note = noteSchema.parse(
          await activeSession.invoke("read_entry", {}, signal),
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
        "Replace the shared validated note model with optional optimistic concurrency (expectedRevision / force). Does not persist until save, checkpoint, or finish.",
      inputSchema: updateNoteInputSchema,
      outputSchema: updateNoteResultSchema,
      visibility: ["model", "app"],
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      async handler(input, { session: activeSession, signal }) {
        const result = await applyNoteUpdate(activeSession, input, signal);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      },
    },
  ];

  if (canSaveTarget) {
    tools.push(saveTargetTool);
  }

  return defineMcpApp<unknown>({
    serverInfo: { name: "ipab-open-note", version: "0.0.0" },
    views: [
      {
        name: "editor",
        resourceUri: NOTE_EDITOR_VIEW_URI,
        description: "Interactive Open Note editor and Markdown block preview",
        prefersBorder: true,
        async renderHtml(activeSession, { readAppAsset, signal }) {
          if (readAppAsset) {
            const bytes = await readAppAsset(
              NOTE_EDITOR_ASSET_PATH,
              signal ? { signal } : {},
            );
            return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          }
          return renderMcpEditorFallbackHtml(activeSession);
        },
      },
    ],
    tools,
    lifecycleTools: {
      stateToolName: "session_state",
      exposeWriteLifecycle: true,
    },
    resources(server, activeSession) {
      const base = `ipab://bundle/${activeSession.bundle.cid}`;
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
              text: JSON.stringify(metadata(activeSession)),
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
              text: jsonResult(await activeSession.invoke("read_entry", {})),
            },
          ],
        }),
      );
    },
  });
}

export function noteMcp(
  session: OpenSession<unknown>,
  options?: CreateMcpAppServerOptions,
): McpServer {
  return createMcpAppServer(noteMcpApp(session), session, options);
}
