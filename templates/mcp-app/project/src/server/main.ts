import { defineMcpApp, startMcpApp } from "@ipab/mcp-apps-sdk";
import { z } from "zod";
import { greetInputSchema, MCP_APP_VIEW_URI } from "../shared/protocol.js";

const emptyInputSchema = z.object({}).strict();
const fallbackHtml =
  '<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>MCP App</title></head><body><h1>MCP App</h1><p>View asset unavailable.</p></body></html>';

let greetingCount = 0;
let lastGreeting = "No greetings yet.";

const mcpApp = defineMcpApp({
  serverInfo: { name: "mcp-app", version: "0.1.0" },
  views: [
    {
      name: "main-view",
      description: "Interactive greeting view for this MCP App.",
      resourceUri: MCP_APP_VIEW_URI,
      async renderHtml({ readAppAsset, signal }) {
        if (!readAppAsset) return fallbackHtml;
        const bytes = await readAppAsset(
          "resources/mcp/index.html",
          signal ? { signal } : {},
        );
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      },
    },
  ],
  tools: [
    {
      name: "get_status",
      description: "Read the current greeting count and latest greeting.",
      inputSchema: emptyInputSchema,
      viewUri: MCP_APP_VIEW_URI,
      visibility: ["model", "app"],
      annotations: { readOnlyHint: true },
      handler() {
        const state = { greeting: lastGreeting, count: greetingCount };
        return {
          content: [{ type: "text", text: JSON.stringify(state) }],
          structuredContent: state,
        };
      },
    },
    {
      name: "greet",
      description: "Record a greeting for the supplied name.",
      inputSchema: greetInputSchema,
      viewUri: MCP_APP_VIEW_URI,
      visibility: ["model", "app"],
      handler(rawInput) {
        const input = greetInputSchema.parse(rawInput);
        greetingCount += 1;
        lastGreeting = `Hello, ${input.name}!`;
        const state = { greeting: lastGreeting, count: greetingCount };
        return {
          content: [{ type: "text", text: lastGreeting }],
          structuredContent: state,
        };
      },
    },
  ],
});

// Graceful shutdown negotiation is wired automatically by startMcpApp.
// Pass an optional `onShutdownRequest` handler below to customize shutdown
// decisions or run extra cleanup before the MCP server and channel close.
void startMcpApp({
  mcpApp,
  // onShutdownRequest: (request) => { ... },
})
  .then((running) => running.closed)
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
