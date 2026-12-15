# @ipab/mcp-apps-sdk

`0.1.0-rc.2` is prepared for the `rc` channel. Node >=22.20.0 is required.

Layer 1 zero-port MCP Apps SDK and pure browser view client for IPAB
applications. Built on top of Layer 0 [`@ipab/app-sdk`](../app-sdk/README.md),
it connects an official `McpServer` over the zero-port `ipab.mcp` IPC channel
instead of opening local HTTP ports, and provides a zero-dependency browser
client for sandboxed `ui://` views (rendered in MCP Agent Hosts via
`Session Shell` or in the system browser via the Daemon local browser pseudo
Agent Host). For Open document workflows (models, transactions, checkpoints,
finish/cancel), build on Layer 2 [`@ipab/open-sdk`](../open-sdk/README.md); for
standalone non-MCP local Web Apps, use
[`@ipab/web-app-sdk`](../web-app-sdk/README.md).

## Embedding a child Session

Declare `capabilities: [session.embed]` at the top level of `ipab.yaml`. The
host must list the **built App CID** in the comma-separated
`IPAB_SESSION_EMBED_ALLOWLIST` and restart the Daemon. A rebuild with a new CID
requires a new grant. Each container in a chain needs its own grant; the legacy
`maxEmbedDepth` setting no longer governs authorization.

On the Node side, use `await context.openChannel("ipab.embed/v1")` and send
JSON-RPC `open` with `params: { kind: "target", target: bundleCid }`. Use a
complete CID or a permitted `ipab://` URI, not a local path or session ID. Relay
`rpc`, `events` and `detach` only for the returned attachment. Do not retry
`CHANNEL_FORBIDDEN` through Console APIs. An older host may instead report
`CHANNEL_UNSUPPORTED` or `CHANNEL_NOT_FOUND`.

In the parent view use `createEmbeddedSessionHostBridge` with the returned
handle. Use `frameUrl` unchanged, including its query: identical assets may have
different frame policies. Never log or persist the URL. Keep the sandbox and
report CSP failures instead of falling back to `srcdoc`. Dispose the bridge and
send `detach` when unmounting.

Read-only attachments allow explicitly safe queries, not mutations. After a
successful `save`, `events.snapshot.retainedBundleCid` identifies the latest
Bundle retained for this attachment. Unlike `confirmedCid`, it confirms that the
parent can read the saved version even after detach. Earlier successful versions
remain readable until the parent run ends; this is neither permanent pinning nor
permission to write a path.

## Installation

```sh
pnpm add @ipab/mcp-apps-sdk @ipab/app-sdk
```

Runtime dependencies include `@ipab/app-sdk`, `@modelcontextprotocol/sdk`, and
`zod`.

For static View hosting, set `assetEntry` to the HTML path inside the App Bundle
(such as `resources/mcp/viewer.html`) or relative to the view's `assetRoot`
(such as `viewer.html`). By default, the Daemon serves the `resources/mcp`
subtree (`DEFAULT_MCP_APP_ASSET_ROOT`) at `/ui/r/<assetsBundleCid>/` and strips
that prefix when resolving the frame URL. Apps can override this directory per
app or per view via `assetRoot` (any non-hidden subdirectory under `resources/`,
validated with `normalizeAssetRoot`).

`renderHtml` is optional when `assetEntry` is provided: the default
implementation reads `assetEntry` (joining `assetRoot ?? "resources/mcp"` when
not already prefixed with `resources/`) via `readAppAsset` and decodes it as
UTF-8. Provide a custom `renderHtml` to override or generate HTML dynamically.

## Exports

- `@ipab/mcp-apps-sdk`: server-side MCP Apps SDK (`defineMcpApp`,
  `createMcpAppServer`, `startMcpApp`, `createAppAssetReader`,
  `normalizeAssetPath`, `normalizeAssetRoot`, `createIpabChannelTransport`,
  `hasMcpAppsUiCapability`, `normalizeCsp`) and protocol constants
  (`DEFAULT_MCP_APP_ASSET_ROOT`, `MCP_APPS_PROTOCOL_VERSION`,
  `MCP_APPS_EXTENSION_ID`, `MCP_APPS_MIME_TYPE`, `IPAB_MCP_CHANNEL_NAME`,
  `MAX_MCP_APP_ASSET_BYTES`).
- `@ipab/mcp-apps-sdk/view`: zero-dependency browser view client
  (`connectMcpAppView`, `McpAppRpcError`, `MCP_APPS_PROTOCOL_VERSION`) for
  sandboxed MCP App iframes.

## Minimal Usage

### Server (`@ipab/mcp-apps-sdk`)

```ts
import { z } from "zod";
import { defineMcpApp, startMcpApp } from "@ipab/mcp-apps-sdk";

const mcpApp = defineMcpApp({
  serverInfo: { name: "hello-mcp-app", version: "0.1.0" },
  views: [
    {
      name: "main-view",
      resourceUri: "ui://hello/index.html",
      async renderHtml({ readAppAsset, signal }) {
        const bytes = await readAppAsset!("resources/ui/index.html", {
          signal,
        });
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      },
    },
  ],
  tools: [
    {
      name: "greet",
      description: "Return a greeting message",
      inputSchema: z.object({ name: z.string() }).strict(),
      viewUri: "ui://hello/index.html",
      visibility: ["model", "app"],
      handler(input) {
        const { name } = input as { name: string };
        return {
          content: [{ type: "text", text: `Hello, ${name}!` }],
          structuredContent: { greeting: `Hello, ${name}!` },
        };
      },
    },
  ],
});

const running = await startMcpApp({ mcpApp });
await running.closed;
```

### Browser View (`@ipab/mcp-apps-sdk/view`)

```ts
import { connectMcpAppView } from "@ipab/mcp-apps-sdk/view";

const view = await connectMcpAppView({
  appInfo: { name: "hello-mcp-app-view", version: "0.1.0" },
  onToolResult(params) {
    console.log("Tool result:", params);
  },
});

const result = await view.callTool("greet", { name: "IPAB" });
await view.updateModelContext({
  content: [{ type: "text", text: "Greeting result for IPAB" }],
  structuredContent: result.structuredContent,
});
```

#### Model Context Single-Bubble Markdown Collapse

`updateModelContext` and `scheduleModelContext` automatically collapse `content`
and `structuredContent` into a single `{ type: "text", text }` Markdown block on
the `ui/update-model-context` wire payload and omit wire `structuredContent` (so
hosts like VS Code render one concise attachment bubble instead of an extra
`UI Data` bubble):

- Non-empty `content` text items are preserved verbatim (without `trim()` or
  heading prefixes) and joined with `"\n\n"`; strictly empty `""` items are
  omitted.
- When `structuredContent` is provided (including `{}`), it is formatted with
  `JSON.stringify(structuredContent, null, 2)` inside a CommonMark fenced `json`
  code block whose backtick fence length dynamically expands to avoid premature
  closure, separated from any preceding text by `"\n\n"`.
- Passing `null`, `{}`, `{ content: [] }`, or only empty text items sends the
  clear payload `{ content: [] }` without deduplication suppression.
