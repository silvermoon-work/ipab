# @ipab/open-sdk

`0.1.0-rc.2` is published on the `rc` channel. Node >=22.20.0 is required.

Layer 2 IPAB Open document domain framework built on `@ipab/app-sdk` (Layer 0)
and `@ipab/mcp-apps-sdk` (Layer 1). Open Apps communicate exclusively over the
zero-port `ipab.mcp` channel (`context.openChannel("ipab.mcp")`) with no local
HTTP listener and no `stdout` descriptor protocol.

## Author model: App → Editors → Formats

```ts
import { z } from "zod";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
  readOpenFile,
  supportedTypes,
} from "@ipab/open-sdk";
import { defineMcpApp, runMcpApp } from "@ipab/open-sdk/mcp-apps";

const model = z.object({ text: z.string() }).strict();
const format = defineFormat({
  model,
  type: {
    contentType: "application/json",
    schema: {
      type: "object",
      required: ["text"],
      additionalProperties: false,
      properties: { text: { type: "string" } },
    },
  },
  async load(bundle, { signal }) {
    const bytes = await readOpenFile(
      await bundle.readFile(bundle.manifest.entry, { signal }),
      1024 * 1024,
      signal,
    );
    return model.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  },
  save(value, { bundle }) {
    return {
      [bundle.manifest.entry]: new TextEncoder().encode(JSON.stringify(value)),
    };
  },
});
const replace = defineAction({
  kind: "write",
  model,
  input: model,
  output: model,
  run({ model: draft, input }) {
    draft.text = input.text;
    return draft;
  },
});
const editor = defineEditor({
  id: "text",
  model,
  formats: [format],
  actions: { replace },
});
const app = defineOpenApp({ editors: [editor] });

const mcpApp = defineMcpApp({
  serverInfo: { name: "example-app", version: "0.1.0" },
  views: [
    {
      name: "main-view",
      resourceUri: "ui://example/view.html",
      async renderHtml(_session, { readAppAsset, signal }) {
        const bytes = await readAppAsset!("resources/mcp/view.html", {
          signal,
        });
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      },
    },
  ],
  tools: [
    {
      name: "read_item",
      description: "Read current state",
      inputSchema: z.object({}).strict(),
      viewUri: "ui://example/view.html",
      visibility: ["model", "app"],
      handler: (_input, { session }) => {
        const snap = session.snapshot();
        return {
          content: [{ type: "text", text: JSON.stringify(snap.model) }],
          structuredContent: { revision: snap.revision },
        };
      },
    },
  ],
});

// context is optional and defaults to globalThis.ipab via getAppContext().
const running = await runMcpApp({ app, mcpApp });
const outcome = await running.closed;
// finished / cancelled / closed are distinct; only Finish submits a result.
```

### Exact types, models and transactions

`defineFormat` takes a **complete Bundle type**, not a Schema fragment,
extension or version guess. The type CID includes its MIME and distinguishes
absent Schema from `true`. `supportedTypes(app)` derives identities and rejects
duplicate matches, including duplicates across Editors. Each Editor's Formats
and Actions must share one model parser, while different Editors can use
different models. A Format without a save function is read-only and writes are
rejected.

Each `createOpenSession` loads fresh model state. Queries run on isolated
copies; mutations run in acceptance order on isolated drafts and commit only
after all runtime validation succeeds. Failure or cancellation leaves the old
model and revision intact. Model getters return copies.

### Saving, completion and zero-port transport

- `checkpoint()` returns `{ bundleCid, revision }` for a consistent ordered
  snapshot.
- `finish()` stops new writes, drains accepted operations, saves, validates and
  calls the host's explicit `submitBundleResult`. Save/submission failure is
  retryable and does not finish.
- `cancel()` does not submit a final result. `close()` is a distinct abandoned
  Session outcome, not Finish.
- `runOpenApp` / `runMcpApp` connect over `context.openChannel("ipab.mcp")`
  using `@ipab/mcp-apps-sdk` (`createIpabChannelTransport`), draining in-flight
  JSON-RPC responses (including `finish` and `cancel` tool replies) before
  closing the channel.
- `createHostStorage` uses Layer 0 `context.get` (with bounded recursive
  directory traversal) and `IpabOpenSessionExtension` (`deriveBundle`,
  `submitBundleResult`, `reportOpenSession`).

## MCP Apps subpaths

- `@ipab/open-sdk/mcp-apps`: re-exports protocol constants, `normalizeCsp`,
  `hasMcpAppsUiCapability`, and `createAppAssetReader` from
  `@ipab/mcp-apps-sdk`, and provides Open-domain `defineMcpApp`,
  `createMcpAppServer` (delegating resource/tool registration to
  `@ipab/mcp-apps-sdk`), and `runMcpApp`.
- `@ipab/open-sdk/mcp-apps/view`: browser-pure re-export of
  `@ipab/mcp-apps-sdk/view` (`connectMcpAppView`, `McpAppRpcError`,
  `MCP_APPS_PROTOCOL_VERSION`, `readResource`, `notifySizeChanged`).

## Validation and compatibility

```sh
pnpm exec turbo run build typecheck test --filter=@ipab/open-sdk
pnpm --filter @ipab/open-sdk test-coverage
pnpm check
```

Minimum Node is 22.20.0; development uses the root-pinned toolchain.
