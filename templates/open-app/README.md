# IPAB Open App Template (`open-app`)

Official project template for Layer 2 single-track editable IPAB Open Apps built
with `@ipab/open-sdk`, `@ipab/open-sdk/mcp-apps`, and
`@ipab/open-sdk/mcp-apps/view`.

## Render

```sh
ipab templates render open-app my-open-app \
  --param openSdkDependency=0.1.0-rc.2
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `cliDependency`: `@ipab/cli` devDependency version (default `"0.1.0-rc.20"`).

## Build

```sh
cd my-open-app
pnpm install
pnpm typecheck
pnpm build
```
