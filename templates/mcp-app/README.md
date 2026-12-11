# IPAB MCP App Template (`mcp-app`)

Official project template for Layer 1 zero-port MCP Apps built with
`@ipab/mcp-apps-sdk` and `@ipab/mcp-apps-sdk/view`.

## Render

```sh
ipab templates render mcp-app my-mcp-app \
  --param mcpAppsSdkDependency=0.1.0-rc.0
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `cliDependency`: `@ipab/cli` devDependency version (default `"0.1.0-rc.20"`).

## Build

```sh
cd my-mcp-app
pnpm install
pnpm typecheck
pnpm build
```
