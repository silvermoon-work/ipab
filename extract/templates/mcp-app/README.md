# IPAB MCP App Template (`mcp-app`)

Official project template for Layer 1 zero-port MCP Apps built with
`@ipab/mcp-apps-sdk` and `@ipab/mcp-apps-sdk/view`.

## Render

```sh
ipab template render mcp-app my-mcp-app
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `mcpAppsSdkDependency`: `@ipab/mcp-apps-sdk` dependency version (default
  defined in `template.yaml`, synced with
  `apps/cli/template-sdk-versions.json`).
- `cliDependency`: `@ipab/cli` devDependency version (default defined in
  `template.yaml`).

## Build

```sh
cd my-mcp-app
pnpm install
pnpm typecheck
pnpm build
```

## Graceful Shutdown

`startMcpApp` automatically wires IPAB graceful shutdown negotiation and cleanly
closes the MCP server and `ipab.mcp` channel. Pass an optional
`onShutdownRequest` callback to `startMcpApp({ mcpApp, onShutdownRequest })` to
customize shutdown decisions or run extra cleanup before exit.
