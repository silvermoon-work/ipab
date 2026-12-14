# IPAB Open App Template (`open-app`)

Official project template for Layer 2 single-track editable IPAB Open Apps built
with the minimal `@ipab/open-sdk/editor` Editor API (`defineEditor` +
`runEditor`) and `@ipab/open-sdk/editor/view` (`bootEditorView` +
`EditorViewMount`).

## Render

```sh
ipab template render open-app my-open-app \
  --param openSdkDependency=0.1.0-rc.6
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `cliDependency`: `@ipab/cli` devDependency version (default `"0.1.0-rc.24"`).

## Build

```sh
cd my-open-app
pnpm install
pnpm typecheck
pnpm build
```
