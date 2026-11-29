# Optional Open SDK (private prototype)

Open provides **consumption interfaces for an exact target Bundle**. It is not
just a browser launcher. `@ipab/open-sdk` is optional; legacy Apps keep
arbitrary argv/stdin/stdout/stderr and the CLI still rejects `--json` for
exec/open. No publication, default registration or global service manager is
introduced.

## Author interface

```ts
import { startOpenApp } from "@ipab/open-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const service = await startOpenApp({
  context: ipab,
  bundleCid: targetCid,
  web: {
    frontendRoot: "resources/web",
    handlers: {}, // use defineWebAppMethod for explicitly exposed typed methods
    renderFrontend: async () => renderYourAlreadyLoadedTarget(),
  },
  mcp: () => {
    const server = new McpServer({ name: "your-app", version: "0.0.0" });
    // Register official SDK resources/tools over the same loaded business data.
    return server;
  },
});
await service.closed;
```

At least one of `web`/`mcp` is required. The MCP factory must return a **fresh,
identically configured** server per stateless HTTP request, not a shared
connected instance. Async tools/resources are supported; cooperate with the
official handler's cancellation signal. There are at most 32 concurrent MCP
requests; request JSON is bounded to 1 MiB. v1 has no persistent MCP sessions,
unsolicited GET event stream, resumability or stdio transport. Official clients
receive SSE responses on POST. GET/DELETE return 405.

After **all requested endpoints are listening**, the default publisher writes
exactly one JSON line to stdout:

```json
{
  "version": 1,
  "appCid": "<executing-app-cid>",
  "bundleCid": "<exact-input-bundle-cid>",
  "interfaces": {
    "mcp": {
      "transport": "streamable-http",
      "url": "http://127.0.0.1:12345/mcp"
    },
    "web": { "url": "http://127.0.0.1:23456/" }
  }
}
```

The independent `@ipab/bundle/open` protocol exports `OpenDescriptor` and
`parseOpenDescriptor(unknown)`. Consumers need not install this SDK. Validation
rejects unknown fields, unsupported versions/transports, missing interfaces,
invalid CIDs and non-HTTP/credential-bearing/fragment URLs. The descriptor is
discovery, not a Bundle file, receipt, retention claim or hydration guarantee.
Endpoints expire on shutdown; do not persist them as durable content addresses.

`onDescriptor` replaces stdout publication for embedding/testing; app authors
must keep additional stdout output off the discovery channel. Diagnostics
default to stderr. Descriptor URLs contain no web bridge secret; no environment,
identity or Store settings are emitted.

Both services bind **127.0.0.1 on OS-assigned ports**. Web reuses
`@ipab/web-app`'s opaque iframe, host/origin checks and explicitly typed
handlers. MCP validates Host and browser Origin (no cross-origin access). There
is no remote authentication: local clients share the user's trust boundary.
Trusted Node Apps are **not sandboxed**. Read only the intended target with
bounded context access; do not expose general filesystem/Store/environment
tools.

The SDK owns SIGINT/SIGTERM and optional `signal` cancellation.
`service.close()` is idempotent and awaits HTTP/web cleanup; `service.closed`
completes when stopped. Closing the last web tab **does not stop either
service**, including MCP. Use Ctrl+C/the owning process or explicit
cancellation; there is no daemon. Web's default browser auto-launch can be
disabled by `web.openBrowser: false` or the App's `--no-open` argument. Listener
readiness is not browser hydration. Shutdown failures are reported on stderr and
`close()` rejects.

## Real example and validation

[Open Note](../../bundles/open-note/README.md) builds a self-contained App CAR
plus a Content CAR, declares the exact note type, reads only the target's
manifest/type/ entry and shares one loaded note between its Web UI and official
MCP resources and `read_entry` tool. It includes isolated exec/open trial
commands.

```sh
pnpm exec turbo run build typecheck test --filter=@ipab/open-note --filter=@ipab/open-sdk
pnpm --filter @ipab/open-sdk test-coverage
pnpm --filter @ipab/open-note test-coverage
```

Real HTTP/official-client/cancellation and App CAR exec/open tests are tagged
`release-e2e`; unit/mock tests alone enter daily CI. Both private members use
the existing strict TS, type-aware lint, Turbo and unchanged four 90% coverage
gates.

Runtime dependency evidence (2026-11-29, active device registry, no registry
override): official `@modelcontextprotocol/sdk@1.32.2` requires Node `>=18`; its
required Zod peer is `^3.25 || ^4.0`, satisfied by catalog `zod@4.6.7`.
`@cfworker/json-schema@^4.1.1` is an optional peer (not needed here).
`pnpm install` with `pnpm@11.28.12`, engineStrict and strictPeerDependencies
passes. All workspace minimums remain `22.15.0`; no development tools were
upgraded. The transport follows the official SDK's shipped
`dist/esm/examples/server/simpleStatelessStreamableHttp.js` and
`server/streamableHttp.d.ts`, rather than an invented JSON-RPC implementation.
