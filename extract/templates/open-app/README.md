# IPAB Open App Template (`open-app`)

Official project template for Layer 2 single-track editable IPAB Open Apps built
with the minimal `@ipab/open-sdk/editor` Editor API (`defineEditor` +
`runEditor`) and `@ipab/open-sdk/editor/view` (`bootEditorView` +
`EditorViewMount`).

## Render

```sh
ipab template render open-app my-open-app
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `openSdkDependency`: `@ipab/open-sdk` dependency version (default defined in
  `template.yaml`, synced with `apps/cli/template-sdk-versions.json`).
- `cliDependency`: `@ipab/cli` devDependency version (default defined in
  `template.yaml`).

## Build

```sh
cd my-open-app
pnpm install
pnpm typecheck
pnpm build
```

## Graceful Shutdown

`runEditor` automatically wires IPAB graceful shutdown negotiation
(`CLEAN_CLOSE` when clean, Hot Exit local draft suspension with
`DRAFT_SUSPENDED` when dirty). Pass an optional `onShutdownRequest` callback to
`runEditor({ editor, onShutdownRequest })` to customize shutdown decisions or
run extra cleanup before exit.
