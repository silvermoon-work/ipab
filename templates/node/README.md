# IPAB Node App Template (`node`)

Official project template for minimal Layer 0 Node.js IPAB Apps.

## Render

```sh
ipab template render node my-node-app
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `cliDependency`: `@ipab/cli` devDependency version (default defined in
  `template.yaml`).

## Build

```sh
cd my-node-app
pnpm install
pnpm typecheck
pnpm build
```
