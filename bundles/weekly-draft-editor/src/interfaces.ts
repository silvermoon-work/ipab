import { defineWebAppMethod } from "@ipab/web-app";
import type { OpenSession } from "@ipab/open-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { draftSchema } from "./model.js";
import { renderEditor } from "./page.js";

const empty = z.object({}).strict();
export function draftWeb(session: OpenSession) {
  const action = (name: string) =>
    defineWebAppMethod({
      request: z.string(),
      response: z.string(),
      handle: async (value, { signal }) =>
        JSON.stringify(
          await session.invoke(name, JSON.parse(value) as unknown, signal),
        ),
    });
  return {
    frontendRoot: "resources/web",
    openBrowser: true,
    renderFrontend: () => Promise.resolve(renderEditor(session.bundle.cid)),
    handlers: {
      read_draft: action("read_draft"),
      update_draft: action("update_draft"),
      validate_submission: action("validate_submission"),
      prepare_contribution: action("prepare_contribution"),
      checkpoint: defineWebAppMethod({
        request: z.string(),
        response: z.string(),
        handle: async (_input, { signal }) =>
          JSON.stringify(await session.checkpoint({ signal })),
      }),
      finish: defineWebAppMethod({
        request: z.string(),
        response: z.string(),
        handle: async (_input, { signal }) =>
          JSON.stringify(await session.finish({ signal })),
      }),
      cancel: defineWebAppMethod({
        request: z.string(),
        response: z.string(),
        handle: async () => JSON.stringify(await session.cancel()),
      }),
    },
  };
}
export function draftMcp(session: OpenSession) {
  const server = new McpServer({ name: "ipab-weekly-draft", version: "1.0.0" });
  server.registerResource(
    "draft",
    `ipab://bundle/${session.bundle.cid}/draft`,
    {
      mimeType: "application/json",
      description: "Current shared draft, not necessarily checkpointed.",
    },
    async () => ({
      contents: [
        {
          uri: `ipab://bundle/${session.bundle.cid}/draft`,
          mimeType: "application/json",
          text: JSON.stringify(await session.invoke("read_draft", {})),
        },
      ],
    }),
  );
  for (const name of [
    "read_draft",
    "validate_submission",
    "prepare_contribution",
    "update_draft",
    "checkpoint",
    "finish",
    "cancel",
  ]) {
    const readOnly = [
      "read_draft",
      "validate_submission",
      "prepare_contribution",
    ].includes(name);
    server.registerTool(
      name,
      {
        description:
          name === "prepare_contribution"
            ? "Prepare WORKING draft fields only. For delivery, checkpoint and reopen that exact saved CID first. Does not upload or publish."
            : name === "update_draft"
              ? "Replace fields using the hash from read_draft. Attachments are read-only; stale hashes fail."
              : name === "checkpoint"
                ? "Save a Bundle snapshot. Pin its CID before exit for independent durable retention."
                : name === "finish"
                  ? "Save final Bundle and close the editor. Does not submit to Weekly."
                  : name === "cancel"
                    ? "Close without a final result; unpinned checkpoints lose execution retention."
                    : `Read the shared draft: ${name}.`,
        inputSchema:
          name === "update_draft"
            ? z
                .object({ expectedModelHash: z.string(), draft: draftSchema })
                .strict()
            : empty,
        annotations: {
          readOnlyHint: readOnly,
          destructiveHint: name === "cancel",
          openWorldHint: false,
        },
      },
      async (input, { signal }) => {
        const result: unknown =
          name === "checkpoint" || name === "finish"
            ? await session[name]({ signal })
            : name === "cancel"
              ? await session.cancel()
              : await session.invoke(name, input, signal);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );
  }
  return server;
}
