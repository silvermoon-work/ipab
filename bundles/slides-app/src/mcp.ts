import type { OpenSession } from "@ipab/open-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  deleteSectionInputSchema,
  deleteSlideInputSchema,
  emptyInputSchema,
  reorderSectionsInputSchema,
  reorderSlidesInputSchema,
  updateDeckMetaInputSchema,
  upsertSectionInputSchema,
  upsertSlideInputSchema,
} from "./model.js";

function okToolResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function errorToolResult(error: unknown) {
  const message =
    error instanceof Error ? error.message : "Slides tool execution failed";
  return {
    isError: true as const,
    content: [
      { type: "text" as const, text: JSON.stringify({ error: message }) },
    ],
  };
}

async function runTool(operation: () => Promise<unknown>) {
  try {
    return okToolResult(await operation());
  } catch (error) {
    return errorToolResult(error);
  }
}

export function slidesMcp(session: OpenSession<unknown>): McpServer {
  const server = new McpServer({ name: "ipab-slides-app", version: "0.0.0" });

  server.registerTool(
    "read_deck",
    {
      description:
        "Read the current slide deck document (including sections and deck/section/slide planning notes) and summaries of all mounted templates.",
      inputSchema: emptyInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_input, { signal }) =>
      runTool(() => session.invoke("readDeck", {}, signal)),
  );

  server.registerTool(
    "list_templates",
    {
      description:
        "List all mounted slide templates with their metadata, whenToUse guidance, JSON Schema, and example data.",
      inputSchema: emptyInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_input, { signal }) =>
      runTool(() => session.invoke("listTemplates", {}, signal)),
  );

  server.registerTool(
    "update_deck_meta",
    {
      description:
        "Update deck-level metadata (title, description, plan, theme tokens, reveal config). Pass null to clear optional fields. Does not persist until checkpoint_deck or finish_deck.",
      inputSchema: updateDeckMetaInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, { signal }) =>
      runTool(() => session.invoke("updateDeckMeta", input, signal)),
  );

  server.registerTool(
    "upsert_section",
    {
      description:
        "Create a new section (with empty slides) or update an existing section's title, description, plan, or order index.",
      inputSchema: upsertSectionInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, { signal }) =>
      runTool(() => session.invoke("upsertSection", input, signal)),
  );

  server.registerTool(
    "delete_section",
    {
      description:
        "Delete a section by id. Refuses non-empty sections unless force: true is passed.",
      inputSchema: deleteSectionInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, { signal }) =>
      runTool(() => session.invoke("deleteSection", input, signal)),
  );

  server.registerTool(
    "reorder_sections",
    {
      description:
        "Reorder all sections in the deck using an exact permutation of existing section ids.",
      inputSchema: reorderSectionsInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, { signal }) =>
      runTool(() => session.invoke("reorderSections", input, signal)),
  );

  server.registerTool(
    "upsert_slide",
    {
      description:
        "Insert or update a slide by id. Requires sectionId when creating a new slide; omitting sectionId on update keeps the slide in its current section. notes and plan preserve existing values when omitted and clear when null.",
      inputSchema: upsertSlideInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, { signal }) =>
      runTool(() => session.invoke("upsertSlide", input, signal)),
  );

  server.registerTool(
    "delete_slide",
    {
      description: "Delete a slide from its section by globally unique id.",
      inputSchema: deleteSlideInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, { signal }) =>
      runTool(() => session.invoke("deleteSlide", input, signal)),
  );

  server.registerTool(
    "reorder_slides",
    {
      description:
        "Reorder all slides within a single section using an exact permutation of that section's slide ids.",
      inputSchema: reorderSlidesInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input, { signal }) =>
      runTool(() => session.invoke("reorderSlides", input, signal)),
  );

  server.registerTool(
    "checkpoint_deck",
    {
      description:
        "Save an immutable Bundle snapshot of the current deck and continue editing.",
      inputSchema: emptyInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_input, { signal }) => runTool(() => session.checkpoint({ signal })),
  );

  server.registerTool(
    "finish_deck",
    {
      description:
        "Save the final immutable Bundle of the current deck and close the editing session.",
      inputSchema: emptyInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_input, { signal }) => runTool(() => session.finish({ signal })),
  );

  return server;
}
