import { defineWebAppMethod } from "@ipab/web-app-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { noteSchema } from "./model.js";
import type { OpenSession } from "@ipab/open-sdk";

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
function escape(value: string): string {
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
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(model.title)}</title></head><body><main><h1>Open Note</h1><p>Shared revision <span id="revision">${session.revision}</span></p><form id="note"><p><label>Title <input id="title" name="title" value="${escape(model.title)}"></label></p><p><label>Text <textarea id="text" name="text" rows="16" cols="70">${escape(model.text)}</textarea></label></p><button type="submit">Apply draft</button><button type="button" id="reload">Reload shared note</button></form><p><button id="checkpoint">Checkpoint</button> <button id="finish">Finish</button> <button id="cancel">Cancel</button></p><p id="status" role="status">Connecting to shared session…</p><h2>Input Bundle</h2><pre>${escape(JSON.stringify(metadata(session), null, 2))}</pre><p>Apply shares your draft with MCP. Checkpoint saves and continues; finish saves and closes. Closing this tab leaves MCP alive.</p></main><script src="note.js" defer></script></body></html>`;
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
          return noteSchema.parse(
            await session.invoke("update_note", input, signal),
          );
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

export function noteMcp(session: OpenSession<unknown>): McpServer {
  const server = new McpServer({ name: "ipab-open-note", version: "0.0.0" });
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
  server.registerTool(
    "read_entry",
    {
      description:
        "Read the current shared note. No other CID or path is accessible.",
      inputSchema: empty,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_input, { signal }) => {
      const note = noteSchema.parse(
        await session.invoke("read_entry", {}, signal),
      );
      return {
        content: [{ type: "text", text: JSON.stringify(note) }],
        structuredContent: note,
      };
    },
  );
  server.registerTool(
    "update_note",
    {
      description:
        "Replace the shared validated note model. Does not persist until checkpoint or finish.",
      inputSchema: noteSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, { signal }) => {
      const note = noteSchema.parse(
        await session.invoke("update_note", input, signal),
      );
      return {
        content: [{ type: "text", text: JSON.stringify(note) }],
        structuredContent: note,
      };
    },
  );
  for (const name of ["checkpoint", "finish", "cancel"] as const) {
    server.registerTool(
      name,
      {
        description:
          name === "checkpoint"
            ? "Save an immutable Bundle snapshot and continue editing."
            : name === "finish"
              ? "Save the final Bundle and close both interfaces after this response."
              : "Cancel without a final result. Checkpoints are retained only until process exit; pin their CIDs for durable retention.",
        inputSchema: empty,
        annotations: {
          readOnlyHint: false,
          destructiveHint: name === "cancel",
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (_input, { signal }) => ({
        content: [
          {
            type: "text",
            text: jsonResult(
              await (name === "cancel"
                ? session.cancel()
                : session[name]({ signal })),
            ),
          },
        ],
      }),
    );
  }
  return server;
}
