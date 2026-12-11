# @ipab/app-sdk

`0.1.0-rc.0` is prepared for the `rc` channel. Node >=22.20.0 is required.

Layer 0 minimal kernel ABI types and thin runtime entry for IPAB applications.

Part of the IPAB App SDK hierarchy:

- **Layer 0** `@ipab/app-sdk` (this package): minimal kernel ABI primitives.
- **Layer 1** [`@ipab/mcp-apps-sdk`](../mcp-apps-sdk/README.md): zero-port MCP
  Apps server and browser view client over `openChannel("ipab.mcp")`.
- **Layer 2** [`@ipab/open-sdk`](../open-sdk/README.md): single-track Open
  document domain framework (sessions, formats, checkpoints, finish/cancel).
- **Standalone local Web App SDK**
  [`@ipab/web-app-sdk`](../web-app-sdk/README.md): self-hosted local Web App SDK
  for non-MCP workflows, aligned with `@ipab/app-sdk`.

## Installation

```sh
pnpm add @ipab/app-sdk
```

## Exports

- `@ipab/app-sdk`: authoritative Layer 0 ABI types (`IpabAppContext`, `VfsNode`,
  `DirEntry`, `OutputContent`, `IpabChannel`, `JsonRpcMessage`,
  `OpenChannelOptions`, `IpabOpenSessionExtension`, `IpabRawBlockExtension`),
  structured error class (`IpabAbiError`), constants (`IPAB_ABI_VERSION`,
  `IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES`), context/extension guards
  (`hasAppContext`, `getAppContext`, `hasOpenExtension`, `requireOpenExtension`,
  `hasRawBlockExtension`, `requireRawBlockExtension`), and `readBoundedStream`.
- `@ipab/app-sdk/protocol`: shared IPC channel naming, payload validation, wire
  frame guards, and kernel channel handler interfaces for IPAB runtime hosts.

## Minimal Usage

```ts
import {
  getAppContext,
  readBoundedStream,
  type IpabAppContext,
} from "@ipab/app-sdk";

const ctx: IpabAppContext = getAppContext();

// Read an asset from the current App Bundle
const node = await ctx.get(ctx.appCid, "resources/config.json");
if (node.type === "file") {
  const bytes = await readBoundedStream(node.content, 1024 * 1024);
  console.log(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

// Open a zero-port JSON-RPC channel (e.g. "ipab.mcp")
const channel = await ctx.openChannel("ipab.mcp");
const unsubscribe = channel.onMessage((message) => {
  console.log("Received:", message);
});
await channel.send({ jsonrpc: "2.0", method: "ping" });
unsubscribe();
await channel.close();
```
